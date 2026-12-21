import type { Locale } from '@shared/i18n';
import type { UsageDay, UsageWorkspace } from '@shared/types/usage';
import type { WorkspaceSummary } from '@shared/types/workspace';

const UNITS = ['', 'K', 'M', 'B', 'T'];
const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export type IntensityLevel = 0 | 1 | 2 | 3 | 4;
export const INTENSITY_DAYS = 84;

export interface IntensityCell {
  day: UsageDay;
  level: IntensityLevel;
  isBest: boolean;
}

export function formatCompact(value: number): string {
  if (!Number.isFinite(value)) return '—';
  let amount = Math.abs(value);
  let unit = 0;
  while (amount >= 1000 && unit < UNITS.length - 1) {
    amount /= 1000;
    unit += 1;
  }
  // Avoid rounding 999.99K to 1000K.
  if (unit > 0 && Number(amount.toFixed(1)) >= 1000 && unit < UNITS.length - 1) {
    amount /= 1000;
    unit += 1;
  }
  const number = unit === 0 ? Math.round(amount) : Number(amount.toFixed(1));
  return `${value < 0 ? '-' : ''}${number}${UNITS[unit]}`;
}

export function formatCost(value: number): string {
  return Number.isFinite(value) ? `$${value.toFixed(2)}` : '—';
}

export function formatPercent(value: number): string {
  return Number.isFinite(value) ? `${Number((value * 100).toFixed(1))}%` : '—';
}

export function formatDuration(milliseconds: number): string {
  if (!Number.isFinite(milliseconds)) return '—';
  const minutes = Math.floor(Math.max(0, milliseconds) / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

export function formatChange(current: number, previous: number): string {
  if (previous <= 0 || !Number.isFinite(current) || !Number.isFinite(previous)) return '—';
  const percent = Math.round(((current - previous) / previous) * 1000) / 10;
  return `${percent > 0 ? '+' : ''}${percent}%`;
}

/** 格式化 YYYY-MM-DD 为紧凑月日：「11月24日」/「Nov 24」 */
export function formatShortCalendarDate(dateStr: string, locale: Locale): string {
  const parts = dateStr.split('-');
  if (parts.length !== 3) return dateStr;
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return dateStr;
  }
  if (locale === 'zh-CN') return `${month}月${day}日`;
  return `${MONTH_NAMES[month - 1]} ${day}`;
}

/** 生成近期每日强度热力图矩阵（0..4 档）并标记峰值日（并列取最近一天） */
export function buildIntensityGrid(
  days: readonly UsageDay[],
  count = INTENSITY_DAYS
): { cells: IntensityCell[]; bestDay: UsageDay | null } {
  const slice = days.slice(-count);
  if (slice.length === 0) return { cells: [], bestDay: null };

  const hasTokens = slice.some((day) => day.totalTokens > 0);
  const scoreOf = (day: UsageDay) => (hasTokens ? day.totalTokens : day.messages);
  const maxScore = Math.max(0, ...slice.map(scoreOf));

  let bestDay: UsageDay | null = null;
  if (maxScore > 0) {
    for (let i = slice.length - 1; i >= 0; i -= 1) {
      const candidate = slice[i];
      if (candidate && scoreOf(candidate) === maxScore) {
        bestDay = candidate;
        break;
      }
    }
  }

  const cells: IntensityCell[] = slice.map((day) => {
    const score = scoreOf(day);
    let level: IntensityLevel = 0;
    if (score <= 0) {
      if (hasTokens && day.messages > 0) level = 1;
    } else {
      const ratio = score / maxScore;
      level = ratio > 0.75 ? 4 : ratio > 0.5 ? 3 : ratio > 0.25 ? 2 : 1;
    }
    return {
      day,
      level,
      isBest: bestDay !== null && day.date === bestDay.date,
    };
  });

  return { cells, bestDay };
}

/** 过滤用量页「按工作区」统计里的 Bot 私有隐藏工作区 */
export function filterUsageWorkspaces(
  byWorkspace: readonly UsageWorkspace[],
  workspaces: readonly Pick<WorkspaceSummary, 'id' | 'hidden'>[]
): UsageWorkspace[] {
  const hiddenIds = new Set(
    workspaces.filter((workspace) => workspace.hidden).map((workspace) => workspace.id)
  );
  if (hiddenIds.size === 0) return [...byWorkspace];
  return byWorkspace.filter(
    (workspace) => !workspace.workspaceId || !hiddenIds.has(workspace.workspaceId)
  );
}
