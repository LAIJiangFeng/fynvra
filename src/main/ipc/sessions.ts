import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isApprovalMode, isThinkingLevel, isValidRoleId } from '@fynvra/core';
import { asRecord, errorMessage } from '@shared/guards';
import { resolveBaseUrl } from '@shared/modelCatalog';
import { modelReasoning } from '@shared/reasoningEfforts';
import { isApprovalDecision, type PluginProviderSpec } from '@shared/types/agent';
import {
  type ChatFileCopy,
  type ChatImage,
  type ChatMessage,
  MAX_CHAT_FILE_BYTES,
  type ModelOptions,
  parseChatImages,
  type ReplySuggestion,
  type SessionModelRef,
  type SessionSummary,
} from '@shared/types/chat';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';
import {
  compactionStrategyOf,
  compactionThresholdTokensOf,
  compactionTimeoutMsOf,
  sessionPreferencesOf,
} from '@shared/types/settings';
import { parseWorkspaceId } from '@shared/types/workspace';
import { app, ipcMain } from 'electron';
import { translate } from '../i18n';
import {
  type AgentHostService,
  type CreateSessionInput,
  createAgentHost,
  type RespondApprovalInput,
  type SetApprovalModeInput,
  type SetModelInput,
  type SetPlanModeInput,
} from '../services/agentHost/agentHost';
import { forkAgentWorker } from '../services/agentHost/electronWorker';
import { writeMagicContextConfig } from '../services/agentHost/magicContextHost';
import { createRoleResourceResolver } from '../services/agentHost/roleResources';
import { createShellPathResolver } from '../services/agentHost/shell';
import { getAgyService } from '../services/agyProbe';
import { getBotService } from '../services/bots/instance';
import { savedNetworkProxy } from '../services/commandNetwork';
import { createConfigHost } from '../services/configHost/configHost';
import { getPiUltraService } from '../services/piUltraProbe';
import { toProviderView } from '../services/providers/providerStore';
import { createModelResolver } from '../services/providers/resolveModel';
import { createSessionArchive, type SessionArchive } from '../services/sessions/archive';
import {
  type ArchiveSweeper,
  type ArchiveSweepResult,
  createArchiveSweeper,
} from '../services/sessions/archiveSweeper';
import {
  createSessionAttachments,
  isValidAttachmentName,
  SESSION_ATTACHMENTS_DIR,
  type SessionAttachments,
} from '../services/sessions/attachments';
import { createBranchTracker, readGitBranch } from '../services/sessions/branches';
import { createLastModelStore } from '../services/sessions/lastModels';
import {
  createSessionStore,
  parseSessionId,
  type SessionStore,
} from '../services/sessions/sessionStore';
import { sendToAllWindows } from '../windows/createAppWindow';
import { getBrowserService } from './browser';
import { getInstructionRegistry } from './instructions';
import { getMcpRegistry } from './mcp';
import { getMemoryService, noteMemoryUserPrompt } from './memory';
import { getOrchestrationRegistry } from './orchestration';
import { getPluginRegistry, installPlugin, setPluginEnabled } from './plugins';
import { getModelLimitsProber, getProviderStore } from './providers';
import { getRoleStore } from './roles';
import {
  getSettingsFile,
  onAgyEnabledChanged,
  onConfirmDangerousActionsChanged,
  onPiUltraEnabledChanged,
} from './settings';
import { getSkillRegistry } from './skills';
import { getWorkflowRegistry } from './workflows';
import { getWorkspaceService } from './workspaces';

/** 单条 prompt 的上限：挡住异常的超大 IPC 负载 */
export const MAX_PROMPT_CHARS = 1_000_000;
const MAX_REF_CHARS = 200;

let agentHost: AgentHostService | null = null;
let sessionStore: SessionStore | null = null;
let sessionArchive: SessionArchive | null = null;
let archiveSweeper: ArchiveSweeper | null = null;
let sessionAttachments: SessionAttachments | null = null;

