// Bot 的 IPC 视图类型与入参收窄（领域 bots，ARCHITECTURE §7.17）。本文件不得 import Node / Electron。
import {
  type Bot,
  type BotCandidate,
  type BotChat,
  isBotRef,
  isValidBotId,
  isValidRoleId,
  normalizeBotName,
} from '@fynvra/core';
import { asRecord } from '../guards';
import { parseWorkspaceId } from './workspace';

/** 连接器经 bots.status 上报的错误文本上限 */
export const MAX_BOT_STATUS_ERROR_CHARS = 500;

/** 一个连接器插件（带 bot 权限）的连接状态；状态只在内存里，插件没报过时 connected 为 false */
export interface BotConnectorView {
  pluginId: string;
  name: string;
  connected: boolean;
  error?: string;
}

/** `bots:list` 的结果：全部 Bot（小助理在前）、小助理的群与候选、各连接器状态 */
export interface BotsView {
  bots: Bot[];
  chats: BotChat[];
  candidates: BotCandidate[];
  connectors: BotConnectorView[];
}

export interface BotCreateInput {
  name: string;
  roleId: string;
  workspaceId?: string;
}

/** workspaceId 为 null 时清除工作区；不带的字段不改 */
export interface BotUpdateInput {
  id: string;
  name?: string;
  roleId?: string;
  workspaceId?: string | null;
}

export interface BotChatRefInput {
  pluginId: string;
  chatId: string;
}

/** 对象且只含给定键 */
function strict(raw: unknown, keys: readonly string[]): Record<string, unknown> | null {
  const record = asRecord(raw);
  return record && Object.keys(record).every((key) => keys.includes(key)) ? record : null;
}

/** 无参或 `{}` */
export function isEmptyBotsArgs(raw: unknown): boolean {
  return raw === undefined || strict(raw, []) !== null;
}

/** `{ name, roleId, workspaceId? }` */
export function parseBotCreateInput(raw: unknown): BotCreateInput | null {
  const record = strict(raw, ['name', 'roleId', 'workspaceId']);
  const name = normalizeBotName(record?.name);
  if (!record || !name || !isValidRoleId(record.roleId)) return null;
  if (record.workspaceId === undefined) return { name, roleId: record.roleId };
  const workspaceId = parseWorkspaceId(record.workspaceId);
  return workspaceId ? { name, roleId: record.roleId, workspaceId } : null;
}

/** `{ id, name?, roleId?, workspaceId?: string | null }`，至少改一项 */
export function parseBotUpdateInput(raw: unknown): BotUpdateInput | null {
  const record = strict(raw, ['id', 'name', 'roleId', 'workspaceId']);
  if (!record || !isValidBotId(record.id)) return null;
  const input: BotUpdateInput = { id: record.id };
  if (record.name !== undefined) {
    const name = normalizeBotName(record.name);
    if (!name) return null;
    input.name = name;
  }
  if (record.roleId !== undefined) {
    if (!isValidRoleId(record.roleId)) return null;
    input.roleId = record.roleId;
  }
  if (record.workspaceId !== undefined) {
    if (record.workspaceId === null) input.workspaceId = null;
    else {
      const workspaceId = parseWorkspaceId(record.workspaceId);
      if (!workspaceId) return null;
      input.workspaceId = workspaceId;
    }
  }
  return Object.keys(input).length > 1 ? input : null;
}

/** `{ id }` */
export function parseBotIdInput(raw: unknown): { id: string } | null {
  const record = strict(raw, ['id']);
  return record && isValidBotId(record.id) ? { id: record.id } : null;
}

/** `{ pluginId, chatId }` */
export function parseBotChatRefInput(raw: unknown): BotChatRefInput | null {
  const record = strict(raw, ['pluginId', 'chatId']);
  return record && isBotRef(record.pluginId) && isBotRef(record.chatId)
    ? { pluginId: record.pluginId, chatId: record.chatId }
    : null;
}

/** `{ pluginId, chatId, active }` */
export function parseBotChatActiveInput(
  raw: unknown
): (BotChatRefInput & { active: boolean }) | null {
  const record = strict(raw, ['pluginId', 'chatId', 'active']);
  if (!record || typeof record.active !== 'boolean') return null;
  const ref = parseBotChatRefInput({ pluginId: record.pluginId, chatId: record.chatId });
  return ref && { ...ref, active: record.active };
}
