import type { Role } from '@fynvra/core';
import { isOrchestrationNoticeText, splitChatFiles } from '@shared/types/chat';
import type { T } from '../../i18n';
import type { TimelineMessage } from '../../stores/sessions/reducer';
import type { TimelineRow } from '../../stores/sessions/timeline';
import { summarizeOrchestrationNotice, type WorkerIdentitySource } from './orchestrationNotice';

export const MAX_NAV_TICKS = 22;

export interface UserNavEntry {
  ordinal: number;
  messageId: string;
  preview: string;
  timeText: string;
  turnStartIndex: number;
  targetRowIndex: number;
  folded: boolean;
  /** 是否为系统投递的 Worker 编排通知消息 */
  fromWorker: boolean;
  /** 识别出的 Worker 身份短标签（如 `开发工程师 · 主栈应用对齐端口`） */
  workerLabel?: string;
  /** 编排通知去除身份前缀后的动作与正文预览 */
  detailPreview?: string;
  /** 该条 Worker 通知是否来自工作流 */
  isWorkflow?: boolean;
}

export interface NavTick {
  entry: UserNavEntry;
  active: boolean;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** 导航列表右侧的紧凑时间：当天 1:10，同一年 03-24，跨年 2025-12-31 */
export function formatNavTime(timestamp: number, now: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
  const at = new Date(timestamp);
  const today = new Date(now);
  const day = `${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}`;
  if (at.getFullYear() !== today.getFullYear()) return `${at.getFullYear()}-${day}`;
  if (at.getMonth() === today.getMonth() && at.getDate() === today.getDate()) {
    return `${at.getHours()}:${pad2(at.getMinutes())}`;
  }
  return day;
}

/** 用户消息单行摘要；编排唤醒通知输出本地化摘要，纯图片或附件时使用占位文案 */
export function summarizeUserMessage(
  message: Pick<TimelineMessage, 'text' | 'images'>,
  t: T,
  identityOrTitles?: WorkerIdentitySource | null,
  roles?: readonly Pick<Role, 'id' | 'name'>[]
): string {
  const noticeSummary = summarizeOrchestrationNotice(message.text, t, identityOrTitles, roles);
  if (noticeSummary) return noticeSummary.summaryLine;
  const { text, files } = splitChatFiles(message.text);
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed) return collapsed;
  if (message.images && message.images.length > 0) return t('chat.imageOnly');
  if (files.length > 0) {
    return t('chat.fileOnly', { names: files.map((file) => file.name).join(', ') });
  }
  return t('chat.message');
}

function buildEntryFromMessage(
  message: TimelineMessage,
  ordinal: number,
  turnStartIndex: number,
  targetRowIndex: number,
  folded: boolean,
  now: number,
  t: T,
  identityOrTitles?: WorkerIdentitySource | null,
  roles?: readonly Pick<Role, 'id' | 'name'>[]
): UserNavEntry {
  const noticeSummary = summarizeOrchestrationNotice(message.text, t, identityOrTitles, roles);
  const fromWorker = noticeSummary !== null || isOrchestrationNoticeText(message.text);
  const preview = noticeSummary?.summaryLine ?? summarizeUserMessage(message, t);
  return {
    ordinal,
    messageId: message.id,
    preview,
    timeText: formatNavTime(message.createdAt, now),
    turnStartIndex,
    targetRowIndex,
    folded,
    fromWorker,
    ...(noticeSummary?.workerLabel ? { workerLabel: noticeSummary.workerLabel } : {}),
    ...(noticeSummary?.detailPreview ? { detailPreview: noticeSummary.detailPreview } : {}),
    ...(noticeSummary?.isWorkflow ? { isWorkflow: true } : {}),
  };
}

