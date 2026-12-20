// Bot 分区的纯逻辑：会话按 Bot 分组 / 过滤、群会话判断、表单校验与按钮可用状态。不 import 组件与 window。
import {
  BOT_AVATAR_PRESETS,
  type Bot,
  type BotAvatar,
  type BotChat,
  normalizeBotName,
  resolveBotAvatar,
  sameBotAvatar,
} from '@fynvra/core';
import type { BotUpdateInput } from '@shared/types/bots';
import type { SessionSummary } from '@shared/types/chat';

/**
 * 仍存在的 Bot 的 id。Bot 列表还没读到时返回 null：先把带 bot 的会话都当成 Bot 的，免得在工作区列表里闪一下；
 * 读取失败时传空列表，会话全部回到工作区列表，不会找不到
 */
export function knownBotIds(bots: readonly Bot[] | null): ReadonlySet<string> | null {
  return bots ? new Set(bots.map((bot) => bot.id)) : null;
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

/** 小助理的群会话：桌面端只读 */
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

/** 内置小助理不能删 */
export function canRemoveBot(bot: Pick<Bot, 'builtin'>): boolean {
  return bot.builtin !== true;
}

/** 「用于 Bot」：已经用着这个角色的 Bot 不用再设 */
export function canApplyRole(bot: Pick<Bot, 'roleId'>, roleId: string): boolean {
  return bot.roleId !== roleId;
}

/** 新建 / 编辑表单；workspaceId 空字符串表示没选 */
export interface BotForm {
  name: string;
  roleId: string;
  workspaceId: string;
  avatar?: BotAvatar | null;
}

/** 在预设头像列表中按步长循环切换下标 */
export function stepBotAvatarPreset(index: number, delta: -1 | 1): number {
  const count = BOT_AVATAR_PRESETS.length;
  return (((index + delta) % count) + count) % count;
}

/** 表单能否提交：名称 1–40 字符、选了角色；新建时工作区必选 */
export function botFormValid(form: BotForm, creating: boolean): boolean {
  return (
    normalizeBotName(form.name) !== null &&
    form.roleId !== '' &&
    (!creating || form.workspaceId !== '')
  );
}

/** 编辑时只带改了的字段；清空工作区传 null；没改任何东西时返回 null */
export function botUpdateInput(bot: Bot, form: BotForm): BotUpdateInput | null {
  const input: BotUpdateInput = { id: bot.id };
  const name = normalizeBotName(form.name);
  if (name && name !== bot.name) input.name = name;
  if (form.roleId && form.roleId !== bot.roleId) input.roleId = form.roleId;
  if (form.workspaceId !== (bot.workspaceId ?? ''))
    input.workspaceId = form.workspaceId === '' ? null : form.workspaceId;
  if (form.avatar === null) {
    if (bot.avatar !== undefined) input.avatar = null;
  } else if (form.avatar !== undefined && !sameBotAvatar(form.avatar, resolveBotAvatar(bot))) {
    input.avatar = form.avatar;
  }
  return Object.keys(input).length > 1 ? input : null;
}
