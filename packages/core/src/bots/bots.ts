import { ASSISTANT_ROLE_ID } from '../roles/builtin';
import { isValidRoleId } from '../roles/parseRole';
import type {
  Bot,
  BotAvatar,
  BotAvatarPresetId,
  BotCandidate,
  BotChat,
  BotChatType,
  BotSchedule,
  BotScheduleDeliver,
  BotScheduleStatus,
  BotScheduleWhen,
} from '../types';

function asRecordOrNull(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** 内置小助理的固定 id。 */
export const ASSISTANT_BOT_ID = 'assistant';
/** 小助理的默认名称。 */
export const DEFAULT_ASSISTANT_NAME = '小助理';
/** Bot 名称长度上限（去掉首尾空白后 1–40 字符）。 */
export const MAX_BOT_NAME_CHARS = 40;
/** 外部 id（插件 id、群 id）与群名的长度上限。 */
export const MAX_BOT_REF_CHARS = 200;
/** 候选最多保留条数，超出丢最久没出现的。 */
export const MAX_BOT_CANDIDATES = 200;
/** 自定义资料文件夹路径长度上限。 */
export const MAX_BOT_KNOWLEDGE_DIR_CHARS = 1024;
/** 定时任务提示词长度上限。 */
export const MAX_BOT_SCHEDULE_PROMPT_CHARS = 8_000;
/** 定时任务间隔模式分钟数下限与上限。 */
export const MIN_BOT_SCHEDULE_INTERVAL_MINUTES = 15;
export const MAX_BOT_SCHEDULE_INTERVAL_MINUTES = 1_440;
/** 定时任务推送的群 / 私聊上限。 */
export const MAX_BOT_SCHEDULE_CHATS = 20;

const BOT_SCHEDULE_TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const BOT_SCHEDULE_STATUS_SET = new Set<BotScheduleStatus>(['ok', 'failed', 'skipped']);

/** Bot 预设头像 id 列表（与选择面板轮播顺序一致）。 */
export const BOT_AVATAR_PRESETS = [
  'assistant',
  'conductor',
  'builder',
  'reviewer',
  'tester',
  'guardian',
] as const satisfies readonly BotAvatarPresetId[];

/** Bot 头像背景色板：10 个柔和色 + 1 个深色 `#26262E`。 */
export const BOT_AVATAR_COLORS = [
  '#EDE7FF',
  '#FFE8E2',
  '#FFF0D6',
  '#FEF6D8',
  '#E3F5E8',
  '#DCF4F2',
  '#E0F0FF',
  '#E8ECFA',
  '#FCE7F3',
  '#EFECE6',
  '#26262E',
] as const;

/** 上传头像唯一允许的 PNG data URL 前缀。 */
export const BOT_AVATAR_DATA_URL_PREFIX = 'data:image/png;base64,';
/** 上传头像 data URL 的总字符上限。 */
export const MAX_BOT_AVATAR_DATA_URL_CHARS = 400_000;
/** 内置小助理的默认头像背景色。 */
export const DEFAULT_ASSISTANT_AVATAR_COLOR = BOT_AVATAR_COLORS[0];

const BOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const BOT_AVATAR_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

/** `userData/bots.json` 的内容。chats / candidates 只属于内置小助理；schedules 为各 Bot 的定时任务。 */
export interface BotsData {
  version: 1;
  bots: Bot[];
  chats: BotChat[];
  candidates: BotCandidate[];
  schedules?: BotSchedule[];
}

/** 空数据（文件不存在时）。 */
export function emptyBotsData(): BotsData {
  return { version: 1, bots: [], chats: [], candidates: [] };
}

/** 新建的内置小助理：默认名称、内置 assistant 角色、不设工作区。 */
export function defaultAssistantBot(): Bot {
  return {
    id: ASSISTANT_BOT_ID,
    name: DEFAULT_ASSISTANT_NAME,
    roleId: ASSISTANT_ROLE_ID,
    builtin: true,
  };
}

export function isValidBotId(value: unknown): value is string {
  return typeof value === 'string' && BOT_ID_PATTERN.test(value);
}

/** 名称去首尾空白后 1–40 字符；不合法返回 null。 */
export function normalizeBotName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  return name.length >= 1 && name.length <= MAX_BOT_NAME_CHARS ? name : null;
}

export function isBotChatType(value: unknown): value is BotChatType {
  return value === 'group' || value === 'p2p';
}