/** 从时间线行抽取所有可见的用户提问与编排通知条目，记录折叠状态与实际跳转行号 */
export function buildUserNavEntries(
  rows: readonly TimelineRow[],
  t: T,
  now = Date.now(),
  identityOrTitles?: WorkerIdentitySource | null,
  roles?: readonly Pick<Role, 'id' | 'name'>[]
): UserNavEntry[] {
  const entries: UserNavEntry[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row) continue;

    if (row.kind === 'turn') {
      const next = rows[i + 1];
      const expanded = next?.kind === 'user' && next.message.id === row.message.id;
      entries.push(
        buildEntryFromMessage(
          row.message,
          entries.length + 1,
          i,
          expanded ? i + 1 : i,
          !expanded,
          now,
          t,
          identityOrTitles,
          roles
        )
      );
      if (expanded) i += 1;
      continue;
    }

    if (row.kind === 'user') {
      entries.push(
        buildEntryFromMessage(
          row.message,
          entries.length + 1,
          i,
          i,
          false,
          now,
          t,
          identityOrTitles,
          roles
        )
      );
    }
  }
  return entries;
}

/** 根据是否显示 Worker 通知过滤导航条目；隐藏 Worker 时重新从 1 顺序编号并保持跳转行号不变 */
export function selectVisibleUserNavEntries(
  entries: readonly UserNavEntry[],
  includeWorker: boolean
): UserNavEntry[] {
  if (includeWorker) return [...entries];
  return entries
    .filter((entry) => !entry.fromWorker)
    .map((entry, index) => ({ ...entry, ordinal: index + 1 }));
}

/** 根据固定高亮、是否贴底或当前可视首行，判定当前激活的用户消息 */
export function resolveActiveUserEntry(
  entries: readonly UserNavEntry[],
  options: { startIndex: number; atBottom: boolean; pinnedMessageId?: string | null }
): UserNavEntry | undefined {
  if (entries.length === 0) return undefined;
  if (options.pinnedMessageId) {
    const pinned = entries.find((entry) => entry.messageId === options.pinnedMessageId);
    if (pinned) return pinned;
  }
  if (options.atBottom) return entries.at(-1);
  let active = entries[0];
  for (const entry of entries) {
    if (entry.turnStartIndex <= options.startIndex) active = entry;
    else break;
  }
  return active;
}

/** 按关键词（不区分大小写，匹配摘要或 Worker 身份标签）或精确序号筛选用户消息 */
export function filterUserNavEntries(
  entries: readonly UserNavEntry[],
  query: string
): UserNavEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...entries];
  return entries.filter(
    (entry) =>
      entry.preview.toLowerCase().includes(needle) ||
      (entry.workerLabel?.toLowerCase().includes(needle) ?? false) ||
      (entry.detailPreview?.toLowerCase().includes(needle) ?? false) ||
      String(entry.ordinal) === needle
  );
}

/** 生成右侧刻度条，超出上限时均匀抽样并确保当前激活项必定出现在对应位置 */
export function buildNavTicks(
  entries: readonly UserNavEntry[],
  activeMessageId: string | undefined,
  maxTicks = MAX_NAV_TICKS
): NavTick[] {
  if (entries.length === 0 || maxTicks <= 0) return [];
  const activeIdx = Math.max(
    0,
    entries.findIndex((entry) => entry.messageId === activeMessageId)
  );
  if (maxTicks === 1) {
    const activeEntry = entries[activeIdx];
    return activeEntry ? [{ entry: activeEntry, active: true }] : [];
  }
  if (entries.length <= maxTicks) {
    return entries.map((entry, idx) => ({ entry, active: idx === activeIdx }));
  }

  const lastEntryIdx = entries.length - 1;
  const lastTickIdx = maxTicks - 1;
  const activeTick = Math.round((activeIdx * lastTickIdx) / lastEntryIdx);
  const ticks: NavTick[] = [];

  for (let k = 0; k < maxTicks; k += 1) {
    if (k === activeTick) {
      const entry = entries[activeIdx];
      if (entry) ticks.push({ entry, active: true });
      continue;
    }
    const mappedIdx = Math.round((k * lastEntryIdx) / lastTickIdx);
    const entry = entries[mappedIdx];
    if (entry) ticks.push({ entry, active: false });
  }
  return ticks;
}
