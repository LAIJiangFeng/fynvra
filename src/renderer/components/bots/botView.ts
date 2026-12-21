// Bot 分区的纯逻辑：会话按 Bot 分组 / 过滤、群会话判断、表单校验与按钮可用状态。不 import 组件与 window。
import {
  BOT_AVATAR_PRESETS,
  type Bot,
  type BotAvatar,
  type BotChat,
  MAX_BOT_NAME_CHARS,
  normalizeBotName,
  resolveBotAvatar,
  sameBotAvatar,
} from '@fynvra/core';
import type { BotUpdateInput } from '@shared/types/bots';
import type { SessionSummary } from '@shared/types/chat';
import type { WorkspaceSummary } from '@shared/types/workspace';

/**
 * 仍存在的 Bot 的 id。Bot 列表还没读到时返回 null：先把带 bot 的会话都当成 Bot 的，免得在工作区列表里闪一下；
 * 读取失败时传空列表，会话全部回到工作区列表，不会找不到
 */
export function knownBotIds(bots: readonly Bot[] | null): ReadonlySet<string> | null {
  return bots ? new Set(bots.map((bot) => bot.id)) : null;
}

/** 从 Bots store 状态推导仍存在的 Bot id；未加载为 null，加载失败按空集处理 */
export function botIdsOf(state: {
  view: { bots: readonly Pick<Bot, 'id'>[] } | null;
  error?: string | null;
}): ReadonlySet<string> | null {
  return state.view
    ? new Set(state.view.bots.map((bot) => bot.id))
    : state.error
      ? new Set()
      : null;
}

/** 会话归 Bot 分区显示：带 bot，且该 Bot 还在（Bot 已删的会话回到工作区列表） */
export function ownedByBot(
  session: Pick<SessionSummary, 'bot'>,
  botIds: ReadonlySet<string> | null
): boolean {
  return session.bot !== undefined && (botIds === null || botIds.has(session.bot.id));
}

/** 工作区会话列表里显示的会话；没有要去掉的时原样返回（引用不变，列表不重渲染） */
export function workspaceSessions(
  sessions: SessionSummary[],
  botIds: ReadonlySet<string> | null
): SessionSummary[] {
  return sessions.some((session) => ownedByBot(session, botIds))
    ? sessions.filter((session) => !ownedByBot(session, botIds))
    : sessions;
}