/** 外部 id：非空且不超过 200 字符。 */
export function isBotRef(value: unknown): value is string {
  return isText(value) && value.length <= MAX_BOT_REF_CHARS;
}

/** 资料文件夹路径：形如绝对路径、不含控制字符且不超过 1024 字符（core 不引用 node:path）。 */
export function isValidBotKnowledgeDir(value: unknown): value is string {
  return (
    isText(value) &&
    value.length <= MAX_BOT_KNOWLEDGE_DIR_CHARS &&
    !/[\0\r\n]/.test(value) &&
    /^(?:[\\/]|[A-Za-z]:[\\/])/.test(value)
  );
}

/** 定时任务提示词：非全空白且不超过 8000 字。 */
export function normalizeBotSchedulePrompt(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value.trim().length > 0 && value.length <= MAX_BOT_SCHEDULE_PROMPT_CHARS ? value : null;
}

/** 定时任务时间：`HH:mm`（00:00–23:59）。 */
export function isValidBotScheduleTime(value: unknown): value is string {
  return typeof value === 'string' && BOT_SCHEDULE_TIME_PATTERN.test(value);
}

function hasOnlyKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(record).every((key) => keys.includes(key));
}

/** 星期数组：0–6 去重升序；空数组或未提供返回 undefined（表示每天）；非法返回 null。 */
export function normalizeBotScheduleWeekdays(raw: unknown): number[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  const days = new Set<number>();
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0 || item > 6) {
      return null;
    }
    days.add(item);
  }
  return days.size > 0 ? [...days].sort((a, b) => a - b) : undefined;
}

/** 收窄定时任务触发规则；strictKeys 为 true 时拒绝多余键（IPC 入参用）。 */
export function parseBotScheduleWhen(raw: unknown, strictKeys = false): BotScheduleWhen | null {
  const record = asRecordOrNull(raw);
  if (!record) return null;
  if (record.kind === 'daily') {
    if (strictKeys && !hasOnlyKeys(record, ['kind', 'time', 'weekdays'])) return null;
    if (!isValidBotScheduleTime(record.time)) return null;
    const weekdays = normalizeBotScheduleWeekdays(record.weekdays);
    if (weekdays === null) return null;
    return { kind: 'daily', time: record.time, ...(weekdays ? { weekdays } : {}) };
  }
  if (record.kind === 'interval') {
    if (strictKeys && !hasOnlyKeys(record, ['kind', 'minutes'])) return null;
    const { minutes } = record;
    if (
      typeof minutes !== 'number' ||
      !Number.isSafeInteger(minutes) ||
      minutes < MIN_BOT_SCHEDULE_INTERVAL_MINUTES ||
      minutes > MAX_BOT_SCHEDULE_INTERVAL_MINUTES
    ) {
      return null;
    }
    return { kind: 'interval', minutes };
  }
  return null;
}

/** 收窄定时任务推送目标；strictKeys 为 true 时拒绝多余键（IPC 入参用）。 */
export function parseBotScheduleDeliver(
  raw: unknown,
  strictKeys = false
): BotScheduleDeliver | null {
  const record = asRecordOrNull(raw);
  if (!record) return null;
  if (strictKeys && !hasOnlyKeys(record, ['desktop', 'chats'])) return null;
  if (typeof record.desktop !== 'boolean' || !Array.isArray(record.chats)) return null;
  if (record.chats.length > MAX_BOT_SCHEDULE_CHATS) return null;
  const seen = new Set<string>();
  const chats: { pluginId: string; chatId: string }[] = [];
  for (const item of record.chats) {
    const entry = asRecordOrNull(item);
    if (!entry) return null;
    if (strictKeys && !hasOnlyKeys(entry, ['pluginId', 'chatId'])) return null;
    if (!isBotRef(entry.pluginId) || !isBotRef(entry.chatId)) return null;
    const key = chatKey({ pluginId: entry.pluginId, chatId: entry.chatId });
    if (seen.has(key)) continue;
    seen.add(key);
    chats.push({ pluginId: entry.pluginId, chatId: entry.chatId });
  }
  return { desktop: record.desktop, chats };
}

/** 是否为预设 Bot 头像 id。 */
export function isBotAvatarPresetId(value: unknown): value is BotAvatarPresetId {
  return typeof value === 'string' && (BOT_AVATAR_PRESETS as readonly string[]).includes(value);
}

