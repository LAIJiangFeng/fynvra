// Bot 服务（ARCHITECTURE §7.17）：自建 Bot 与内置小助理的增删改、群管理、桌面会话，
// 以及群消息路由（按点名路由到自建 Bot 或回退内置小助理，全局串行队列 → 群会话 → 出站过滤 → bots.reply）。
import { randomUUID } from 'node:crypto';
import {
  ASSISTANT_ROLE_ID,
  type Bot,
  type BotAvatar,
  type BotChat,
  type BotsData,
  DEFAULT_ASSISTANT_NAME,
  defaultAssistantBot,
  isBotAvatarDataUrl,
  MAX_BOT_CANDIDATES,
  parseBotAvatar,
  type Role,
  type SessionBotRef,
} from '@fynvra/core';
import type { ChatFileExtractors } from '@shared/chatFileText';
import { errorMessage } from '@shared/guards';
import type { BotInboundMessage, BotInboundResult } from '@shared/types/appPluginApi';
import type { BotChatRefInput, BotCreateInput, BotsView, BotUpdateInput } from '@shared/types/bots';
import { MAX_BOT_STATUS_ERROR_CHARS } from '@shared/types/bots';
import type { ChatImage, SessionSummary } from '@shared/types/chat';
import type { IpcResult } from '@shared/types/ipc';
import type { Workspace } from '@shared/types/workspace';
import { translate } from '../../i18n';
import type { AgentHostService } from '../agentHost/agentHost';
import { loadAttachments } from '../channels/attachments';
import {
  type LocalInfoContext,
  REDACTED_SECRET,
  redactSecrets,
  sanitizeLocalInfo,
  scanSecrets,
} from '../secrets';
import type { SessionAttachments } from '../sessions/attachments';
import {
  PRECHECK_MAX_TOKENS,
  PRECHECK_SYSTEM_PROMPT,
  PRECHECK_TIMEOUT_MS,
  parsePrecheck,
  precheckPrompt,
} from './precheck';
import { cleanLabel, formatChatMessage, withAttachmentBlocks } from './prompt';
import type { BotStore } from './store';