/** 某个 Bot 的会话（跨工作区收集，不含归档），最近更新的在前 */
export function sessionsOfBot(
  lists: Readonly<Record<string, readonly SessionSummary[]>>,
  botId: string
): SessionSummary[] {
  return Object.values(lists)
    .flat()
    .filter((session) => session.bot?.id === botId)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 还没加载过会话列表的工作区：展开 Bot 时补加载，Bot 换过工作区后旧工作区里的会话也能收集到 */
export function unloadedWorkspaceIds(
  workspaceIds: readonly string[],
  lists: Readonly<Record<string, unknown>>
): string[] {
  return workspaceIds.filter((id) => !(id in lists));
}

/** Bot 的群会话：桌面端只读 */
export function isGroupSession(session: Pick<SessionSummary, 'bot'> | undefined): boolean {
  return session?.bot?.chat !== undefined;
}

/** 群会话显示的群名；找不到对应的群（已移除）时为 undefined，调用方退回会话标题 */
export function groupChatTitle(
  session: Pick<SessionSummary, 'bot'>,
  chats: readonly BotChat[]
): string | undefined {
  const chat = session.bot?.chat;
  if (!chat) return undefined;
  return chats.find((item) => item.pluginId === chat.pluginId && item.chatId === chat.chatId)
    ?.title;
}

/** 指定 Bot 已加入的群 / 私聊列表 */
export function joinedChatsOfBot(chats: readonly BotChat[], botId: string): BotChat[] {
  return chats.filter((chat) => chat.botIds.includes(botId));
}

/** 新建 / 编辑表单；workspaceId 空字符串表示没选 */
export interface BotForm {
  name: string;
  roleId: string;
  workspaceId: string;
  avatar?: BotAvatar | null;
  groups?: boolean;
}

/** 在预设头像列表中按步长循环切换下标 */
export function stepBotAvatarPreset(index: number, delta: -1 | 1): number {
  const count = BOT_AVATAR_PRESETS.length;
  return (((index + delta) % count) + count) % count;
}

/** 当前选中的会话若属于仍存在的 Bot，返回它的 botId；Bot 列表尚未加载时暂认 session.bot.id */
export function botIdOfSession(
  session: Pick<SessionSummary, 'bot'> | undefined,
  bots: readonly Pick<Bot, 'id'>[] | null
): string | undefined {
  const botId = session?.bot?.id;
  if (!botId) return undefined;
  if (bots && !bots.some((bot) => bot.id === botId)) return undefined;
  return botId;
}

/** 角色名用作 Bot 默认名时的规范化：去首尾空白并截断到 MAX_BOT_NAME_CHARS（40）字符 */
export function botNameFromRole(roleName: string): string {
  return roleName.trim().slice(0, MAX_BOT_NAME_CHARS).trimEnd();
}

/**
 * 切换角色时计算 Bot 名称：
 * 当前名称为空（去首尾空白后）或等于切换前角色名时，改为新角色名（截断到 40 字）；否则保留原名称
 */
export function nextBotNameForRoleChange(
  currentName: string,
  prevRoleName: string | undefined,
  nextRoleName: string | undefined
): string {
  const nextDefault = nextRoleName ? botNameFromRole(nextRoleName) : '';
  if (!nextDefault) return currentName;
  const prevDefault = prevRoleName ? botNameFromRole(prevRoleName) : '';
  if (currentName.trim() === '' || (prevDefault !== '' && currentName === prevDefault)) {
    return nextDefault;
  }
  return currentName;
}

/** 表单能否提交：名称 1–40 字符、选了角色 */
export function botFormValid(form: BotForm): boolean {
  return normalizeBotName(form.name) !== null && form.roleId !== '';
}

/** 过滤供用户挑选的可见项目：排除独立 Bot 的 hidden 工作区，并按关键词筛选名称或路径 */
export function filterVisibleWorkspaces(
  workspaces: readonly WorkspaceSummary[],
  query = ''
): WorkspaceSummary[] {
  const visible = workspaces.filter((workspace) => !workspace.hidden);
  const needle = query.trim().toLowerCase();
  if (!needle) return visible;
  return visible.filter(
    (workspace) =>
      workspace.name.toLowerCase().includes(needle) ||
      workspace.displayPath.toLowerCase().includes(needle)
  );
}

/** 编辑 Bot 表单里工作区字段的初始值：独立 Bot（指向 hidden 工作区）记为空串 */
export function initialBotWorkspaceId(
  bot: Pick<Bot, 'workspaceId'>,
  workspaces: readonly Pick<WorkspaceSummary, 'id' | 'hidden'>[]
): string {
  if (!bot.workspaceId) return '';
  return workspaces.find((workspace) => workspace.id === bot.workspaceId)?.hidden
    ? ''
    : bot.workspaceId;
}

/** 编辑时只带改了的字段；切回独立传 null；没改任何东西时返回 null */
export function botUpdateInput(
  bot: Bot,
  form: BotForm,
  workspaces: readonly Pick<WorkspaceSummary, 'id' | 'hidden'>[] = []
): BotUpdateInput | null {
  const input: BotUpdateInput = { id: bot.id };
  const name = normalizeBotName(form.name);
  if (name && name !== bot.name) input.name = name;
  if (form.roleId && form.roleId !== bot.roleId) input.roleId = form.roleId;
  if (form.workspaceId !== initialBotWorkspaceId(bot, workspaces))
    input.workspaceId = form.workspaceId === '' ? null : form.workspaceId;
  if (form.avatar === null) {
    if (bot.avatar !== undefined) input.avatar = null;
  } else if (form.avatar !== undefined && !sameBotAvatar(form.avatar, resolveBotAvatar(bot))) {
    input.avatar = form.avatar;
  }
  if (form.groups !== undefined && form.groups !== Boolean(bot.groups)) {
    input.groups = form.groups;
  }
  return Object.keys(input).length > 1 ? input : null;
}