/** 超过内联上限的聊天附件副本：`<userData>/session-attachments/<sessionId>/`（IPC、渠道附件与会话删除共用） */
export function getSessionAttachments(): SessionAttachments {
  sessionAttachments ??= createSessionAttachments({
    root: join(app.getPath('userData'), SESSION_ATTACHMENTS_DIR),
  });
  return sessionAttachments;
}

/** Main 内唯一的会话 / agent worker 管理者；userData 路径在启动早期才确定，所以延迟创建 */
export function getAgentHost(): AgentHostService {
  if (!agentHost) {
    const host = createAppAgentHost();
    agentHost = host;
    onConfirmDangerousActionsChanged((enabled) => host.setConfirmDangerousActions(enabled));
    onAgyEnabledChanged(() => host.syncAgyConfig());
    onPiUltraEnabledChanged(() => host.syncPiUltraConfig());
  }
  return agentHost;
}

/** 会话注册表 sessions.json：agent host 与归档共用同一份 */
export function getSessionStore(): SessionStore {
  sessionStore ??= createSessionStore({
    filePath: join(app.getPath('userData'), 'sessions.json'),
  });
  return sessionStore;
}

/** 「通用 → 会话」的设置，每次用时现读 */
function sessionPreferences() {
  return sessionPreferencesOf(getSettingsFile().read().preferences);
}

/** 会话的归档与恢复（sessions:archive / unarchive 与闲置扫描共用） */
export function getSessionArchive(): SessionArchive {
  sessionArchive ??= createSessionArchive({
    store: getSessionStore(),
    dispose: (sessionId) => getAgentHost().implementsLauncher().disposeSession(sessionId),
    cleanupWorktreeOnArchive: () => sessionPreferences().cleanupWorktreeOnArchive,
    // 走 orchestration：只删已合并且干净的，编排记录随之更新
    cleanupWorktree: async (session) =>
      (await getOrchestrationRegistry()
        .serviceFor(session.workspaceId)
        ?.cleanupMergedWorktree(session.id)) ?? { removed: false, reason: 'no-workspace' },
    changed: (workspaceId) => sendToAllWindows(IPC_CHANNELS.SESSIONS_CHANGED, workspaceId),
  });
  return sessionArchive;
}

/** 闲置归档与过期删除的定时扫描；删除与 sessions:remove 相同（pi jsonl 保留） */
export function getArchiveSweeper(): ArchiveSweeper {
  archiveSweeper ??= createArchiveSweeper({
    store: getSessionStore(),
    archive: (sessionId) => getSessionArchive().archive(sessionId),
    remove: (sessionId) => getAgentHost().remove(sessionId),
    preferences: sessionPreferences,
    hasActiveWork: (sessionId) => getOrchestrationRegistry().hasActiveWork(sessionId),
  });
  return archiveSweeper;
}