/** 小助理排队等待处理的群消息上限（不含正在处理的那条） */
export const MAX_BOT_QUEUE = 50;
/** 等会话空闲时的定时重查间隔（兜底，正常靠事件唤醒） */
const IDLE_RECHECK_MS = 1000;
/** 连接器报错里 URL 携带的凭据：Telegram 的 `/bot<token>`（前面没有词边界，通用格式匹配不到）与查询参数值 */
const URL_CREDENTIALS = /(\/bot)\d{6,12}:[\w-]{35}|([?&][\w-]+=)[^&\s#]+/g;

type SessionRecord = Pick<
  SessionSummary,
  'id' | 'workspaceId' | 'roleId' | 'bot' | 'updatedAt' | 'archivedAt' | 'profile'
>;

export interface BotServiceDeps {
  store: BotStore;
  agentHost: Pick<AgentHostService, 'create' | 'prompt' | 'get' | 'observe' | 'completeText'>;
  /** 全部会话记录（生产为 sessionStore.all） */
  sessions(): readonly SessionRecord[];
  workspaces: {
    get(id: string): Workspace | undefined;
    ensureForBot?(botId: string, name: string): Promise<Workspace>;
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
  view(): Promise<BotsView>;
  create(input: BotCreateInput): Promise<IpcResult<{ bot: Bot }>>;
  /** 内置小助理也能改名称、角色、工作区 */
  update(input: BotUpdateInput): Promise<IpcResult<{ bot: Bot }>>;
  /** 删自建 Bot（会话保留）；内置小助理拒绝 */
  remove(id: string): Promise<IpcResult>;
  /** 候选 → 已允许（启用） */
  allowCandidate(ref: BotChatRefInput): Promise<IpcResult>;
  /** 从候选移除；再发消息会重新出现 */
  ignoreCandidate(ref: BotChatRefInput): Promise<IpcResult>;
  setChatActive(ref: BotChatRefInput & { active: boolean }): Promise<IpcResult>;
  /** 移除已允许的群；再发消息会重新成为候选 */
  removeChat(ref: BotChatRefInput): Promise<IpcResult>;
  /** 最近一次桌面会话（不含群会话，角色与工作区须与 Bot 当前一致），没有就新建 */
  openSession(botId: string): Promise<IpcResult<{ session: SessionSummary }>>;
  newSession(botId: string): Promise<IpcResult<{ session: SessionSummary }>>;
  /** 插件交来的群消息（已在 API 入口收窄）；接受后异步处理 */
  inbound(pluginId: string, message: BotInboundMessage, dataDir: string): Promise<BotInboundResult>;
  /** error 先用已知密钥与常见密钥格式脱敏再存 */
  setStatus(pluginId: string, status: { connected: boolean; error?: string }): Promise<void>;
  /** 插件进程启动：带 bot 权限且还没有小助理时创建它 */
  pluginStarted(pluginId: string, permissions: readonly string[]): Promise<void>;
  /** 插件进程退出：清掉它的连接状态 */
  pluginStopped(pluginId: string): void;
  /** 插件被删除：清掉它的群、候选、连接状态与排队的消息；小助理保留 */
  removePlugin(pluginId: string): Promise<void>;
}

interface Job {
  pluginId: string;
  message: BotInboundMessage;
  dataDir: string;
  /** 点名路由到的自建 Bot（缺省表示交给内置小助理） */
  targetBot?: { id: string; name: string; text: string };
}

interface RoundResult {
  aborted: boolean;
  failed: boolean;
  text: string;
}

const sameChat = (a: BotChatRefInput, b: BotChatRefInput) =>
  a.pluginId === b.pluginId && a.chatId === b.chatId;

const fail = (error: string) => ({ ok: false as const, error });

/** 群里点名用的名称键：去首尾空白后转小写 */
const groupNameKey = (name: string) => name.trim().toLowerCase();

/** 名字后面紧跟的合法分隔符：空白或英文 / 中文冒号、逗号 */
const MENTION_DELIMITER_RE = /^[\s:：,，]/;

/** 为自建 Bot 的群回复加上【Bot 名】前缀；小助理不加 */
const withBotPrefix = (botName: string | undefined, text: string) =>
  botName ? `【${botName}】${text}` : text;

/** 并发写入时发现重名，用于中止 mutate 写盘并返回可读提示 */
class GroupNameConflictError extends Error {}

/** 判断候选 Bot 是否与内置小助理或其他开启了 groups 的 Bot 重名 */
function hasGroupNameConflict(
  data: Readonly<BotsData>,
  candidate: { id?: string; name: string; builtin: boolean; groups: boolean }
): boolean {
  if (!candidate.builtin && !candidate.groups) return false;
  const key = groupNameKey(candidate.name);
  const assistant = data.bots.find((bot) => bot.builtin);
  if (!candidate.builtin && !assistant && key === groupNameKey(DEFAULT_ASSISTANT_NAME)) {
    return true;
  }
  return data.bots.some(
    (other) =>
      other.id !== candidate.id &&
      (other.builtin === true || other.groups === true) &&
      groupNameKey(other.name) === key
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

/** 按名字长度从长到短匹配开启了 groups 的自建 Bot，返回匹配到的 Bot 与去掉名字和分隔符后的消息 */
function matchGroupBot(bots: readonly Bot[], rawText: string): { bot: Bot; text: string } | null {
  const trimmedStart = rawText.trimStart();
  if (!trimmedStart) return null;
  const candidates = bots
    .filter((bot) => !bot.builtin && bot.groups === true)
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

  const assistantOf = (data: Readonly<BotsData>) => data.bots.find((bot) => bot.builtin);

  /** 串行改写并广播；写盘失败返回可读错误 */
  async function save(change: (data: BotsData) => BotsData): Promise<IpcResult> {
    try {
      await store.mutate((data) => {
        const next = change(data);
        return { ...next, candidates: next.candidates.map(withSeen) };
      });
    } catch (error) {
      if (error instanceof GroupNameConflictError) {
        return fail(translate('bots.groupNameConflict'));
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

  /** Bot 实际用的角色与工作区：小助理的角色被删时回退内置 assistant，自建 Bot 报错 */
  async function targetOf(bot: Bot): Promise<IpcResult<{ roleId: string; workspaceId: string }>> {
    let role = await deps.roles.get(bot.roleId);
    if (!role && bot.builtin) role = await deps.roles.get(ASSISTANT_ROLE_ID);
    if (!role) return fail(translate('bots.roleMissing'));
    const workspace = bot.workspaceId ? deps.workspaces.get(bot.workspaceId) : undefined;
    if (!workspace) return fail(translate('bots.noWorkspace'));
    return { ok: true, roleId: role.id, workspaceId: workspace.id };
  }

  /** 为没有 workspaceId 的非内置 Bot 懒创建私有工作区并写回 bots.json，避免旧数据报错 */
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
   * 角色与工作区都与当前一致的最近会话；chat 缺省时只找未归档的桌面会话。
   * 群会话只认带 group 档位的（早先没有护栏的群会话不再复用）
   */
  function latestSession(
    botId: string,
    target: { roleId: string; workspaceId: string },
    chat?: BotChatRefInput
  ): string | undefined {
    const matches = deps.sessions().filter((session) => {
      const bot = session.bot;
      if (bot?.id !== botId) return false;
      if (session.roleId !== target.roleId || session.workspaceId !== target.workspaceId) {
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
    chat?: BotChat
  ): Promise<IpcResult<{ session: SessionSummary }>> {
    const ref: SessionBotRef = chat
      ? { id: bot.id, chat: { pluginId: chat.pluginId, chatId: chat.chatId } }
      : { id: bot.id };
    // cwd 是工作区主检出目录，不建 worktree；群会话标题固定为群名（去掉控制字符）；
    // 带 chat 的会话由 agentHost.create 写入 group 档位
    return agentHost.create({
      workspaceId: target.workspaceId,
      roleId: target.roleId,
      bot: ref,
      ...(chat ? { title: cleanLabel(chat.title) || chat.chatId } : {}),
    });
  }

  async function desktopSession(botId: string, reuse: boolean) {
    await store.load();
    let bot = store.data().bots.find((item) => item.id === botId);
    if (!bot) return fail(translate('bots.notFound'));
    if (!bot.builtin && !bot.workspaceId) {
      const ensured = await ensureStandaloneWorkspace(bot);
      if (!ensured.ok) return ensured;
      bot = ensured.bot;
    }
    const target = await targetOf(bot);
    if (!target.ok) return target;
    const existing = reuse ? latestSession(bot.id, target) : undefined;
    const session = existing ? agentHost.get(existing) : undefined;
    return session ? { ok: true as const, session } : createSession(bot, target);
  }

  /** 含密钥返回 null；读不到本机信息时抛错（fail-closed：不发原文，回通用提示） */
  async function filterOutbound(text: string): Promise<string | null> {
    let info: LocalInfoContext;
    try {
      info = await deps.localInfo();
    } catch (error) {
      throw new Error(`读取本机信息失败，不发送回复：${errorMessage(error)}`);
    }
    const sanitized = sanitizeLocalInfo(text, info);
    let known: readonly string[] = [];
    try {
      known = await deps.knownSecrets();
    } catch (error) {
      // 读不到已知密钥时仍按通用模式扫描
      log(`读取已知密钥失败：${errorMessage(error)}`);
    }
    return scanSecrets(sanitized, known).hit ? null : sanitized;
  }

  /**
   * 订阅一个会话的下一轮：记下最后一段助手文字，agent_settled 时结算（正常路径）。
   * 没有 agent_settled 也要能结束，结果为 null（按失败处理）：
   * - 会话被删除（get 为 undefined）、状态变成 error（回合开始前失败、worker 里会话启动失败都只置 error）、
   *   收到 activity abort（桌面端中止、删除）：立即结束；
   * - 状态回到 idle：只有 start() 之后观察到过 running / waiting-approval 才算结束，
   *   避免 prompt 刚返回、这一轮还没真正开始时把 idle 误判成「已结束」。
   * worker 总是先发 agent_settled 再改状态，正常的一轮总是先走 settled，Promise 只认第一次结果。
   * error 状态没有 activity 通知，靠 start() 后每秒重查兜底。
   */
  function watchRound(sessionId: string) {
    let finish: (result: RoundResult | null) => void = () => undefined;
    const done = new Promise<RoundResult | null>((resolve) => {
      finish = resolve;
    });
    let started = false;
    let sawBusy = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let text = '';
    let failed = false;
    const check = () => {
      if (!started) return;
      const status = agentHost.get(sessionId)?.status;
      if (status === undefined || status === 'error') finish(null);
      else if (status === 'running' || status === 'waiting-approval') sawBusy = true;
      else if (sawBusy) finish(null);
    };
    const unsubscribe = agentHost.observe({
      event: ({ sessionId: id, event }) => {
        if (id !== sessionId) return;
        if (event.type === 'message_end' && event.role === 'assistant') {
          // 带 errorMessage 的是中途失败的那次请求，可能被同轮重试救回：只不取文字，失败只看 error 事件与 aborted
          if (!event.errorMessage && event.text.trim()) text = event.text;
        } else if (event.type === 'error' && event.source !== 'compaction') {
          failed = true;
        } else if (event.type === 'agent_settled') {
          finish({ aborted: event.aborted, failed, text });
        }
      },
      activity: (id, action) => {
        if (id !== sessionId) return;
        if (action === 'abort') finish(null);
        else if (action === 'idle') check();
      },
    });
    return {
      done,
      /** prompt 成功后调用：先按当前状态判一次，再开始兜底重查 */
      start() {
        started = true;
        check();
        timer = setInterval(check, IDLE_RECHECK_MS);
      },
      stop() {
        clearInterval(timer);
        unsubscribe();
      },
    };
  }

  const isBusy = (sessionId: string) => {
    const status = agentHost.get(sessionId)?.status;
    return status === 'running' || status === 'waiting-approval';
  };

  /**
   * 等会话不忙：agent_settled、activity idle/abort（压缩结束只回 idle、删除只发 abort）任一到达后
   * 以实际状态为准重查；另有定时重查兜底，避免信号与状态更新的先后顺序导致漏醒
   */
  async function waitIdle(sessionId: string): Promise<void> {
    while (isBusy(sessionId)) {
      let stop: () => void = () => undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((resolve) => {
        timer = setTimeout(resolve, IDLE_RECHECK_MS);
        stop = agentHost.observe({
          event: ({ sessionId: id, event }) => {
            if (id === sessionId && event.type === 'agent_settled') resolve();
          },
          activity: (id, action) => {
            if (id === sessionId && (action === 'idle' || action === 'abort')) resolve();
          },
        });
      });
      clearTimeout(timer);
      stop();
      // 让 settled 之后的状态更新先落地再重查
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  /** 等会话空闲后投递，再等这一轮结束，返回这一轮最后一段助手文字；失败抛错 */
  async function runRound(sessionId: string, text: string, images: ChatImage[]) {
    await waitIdle(sessionId);
    const round = watchRound(sessionId);
    try {
      const sent = await agentHost.prompt(sessionId, text, images.length > 0 ? images : undefined);
      if (!sent.ok) throw new Error(sent.error);
      round.start();
      const result = await round.done;
      if (!result) throw new Error('round ended without agent_settled');
      if (result.aborted) throw new Error('round aborted');
      if (result.failed) throw new Error('round failed');
      if (!result.text.trim()) throw new Error('round ended without a reply');
      return result.text;
    } finally {
      round.stop();
    }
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
    if (!chat?.active) {
      log(`群 ${message.chatId} 在排队期间被停用或移除，跳过这条消息`);
      return undefined;
    }

    let bot: Bot;
    let target: { roleId: string; workspaceId: string };
    let bodyText: string;
    let replyPrefix: string | undefined;
    const items = message.attachments ?? [];

    if (targetBot) {
      const found = data.bots.find((item) => item.id === targetBot.id);
      if (!found) {
        log(`点名的 Bot ${targetBot.id} 在排队期间已被删除，跳过这条消息`);
        return withBotPrefix(targetBot.name, translate('bots.replyBotRemoved'));
      }
      if (!found.groups) {
        log(`点名的 Bot ${found.id} 已关闭群里点名使用，跳过这条消息`);
        return withBotPrefix(found.name, translate('bots.replyBotGroupsDisabled'));
      }
      bot = found;
      replyPrefix = bot.name;
      if (!bot.workspaceId) {
        const ensured = await ensureStandaloneWorkspace(bot);
        if (!ensured.ok) {
          log(`点名的 Bot ${bot.id} 准备私有工作区失败：${ensured.error}`);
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
        log(`点名的 Bot ${bot.id} 缺少可用角色或工作区：${resolvedTarget.error}`);
        const reason =
          resolvedTarget.error === translate('bots.roleMissing')
            ? translate('bots.replyBotRoleMissing')
            : translate('bots.replyBotNoWorkspace');
        return withBotPrefix(replyPrefix, reason);
      }
      if (!targetBot.text.trim() && items.length === 0) {
        return withBotPrefix(replyPrefix, translate('bots.replyNeedTask'));
      }
      target = resolvedTarget;
      bodyText = targetBot.text;
    } else {
      const assistant = assistantOf(data);
      if (!assistant) throw new Error('assistant bot is missing');
      const resolvedTarget = await targetOf(assistant);
      if (!resolvedTarget.ok) throw new Error(resolvedTarget.error);
      bot = assistant;
      target = resolvedTarget;
      bodyText = message.text;
    }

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
        const replyPrefix = targetBot
          ? (store.data().bots.find((item) => item.id === targetBot.id)?.name ?? targetBot.name)
          : undefined;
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
    load: () => store.load(),
    async view() {
      await store.load();
      const data = store.data();
      let connectors: Array<{ id: string; name: string }> = [];
      try {
        connectors = await deps.connectors();
      } catch (error) {
        log(`读取连接器列表失败：${errorMessage(error)}`);
      }
      return {
        // 小助理在前
        bots: [...data.bots].sort(
          (a, b) => Number(b.builtin === true) - Number(a.builtin === true)
        ),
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
      };
    },
    async create(input) {
      await store.load();
      const groups = input.groups === true;
      if (hasGroupNameConflict(store.data(), { name: input.name, builtin: false, groups })) {
        return fail(translate('bots.groupNameConflict'));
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
        if (hasGroupNameConflict(data, { name: bot.name, builtin: false, groups })) {
          throw new GroupNameConflictError();
        }
        return { ...data, bots: [...data.bots, bot] };
      });
      if (!saved.ok && input.workspaceId === null) {
        await Promise.resolve(deps.workspaces.removeForBot?.(id)).catch(() => undefined);
      }
      return saved.ok ? { ok: true, bot } : saved;
    },
    async update(input) {
      await store.load();
      const current = store.data().bots.find((bot) => bot.id === input.id);
      if (!current) return fail(translate('bots.notFound'));
      if (current.builtin && input.workspaceId === null) {
        return fail(translate('bots.builtinRequiresWorkspace'));
      }
      const nextName = input.name ?? current.name;
      const nextGroups = current.builtin ? false : (input.groups ?? current.groups === true);
      if (
        (current.builtin ? input.name !== undefined : nextGroups) &&
        hasGroupNameConflict(store.data(), {
          id: current.id,
          name: nextName,
          builtin: current.builtin === true,
          groups: nextGroups,
        })
      ) {
        return fail(translate('bots.groupNameConflict'));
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
        if (
          (current.builtin ? input.name !== undefined : nextGroups) &&
          hasGroupNameConflict(data, {
            id: bot.id,
            name: bot.name,
            builtin: current.builtin === true,
            groups: nextGroups,
          })
        ) {
          throw new GroupNameConflictError();
        }
        return {
          ...data,
          bots: data.bots.map((item) => (item.id === bot.id ? bot : item)),
        };
      });
      return saved.ok ? { ok: true, bot } : saved;
    },
    async remove(id) {
      await store.load();
      const bot = store.data().bots.find((item) => item.id === id);
      if (!bot) return fail(translate('bots.notFound'));
      if (bot.builtin) return fail(translate('bots.builtinUndeletable'));
      const saved = await save((data) => ({
        ...data,
        bots: data.bots.filter((item) => item.id !== id),
      }));
      if (!saved.ok) return saved;
      // 移除独立 Bot 的私有工作区登记（保留磁盘上的目录和文件）
      try {
        await deps.workspaces.removeForBot?.(id);
      } catch (reason) {
        log(`移除 Bot ${id} 的私有工作区失败：${errorMessage(reason)}`);
      }
      return saved;
    },
    async allowCandidate(ref) {
      await store.load();
      const candidate = store.data().candidates.find((item) => sameChat(item, ref));
      if (!candidate) return fail(translate('bots.chatNotFound'));
      const chat: BotChat = {
        pluginId: candidate.pluginId,
        chatId: candidate.chatId,
        type: candidate.type,
        title: candidate.title,
        active: true,
      };
      return save((data) => ({
        ...data,
        chats: [...data.chats.filter((item) => !sameChat(item, ref)), chat],
        candidates: data.candidates.filter((item) => !sameChat(item, ref)),
      }));
    },
    async ignoreCandidate(ref) {
      await store.load();
      if (!store.data().candidates.some((item) => sameChat(item, ref))) {
        return fail(translate('bots.chatNotFound'));
      }
      return save((data) => ({
        ...data,
        candidates: data.candidates.filter((item) => !sameChat(item, ref)),
      }));
    },
    async setChatActive(input) {
      await store.load();
      if (!store.data().chats.some((item) => sameChat(item, input))) {
        return fail(translate('bots.chatNotFound'));
      }
      return save((data) => ({
        ...data,
        chats: data.chats.map((item) =>
          sameChat(item, input) ? { ...item, active: input.active } : item
        ),
      }));
    },
    async removeChat(ref) {
      await store.load();
      if (!store.data().chats.some((item) => sameChat(item, ref))) {
        return fail(translate('bots.chatNotFound'));
      }
      return save((data) => ({
        ...data,
        chats: data.chats.filter((item) => !sameChat(item, ref)),
      }));
    },
    openSession: (botId) => desktopSession(botId, true),
    newSession: (botId) => desktopSession(botId, false),
    async inbound(pluginId, message, dataDir) {
      await store.load();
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
      if (!chat.active) return { accepted: false, reason: 'inactive' };
      const matched = matchGroupBot(data.bots, message.text);
      if (!matched) {
        const assistant = assistantOf(data);
        if (!assistant?.workspaceId || !deps.workspaces.get(assistant.workspaceId)) {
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
        ...(matched
          ? { targetBot: { id: matched.bot.id, name: matched.bot.name, text: matched.text } }
          : {}),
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
    async pluginStarted(pluginId, permissions) {
      if (!permissions.includes('bot')) return;
      await store.load();
      if (assistantOf(store.data())) return;
      const saved = await save((data) =>
        assistantOf(data) ? data : { ...data, bots: [defaultAssistantBot(), ...data.bots] }
      );
      if (!saved.ok) log(`插件 ${pluginId} 启动时创建小助理失败：${saved.error}`);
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
      await store.load();
      const saved = await save((data) => ({
        ...data,
        chats: data.chats.filter((item) => item.pluginId !== pluginId),
        candidates: data.candidates.filter((item) => item.pluginId !== pluginId),
      }));
      if (!saved.ok) log(`清理插件 ${pluginId} 的群数据失败：${saved.error}`);
    },
  };
}
