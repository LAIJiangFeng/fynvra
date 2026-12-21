import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { errorMessage } from '@shared/guards';
import { type ChatMessage, isOrchestrationNoticeText } from '@shared/types/chat';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';
import {
  botMemoryScopeId,
  parseBotMemoryScopeId,
  parseMemoryClearInput,
  parseMemoryCreateInput,
  parseMemoryListInput,
  parseMemoryRemoveInput,
  parseMemoryUpdateInput,
} from '@shared/types/memory';
import type { OrchestrationSnapshotView } from '@shared/types/orchestration';
import { app, ipcMain } from 'electron';
import { translate } from '../i18n';
import { getBotService } from '../services/bots/instance';
import type { BotService } from '../services/bots/service';
import { createMemoryService, type MemoryCaller, type MemoryService } from '../services/memory';
import { searchWorkHistory } from '../services/memory/history';
import { collectAppSecrets } from '../services/secrets';
import { readHistory, sessionFilePath } from '../services/sessions/history';
import type { StoredSession } from '../services/sessions/sessionStore';
import type { WorkspaceService } from '../services/workspaces';
import { sendToAllWindows } from '../windows/createAppWindow';
import { getOrchestrationRegistry } from './orchestration';
import { getAgentHost, getSessionStore } from './sessions';
import { getSettingsFile } from './settings';
import { getWorkspaceService } from './workspaces';

const MAX_SUBMISSION_SESSIONS = 64;
const MAX_SESSION_SUBMISSIONS = 20;
const RECENT_USER_MESSAGES_LIMIT = 10;

let memoryService: MemoryService | null = null;
const submissions = new Map<string, string[]>();
const fingerprint = (text: string) => createHash('sha256').update(text.trim()).digest('hex');

/** 是否为桌面 Bot 会话（带 bot 归属且非群聊、非档位） */
function isDesktopBotSession(session: Pick<StoredSession, 'bot' | 'profile'>): boolean {
  return (
    session.bot !== undefined && session.bot.chat === undefined && session.profile === undefined
  );
}

/**
 * 会话对应的记忆工作区 id：桌面 Bot 会话映射到其私有工作区（未建时 undefined），
 * 普通会话返回自身 workspaceId
 */
function memoryWorkspaceIdOf(
  session: Pick<StoredSession, 'workspaceId' | 'bot' | 'profile'>
): string | undefined {
  if (!isDesktopBotSession(session) || !session.bot) return session.workspaceId;
  const workspaces = getWorkspaceService();
  if (workspaces.get(session.workspaceId)?.botId === session.bot.id) return session.workspaceId;
  return workspaces.findByBotId?.(session.bot.id)?.id;
}

/** 仅普通用户从 Renderer 直接发送且 Main 成功投递的消息才是可信用户证据（每会话保留最近 20 条指纹）。 */
export function noteMemoryUserPrompt(sessionId: string, text: string): void {
  const session = ordinarySession(sessionId);
  if (!session) return;
  const next = [...(submissions.get(sessionId) ?? []), fingerprint(text)].slice(
    -MAX_SESSION_SUBMISSIONS
  );
  submissions.delete(sessionId);
  submissions.set(sessionId, next);
  if (submissions.size > MAX_SUBMISSION_SESSIONS) {
    const oldest = submissions.keys().next().value;
    if (oldest !== undefined) submissions.delete(oldest);
  }
  const memoryWorkspaceId = memoryWorkspaceIdOf(session);
  if (memoryWorkspaceId) getMemoryService().noteUserActivity(sessionId, memoryWorkspaceId);
}

function ordinarySession(sessionId: string) {
  const session = getSessionStore().get(sessionId);
  return session && !session.dispatchId && !session.profile && session.archivedAt === undefined
    ? session
    : undefined;
}

/** 从会话历史中提取跳过编排通知且指纹命中的最近可信用户消息（按时间顺序排列）。 */
export function verifiedUserMessages(
  messages: readonly Pick<ChatMessage, 'id' | 'role' | 'text'>[],
  submitted: string | Iterable<string>,
  limit = RECENT_USER_MESSAGES_LIMIT
) {
  const known = typeof submitted === 'string' ? new Set([submitted]) : new Set(submitted);
  if (known.size === 0 || limit <= 0) return [];
  return messages
    .filter(
      ({ role, text }) =>
        role === 'user' && !isOrchestrationNoticeText(text) && known.has(fingerprint(text))
    )
    .slice(-limit);
}