function createAppAgentHost(): AgentHostService {
  const userData = app.getPath('userData');
  const agentDir = join(userData, 'agent');
  return createAgentHost({
    fork: () =>
      forkAgentWorker(agentDir, compactionThresholdTokensOf(getSettingsFile().read().preferences)),
    agentDir,
    store: getSessionStore(),
    attachments: getSessionAttachments(),
    workspaces: getWorkspaceService(),
    roles: getRoleStore(),
    botRoles: { get: (botId) => getBotService()?.roleOf(botId) },
    models: createModelResolver({ agy: getAgyService(), piUltra: getPiUltraService() }),
    agy: getAgyService(),
    piUltra: getPiUltraService(),
    // 脱敏视图：model-options 不带 key
    providers: { list: async () => (await getProviderStore().list()).map(toProviderView) },
    modelLimits: getModelLimitsProber(),
    lastModels: createLastModelStore(getSettingsFile()),
    // 已删除的目录（如清理掉的 worktree）不起 git
    branches: createBranchTracker({
      read: async (cwd) => (existsSync(cwd) ? readGitBranch(cwd) : undefined),
    }),
    resolveResources: createRoleResourceResolver({
      skills: getSkillRegistry(),
      instructions: getInstructionRegistry(),
      mcpServers: getMcpRegistry(),
      plugins: getPluginRegistry(),
    }),
    resolveShellPath: createShellPathResolver({ settings: getSettingsFile() }),
    resolveCompactionTimeoutMs: () => compactionTimeoutMsOf(getSettingsFile().read().preferences),
    // Read at every spawn; Magic rereads its config per session load, so refresh it here too.
    resolveCompactionThresholdTokens: () => {
      const tokens = compactionThresholdTokensOf(getSettingsFile().read().preferences);
      writeMagicContextConfig(tokens);
      return tokens;
    },
    resolveCompactionStrategy: () => compactionStrategyOf(getSettingsFile().read().preferences),
    // 跟随系统代理时带上缓存里解析出的地址（会话加载时取一次快照）
    resolveNetworkProxy: savedNetworkProxy,
    resolveWebFetchAllowLoopback: () =>
      getSettingsFile().read().preferences.webFetchAllowLoopback === true,
    resolveConfirmDangerousActions: () =>
      getSettingsFile().read().preferences.confirmDangerousActions === true,
    resolvePluginProviders,
    // 插件运行时按名字找过的服务记进 plugins.json；内容变了才广播
    onPluginProviderLookup: (pluginId, name) => {
      void getPluginRegistry()
        .recordRequestedProvider(pluginId, name)
        .then((changed) => {
          if (changed) sendToAllWindows(IPC_CHANNELS.PLUGINS_CHANGED);
        })
        .catch(() => undefined);
    },
    listWorkflows: () => getWorkflowRegistry().list(),
    // 项目记忆：箭头函数延迟取用服务，用到时才创建（不在模块加载时碰 userData）
    memory: {
      specFor: (caller) => getMemoryService().specFor(caller),
      handle: (...args) => getMemoryService().handle(...args),
    },
    browser: {
      invoke: (workspaceId, method, input, signal) =>
        method === 'inspect'
          ? getBrowserService().inspect(workspaceId, input, signal)
          : Promise.resolve({ ok: false, error: `unknown browser method: ${method}` }),
    },
    config: createConfigHost({
      skills: getSkillRegistry(),
      roles: getRoleStore(),
      mcp: getMcpRegistry(),
      workflows: getWorkflowRegistry(),
      plugins: {
        list: () => getPluginRegistry().list(),
        install: installPlugin,
        setEnabled: setPluginEnabled,
      },
      broadcast: (channel) => sendToAllWindows(channel),
      skillsDir: join(userData, 'skills'),
    }),
    removeWorktree: async (session, force) => {
      // 工作区已移除：没有编排状态可对照，只删记录（同以前）
      const service = getOrchestrationRegistry().serviceFor(session.workspaceId);
      const result = await service?.removeSessionWorktree(session.id, force);
      if (result === undefined || result.ok) return { ok: true };
      if (result.reason === 'failed') {
        return {
          ok: false,
          error: translate('sessions.removeWorktreeFailed', { error: result.error }),
        };
      }
      if (result.reason === 'busy') {
        return { ok: false, error: translate('sessions.removeWorkflowBusy') };
      }
      return result.reason === 'stopped'
        ? { ok: false, error: translate('sessions.removeStopped') }
        : { ok: false, error: translate('sessions.removeBlocked', { reason: result.reason }) };
    },
    broadcast: sendToAllWindows,
  });
}

/**
 * 只在角色挂了插件时调用。先把已启用、有 key、有模型的服务按服务 id 暴露给插件（与原生 pi 的 models.json 一致），
 * 再按 plugins.json 的 providerMap 下发别名：目标服务可用时加一条 `id: 名字` 的副本（替换同 id 的条目）；
 * 目标不可用时移除同名条目——用户明确选了服务，不回退到同名服务。
 */
