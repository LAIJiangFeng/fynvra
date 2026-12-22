// Bot 的 IPC 视图类型与入参收窄（领域 bots，ARCHITECTURE §7.17）。本文件不得 import Node / Electron。
import {
  type Bot,
  type BotAvatar,
  type BotCandidate,
  type BotChat,
  type BotModel,
  type BotScheduleDeliver,
  type BotScheduleWhen,
  isBotRef,
  isValidBotId,
  isValidRoleId,
  normalizeBotName,
  normalizeBotSchedulePrompt,
  parseBotAvatar,
  parseBotModel,
  parseBotScheduleDeliver,
  parseBotScheduleWhen,
  type ThinkingLevel,
} from '@fynvra/core';
import { asRecord } from '../guards';
import { parseWorkspaceId } from './workspace';

/** Bot 解析到的模型来源：bot 为 Bot 单独配置，role 为角色配置，default 为模型服务里排第一的可用模型 */
export type BotModelSource = 'bot' | 'role' | 'default';

/** Bot 解析到的单个模型描述（不含密钥） */
export interface BotResolvedModel {
  providerId: string;
  modelId: string;
  /** 设置里配置的模型显示名（有的话带上） */
  modelName?: string;
  thinking?: ThinkingLevel;
  fastMode?: boolean;
}

/** `bots:model-info` 返回的模型信息（不含密钥） */
export interface BotModelInfo {
  /** 桌面会话使用的模型 */
  model: BotResolvedModel;
  source: BotModelSource;
  /** Bot 单独选的模型不可用、已退回角色或默认模型时的提示 */
  warning?: string;
  /** 群会话使用的模型（普通 API 模型时与 model 相同；本机 CLI 时回退到第一个可用 API 模型） */
  groupModel?: BotResolvedModel;
  /** 群会话因禁用本机 CLI 而改用 API 模型时为 true */
  groupFallback?: boolean;
}

/** 连接器经 bots.status 上报的错误文本上限 */
export const MAX_BOT_STATUS_ERROR_CHARS = 500;

/** 一个连接器插件（带 bot 权限）的连接状态；状态只在内存里，插件没报过时 connected 为 false */
export interface BotConnectorView {
  pluginId: string;
  name: string;
  connected: boolean;
  error?: string;
}

/** Bot 当前生效目录的状态（路径只由 Main 推导） */
export interface BotDirInfo {
  path: string;
  custom: boolean;
  exists: boolean;
}

/** Bot 当前生效的工作文件夹状态（路径只由 Main 推导） */
export type BotWorkDirInfo = BotDirInfo;

/** 选择目录类 IPC 的结果 */
export type ChooseBotDirResult =
  | { ok: true; canceled: true }
  | { ok: true; canceled?: false; path: string }
  | { ok: false; error: string };

/** `bots:choose-work-dir` 的结果 */
export type ChooseBotWorkDirResult = ChooseBotDirResult;

/** `bots:list` 的结果：全部 Bot、默认群聊 Bot id、群与候选、各连接器状态与工作文件夹状态 */
export interface BotsView {
  bots: Bot[];
  defaultBotId?: string;
  chats: BotChat[];
  candidates: BotCandidate[];
  connectors: BotConnectorView[];
  /** 按 botId 映射当前生效的工作文件夹信息 */
  workDirs?: Record<string, BotWorkDirInfo>;
}

export interface BotCreateInput {
  name: string;
  roleId: string;
  /** null 表示独立 Bot（由 Main 创建私有目录工作区） */
  workspaceId?: string | null;
  avatar?: BotAvatar;
  /** 允许在飞书 / Telegram 群聊里使用 */
  groups?: boolean;
}

/** workspaceId 为 null 时切回独立模式；avatar 为 null 时恢复默认头像；model 为 null 时改回跟随角色；不带的字段不改 */
export interface BotUpdateInput {
  id: string;
  name?: string;
  roleId?: string;
  workspaceId?: string | null;
  avatar?: BotAvatar | null;
  /** 允许或关闭在群聊里使用 */
  groups?: boolean;
  /** 单独指定的模型；为 null 时清除并改回跟随角色 */
  model?: BotModel | null;
}

export interface BotChatRefInput {
  pluginId: string;
  chatId: string;
}

export interface BotAllowCandidateInput extends BotChatRefInput {
  botId: string;
}

export interface BotChatBotInput extends BotChatRefInput {
  botId: string;
  joined: boolean;
}

export interface BotSchedulesListInput {
  botId?: string;
}