/** 跳过编排通知后，最新的一条可信用户消息（供显式「记住 / 忘掉」使用）。 */
export function verifiedLatestUser(
  messages: readonly Pick<ChatMessage, 'id' | 'role' | 'text'>[],
  submitted: string | Iterable<string>
) {
  return verifiedUserMessages(messages, submitted, 1).at(-1);
}

export function settledTaskWitness(
  snapshot: OrchestrationSnapshotView | undefined,
  caller: MemoryCaller,
  taskId: string
) {
  const task = snapshot?.tasks.find((entry) => entry.id === taskId);
  if (
    !task ||
    task.status === 'abandoned' ||
    !snapshot?.runs.some(
      (run) =>
        run.id === task.runId &&
        run.workspaceId === caller.workspaceId &&
        run.coordinatorSessionId === caller.sessionId
    )
  )
    return;
  const dispatch = snapshot.dispatches
    .filter((item) => item.taskId === taskId)
    .sort((a, b) => b.startedAt - a.startedAt)[0];
  if (dispatch?.outcome !== 'succeeded' || dispatch.settledAt === undefined || !dispatch.summary)
    return;
  return {
    id: dispatch.id,
    text: dispatch.summary,
    sourceTaskId: taskId,
    sourceSessionId: dispatch.workerSessionId,
  };
}

/** 工作区 id → 路径与 vcs；没有时 undefined。Bot 私有工作区固定按默认路径计算记忆标识，避免改目录后丢记忆或与普通工作区串库 */
function memoryWorkspace(workspaceId: string) {
  const workspaces = getWorkspaceService();
  const workspace = workspaces.get(workspaceId);
  if (!workspace) return undefined;
  const path =
    workspace.botId && workspaces.defaultBotPath
      ? (workspaces.defaultBotPath(workspace.botId) ?? workspace.repoPath)
      : workspace.repoPath;
  return { path, vcs: workspace.vcs };
}

/** Main 唯一的项目记忆服务（库在 `<userData>/memory/memory.db`）；userData 路径在启动早期才确定，所以延迟创建 */
export function getMemoryService(): MemoryService {
  memoryService ??= createMemoryService({
    dbPath: join(app.getPath('userData'), 'memory', 'memory.db'),
    preferences: () => getSettingsFile().read().preferences,
    workspace: memoryWorkspace,
    history: (caller, input, signal) => {
      const session = ordinarySession(caller.sessionId);
      if (!session || memoryWorkspaceIdOf(session) !== caller.workspaceId) {
        return Promise.resolve({
          ok: false,
          error: 'Project history is unavailable or the query was cancelled.',
        });
      }
      const store = getSessionStore();
      const botId = isDesktopBotSession(session) ? session.bot?.id : undefined;
      const scopedSessions = botId
        ? {
            get: (id: string) => {
              const entry = store.get(id);
              return entry && entry.bot?.id === botId && entry.bot.chat === undefined
                ? entry
                : undefined;
            },
            list: (id: string) =>
              store
                .list(id)
                .filter((entry) => entry.bot?.id === botId && entry.bot.chat === undefined),
          }
        : store;
      const historyCaller = botId ? { ...caller, workspaceId: session.workspaceId } : caller;
      return searchWorkHistory(
        {
          userDataDir: app.getPath('userData'),
          sessions: scopedSessions,
          workspaceExists: (id) => !!getWorkspaceService().get(id),
          readSnapshot: (id, maxBytes) => getOrchestrationRegistry().readSnapshot(id, maxBytes),
          knownSecrets: collectAppSecrets,
        },
        historyCaller,
        input,
        signal
      );
    },
    recentUserMessages: async (sessionId) => {
      const submitted = submissions.get(sessionId);
      if (!submitted?.length || !ordinarySession(sessionId)) return [];
      const agentDir = join(app.getPath('userData'), 'agent');
      const messages = await readHistory(sessionFilePath(agentDir, sessionId), sessionId);
      const current = submissions.get(sessionId);
      if (!current?.length || !ordinarySession(sessionId)) return [];
      return verifiedUserMessages(messages, current).map((message) => ({
        id: message.id,
        text: message.text,
        sourceSessionId: sessionId,
      }));
    },
    taskWitness: async (caller, taskId) => {
      const session = ordinarySession(caller.sessionId);
      if (!session || memoryWorkspaceIdOf(session) !== caller.workspaceId) return;
      const effectiveCaller = isDesktopBotSession(session)
        ? { ...caller, workspaceId: session.workspaceId }
        : caller;
      return settledTaskWitness(
        await getOrchestrationRegistry().readSnapshot(session.workspaceId),
        effectiveCaller,
        taskId
      );
    },
    sessionModel: (sessionId, workspaceId) => {
      const session = ordinarySession(sessionId);
      if (!session || memoryWorkspaceIdOf(session) !== workspaceId || !session.model) return;
      const { providerId, modelId, thinking } = session.model;
      return { providerId, modelId, ...(thinking !== undefined ? { thinking } : {}) };
    },
    completeText: (input) => getAgentHost().completeText(input),
    knownSecrets: collectAppSecrets,
    onChanged: (workspaceIds) => {
      const workspaces = getWorkspaceService();
      const expanded = new Set<string>();
      for (const id of workspaceIds) {
        expanded.add(id);
        const botId = workspaces.get(id)?.botId;
        if (botId) expanded.add(botMemoryScopeId(botId));
      }
      sendToAllWindows(IPC_CHANNELS.MEMORY_CHANGED, { workspaceIds: [...expanded] });
    },
  });
  return memoryService;
}

