import { ASSISTANT_ROLE_ID } from '../roles/builtin';
import { isValidRoleId } from '../roles/parseRole';
import type { Bot, BotCandidate, BotChat, BotChatType } from '../types';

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

const BOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** `userData/bots.json` 的内容。chats / candidates 只属于内置小助理。 */
export interface BotsData {
  version: 1;
  bots: Bot[];
  chats: BotChat[];
  candidates: BotCandidate[];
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

function parseBot(raw: unknown): Bot | null {
  const record = asRecordOrNull(raw);
  if (!record || !isValidBotId(record.id) || !isValidRoleId(record.roleId)) return null;
  const name = normalizeBotName(record.name);
  if (!name) return null;
  const { workspaceId } = record;
  if (workspaceId !== undefined && !isBotRef(workspaceId)) return null;
  return {
    id: record.id,
    name,
    roleId: record.roleId,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    // 内置身份按 id 判定，不信任文件里的标记
    ...(record.id === ASSISTANT_BOT_ID ? { builtin: true as const } : {}),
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
  return { version: 1, bots, chats, candidates: candidates.slice(-MAX_BOT_CANDIDATES) };
}
