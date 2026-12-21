// Bot 服务（ARCHITECTURE §7.17）：Bot 增删改、全局群聊配置（默认 Bot / 允许名单 / 候选群）、桌面会话，
// 以及群消息路由（按点名路由或交默认 Bot，全局串行队列 → 群会话 → 出站过滤 → bots.reply）。
import { randomUUID } from 'node:crypto';
import { realpath as nodeRealpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  type Bot,
  type BotAvatar,
  type BotChat,
  type BotsData,
  isBotAvatarDataUrl,
  MAX_BOT_CANDIDATES,
  parseBotAvatar,
  type Role,
  type SessionBotRef,
} from '@fynvra/core';
import type { ChatFileExtractors } from '@shared/chatFileText';
import { errorMessage } from '@shared/guards';
import type { BotInboundMessage, BotInboundResult } from '@shared/types/appPluginApi';
import type {
  BotAllowCandidateInput,
  BotChatBotInput,
  BotChatRefInput,
  BotCreateInput,
  BotKnowledgeDirInfo,
  BotsView,
  BotUpdateInput,
  BotWorkDirInfo,
  ChooseBotKnowledgeDirResult,
  ChooseBotWorkDirResult,
} from '@shared/types/bots';
import { MAX_BOT_STATUS_ERROR_CHARS } from '@shared/types/bots';
import type { ChatImage, SessionSummary } from '@shared/types/chat';
import type { IpcResult } from '@shared/types/ipc';
import type { Workspace } from '@shared/types/workspace';
import { translate } from '../../i18n';
import { type AgentHostService, groupSensitivePaths } from '../agentHost/agentHost';
import { loadAttachments } from '../channels/attachments';
import { samePath } from '../gitRepository';
import { type LocalInfoContext, REDACTED_SECRET, redactSecrets } from '../secrets';
import type { SessionAttachments } from '../sessions/attachments';
import { type BotFolderFs, botWorkDir, isExistingDirectory, validateBotFolder } from './folder';
import {
  botKnowledgeDir,
  ensureBotKnowledgeDir,
  type ResolvedBotKnowledgeDir,
  resolveBotKnowledgeDir,
  validateBotKnowledgeDir,
} from './knowledge';
import {
  PRECHECK_MAX_TOKENS,
  PRECHECK_SYSTEM_PROMPT,
  PRECHECK_TIMEOUT_MS,
  parsePrecheck,
  precheckPrompt,
} from './precheck';
import { cleanLabel, formatChatMessage, withAttachmentBlocks } from './prompt';
import { filterBotOutbound, runBotRound } from './runtime';
import type { BotStore } from './store';