const invalid = (): IpcResult<never> => ({ ok: false, error: translate('common.invalidArgs') });

export interface MemoryHandlerDeps {
  workspaces?: () => Pick<WorkspaceService, 'findByBotId' | 'ensureForBot'>;
  bots?: () => Pick<BotService, 'get'> | undefined;
}

/** `memory:*`：入参一律按 unknown 收窄（拒绝多余键），返回给 Renderer 的只有 MemoryView */
export function registerMemoryHandlers(
  service: () => MemoryService = getMemoryService,
  deps: MemoryHandlerDeps = {}
): void {
  const workspaces = deps.workspaces ?? getWorkspaceService;
  const bots = deps.bots ?? getBotService;

  /** 将工作区 id 或 `bot:<botId>` 映射到真实工作区 id；Bot 尚未建私有工作区时按操作决定是否懒创建 */
  async function resolveScope(
    scopeId: string,
    mode: 'read' | 'existing' | 'create'
  ): Promise<IpcResult<{ workspaceId: string | null }>> {
    const botId = parseBotMemoryScopeId(scopeId);
    if (!botId) return { ok: true, workspaceId: scopeId };
    try {
      const bot = await bots()?.get(botId);
      if (!bot) return { ok: false, error: translate('bots.notFound') };
      const ws = workspaces();
      const found = ws.findByBotId?.(botId);
      if (found) return { ok: true, workspaceId: found.id };
      if (mode === 'read') return { ok: true, workspaceId: null };
      if (mode === 'existing') return { ok: false, error: translate('memory.notFound') };
      const created = await ws.ensureForBot(botId, bot.name);
      return { ok: true, workspaceId: created.id };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  }

  ipcMain.handle(IPC_CHANNELS.MEMORY_LIST, async (_event, raw: unknown) => {
    const input = parseMemoryListInput(raw);
    if (!input) return invalid();
    const resolved = await resolveScope(input.workspaceId, 'read');
    if (!resolved.ok) return resolved;
    if (resolved.workspaceId === null) {
      return { ok: true, memories: [], sharedWithWorkspaceIds: [] };
    }
    return service().list(resolved.workspaceId);
  });
  ipcMain.handle(IPC_CHANNELS.MEMORY_CREATE, async (_event, raw: unknown) => {
    const input = parseMemoryCreateInput(raw);
    if (!input) return invalid();
    const resolved = await resolveScope(input.workspaceId, 'create');
    if (!resolved.ok || resolved.workspaceId === null) return resolved;
    return service().create({ ...input, workspaceId: resolved.workspaceId });
  });
  ipcMain.handle(IPC_CHANNELS.MEMORY_UPDATE, async (_event, raw: unknown) => {
    const input = parseMemoryUpdateInput(raw);
    if (!input) return invalid();
    const resolved = await resolveScope(input.workspaceId, 'existing');
    if (!resolved.ok || resolved.workspaceId === null) return resolved;
    return service().update({ ...input, workspaceId: resolved.workspaceId });
  });
  ipcMain.handle(IPC_CHANNELS.MEMORY_REMOVE, async (_event, raw: unknown) => {
    const input = parseMemoryRemoveInput(raw);
    if (!input) return invalid();
    const resolved = await resolveScope(input.workspaceId, 'existing');
    if (!resolved.ok || resolved.workspaceId === null) return resolved;
    return service().remove({ ...input, workspaceId: resolved.workspaceId });
  });
  ipcMain.handle(IPC_CHANNELS.MEMORY_CLEAR, async (_event, raw: unknown) => {
    const input = parseMemoryClearInput(raw);
    if (!input) return invalid();
    const resolved = await resolveScope(input.workspaceId, 'read');
    if (!resolved.ok) return resolved;
    if (resolved.workspaceId === null) return { ok: true, removed: 0 };
    return service().clear(resolved.workspaceId);
  });
}