async function resolvePluginProviders(): Promise<PluginProviderSpec[]> {
  const providers = (await getProviderStore().list()).flatMap((provider): PluginProviderSpec[] =>
    provider.enabled && provider.apiKey && provider.models.length > 0
      ? [
          {
            id: provider.id,
            name: provider.name,
            api: provider.api,
            baseUrl: resolveBaseUrl(provider.api, provider.baseUrl),
            apiKey: provider.apiKey,
            models: provider.models.map((model) => ({
              id: model.id,
              ...modelReasoning(model),
              ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
              ...(model.maxOutput !== undefined ? { maxOutput: model.maxOutput } : {}),
            })),
          },
        ]
      : []
  );
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const providerMap = await getPluginRegistry()
    .getProviderMap()
    .catch((): Record<string, string> => ({}));
  let result = providers;
  for (const [name, serviceId] of Object.entries(providerMap)) {
    const target = byId.get(serviceId);
    result = result.filter((provider) => provider.id !== name);
    if (target) result.push({ ...target, id: name });
  }
  return result;
}

/**
 * 注册 `sessions:*` handler，并启动闲置归档的定时扫描。入参一律按 unknown 收窄，Renderer 只能传 id，不能传路径。
 */
export function registerSessionHandlers(
  host: () => AgentHostService = getAgentHost,
  archive: () => SessionArchive = getSessionArchive,
  sweeper: () => ArchiveSweeper = getArchiveSweeper,
  attachments: () => SessionAttachments = getSessionAttachments,
  memoryUserPrompt: (sessionId: string, text: string) => void = noteMemoryUserPrompt,
  store: () => Pick<SessionStore, 'update'> = getSessionStore
): void {
  ipcMain.handle(
    IPC_CHANNELS.SESSIONS_LIST,
    (_event, raw: unknown): IpcResult<{ sessions: SessionSummary[] }> => {
      const input = parseListSessionsInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidWorkspaceId') };
      try {
        const sessions = host().list(input.workspaceId);
        return {
          ok: true,
          sessions: input.includeArchived
            ? sessions
            : sessions.filter((session) => session.archivedAt === undefined),
        };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    }
  );

  ipcMain.handle(IPC_CHANNELS.SESSIONS_ARCHIVE, (_event, raw: unknown) =>
    withSessionId(raw, (sessionId) => archive().archive(sessionId))
  );

  ipcMain.handle(IPC_CHANNELS.SESSIONS_UNARCHIVE, (_event, raw: unknown) =>
    withSessionId(raw, (sessionId) => archive().unarchive(sessionId))
  );

  // 设置改了归档天数等之后，Renderer 让它立即按新设置扫一次（不用等下一个整点）
  ipcMain.handle(
    IPC_CHANNELS.SESSIONS_SWEEP,
    (_event, raw: unknown): Promise<IpcResult<ArchiveSweepResult>> =>
      raw === undefined
        ? guard(async () => ({ ok: true, ...(await sweeper().sweep()) }))
        : invalid(translate('common.invalidArgs'))
  );

  ipcMain.handle(IPC_CHANNELS.SESSIONS_CREATE, (_event, raw: unknown) => {
    const input = parseCreateSessionInput(raw);
    return input ? guard(() => host().create(input)) : invalid(translate('sessions.invalidCreate'));
  });

  ipcMain.handle(IPC_CHANNELS.SESSIONS_REMOVE, (_event, raw: unknown) => {
    const input = parseRemoveSessionInput(raw);
    return input
      ? guard(() => host().remove(input.sessionId, input.force))
      : invalid(translate('common.invalidSessionId'));
  });

  // 删除确认前：哪些会话的 worktree 有未合并或未提交的改动（或任务还在进行）
  ipcMain.handle(
    IPC_CHANNELS.SESSIONS_WORKTREE_BLOCKED,
    (_event, raw: unknown): Promise<IpcResult<{ sessionIds: string[] }>> => {
      const sessionIds = parseSessionIds(raw);
      return sessionIds
        ? guard(async () => ({ ok: true, sessionIds: await blockedSessions(host(), sessionIds) }))
        : invalid(translate('common.invalidArgs'));
    }
  );

  // 只拦用户经 IPC 发的：send_to_worker / reject_work 走 launcher，不受影响
  const retryBlocked = (sessionId: string): string | undefined => {
    // 群会话正在处理群消息时拒绝桌面发送 / 插话，防止桌面回复并进群轮次发回群里
    if (host().get(sessionId)?.bot?.chat && getBotService()?.isChatRoundActive(sessionId)) {
      return translate('bots.chatRoundActive');
    }
    const failed = getOrchestrationRegistry().retryRequired(sessionId);
    return failed && translate('sessions.workerRetryRequired', { title: failed.title });
  };

  const recordMemoryActivity = (sessionId: string, text: string) => {
    try {
      memoryUserPrompt(sessionId, text);
    } catch {
      // 记忆不可用不能改变已成功派送的结果。
    }
  };

  ipcMain.handle(IPC_CHANNELS.SESSIONS_PROMPT, (_event, raw: unknown) => {
    const input = parsePromptInput(raw);
    if (!input) return invalid(translate('sessions.invalidPrompt'));
    const blocked = retryBlocked(input.sessionId);
    return blocked
      ? invalid(blocked)
      : guard(async () => {
          const result = await host().prompt(input.sessionId, input.text, input.images);
          if (result.ok) recordMemoryActivity(input.sessionId, input.text);
          return result;
        });
  });

  // 超过内联上限的文档：存成会话的只读副本，正文只放路径说明
  ipcMain.handle(
    IPC_CHANNELS.SESSIONS_SAVE_ATTACHMENT,
    (_event, raw: unknown): Promise<IpcResult<{ copy: ChatFileCopy }>> => {
      const input = parseSaveAttachmentInput(raw);
      if (!input) return invalid(translate('common.invalidArgs'));
      if (!host().get(input.sessionId)) return invalid(translate('common.sessionNotFound'));
      return guard(async () => ({
        ok: true,
        copy: await attachments().save(input.sessionId, input.name, input.content),
      }));
    }
  );

  // 运行中插话：入参与 sessions:prompt 相同
  ipcMain.handle(IPC_CHANNELS.SESSIONS_STEER, (_event, raw: unknown) => {
    const input = parsePromptInput(raw);
    if (!input) return invalid(translate('sessions.invalidPrompt'));
    const blocked = retryBlocked(input.sessionId);
    return blocked
      ? invalid(blocked)
      : guard(async () => {
          const result = await host().steer(input.sessionId, input.text, input.images);
          if (result.ok) recordMemoryActivity(input.sessionId, input.text);
          return result;
        });
  });

  ipcMain.handle(IPC_CHANNELS.SESSIONS_RETRY_COMPACTION, (_event, raw: unknown) =>
    withSessionId(raw, (sessionId) => host().retryCompaction(sessionId))
  );

  ipcMain.handle(IPC_CHANNELS.SESSIONS_COMPACT, (_event, raw: unknown) =>
    withSessionId(raw, (sessionId) => host().compact(sessionId))
  );

  ipcMain.handle(IPC_CHANNELS.SESSIONS_TAKE_BACK_QUEUED, (_event, raw: unknown) =>
    withSessionId(raw, (sessionId) => host().takeBackQueued(sessionId))
  );

  ipcMain.handle(IPC_CHANNELS.SESSIONS_ABORT, (_event, raw: unknown) =>
    withSessionId(raw, (sessionId) => host().abort(sessionId))
  );

  ipcMain.handle(
    IPC_CHANNELS.SESSIONS_HISTORY,
    (_event, raw: unknown): Promise<IpcResult<{ messages: ChatMessage[] }>> =>
      withSessionId(raw, (sessionId) => host().history(sessionId))
  );

  ipcMain.handle(IPC_CHANNELS.SESSIONS_RESPOND_APPROVAL, (_event, raw: unknown) => {
    const input = parseRespondApprovalInput(raw);
    return input
      ? guard(() => host().respondApproval(input))
      : invalid(translate('sessions.invalidApproval'));
  });

  ipcMain.handle(
    IPC_CHANNELS.SESSIONS_SET_MODEL,
    (_event, raw: unknown): Promise<IpcResult<{ session: SessionSummary }>> => {
      const input = parseSetModelInput(raw);
      return input
        ? guard(async () => {
            const result = await host().setModel(input);
            if (result.ok && result.session?.bot?.chat !== undefined) {
              store().update(input.sessionId, { modelPinned: true });
            }
            return result;
          })
        : invalid(translate('sessions.invalidModel'));
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.SESSIONS_MODEL_OPTIONS,
    (_event, raw: unknown): Promise<IpcResult<ModelOptions>> => {
      const input = parseModelOptionsInput(raw);
      return input
        ? guard(() => host().modelOptions(input))
        : invalid(translate('common.invalidArgs'));
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.SESSIONS_SET_APPROVAL_MODE,
    (_event, raw: unknown): Promise<IpcResult<{ session: SessionSummary }>> => {
      const input = parseSetApprovalModeInput(raw);
      return input
        ? guard(() => host().setApprovalMode(input))
        : invalid(translate('sessions.invalidApprovalMode'));
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.SESSIONS_SET_PLAN_MODE,
    (_event, raw: unknown): Promise<IpcResult<{ session: SessionSummary }>> => {
      const input = parseSetPlanModeInput(raw);
      return input
        ? guard(() => host().setPlanMode(input))
        : invalid(translate('sessions.invalidPlanMode'));
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.SESSIONS_SUGGEST_REPLY,
    (_event, raw: unknown): Promise<IpcResult<{ suggestion: ReplySuggestion | null }>> => {
      const input = parseSuggestReplyInput(raw);
      return input
        ? guard(() => host().suggestReply(input))
        : invalid(translate('common.invalidArgs'));
    }
  );

  // 用户可能在外部终端里切过分支：窗口重新获得焦点时重读（按目录节流，有变化才广播 sessions:changed）
  app.on('browser-window-focus', () => {
    try {
      host().refreshBranches();
    } catch (error) {
      console.warn('[sessions] 重读会话分支失败', error);
    }
  });

  // 闲置归档与过期删除：启动后 30 秒扫第一次，之后每小时
  sweeper().start();
  app.on('before-quit', () => sweeper().stop());
}

/** workspaceId（不含归档的会话），或 `{ workspaceId, includeArchived? }` */
export function parseListSessionsInput(
  raw: unknown
): { workspaceId: string; includeArchived: boolean } | null {
  if (typeof raw === 'string') {
    const workspaceId = parseWorkspaceId(raw);
    return workspaceId ? { workspaceId, includeArchived: false } : null;
  }
  const record = strictRecord(raw, ['workspaceId', 'includeArchived']);
  const workspaceId = parseWorkspaceId(record?.workspaceId);
  const includeArchived = record?.includeArchived ?? false;
  return workspaceId && typeof includeArchived === 'boolean'
    ? { workspaceId, includeArchived }
    : null;
}

/** 会话 id（兼容旧入参），或 `{ sessionId, force? }`：force 只能是布尔值 */
export function parseRemoveSessionInput(
  raw: unknown
): { sessionId: string; force: boolean } | null {
  if (typeof raw === 'string') {
    const sessionId = parseSessionId(raw);
    return sessionId ? { sessionId, force: false } : null;
  }
  const record = strictRecord(raw, ['sessionId', 'force']);
  const sessionId = parseSessionId(record?.sessionId);
  const force = record?.force ?? false;
  return sessionId && typeof force === 'boolean' ? { sessionId, force } : null;
}

const MAX_SESSION_IDS = 1000;

/** 会话 id 数组：每个都要合法，数量有上限 */
export function parseSessionIds(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_SESSION_IDS) return null;
  const ids = raw.map((id) => parseSessionId(id));
  return ids.every((id): id is string => typeof id === 'string') ? ids : null;
}

async function blockedSessions(
  hostService: AgentHostService,
  sessionIds: string[]
): Promise<string[]> {
  const blocked: string[] = [];
  for (const sessionId of sessionIds) {
    const stored = getSessionStore().get(sessionId);
    // 会话本身在运行的不算：确认了也删不了，删除时由 Main 拒绝（口径同 agentHost.remove）
    if (stored?.worktreeId === undefined || hostService.isSessionBusy(sessionId)) continue;
    const service = getOrchestrationRegistry().serviceFor(stored.workspaceId);
    const blocker = await service?.sessionWorktreeBlocker(sessionId);
    // 同一工作流还有其他份在跑的不算：确认了也删不了
    if (blocker && blocker !== 'busy') blocked.push(sessionId);
  }
  return blocked;
}

/** `{ workspaceId, roleId, model? }`，不接受其他字段（尤其是 cwd / 路径） */
export function parseCreateSessionInput(raw: unknown): CreateSessionInput | null {
  const record = strictRecord(raw, ['workspaceId', 'roleId', 'model']);
  if (!record) return null;
  const workspaceId = parseWorkspaceId(record.workspaceId);
  const { roleId } = record;
  if (!workspaceId || !isValidRoleId(roleId)) return null;
  if (record.model === undefined) return { workspaceId, roleId };
  const model = parseModelRef(record.model);
  return model ? { workspaceId, roleId, model } : null;
}

/** `{ sessionId, model: { providerId, modelId, thinking?, fastMode? } }`：只有设置里的 id 引用，不带地址或 key */
export function parseSetModelInput(raw: unknown): SetModelInput | null {
  const record = strictRecord(raw, ['sessionId', 'model']);
  const sessionId = parseSessionId(record?.sessionId);
  const model = parseModelRef(record?.model);
  return sessionId && model ? { sessionId, model } : null;
}

/** `{ sessionId, mode }`：mode 只能是三档之一（大小写敏感） */
export function parseSetApprovalModeInput(raw: unknown): SetApprovalModeInput | null {
  const record = strictRecord(raw, ['sessionId', 'mode']);
  const sessionId = parseSessionId(record?.sessionId);
  const mode = record?.mode;
  return sessionId && isApprovalMode(mode) ? { sessionId, mode } : null;
}

/** `{ sessionId, enabled }`：enabled 只能是真正的布尔值，不带其他字段 */
export function parseSetPlanModeInput(raw: unknown): SetPlanModeInput | null {
  const record = strictRecord(raw, ['sessionId', 'enabled']);
  const sessionId = parseSessionId(record?.sessionId);
  const enabled = record?.enabled;
  return sessionId && typeof enabled === 'boolean' ? { sessionId, enabled } : null;
}

/** `{ sessionId, roundId }`：roundId 是 settled 事件的会话级 seq，只接受正整数，不带其他字段 */
export function parseSuggestReplyInput(
  raw: unknown
): { sessionId: string; roundId: number } | null {
  const record = strictRecord(raw, ['sessionId', 'roundId']);
  const sessionId = parseSessionId(record?.sessionId);
  const roundId = record?.roundId;
  return sessionId && typeof roundId === 'number' && Number.isSafeInteger(roundId) && roundId > 0
    ? { sessionId, roundId }
    : null;
}

/** 无参或 `{ workspaceId? }` */
export function parseModelOptionsInput(raw: unknown): { workspaceId?: string } | null {
  if (raw === undefined) return {};
  const record = strictRecord(raw, ['workspaceId']);
  if (!record) return null;
  if (record.workspaceId === undefined) return {};
  const workspaceId = parseWorkspaceId(record.workspaceId);
  return workspaceId ? { workspaceId } : null;
}

function parseModelRef(raw: unknown): SessionModelRef | null {
  const model = strictRecord(raw, ['providerId', 'modelId', 'thinking', 'fastMode']);
  if (!model || !isRef(model.providerId) || !isRef(model.modelId)) return null;
  const { providerId, modelId, thinking, fastMode } = model;
  if (thinking !== undefined && !isThinkingLevel(thinking)) return null;
  if (fastMode !== undefined && typeof fastMode !== 'boolean') return null;
  return {
    providerId,
    modelId,
    ...(thinking !== undefined ? { thinking } : {}),
    ...(fastMode === true ? { fastMode: true } : {}),
  };
}

/**
 * `{ sessionId, text, images? }`：文本原样保留（不 trim），长度有上限；不带图片时不能全是空白，带图片时可以为空。
 * 图片按 parseChatImages 收窄（张数、格式、大小），有一张不合法就整条拒绝
 */
export function parsePromptInput(
  raw: unknown
): { sessionId: string; text: string; images?: ChatImage[] } | null {
  const record = strictRecord(raw, ['sessionId', 'text', 'images']);
  const sessionId = parseSessionId(record?.sessionId);
  const text = record?.text;
  if (!sessionId || typeof text !== 'string' || text.length > MAX_PROMPT_CHARS) return null;
  if (record?.images === undefined) return text.trim() ? { sessionId, text } : null;
  const images = parseChatImages(record.images);
  return images ? { sessionId, text, images } : null;
}

/**
 * `{ sessionId, name, content }`：content 是非空的 Uint8Array / ArrayBuffer，不超过 32 MiB；
 * name 是显示名（长度受限、不含路径分隔符与控制字符），不带其他字段
 */
export function parseSaveAttachmentInput(
  raw: unknown
): { sessionId: string; name: string; content: Uint8Array } | null {
  const record = strictRecord(raw, ['sessionId', 'name', 'content']);
  const sessionId = parseSessionId(record?.sessionId);
  const name = record?.name;
  if (!sessionId || !isValidAttachmentName(name)) return null;
  const data = record?.content;
  const content =
    data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : null;
  if (!content || content.length === 0 || content.length > MAX_CHAT_FILE_BYTES) return null;
  return { sessionId, name, content };
}

export function parseRespondApprovalInput(raw: unknown): RespondApprovalInput | null {
  const record = strictRecord(raw, ['sessionId', 'requestId', 'decision']);
  const sessionId = parseSessionId(record?.sessionId);
  const requestId = record?.requestId;
  const decision = record?.decision;
  if (!sessionId || !isRef(requestId) || !isApprovalDecision(decision)) return null;
  return { sessionId, requestId, decision };
}

/** 只含允许的键（缺省可以）的普通对象 */
function strictRecord<K extends string>(
  raw: unknown,
  allowed: readonly K[]
): Partial<Record<K, unknown>> | null {
  const record = asRecord(raw);
  if (!record) return null;
  return Object.keys(record).every((key) => (allowed as readonly string[]).includes(key))
    ? (record as Partial<Record<K, unknown>>)
    : null;
}

function isRef(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= MAX_REF_CHARS;
}

function invalid<T extends object = object>(error: string): Promise<IpcResult<T>> {
  return Promise.resolve({ ok: false, error });
}

function withSessionId<T extends object>(
  raw: unknown,
  run: (sessionId: string) => Promise<IpcResult<T>>
): Promise<IpcResult<T>> {
  const sessionId = parseSessionId(raw);
  return sessionId
    ? guard(() => run(sessionId))
    : Promise.resolve({ ok: false, error: translate('common.invalidSessionId') });
}

/** handler 不跨边界抛异常 */
async function guard<T extends object>(run: () => Promise<IpcResult<T>>): Promise<IpcResult<T>> {
  try {
    return await run();
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}