export interface BotScheduleSaveInput {
  id?: string;
  botId: string;
  name: string;
  prompt: string;
  when: BotScheduleWhen;
  deliver: BotScheduleDeliver;
  enabled: boolean;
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

/** 收窄头像入参并拒绝多余键 */
function parseStrictBotAvatar(raw: unknown): BotAvatar | null {
  const record = asRecord(raw);
  if (!record) return null;
  const keys =
    record.kind === 'preset'
      ? ['kind', 'id', 'color']
      : record.kind === 'image'
        ? ['kind', 'dataUrl', 'color']
        : null;
  if (!keys || !strict(record, keys)) return null;
  return parseBotAvatar(record);
}

/** `{ name, roleId, workspaceId?: string | null, avatar?, groups? }` */
export function parseBotCreateInput(raw: unknown): BotCreateInput | null {
  const record = strict(raw, ['name', 'roleId', 'workspaceId', 'avatar', 'groups']);
  const name = normalizeBotName(record?.name);
  if (!record || !name || !isValidRoleId(record.roleId)) return null;
  const input: BotCreateInput = { name, roleId: record.roleId };
  if (record.workspaceId !== undefined) {
    if (record.workspaceId === null) input.workspaceId = null;
    else {
      const workspaceId = parseWorkspaceId(record.workspaceId);
      if (!workspaceId) return null;
      input.workspaceId = workspaceId;
    }
  }
  if (record.avatar !== undefined) {
    const avatar = parseStrictBotAvatar(record.avatar);
    if (!avatar) return null;
    input.avatar = avatar;
  }
  if (record.groups !== undefined) {
    if (typeof record.groups !== 'boolean') return null;
    input.groups = record.groups;
  }
  return input;
}

/** `{ id, name?, roleId?, workspaceId?: string | null, avatar?: BotAvatar | null, groups?, model?: BotModel | null }`，至少改一项 */
export function parseBotUpdateInput(raw: unknown): BotUpdateInput | null {
  const record = strict(raw, ['id', 'name', 'roleId', 'workspaceId', 'avatar', 'groups', 'model']);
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
  if (record.avatar !== undefined) {
    if (record.avatar === null) input.avatar = null;
    else {
      const avatar = parseStrictBotAvatar(record.avatar);
      if (!avatar) return null;
      input.avatar = avatar;
    }
  }
  if (record.groups !== undefined) {
    if (typeof record.groups !== 'boolean') return null;
    input.groups = record.groups;
  }
  if (record.model !== undefined) {
    if (record.model === null) input.model = null;
    else {
      const model = parseBotModel(record.model, true);
      if (!model) return null;
      input.model = model;
    }
  }
  return Object.keys(input).length > 1 ? input : null;
}

/** `{ id }` */
export function parseBotIdInput(raw: unknown): { id: string } | null {
  const record = strict(raw, ['id']);
  return record && isValidBotId(record.id) ? { id: record.id } : null;
}

/** `{ id: string | null }`（设置或清除默认群聊 Bot） */
export function parseBotDefaultInput(raw: unknown): { id: string | null } | null {
  const record = strict(raw, ['id']);
  if (!record) return null;
  if (record.id === null) return { id: null };
  return isValidBotId(record.id) ? { id: record.id } : null;
}

/** `{ pluginId, chatId }` */
export function parseBotChatRefInput(raw: unknown): BotChatRefInput | null {
  const record = strict(raw, ['pluginId', 'chatId']);
  return record && isBotRef(record.pluginId) && isBotRef(record.chatId)
    ? { pluginId: record.pluginId, chatId: record.chatId }
    : null;
}

/** `{ pluginId, chatId, botId }`（允许候选群并把指定 Bot 加入其中） */
export function parseBotAllowCandidateInput(raw: unknown): BotAllowCandidateInput | null {
  const record = strict(raw, ['pluginId', 'chatId', 'botId']);
  if (!record || !isValidBotId(record.botId)) return null;
  const ref = parseBotChatRefInput({ pluginId: record.pluginId, chatId: record.chatId });
  return ref && { ...ref, botId: record.botId };
}

/** `{ pluginId, chatId, botId, joined }`（把 Bot 加入群或从群里移除） */
export function parseBotChatBotInput(raw: unknown): BotChatBotInput | null {
  const record = strict(raw, ['pluginId', 'chatId', 'botId', 'joined']);
  if (!record || !isValidBotId(record.botId) || typeof record.joined !== 'boolean') return null;
  const ref = parseBotChatRefInput({ pluginId: record.pluginId, chatId: record.chatId });
  return ref && { ...ref, botId: record.botId, joined: record.joined };
}

/** 无参、`{}` 或 `{ botId }` */
export function parseBotSchedulesListInput(raw: unknown): BotSchedulesListInput | null {
  if (raw === undefined) return {};
  const record = strict(raw, ['botId']);
  if (!record) return null;
  if (record.botId === undefined) return {};
  return isValidBotId(record.botId) ? { botId: record.botId } : null;
}

/** `{ id?, botId, name, prompt, when, deliver, enabled }`，拒绝多余键与运行态字段 */
export function parseBotScheduleSaveInput(raw: unknown): BotScheduleSaveInput | null {
  const record = strict(raw, ['id', 'botId', 'name', 'prompt', 'when', 'deliver', 'enabled']);
  if (!record || !isValidBotId(record.botId) || typeof record.enabled !== 'boolean') return null;
  if (record.id !== undefined && !isValidBotId(record.id)) return null;
  const name = normalizeBotName(record.name);
  const prompt = normalizeBotSchedulePrompt(record.prompt);
  const when = parseBotScheduleWhen(record.when, true);
  const deliver = parseBotScheduleDeliver(record.deliver, true);
  if (!name || !prompt || !when || !deliver) return null;
  return {
    ...(record.id !== undefined ? { id: record.id } : {}),
    botId: record.botId,
    name,
    prompt,
    when,
    deliver,
    enabled: record.enabled,
  };
}

/** `{ id }`（定时任务 id） */
export function parseBotScheduleIdInput(raw: unknown): { id: string } | null {
  const record = strict(raw, ['id']);
  return record && isValidBotId(record.id) ? { id: record.id } : null;
}