/** 背景色只接受 `#RRGGBB`。 */
export function isBotAvatarColor(value: unknown): value is string {
  return typeof value === 'string' && BOT_AVATAR_COLOR_PATTERN.test(value);
}

/** 上传头像只接受非空的 PNG base64 data URL，且总长不超过 400 000 字符。 */
export function isBotAvatarDataUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith(BOT_AVATAR_DATA_URL_PREFIX) &&
    value.length > BOT_AVATAR_DATA_URL_PREFIX.length &&
    value.length <= MAX_BOT_AVATAR_DATA_URL_CHARS
  );
}

/** 收窄单个 Bot 头像对象；不合法返回 null。 */
export function parseBotAvatar(raw: unknown): BotAvatar | null {
  const record = asRecordOrNull(raw);
  if (!record || !isBotAvatarColor(record.color)) return null;
  if (record.kind === 'preset' && isBotAvatarPresetId(record.id)) {
    return { kind: 'preset', id: record.id, color: record.color };
  }
  if (record.kind === 'image' && isBotAvatarDataUrl(record.dataUrl)) {
    return { kind: 'image', dataUrl: record.dataUrl, color: record.color };
  }
  return null;
}

function hashBotId(id: string): number {
  let hash = 2166136261;
  for (let index = 0; index < id.length; index++) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * 计算 Bot 的默认预设头像：内置小助理固定为 `assistant` 配默认色，
 * 其他 Bot 按 id 哈希固定分配一个预设和颜色。
 */
export function defaultBotAvatar(
  bot: Pick<Bot, 'id' | 'builtin'>
): Extract<BotAvatar, { kind: 'preset' }> {
  if (bot.builtin || bot.id === ASSISTANT_BOT_ID) {
    return { kind: 'preset', id: 'assistant', color: DEFAULT_ASSISTANT_AVATAR_COLOR };
  }
  const hash = hashBotId(bot.id);
  const presetIndex = hash % BOT_AVATAR_PRESETS.length;
  // 混合高位与低位，避免预设列表和色板长度存在关联时固定搭配
  const colorHash = Math.imul(hash ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  const colorIndex = colorHash % BOT_AVATAR_COLORS.length;
  return {
    kind: 'preset',
    id: BOT_AVATAR_PRESETS[presetIndex] ?? 'assistant',
    color: BOT_AVATAR_COLORS[colorIndex] ?? DEFAULT_ASSISTANT_AVATAR_COLOR,
  };
}

/** 取 Bot 实际展示的头像：已保存则原样返回，缺省则回退默认头像。 */
export function resolveBotAvatar(bot: Pick<Bot, 'id' | 'builtin' | 'avatar'>): BotAvatar {
  return bot.avatar ?? defaultBotAvatar(bot);
}

/** 判断两个头像配置是否视觉等价。 */
export function sameBotAvatar(a: BotAvatar, b: BotAvatar): boolean {
  if (a.kind !== b.kind || a.color.toLowerCase() !== b.color.toLowerCase()) return false;
  return a.kind === 'preset' && b.kind === 'preset'
    ? a.id === b.id
    : a.kind === 'image' && b.kind === 'image' && a.dataUrl === b.dataUrl;
}

function parseBot(raw: unknown): Bot | null {
  const record = asRecordOrNull(raw);
  if (!record || !isValidBotId(record.id) || !isValidRoleId(record.roleId)) return null;
  const name = normalizeBotName(record.name);
  if (!name) return null;
  const { workspaceId } = record;
  if (workspaceId !== undefined && !isBotRef(workspaceId)) return null;
  // avatar / knowledgeDir 不合法时只丢掉对应字段，Bot 本身保留
  const avatar = record.avatar !== undefined ? parseBotAvatar(record.avatar) : null;
  const knowledgeDir = isValidBotKnowledgeDir(record.knowledgeDir)
    ? record.knowledgeDir
    : undefined;
  const isBuiltin = record.id === ASSISTANT_BOT_ID;
  return {
    id: record.id,
    name,
    roleId: record.roleId,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(avatar ? { avatar } : {}),
    // 内置身份按 id 判定，不信任文件里的标记；内置小助理不使用 groups 字段
    ...(isBuiltin ? { builtin: true as const } : {}),
    ...(!isBuiltin && record.groups === true ? { groups: true as const } : {}),
    ...(knowledgeDir !== undefined ? { knowledgeDir } : {}),
  };
}

function parseChatBase(raw: unknown) {
  const record = asRecordOrNull(raw);
  if (!record || !isBotRef(record.pluginId) || !isBotRef(record.chatId)) return null;
  if (!isBotChatType(record.type) || typeof record.title !== 'string') return null;
  if (record.title.length > MAX_BOT_REF_CHARS) return null;
  return {
    record,
    base: {
      pluginId: record.pluginId,
      chatId: record.chatId,
      type: record.type,
      title: record.title,
    },
  };
}

function parseChat(raw: unknown): BotChat | null {
  const parsed = parseChatBase(raw);
  if (!parsed || typeof parsed.record.active !== 'boolean') return null;
  return { ...parsed.base, active: parsed.record.active };
}

function parseCandidate(raw: unknown): BotCandidate | null {
  const parsed = parseChatBase(raw);
  const lastSeenAt = parsed?.record.lastSeenAt;
  if (!parsed || typeof lastSeenAt !== 'number' || !Number.isFinite(lastSeenAt)) return null;
  return { ...parsed.base, lastSeenAt };
}

function parseSchedule(raw: unknown): BotSchedule | null {
  const record = asRecordOrNull(raw);
  if (!record || !isValidBotId(record.id) || !isValidBotId(record.botId)) return null;
  const name = normalizeBotName(record.name);
  const prompt = normalizeBotSchedulePrompt(record.prompt);
  const when = parseBotScheduleWhen(record.when);
  const deliver = parseBotScheduleDeliver(record.deliver);
  if (!name || !prompt || !when || !deliver || typeof record.enabled !== 'boolean') return null;
  const lastRunAt =
    typeof record.lastRunAt === 'number' &&
    Number.isFinite(record.lastRunAt) &&
    record.lastRunAt >= 0
      ? record.lastRunAt
      : undefined;
  const lastStatus =
    typeof record.lastStatus === 'string' &&
    BOT_SCHEDULE_STATUS_SET.has(record.lastStatus as BotScheduleStatus)
      ? (record.lastStatus as BotScheduleStatus)
      : undefined;
  const lastSessionId = isBotRef(record.lastSessionId) ? record.lastSessionId : undefined;
  return {
    id: record.id,
    botId: record.botId,
    name,
    prompt,
    when,
    deliver,
    enabled: record.enabled,
    ...(lastRunAt !== undefined ? { lastRunAt } : {}),
    ...(lastStatus !== undefined ? { lastStatus } : {}),
    ...(lastSessionId !== undefined ? { lastSessionId } : {}),
  };
}

const chatKey = (item: { pluginId: string; chatId: string }) =>
  `${item.pluginId}\u0000${item.chatId}`;

/**
 * 收窄 bots.json：顶层形状不对（不是 version 1 或缺数组）返回 null，调用方按损坏处理；
 * 坏的单条丢弃，重复的 id / 群只留第一条，已允许的群不再留在候选里。永不抛异常。
 */
export function parseBotsData(raw: unknown): BotsData | null {
  const record = asRecordOrNull(raw);
  if (
    record?.version !== 1 ||
    !Array.isArray(record.bots) ||
    !Array.isArray(record.chats) ||
    !Array.isArray(record.candidates)
  ) {
    return null;
  }
  const bots: Bot[] = [];
  for (const item of record.bots) {
    const bot = parseBot(item);
    if (bot && !bots.some((other) => other.id === bot.id)) bots.push(bot);
  }
  const seen = new Set<string>();
  const chats: BotChat[] = [];
  for (const item of record.chats) {
    const chat = parseChat(item);
    if (!chat || seen.has(chatKey(chat))) continue;
    seen.add(chatKey(chat));
    chats.push(chat);
  }
  const candidates: BotCandidate[] = [];
  for (const item of record.candidates) {
    const candidate = parseCandidate(item);
    if (!candidate || seen.has(chatKey(candidate))) continue;
    seen.add(chatKey(candidate));
    candidates.push(candidate);
  }
  let schedules: BotSchedule[] | undefined;
  if (Array.isArray(record.schedules)) {
    schedules = [];
    const seenScheduleIds = new Set<string>();
    for (const item of record.schedules) {
      const schedule = parseSchedule(item);
      if (!schedule || seenScheduleIds.has(schedule.id)) continue;
      seenScheduleIds.add(schedule.id);
      schedules.push(schedule);
    }
  }
  return {
    version: 1,
    bots,
    chats,
    candidates: candidates.slice(-MAX_BOT_CANDIDATES),
    ...(schedules !== undefined ? { schedules } : {}),
  };
}