/** 群消息排队等待处理的数量上限（不含正在处理的那条） */
export const MAX_BOT_QUEUE = 50;
/** 连接器报错里 URL 携带的凭据：Telegram 的 `/bot<token>`（前面没有词边界，通用格式匹配不到）与查询参数值 */
const URL_CREDENTIALS = /(\/bot)\d{6,12}:[\w-]{35}|([?&][\w-]+=)[^&\s#]+/g;

type SessionRecord = Pick<
  SessionSummary,
  'id' | 'workspaceId' | 'roleId' | 'cwd' | 'bot' | 'updatedAt' | 'archivedAt' | 'profile'
>;

export interface BotServiceDeps {
  store: BotStore;
  /** `<userData>/bots` 根目录；缺省时由 `store.filePath` 推导 */
  botsDir?: string;
  /** `<userData>/agent` 目录；缺省时由 `store.filePath` / `botsDir` 推导，用于群敏感路径校验 */
  agentDir?: string;
  /** 群敏感路径清单（测试可注入）；缺省按 `agentDir` 计算 */
  sensitivePaths?: () => readonly string[];
  /** 资料文件夹与工作文件夹文件系统操作（测试可注入假实现） */
  knowledgeFs?: BotFolderFs;
  /** 资料文件夹选择器（测试可注入假实现） */
  pickKnowledgeDir?: (defaultPath: string) => Promise<string | null>;
  /** 工作文件夹选择器（测试可注入假实现） */
  pickWorkDir?: (defaultPath: string) => Promise<string | null>;
  agentHost: Pick<AgentHostService, 'create' | 'prompt' | 'get' | 'observe' | 'completeText'>;
  /** 全部会话记录（生产为 sessionStore.all） */
  sessions(): readonly SessionRecord[];
  workspaces: {
    get(id: string): Workspace | undefined;
    list?(): readonly Workspace[];
    findByBotId?(botId: string): Workspace | undefined;
    ensureForBot?(botId: string, name: string): Promise<Workspace>;
    relocateForBot?(
      botId: string,
      repoPath: string
    ): Promise<Workspace | undefined> | Workspace | undefined;
    removeForBot?(botId: string): Promise<void> | void;
  };
  roles: { get(id: string): Promise<Role | undefined> };
  /** 已安装且带 bot 权限的插件（连接器） */
  connectors(): Promise<Array<{ id: string; name: string }>>;
  /** 已知密钥（生产为 collectAppSecrets） */
  knownSecrets(): Promise<readonly string[]>;
  localInfo(): Promise<LocalInfoContext>;
  /** 向插件推事件 */
  emit(pluginId: string, event: string, payload: unknown): void;
  /** 数据或连接状态变了（广播 bots:changed） */
  onChanged(): void;
  /** 文档超过内联上限时存会话副本；不传则超限的记为 size */
  attachments?: Pick<SessionAttachments, 'save' | 'prune'>;
  /** 附件抽取器；不传则在隔离进程里解析（测试传进程内抽取器） */
  attachmentExtractors?: ChatFileExtractors;
  /** 取消会话归档（群消息投递进已归档会话前调用） */
  unarchive?: (sessionId: string) => Promise<unknown>;
  /** 重新解码并缩放上传的头像 PNG data URL（生产用 Electron nativeImage；失败返回 null） */
  normalizeAvatarImage?: (dataUrl: string) => string | null;
  log?(message: string): void;
  newId?(): string;
  now?(): number;
}

export interface BotService {
  load(): Promise<void>;
  get(id: string): Promise<Bot | undefined>;
  view(): Promise<BotsView>;
  /** 返回 Bot 当前生效的资料文件夹（自定义目录优先，否则为默认目录） */
  resolveKnowledgeDir(id: string): Promise<ResolvedBotKnowledgeDir | undefined>;
  /** 确认 Bot 存在并准备资料文件夹：默认目录不存在时懒创建，自定义目录不自动创建 */
  prepareKnowledgeDir(id: string): Promise<IpcResult<{ path: string }>>;
  /** 选目录并校验后写入 Bot 自定义资料文件夹 */
  chooseKnowledgeDir(
    id: string,
    pickDir?: (defaultPath: string) => Promise<string | null>
  ): Promise<ChooseBotKnowledgeDirResult>;
  /** 清除自定义资料文件夹，恢复默认位置（不删磁盘目录） */
  resetKnowledgeDir(id: string): Promise<IpcResult>;
  /** 选目录并校验后更换 Bot 工作文件夹：命中可见项目则改绑，否则就地迁移唯一私有工作区路径 */
  chooseWorkDir(
    id: string,
    pickDir?: (defaultPath: string) => Promise<string | null>
  ): Promise<ChooseBotWorkDirResult>;
  /** 将 Bot 的工作文件夹恢复为默认私有目录（不存在时创建），并改绑回该私有工作区 */
  resetWorkDir(id: string): Promise<IpcResult>;
  create(input: BotCreateInput): Promise<IpcResult<{ bot: Bot }>>;
  update(input: BotUpdateInput): Promise<IpcResult<{ bot: Bot }>>;
  /** 删除 Bot（会话保留；若为默认 Bot 一并清除默认设置） */
  remove(id: string): Promise<IpcResult>;
  /** 设置或清除全局默认群聊 Bot（非 null 时须为存在且开启了群聊的 Bot） */
  setDefault(id: string | null): Promise<IpcResult>;
  /** 候选 → 已允许（并把指定 Bot 加入其中） */
  allowCandidate(input: BotAllowCandidateInput): Promise<IpcResult>;
  /** 从候选移除；再发消息会重新出现 */
  ignoreCandidate(ref: BotChatRefInput): Promise<IpcResult>;
  /** 把 Bot 加入群或从群里移除；移除最后一个 Bot 后群仍保留 */
  setChatBot(input: BotChatBotInput): Promise<IpcResult>;
  /** 移除已允许的群；再发消息会重新成为候选 */
  removeChat(ref: BotChatRefInput): Promise<IpcResult>;
  /** 最近一次桌面会话（不含群会话，角色与工作区须与 Bot 当前一致），没有就新建 */
  openSession(botId: string): Promise<IpcResult<{ session: SessionSummary }>>;
  newSession(
    botId: string,
    options?: { title?: string }
  ): Promise<IpcResult<{ session: SessionSummary }>>;
  /** 插件交来的群消息（已在 API 入口收窄）；接受后异步处理 */
  inbound(pluginId: string, message: BotInboundMessage, dataDir: string): Promise<BotInboundResult>;
  /** error 先用已知密钥与常见密钥格式脱敏再存 */
  setStatus(pluginId: string, status: { connected: boolean; error?: string }): Promise<void>;
  /** 插件进程启动（确保加载数据） */
  pluginStarted(pluginId: string, permissions: readonly string[]): Promise<void>;
  /** 插件进程退出：清掉它的连接状态 */
  pluginStopped(pluginId: string): void;
  /** 插件被删除：清掉它的群、候选、连接状态与排队的消息；Bot 本身保留 */
  removePlugin(pluginId: string): Promise<void>;
}

interface Job {
  pluginId: string;
  message: BotInboundMessage;
  dataDir: string;
  /** 路由到的目标 Bot；explicit 为 true 表示群消息显式点名 */
  targetBot: { id: string; name: string; text: string; explicit: boolean };
}

const sameChat = (a: BotChatRefInput, b: BotChatRefInput) =>
  a.pluginId === b.pluginId && a.chatId === b.chatId;

const fail = (error: string) => ({ ok: false as const, error });

/** 群里点名用的名称键：去首尾空白后转小写 */
const groupNameKey = (name: string) => name.trim().toLowerCase();

/** 名字后面紧跟的合法分隔符：空白或英文 / 中文冒号、逗号 */
const MENTION_DELIMITER_RE = /^[\s:：,，]/;

/** 为 Bot 的群回复加上【Bot 名】前缀 */
const withBotPrefix = (botName: string, text: string) => `【${botName}】${text}`;

/** 并发写入时发现重名，用于中止 mutate 写盘并返回可读提示 */
class GroupNameConflictError extends Error {
  constructor(readonly conflictName: string) {
    super(conflictName);
  }
}
/** 并发写入时发现 Bot 已被删除 */
class BotNotFoundError extends Error {}
/** 并发写入时发现群或候选已不存在 */
class ChatNotFoundError extends Error {}
/** 并发写入时目标 Bot 未开启群聊 */
class DefaultRequiresGroupsError extends Error {}

/** 查找与候选 Bot 重名的其他开启了 groups 的 Bot；未开启 groups 时不参与检查 */
function findGroupNameConflict(
  data: Readonly<BotsData>,
  candidate: { id?: string; name: string; groups: boolean }
): Bot | undefined {
  if (!candidate.groups) return undefined;
  const key = groupNameKey(candidate.name);
  return data.bots.find(
    (other) =>
      other.id !== candidate.id && other.groups === true && groupNameKey(other.name) === key
  );
}

/** 从 source 开头按不区分大小写匹配 botName，要求后面紧跟结尾、空白或分隔符 */
function matchBotPrefix(source: string, botName: string): string | null {
  if (source.length < botName.length) return null;
  if (source.slice(0, botName.length).toLowerCase() !== botName.toLowerCase()) return null;
  const rest = source.slice(botName.length);
  if (rest === '') return '';
  if (!MENTION_DELIMITER_RE.test(rest)) return null;
  if (/^[:：,，]/.test(rest)) return rest.slice(1).trimStart();
  return rest.trimStart();
}

/** 按名字长度从长到短匹配开启了 groups 的 Bot，返回匹配到的 Bot 与去掉名字和分隔符后的消息 */
function matchGroupBot(bots: readonly Bot[], rawText: string): { bot: Bot; text: string } | null {
  const trimmedStart = rawText.trimStart();
  if (!trimmedStart) return null;
  const candidates = bots
    .filter((bot) => bot.groups === true)
    .sort((a, b) => b.name.length - a.name.length);
  const afterMark =
    trimmedStart.startsWith('@') || trimmedStart.startsWith('/')
      ? trimmedStart.slice(1)
      : undefined;
  for (const bot of candidates) {
    const direct = matchBotPrefix(trimmedStart, bot.name);
    if (direct !== null) return { bot, text: direct.trim() };
    if (afterMark !== undefined) {
      const prefixed = matchBotPrefix(afterMark, bot.name);
      if (prefixed !== null) return { bot, text: prefixed.trim() };
    }
  }
  return null;
}

export function createBotService(deps: BotServiceDeps): BotService {
  const { store, agentHost } = deps;
  const botsDir =
    deps.botsDir ?? (store.filePath ? join(dirname(store.filePath), 'bots') : undefined);
  const agentDir =
    deps.agentDir ??
    (store.filePath
      ? join(dirname(store.filePath), 'agent')
      : botsDir
        ? join(dirname(botsDir), 'agent')
        : undefined);
  const sensitivePathsList = (): readonly string[] | undefined =>
    deps.sensitivePaths
      ? deps.sensitivePaths()
      : agentDir
        ? groupSensitivePaths(agentDir)
        : undefined;
  const knowledgeFs = deps.knowledgeFs;
  const log = deps.log ?? ((message: string) => console.warn(`[bots] ${message}`));
  const newId = deps.newId ?? (() => `bot-${randomUUID()}`);
  const now = deps.now ?? Date.now;
  const statuses = new Map<string, { connected: boolean; error?: string }>();
  /** 每个插件最后一次 setStatus 的序号：脱敏是异步的，只认最新的一次 */
  const statusSeq = new Map<string, number>();
  const queue: Job[] = [];
  let pumping = false;
  /** 候选群只在内存里更新的 lastSeenAt，随下一次写盘一起保存 */
  const seen = new Map<string, number>();
  const chatKey = (ref: BotChatRefInput) => `${ref.pluginId}\u0000${ref.chatId}`;
  const withSeen = <T extends BotChatRefInput & { lastSeenAt: number }>(item: T): T => {
    const at = seen.get(chatKey(item));
    return at === undefined ? item : { ...item, lastSeenAt: at };
  };

  const withoutDefault = (data: BotsData): BotsData => {
    if (data.defaultBotId === undefined) return data;
    const { defaultBotId: _removed, ...rest } = data;
    return rest;
  };

  const loadStore = async (): Promise<void> => {
    await store.load();
    for (const message of store.drainLogs?.() ?? []) log(message);
  };

  /** 串行改写并广播；写盘失败返回可读错误 */
  async function save(change: (data: BotsData) => BotsData): Promise<IpcResult> {
    try {
      await store.mutate((data) => {
        const next = change(data);
        return { ...next, candidates: next.candidates.map(withSeen) };
      });
      for (const message of store.drainLogs?.() ?? []) log(message);
    } catch (error) {
      if (error instanceof GroupNameConflictError) {
        return fail(translate('bots.groupNameConflict', { name: error.conflictName }));
      }
      if (error instanceof BotNotFoundError) {
        return fail(translate('bots.notFound'));
      }
      if (error instanceof ChatNotFoundError) {
        return fail(translate('bots.chatNotFound'));
      }
      if (error instanceof DefaultRequiresGroupsError) {
        return fail(translate('bots.defaultRequiresGroups'));
      }
      return fail(translate('bots.saveFailed', { error: errorMessage(error) }));
    }
    seen.clear();
    deps.onChanged();
    return { ok: true };
  }

  async function checkRefs(roleId?: string, workspaceId?: string | null): Promise<string | null> {
    if (roleId !== undefined && !(await deps.roles.get(roleId))) {
      return translate('agent.roleNotFound', { id: roleId });
    }
    if (workspaceId && !deps.workspaces.get(workspaceId)) {
      return translate('common.workspaceNotFound');
    }
    return null;
  }

  /** 收窄并重编码头像：预设直接保留，上传图必须经注入的图像处理函数重编码 */
  function resolveAvatarInput(raw: BotAvatar): BotAvatar | null {
    const parsed = parseBotAvatar(raw);
    if (!parsed) return null;
    if (parsed.kind === 'preset') return parsed;
    if (!deps.normalizeAvatarImage) return null;
    let reencoded: string | null = null;
    try {
      reencoded = deps.normalizeAvatarImage(parsed.dataUrl);
    } catch {
      return null;
    }
    if (!isBotAvatarDataUrl(reencoded)) return null;
    return { kind: 'image', dataUrl: reencoded, color: parsed.color };
  }

  /** 判断是否为Bot 默认私有目录（`<userData>/bots/<botId>`） */
  const isDefaultWorkDir = (botId: string, repoPath: string): boolean =>
    Boolean(botsDir && samePath(resolve(repoPath), resolve(botWorkDir(botsDir, botId))));

  /** 判断是否为改过位置的自定义私有工作区 */
  const isCustomPrivateWorkspace = (botId: string, workspace: Workspace): boolean =>
    Boolean(
      workspace.hidden && workspace.botId === botId && !isDefaultWorkDir(botId, workspace.repoPath)
    );

  /** 解析 Bot 当前生效的工作文件夹展示信息；绑定的可见项目已删除时返回 undefined */
  function resolveBotWorkDir(
    bot: Pick<Bot, 'id' | 'workspaceId'>
  ): { path: string; custom: boolean } | undefined {
    if (!botsDir) return undefined;
    if (bot.workspaceId) {
      const workspace = deps.workspaces.get(bot.workspaceId);
      if (!workspace) return undefined;
      const isDefault =
        workspace.hidden === true &&
        workspace.botId === bot.id &&
        isDefaultWorkDir(bot.id, workspace.repoPath);
      return { path: workspace.repoPath, custom: !isDefault };
    }
    const privateWorkspace = deps.workspaces.findByBotId?.(bot.id);
    if (privateWorkspace) {
      return {
        path: privateWorkspace.repoPath,
        custom: !isDefaultWorkDir(bot.id, privateWorkspace.repoPath),
      };
    }
    return { path: botWorkDir(botsDir, bot.id), custom: false };
  }

  /** 取选择工作文件夹对话框的默认路径 */
  function defaultWorkDirDialogPath(bot: Pick<Bot, 'id' | 'workspaceId'>): string {
    if (bot.workspaceId) {
      const workspace = deps.workspaces.get(bot.workspaceId);
      if (workspace) return workspace.repoPath;
    }
    const privateWorkspace = deps.workspaces.findByBotId?.(bot.id);
    if (privateWorkspace) return privateWorkspace.repoPath;
    return botsDir ? botWorkDir(botsDir, bot.id) : '';
  }

  /** 判断候选真实路径是否命中已登记的可见项目 */
  async function findVisibleWorkspaceByPath(
    targetRealPath: string
  ): Promise<Workspace | undefined> {
    const realpathFn = knowledgeFs?.realpath ?? nodeRealpath;
    for (const workspace of deps.workspaces.list?.() ?? []) {
      if (workspace.hidden) continue;
      if (samePath(resolve(workspace.repoPath), targetRealPath)) return workspace;
      try {
        const wsReal = await realpathFn(workspace.repoPath);
        if (samePath(resolve(wsReal), targetRealPath)) return workspace;
      } catch {
        // 已登记工作区目录不可访问时忽略 realpath 对比
      }
    }
    return undefined;
  }

  /** Bot 实际用的角色与工作区：角色被删或工作区不可用（含自定义私有路径在磁盘不存在）时返回对应错误 */
  async function targetOf(
    bot: Bot
  ): Promise<IpcResult<{ roleId: string; workspaceId: string; cwd: string }>> {
    const role = await deps.roles.get(bot.roleId);
    if (!role) return fail(translate('bots.roleMissing'));
    const workspace = bot.workspaceId ? deps.workspaces.get(bot.workspaceId) : undefined;
    if (!workspace) return fail(translate('bots.noWorkspace'));
    if (
      isCustomPrivateWorkspace(bot.id, workspace) &&
      !(await isExistingDirectory(workspace.repoPath, knowledgeFs))
    ) {
      return fail(translate('bots.noWorkspace'));
    }
    return { ok: true, roleId: role.id, workspaceId: workspace.id, cwd: workspace.repoPath };
  }

  /** 为没有 workspaceId 的独立 Bot 懒创建私有工作区并写回 bots.json，避免旧数据报错 */
  async function ensureStandaloneWorkspace(bot: Bot): Promise<IpcResult<{ bot: Bot }>> {
    if (!(await deps.roles.get(bot.roleId))) return fail(translate('bots.roleMissing'));
    if (!deps.workspaces.ensureForBot) return fail(translate('bots.noWorkspace'));
    let privateWorkspace: Workspace;
    try {
      privateWorkspace = await deps.workspaces.ensureForBot(bot.id, bot.name);
    } catch (reason) {
      return fail(translate('bots.saveFailed', { error: errorMessage(reason) }));
    }
    const saved = await save((data) => ({
      ...data,
      bots: data.bots.map((item) =>
        item.id === bot.id && !item.workspaceId
          ? { ...item, workspaceId: privateWorkspace.id }
          : item
      ),
    }));
    if (!saved.ok) return saved;
    const updated = store.data().bots.find((item) => item.id === bot.id);
    return updated ? { ok: true, bot: updated } : fail(translate('bots.notFound'));
  }

  /**
   * 角色、工作区与工作目录都与当前一致的最近会话；chat 缺省时只找未归档的桌面会话。
   * 群会话只认带 group 档位的（早先没有护栏的群会话不再复用）
   */
  function latestSession(
    botId: string,
    target: { roleId: string; workspaceId: string; cwd: string },
    chat?: BotChatRefInput
  ): string | undefined {
    const matches = deps.sessions().filter((session) => {
      const bot = session.bot;
      if (bot?.id !== botId) return false;
      if (session.roleId !== target.roleId || session.workspaceId !== target.workspaceId) {
        return false;
      }
      if (session.cwd !== undefined && !samePath(resolve(session.cwd), resolve(target.cwd))) {
        return false;
      }
      return chat
        ? bot.chat !== undefined && sameChat(bot.chat, chat) && session.profile === 'group'
        : bot.chat === undefined && session.archivedAt === undefined;
    });
    return matches.sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id;
  }

  async function createSession(
    bot: Bot,
    target: { roleId: string; workspaceId: string },
    chat?: BotChat,
    title?: string
  ): Promise<IpcResult<{ session: SessionSummary }>> {
    const ref: SessionBotRef = chat
      ? { id: bot.id, chat: { pluginId: chat.pluginId, chatId: chat.chatId } }
      : { id: bot.id };
    // cwd 是工作区主检出目录，不建 worktree；群会话标题固定为群名（去掉控制字符）；
    // 带 chat 的会话由 agentHost.create 写入 group 档位
    const resolvedTitle = chat ? cleanLabel(chat.title) || chat.chatId : title;
    return agentHost.create({
      workspaceId: target.workspaceId,
      roleId: target.roleId,
      bot: ref,
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
    });
  }

  async function desktopSession(botId: string, reuse: boolean, title?: string) {
    await loadStore();
    let bot = store.data().bots.find((item) => item.id === botId);
    if (!bot) return fail(translate('bots.notFound'));
    if (!bot.workspaceId) {
      const ensured = await ensureStandaloneWorkspace(bot);
      if (!ensured.ok) return ensured;
      bot = ensured.bot;
    }
    const target = await targetOf(bot);
    if (!target.ok) return target;
    const existing = reuse ? latestSession(bot.id, target) : undefined;
    const session = existing ? agentHost.get(existing) : undefined;
    return session ? { ok: true as const, session } : createSession(bot, target, undefined, title);
  }

  /** 含密钥返回 null；读不到本机信息时抛错（fail-closed：不发原文，回通用提示） */
  function filterOutbound(text: string): Promise<string | null> {
    return filterBotOutbound(
      { localInfo: deps.localInfo, knownSecrets: deps.knownSecrets, log },
      text
    );
  }

  /** 等会话空闲后投递，再等这一轮结束，返回这一轮最后一段助手文字；失败抛错 */
  function runRound(sessionId: string, text: string, images: ChatImage[]) {
    return runBotRound(agentHost, sessionId, text, images);
  }

  /**
   * 处理一条群消息，返回要回群的文字；群在排队期间被停用或移除时返回 undefined（不回复）。
   * 流程：核对群与目标 Bot → 找或建该群的会话 → 拼消息 → 违规预检 → 投递并等这一轮结束 → 出站过滤。
   */
  async function processJob({
    pluginId,
    message,
    dataDir,
    targetBot,
  }: Job): Promise<string | undefined> {
    const data = store.data();
    const chat = data.chats.find((item) => sameChat(item, { pluginId, chatId: message.chatId }));
    if (!chat) {
      log(`群 ${message.chatId} 在排队期间被移除，跳过这条消息`);
      return undefined;
    }

    const items = message.attachments ?? [];
    const found = data.bots.find((item) => item.id === targetBot.id);
    if (!found) {
      log(`目标 Bot ${targetBot.id} 在排队期间已被删除，跳过这条消息`);
      return withBotPrefix(targetBot.name, translate('bots.replyBotRemoved'));
    }
    if (!found.groups) {
      log(`目标 Bot ${found.id} 已关闭在群聊里使用，跳过这条消息`);
      return withBotPrefix(found.name, translate('bots.replyBotGroupsDisabled'));
    }
    if (!chat.botIds.includes(found.id)) {
      log(`目标 Bot ${found.id} 在排队期间已从群 ${message.chatId} 移除，跳过这条消息`);
      return undefined;
    }

    let bot = found;
    const replyPrefix = bot.name;
    if (!bot.workspaceId) {
      const ensured = await ensureStandaloneWorkspace(bot);
      if (!ensured.ok) {
        log(`Bot ${bot.id} 准备私有工作区失败：${ensured.error}`);
        const reason =
          ensured.error === translate('bots.roleMissing')
            ? translate('bots.replyBotRoleMissing')
            : translate('bots.replyBotNoWorkspace');
        return withBotPrefix(replyPrefix, reason);
      }
      bot = ensured.bot;
    }
    const resolvedTarget = await targetOf(bot);
    if (!resolvedTarget.ok) {
      log(`Bot ${bot.id} 缺少可用角色或工作区：${resolvedTarget.error}`);
      const reason =
        resolvedTarget.error === translate('bots.roleMissing')
          ? translate('bots.replyBotRoleMissing')
          : translate('bots.replyBotNoWorkspace');
      return withBotPrefix(replyPrefix, reason);
    }
    if (targetBot.explicit && !targetBot.text.trim() && items.length === 0) {
      return withBotPrefix(replyPrefix, translate('bots.replyNeedTask'));
    }
    const target = resolvedTarget;
    const bodyText = targetBot.text;

    // 1. 找该（Bot，群）的会话，没有（或角色 / 工作区变了）就新建
    let sessionId = latestSession(bot.id, target, chat);
    if (!sessionId) {
      const created = await createSession(bot, target, chat);
      if (!created.ok) throw new Error(created.error);
      sessionId = created.session.id;
    }

    // 2. 拼消息：内容包进 untrusted 标签，附件同渠道规则（图片原样、文档抽文字）
    const copies = deps.attachments;
    const currentSession = sessionId;
    const { files, images } =
      items.length > 0
        ? await loadAttachments(
            dataDir,
            items,
            deps.attachmentExtractors,
            undefined,
            copies ? (name, content) => copies.save(currentSession, name, content) : undefined
          )
        : { files: [], images: [] };
    if (items.length > 0 && copies) await copies.prune(currentSession);
    if (!bodyText.trim() && files.length === 0 && images.length === 0) {
      // 附件全被拒、正文又为空：不给模型发空消息，回一句通用提示
      log(`群 ${message.chatId} 的消息没有可读内容（附件全被拒）`);
      return withBotPrefix(replyPrefix, translate('bots.replyNoContent'));
    }
    // 超长时截断：投递给会话的就是预检看到的那一份，进会话的内容都经过预检
    const text = precheckPrompt(
      withAttachmentBlocks(
        formatChatMessage(message.chatTitle || chat.title, message.sender.label, bodyText),
        files
      )
    );

    // 3. 违规预检：违规或预检失败都不进会话、不执行；日志只记判定与群 id
    const verdict = await precheck(currentSession, text);
    if (verdict !== 'ok') {
      log(`群 ${message.chatId} 的消息预检结果：${verdict}`);
      return withBotPrefix(
        replyPrefix,
        translate(verdict === 'violation' ? 'bots.replyViolation' : 'bots.replyUnavailable')
      );
    }

    // 4. 投递并等这一轮结束；会话已归档就先取消归档，让侧栏能看到、不被按归档时间自动删除
    if (
      deps.sessions().find((session) => session.id === currentSession)?.archivedAt !== undefined
    ) {
      try {
        const result = await deps.unarchive?.(currentSession);
        if ((result as { ok?: boolean } | undefined)?.ok === false) {
          log(`群 ${message.chatId} 的会话取消归档失败`);
        }
      } catch (error) {
        log(`群 ${message.chatId} 的会话取消归档失败：${String(error)}`);
      }
    }
    const reply = await runRound(currentSession, text, images);

    // 5. 出站过滤：含密钥不发原文，本机路径替换掉
    return withBotPrefix(
      replyPrefix,
      (await filterOutbound(reply)) ?? translate('bots.replyBlocked')
    );
  }

  /**
   * 用群会话的模型单独判一次（不带工具）。图片不送预检，由执行兜底兜底。
   * 模型不支持、超时、报错或输出解析不了都返回 'failed'
   */
  async function precheck(sessionId: string, text: string): Promise<'ok' | 'violation' | 'failed'> {
    try {
      const result = await agentHost.completeText({
        sessionId,
        systemPrompt: PRECHECK_SYSTEM_PROMPT,
        prompt: text,
        maxTokens: PRECHECK_MAX_TOKENS,
        timeoutMs: PRECHECK_TIMEOUT_MS,
      });
      if (!result.ok) {
        log(`预检调用失败：${result.error}`);
        return 'failed';
      }
      return parsePrecheck(result.text) ?? 'failed';
    } catch (error) {
      log(`预检调用失败：${errorMessage(error)}`);
      return 'failed';
    }
  }

  async function pump(): Promise<void> {
    if (pumping) return;
    pumping = true;
    try {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const { pluginId, message, targetBot } = job;
        const replyPrefix =
          store.data().bots.find((item) => item.id === targetBot.id)?.name ?? targetBot.name;
        let text: string | undefined;
        try {
          text = await processJob(job);
        } catch (error) {
          // 回群的只是通用提示，错误细节只进本机日志
          log(`群 ${message.chatId} 的消息处理失败：${errorMessage(error)}`);
          text = withBotPrefix(replyPrefix, translate('bots.replyFailed'));
        }
        if (text !== undefined) {
          deps.emit(pluginId, 'bots.reply', {
            chatId: message.chatId,
            replyToMessageId: message.messageId,
            text,
          });
        }
      }
    } finally {
      pumping = false;
    }
  }

  return {
    load: loadStore,
    async get(id) {
      await loadStore();
      return store.data().bots.find((bot) => bot.id === id);
    },
    async resolveKnowledgeDir(id) {
      if (!botsDir) return undefined;
      await loadStore();
      const bot = store.data().bots.find((item) => item.id === id);
      if (bot) return resolveBotKnowledgeDir(botsDir, bot);
      try {
        return { path: botKnowledgeDir(botsDir, id), custom: false };
      } catch {
        return undefined;
      }
    },
    async prepareKnowledgeDir(id) {
      await loadStore();
      const bot = store.data().bots.find((item) => item.id === id);
      if (!bot) return fail(translate('bots.notFound'));
      if (!botsDir)
        return fail(translate('bots.knowledgeOpenFailed', { error: 'bots directory unavailable' }));
      const resolved = resolveBotKnowledgeDir(botsDir, bot);
      if (resolved.custom) {
        const exists = await isExistingDirectory(resolved.path, knowledgeFs);
        if (!exists) return fail(translate('bots.knowledgeMissing'));
        return { ok: true, path: resolved.path };
      }
      try {
        const existedBefore = await isExistingDirectory(resolved.path, knowledgeFs);
        const path = await ensureBotKnowledgeDir(botsDir, bot.id);
        if (!existedBefore) deps.onChanged();
        return { ok: true, path };
      } catch (reason) {
        return fail(translate('bots.knowledgeOpenFailed', { error: errorMessage(reason) }));
      }
    },
    async chooseKnowledgeDir(id, pickDir = deps.pickKnowledgeDir) {
      await loadStore();
      const bot = store.data().bots.find((item) => item.id === id);
      if (!bot) return fail(translate('bots.notFound'));
      if (!botsDir)
        return fail(translate('bots.knowledgeOpenFailed', { error: 'bots directory unavailable' }));
      if (!pickDir) return fail(translate('bots.invalid'));
      const current = resolveBotKnowledgeDir(botsDir, bot);
      const selected = await pickDir(current.path);
      if (selected === null || selected === undefined) {
        return { ok: true, canceled: true };
      }
      const sensitive = sensitivePathsList();
      if (!sensitive) {
        return fail(
          translate('bots.knowledgeOpenFailed', { error: 'agent directory unavailable' })
        );
      }
      const validated = await validateBotKnowledgeDir(selected, {
        sensitivePaths: sensitive,
        fs: knowledgeFs,
      });
      if (!validated.ok) return fail(validated.error);
      const saved = await save((data) => {
        if (!data.bots.some((item) => item.id === id)) {
          throw new BotNotFoundError();
        }
        return {
          ...data,
          bots: data.bots.map((item) =>
            item.id === id ? { ...item, knowledgeDir: validated.path } : item
          ),
        };
      });
      return saved.ok ? { ok: true, path: validated.path } : saved;
    },
    async resetKnowledgeDir(id) {
      await loadStore();
      const bot = store.data().bots.find((item) => item.id === id);
      if (!bot) return fail(translate('bots.notFound'));
      if (bot.knowledgeDir === undefined) return { ok: true };
      return save((data) => {
        if (!data.bots.some((item) => item.id === id)) {
          throw new BotNotFoundError();
        }
        return {
          ...data,
          bots: data.bots.map((item) => {
            if (item.id !== id) return item;
            const { knowledgeDir: _removed, ...rest } = item;
            return rest;
          }),
        };
      });
    },
    async chooseWorkDir(id, pickDir = deps.pickWorkDir) {
      await loadStore();
      const initialBot = store.data().bots.find((item) => item.id === id);
      if (!initialBot) return fail(translate('bots.notFound'));
      if (!botsDir) {
        return fail(translate('bots.workDirChangeFailed', { error: 'bots directory unavailable' }));
      }
      if (!pickDir) return fail(translate('bots.invalid'));
      const selected = await pickDir(defaultWorkDirDialogPath(initialBot));
      if (selected === null || selected === undefined) {
        return { ok: true, canceled: true };
      }
      const sensitive = sensitivePathsList();
      if (!sensitive) {
        return fail(
          translate('bots.workDirChangeFailed', { error: 'agent directory unavailable' })
        );
      }
      const validated = await validateBotFolder(selected, {
        sensitivePaths: sensitive,
        fs: knowledgeFs,
      });
      if (!validated.ok) return fail(validated.error);

      const bot = store.data().bots.find((item) => item.id === id);
      if (!bot) return fail(translate('bots.notFound'));

      // 选中目录恰好是已登记的可见项目：直接把 Bot 改绑到该项目
      const visibleProject = await findVisibleWorkspaceByPath(validated.path);
      if (visibleProject) {
        if (bot.workspaceId !== visibleProject.id) {
          const saved = await save((data) => {
            if (!data.bots.some((item) => item.id === id)) {
              throw new BotNotFoundError();
            }
            return {
              ...data,
              bots: data.bots.map((item) =>
                item.id === id ? { ...item, workspaceId: visibleProject.id } : item
              ),
            };
          });
          if (!saved.ok) return saved;
        }
        return { ok: true, path: visibleProject.repoPath };
      }

      // 否则改写该 Bot 唯一私有 hidden 工作区的路径（没有就先 ensureForBot 再改），不新建第二个
      if (!deps.workspaces.ensureForBot || !deps.workspaces.relocateForBot) {
        return fail(translate('bots.invalid'));
      }
      try {
        if (!deps.workspaces.findByBotId?.(bot.id)) {
          await deps.workspaces.ensureForBot(bot.id, bot.name);
        }
      } catch (reason) {
        return fail(translate('bots.saveFailed', { error: errorMessage(reason) }));
      }
      let relocated: Workspace | undefined;
      try {
        relocated = await deps.workspaces.relocateForBot(bot.id, validated.path);
      } catch (reason) {
        return fail(translate('bots.saveFailed', { error: errorMessage(reason) }));
      }
      if (!relocated) return fail(translate('bots.noWorkspace'));

      if (bot.workspaceId !== relocated.id) {
        const saved = await save((data) => {
          if (!data.bots.some((item) => item.id === id)) {
            throw new BotNotFoundError();
          }
          return {
            ...data,
            bots: data.bots.map((item) =>
              item.id === id ? { ...item, workspaceId: relocated.id } : item
            ),
          };
        });
        if (!saved.ok) return saved;
      } else {
        deps.onChanged();
      }
      return { ok: true, path: relocated.repoPath };
    },
    async resetWorkDir(id) {
      await loadStore();
      const bot = store.data().bots.find((item) => item.id === id);
      if (!bot) return fail(translate('bots.notFound'));
      if (!botsDir) {
        return fail(translate('bots.workDirChangeFailed', { error: 'bots directory unavailable' }));
      }
      if (!deps.workspaces.ensureForBot || !deps.workspaces.relocateForBot) {
        return fail(translate('bots.invalid'));
      }
      const defaultPath = botWorkDir(botsDir, bot.id);
      const existingPrivate = deps.workspaces.findByBotId?.(bot.id);
      const wasDefaultPath =
        existingPrivate !== undefined && isDefaultWorkDir(bot.id, existingPrivate.repoPath);
      const existedBefore = await isExistingDirectory(defaultPath, knowledgeFs);
      let privateWorkspace: Workspace;
      try {
        await deps.workspaces.ensureForBot(bot.id, bot.name);
        await deps.workspaces.relocateForBot(bot.id, defaultPath);
        privateWorkspace = await deps.workspaces.ensureForBot(bot.id, bot.name);
      } catch (reason) {
        return fail(translate('bots.saveFailed', { error: errorMessage(reason) }));
      }
      if (bot.workspaceId !== privateWorkspace.id) {
        return save((data) => {
          if (!data.bots.some((item) => item.id === id)) {
            throw new BotNotFoundError();
          }
          return {
            ...data,
            bots: data.bots.map((item) =>
              item.id === id ? { ...item, workspaceId: privateWorkspace.id } : item
            ),
          };
        });
      }
      if (!wasDefaultPath || !existedBefore) deps.onChanged();
      return { ok: true };
    },
    async view() {
      await loadStore();
      const data = store.data();
      let connectors: Array<{ id: string; name: string }> = [];
      try {
        connectors = await deps.connectors();
      } catch (error) {
        log(`读取连接器列表失败：${errorMessage(error)}`);
      }
      const bots = data.bots.map((bot) => ({ ...bot }));
      const defaultBotId =
        data.defaultBotId && bots.some((bot) => bot.id === data.defaultBotId && bot.groups === true)
          ? data.defaultBotId
          : undefined;
      let knowledgeDirs: Record<string, BotKnowledgeDirInfo> | undefined;
      let workDirs: Record<string, BotWorkDirInfo> | undefined;
      if (botsDir) {
        const [knowledgeEntries, workEntries] = await Promise.all([
          Promise.all(
            bots.map(async (bot) => {
              const resolved = resolveBotKnowledgeDir(botsDir, bot);
              const exists = await isExistingDirectory(resolved.path, knowledgeFs);
              return [bot.id, { ...resolved, exists }] as const;
            })
          ),
          Promise.all(
            bots.map(async (bot) => {
              const resolved = resolveBotWorkDir(bot);
              if (!resolved) return null;
              const exists = await isExistingDirectory(resolved.path, knowledgeFs);
              return [bot.id, { ...resolved, exists }] as const;
            })
          ),
        ]);
        knowledgeDirs = Object.fromEntries(knowledgeEntries);
        workDirs = Object.fromEntries(workEntries.filter((entry) => entry !== null));
      }
      return {
        bots,
        ...(defaultBotId !== undefined ? { defaultBotId } : {}),
        chats: data.chats.map((chat) => ({ ...chat })),
        candidates: data.candidates.map((candidate) => withSeen({ ...candidate })),
        connectors: connectors.map(({ id, name }) => {
          const status = statuses.get(id);
          return {
            pluginId: id,
            name,
            connected: status?.connected ?? false,
            ...(status?.error ? { error: status.error } : {}),
          };
        }),
        ...(workDirs ? { workDirs } : {}),
        ...(knowledgeDirs ? { knowledgeDirs } : {}),
      };
    },
    async create(input) {
      await loadStore();
      const groups = input.groups === true;
      const conflict = findGroupNameConflict(store.data(), {
        name: input.name,
        groups,
      });
      if (conflict) {
        return fail(translate('bots.groupNameConflict', { name: conflict.name }));
      }
      const error = await checkRefs(input.roleId, input.workspaceId);
      if (error) return fail(error);
      let avatar: BotAvatar | undefined;
      if (input.avatar !== undefined) {
        const resolved = resolveAvatarInput(input.avatar);
        if (!resolved) return fail(translate('bots.invalidAvatar'));
        avatar = resolved;
      }
      const id = newId();
      let workspaceId = input.workspaceId ?? undefined;
      if (input.workspaceId === null) {
        if (!deps.workspaces.ensureForBot) return fail(translate('bots.invalid'));
        try {
          workspaceId = (await deps.workspaces.ensureForBot(id, input.name)).id;
        } catch (reason) {
          return fail(translate('bots.saveFailed', { error: errorMessage(reason) }));
        }
      }
      const bot: Bot = {
        id,
        name: input.name,
        roleId: input.roleId,
        ...(workspaceId ? { workspaceId } : {}),
        ...(avatar ? { avatar } : {}),
        ...(groups ? { groups: true as const } : {}),
      };
      const saved = await save((data) => {
        const latestConflict = findGroupNameConflict(data, {
          name: bot.name,
          groups,
        });
        if (latestConflict) {
          throw new GroupNameConflictError(latestConflict.name);
        }
        return { ...data, bots: [...data.bots, bot] };
      });
      if (!saved.ok && input.workspaceId === null) {
        await Promise.resolve(deps.workspaces.removeForBot?.(id)).catch(() => undefined);
      }
      return saved.ok ? { ok: true, bot } : saved;
    },
    async update(input) {
      await loadStore();
      const current = store.data().bots.find((bot) => bot.id === input.id);
      if (!current) return fail(translate('bots.notFound'));
      const nextName = input.name ?? current.name;
      const nextGroups = input.groups ?? current.groups === true;
      const conflict = findGroupNameConflict(store.data(), {
        id: current.id,
        name: nextName,
        groups: nextGroups,
      });
      if (conflict) {
        return fail(translate('bots.groupNameConflict', { name: conflict.name }));
      }
      const error = await checkRefs(input.roleId, input.workspaceId);
      if (error) return fail(error);
      const {
        workspaceId: _oldWorkspaceId,
        avatar: _oldAvatar,
        groups: _oldGroups,
        ...rest
      } = current;
      let avatar = current.avatar;
      if (input.avatar === null) {
        avatar = undefined;
      } else if (input.avatar !== undefined) {
        const resolved = resolveAvatarInput(input.avatar);
        if (!resolved) return fail(translate('bots.invalidAvatar'));
        avatar = resolved;
      }
      let workspaceId =
        input.workspaceId === undefined ? current.workspaceId : (input.workspaceId ?? undefined);
      if (input.workspaceId === null) {
        if (!deps.workspaces.ensureForBot) return fail(translate('bots.invalid'));
        try {
          workspaceId = (await deps.workspaces.ensureForBot(current.id, input.name ?? current.name))
            .id;
        } catch (reason) {
          return fail(translate('bots.saveFailed', { error: errorMessage(reason) }));
        }
      }
      const bot: Bot = {
        ...rest,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.roleId !== undefined ? { roleId: input.roleId } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(avatar ? { avatar } : {}),
        ...(nextGroups ? { groups: true as const } : {}),
      };
      const saved = await save((data) => {
        const latestConflict = findGroupNameConflict(data, {
          id: bot.id,
          name: bot.name,
          groups: nextGroups,
        });
        if (latestConflict) {
          throw new GroupNameConflictError(latestConflict.name);
        }
        // 关掉默认 Bot 的群聊开关时，在同一次保存里清除默认设置
        const base = !nextGroups && data.defaultBotId === bot.id ? withoutDefault(data) : data;
        return {
          ...base,
          bots: data.bots.map((item) => (item.id === bot.id ? bot : item)),
        };
      });
      return saved.ok ? { ok: true, bot } : saved;
    },
    async remove(id) {
      await loadStore();
      const bot = store.data().bots.find((item) => item.id === id);
      if (!bot) return fail(translate('bots.notFound'));
      // 删除 Bot 时，在同一次保存里移除默认设置、定时任务，并把它从所有群的 botIds 中去掉
      const saved = await save((data) => {
        const base = data.defaultBotId === id ? withoutDefault(data) : data;
        return {
          ...base,
          bots: data.bots.filter((item) => item.id !== id),
          chats: data.chats.map((chat) =>
            chat.botIds.includes(id)
              ? { ...chat, botIds: chat.botIds.filter((botId) => botId !== id) }
              : chat
          ),
          ...(data.schedules
            ? { schedules: data.schedules.filter((item) => item.botId !== id) }
            : {}),
        };
      });
      if (!saved.ok) return saved;
      // 移除独立 Bot 的私有工作区登记（保留磁盘上的目录和文件）
      try {
        await deps.workspaces.removeForBot?.(id);
      } catch (reason) {
        log(`移除 Bot ${id} 的私有工作区失败：${errorMessage(reason)}`);
      }
      return saved;
    },
    async setDefault(id) {
      await loadStore();
      if (id === null) {
        if (store.data().defaultBotId === undefined) return { ok: true };
        return save((data) => withoutDefault(data));
      }
      const bot = store.data().bots.find((item) => item.id === id);
      if (!bot) return fail(translate('bots.notFound'));
      if (!bot.groups) return fail(translate('bots.defaultRequiresGroups'));
      return save((data) => {
        const latest = data.bots.find((item) => item.id === id);
        if (!latest) throw new BotNotFoundError();
        if (!latest.groups) throw new DefaultRequiresGroupsError();
        return { ...data, defaultBotId: id };
      });
    },
    async allowCandidate(input) {
      await loadStore();
      const current = store.data();
      if (!current.bots.some((bot) => bot.id === input.botId)) {
        return fail(translate('bots.notFound'));
      }
      if (!current.candidates.some((item) => sameChat(item, input))) {
        return fail(translate('bots.chatNotFound'));
      }
      return save((data) => {
        if (!data.bots.some((bot) => bot.id === input.botId)) {
          throw new BotNotFoundError();
        }
        const candidate = data.candidates.find((item) => sameChat(item, input));
        if (!candidate) {
          throw new ChatNotFoundError();
        }
        const chat: BotChat = {
          pluginId: candidate.pluginId,
          chatId: candidate.chatId,
          type: candidate.type,
          title: candidate.title,
          botIds: [input.botId],
        };
        return {
          ...data,
          chats: [...data.chats.filter((item) => !sameChat(item, input)), chat],
          candidates: data.candidates.filter((item) => !sameChat(item, input)),
        };
      });
    },
    async ignoreCandidate(ref) {
      await loadStore();
      if (!store.data().candidates.some((item) => sameChat(item, ref))) {
        return fail(translate('bots.chatNotFound'));
      }
      return save((data) => ({
        ...data,
        candidates: data.candidates.filter((item) => !sameChat(item, ref)),
      }));
    },
    async setChatBot(input) {
      await loadStore();
      const current = store.data();
      const existingChat = current.chats.find((item) => sameChat(item, input));
      if (!existingChat) return fail(translate('bots.chatNotFound'));
      const botExists = current.bots.some((bot) => bot.id === input.botId);
      if (!botExists && (input.joined || !existingChat.botIds.includes(input.botId))) {
        return fail(translate('bots.notFound'));
      }
      return save((data) => {
        const chat = data.chats.find((item) => sameChat(item, input));
        if (!chat) throw new ChatNotFoundError();
        const latestBotExists = data.bots.some((bot) => bot.id === input.botId);
        if (!latestBotExists && (input.joined || !chat.botIds.includes(input.botId))) {
          throw new BotNotFoundError();
        }
        return {
          ...data,
          chats: data.chats.map((item) => {
            if (!sameChat(item, input)) return item;
            if (input.joined) {
              return item.botIds.includes(input.botId)
                ? item
                : { ...item, botIds: [...item.botIds, input.botId] };
            }
            return item.botIds.includes(input.botId)
              ? { ...item, botIds: item.botIds.filter((botId) => botId !== input.botId) }
              : item;
          }),
        };
      });
    },
    async removeChat(ref) {
      await loadStore();
      if (!store.data().chats.some((item) => sameChat(item, ref))) {
        return fail(translate('bots.chatNotFound'));
      }
      return save((data) => ({
        ...data,
        chats: data.chats.filter((item) => !sameChat(item, ref)),
      }));
    },
    openSession: (botId) => desktopSession(botId, true),
    newSession: (botId, options) => desktopSession(botId, false, options?.title),
    async inbound(pluginId, message, dataDir) {
      await loadStore();
      const data = store.data();
      const ref = { pluginId, chatId: message.chatId };
      const chat = data.chats.find((item) => sameChat(item, ref));
      if (!chat) {
        const known = data.candidates.find((item) => sameChat(item, ref));
        if (known && known.title === message.chatTitle && known.type === message.chatType) {
          // 群名、类型都没变：只在内存记 lastSeenAt，不写盘、不广播
          seen.set(chatKey(ref), now());
          return { accepted: false, reason: 'candidate' };
        }
        seen.delete(chatKey(ref));
        const candidate = {
          ...ref,
          type: message.chatType,
          title: message.chatTitle,
          lastSeenAt: now(),
        };
        const saved = await save((current) => ({
          ...current,
          // 先合入内存里的 lastSeenAt 再按它排序截断：超限时丢最久没出现的
          candidates: [
            ...current.candidates.filter((item) => !sameChat(item, ref)).map(withSeen),
            candidate,
          ]
            .sort((a, b) => a.lastSeenAt - b.lastSeenAt)
            .slice(-MAX_BOT_CANDIDATES),
        }));
        if (!saved.ok) log(saved.error);
        return { accepted: false, reason: 'candidate' };
      }
      const chatBotIds = new Set(chat.botIds);
      const availableBots = data.bots.filter(
        (bot) => chatBotIds.has(bot.id) && bot.groups === true
      );
      if (availableBots.length === 0) {
        return { accepted: false, reason: 'candidate' };
      }
      const matched = matchGroupBot(availableBots, message.text);
      const defaultBot =
        !matched && data.defaultBotId
          ? availableBots.find((item) => item.id === data.defaultBotId)
          : undefined;
      const singleBot =
        !matched && !defaultBot && availableBots.length === 1 ? availableBots[0] : undefined;
      const chosen = matched?.bot ?? defaultBot ?? singleBot;
      const targetBot = matched
        ? { id: matched.bot.id, name: matched.bot.name, text: matched.text, explicit: true }
        : chosen
          ? { id: chosen.id, name: chosen.name, text: message.text, explicit: false }
          : undefined;
      if (!targetBot || !chosen) {
        // 群内有多个可用 Bot、既没点名也没有可用默认 Bot：直接发一句引导提示，不建会话、不进队列
        const listed = availableBots.slice(0, 10);
        const hint = translate('bots.replySelectBot', {
          names: listed.map((item) => item.name).join(translate('bots.nameListSeparator')),
        });
        deps.emit(pluginId, 'bots.reply', {
          chatId: message.chatId,
          text: hint,
          replyToMessageId: message.messageId,
        });
        return { accepted: true };
      }
      // 选中的 Bot 绑定了工作区但工作区已失效（或自定义私有目录不存在）时直接拦截；没有 workspaceId 的旧独立 Bot 放行到执行阶段懒建
      if (chosen.workspaceId) {
        const workspace = deps.workspaces.get(chosen.workspaceId);
        if (
          !workspace ||
          (isCustomPrivateWorkspace(chosen.id, workspace) &&
            !(await isExistingDirectory(workspace.repoPath, knowledgeFs)))
        ) {
          return { accepted: false, reason: 'no-workspace' };
        }
      }
      if (queue.length >= MAX_BOT_QUEUE) {
        log(`排队已满（${MAX_BOT_QUEUE} 条），丢弃群 ${message.chatId} 的消息`);
        return { accepted: false, reason: 'queue-full' };
      }
      queue.push({
        pluginId,
        message,
        dataDir,
        targetBot,
      });
      void pump();
      return { accepted: true };
    },
    async setStatus(pluginId, status) {
      const seq = (statusSeq.get(pluginId) ?? 0) + 1;
      statusSeq.set(pluginId, seq);
      let error: string | undefined;
      if (status.error) {
        // 连接器报错常带含 token 的 URL：密钥明文不进内存状态，也不到界面
        const known = await deps.knownSecrets().catch((reason: unknown) => {
          log(`读取已知密钥失败：${errorMessage(reason)}`);
          return null;
        });
        // 读不到已知密钥就不展示原文（fail-closed）
        error = known
          ? redactSecrets(
              status.error.replace(
                URL_CREDENTIALS,
                (_match, bot?: string, query?: string) => `${bot ?? query}${REDACTED_SECRET}`
              ),
              known
            ).slice(0, MAX_BOT_STATUS_ERROR_CHARS)
          : translate('bots.statusErrorHidden');
      }
      if (statusSeq.get(pluginId) !== seq) return;
      statuses.set(pluginId, { connected: status.connected, ...(error ? { error } : {}) });
      deps.onChanged();
    },
    async pluginStarted(_pluginId, permissions) {
      if (!permissions.includes('bot')) return;
      await loadStore();
    },
    pluginStopped(pluginId) {
      statusSeq.set(pluginId, (statusSeq.get(pluginId) ?? 0) + 1);
      if (statuses.delete(pluginId)) deps.onChanged();
    },
    async removePlugin(pluginId) {
      statusSeq.set(pluginId, (statusSeq.get(pluginId) ?? 0) + 1);
      statuses.delete(pluginId);
      for (let index = queue.length - 1; index >= 0; index--) {
        if (queue[index]?.pluginId === pluginId) queue.splice(index, 1);
      }
      await loadStore();
      const saved = await save((data) => ({
        ...data,
        chats: data.chats.filter((item) => item.pluginId !== pluginId),
        candidates: data.candidates.filter((item) => item.pluginId !== pluginId),
      }));
      if (!saved.ok) log(`清理插件 ${pluginId} 的群数据失败：${saved.error}`);
    },
  };
}
