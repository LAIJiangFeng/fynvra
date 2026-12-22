import type { UsageDay } from '@shared/types/usage';
import { describe, expect, it } from 'vitest';
import {
  buildIntensityGrid,
  filterUsageWorkspaces,
  formatChange,
  formatCompact,
  formatCost,
  formatDuration,
  formatShortCalendarDate,
} from './usageFormat';

function day(date: string, totalTokens: number, messages = 0): UsageDay {
  return {
    date,
    cost: totalTokens * 0.000001,
    totalTokens,
    activeMs: messages * 10_000,
    sessions: messages > 0 ? 1 : 0,
    messages,
  };
}

describe('usage formatters', () => {
  it.each([
    [0, '0'],
    [123, '123'],
    [1000, '1K'],
    [91600, '91.6K'],
    [1200000, '1.2M'],
    [999999, '1M'],
    [2500000000, '2.5B'],
  ] as const)('formats compact counts %s', (input, output) => {
    expect(formatCompact(input)).toBe(output);
  });
  it('formats dollars and durations', () => {
    expect(formatCost(0)).toBe('$0.00');
    expect(formatCost(0.1)).toBe('$0.10');
    expect(formatCost(1.239)).toBe('$1.24');
    expect(formatDuration(0)).toBe('0m');
    expect(formatDuration(59_999)).toBe('0m');
    expect(formatDuration(83 * 60_000)).toBe('1h 23m');
    expect(formatDuration(48 * 60 * 60_000)).toBe('48h 0m');
  });
  it('compares against a previous period, including zero and tiny changes', () => {
    expect(formatChange(10, 0)).toBe('—');
    expect(formatChange(0, 0)).toBe('—');
    expect(formatChange(150, 100)).toBe('+50%');
    expect(formatChange(1, 3)).toBe('-66.7%');
    expect(formatChange(0, 10)).toBe('-100%');
    expect(formatChange(100, 100)).toBe('0%');
    expect(formatChange(99.999, 100)).toBe('0%');
  });
  it('does not display invalid numeric values', () => {
    expect(formatCompact(NaN)).toBe('—');
    expect(formatCost(Infinity)).toBe('—');
    expect(formatDuration(NaN)).toBe('—');
    expect(formatChange(Infinity, 2)).toBe('—');
  });
  it('formats short calendar dates for zh-CN and en', () => {
    expect(formatShortCalendarDate('2026-11-24', 'zh-CN')).toBe('11月24日');
    expect(formatShortCalendarDate('2026-12-09', 'zh-CN')).toBe('12月9日');
    expect(formatShortCalendarDate('2026-11-24', 'en')).toBe('Nov 24');
    expect(formatShortCalendarDate('2026-12-09', 'en')).toBe('Dec 9');
    expect(formatShortCalendarDate('invalid', 'zh-CN')).toBe('invalid');
  });
});

describe('buildIntensityGrid', () => {
  it('handles empty days', () => {
    expect(buildIntensityGrid([])).toEqual({ cells: [], bestDay: null });
  });

  it('computes 0..4 levels from token activity and marks the latest peak day', () => {
    const days = [
      day('2026-11-20', 0, 0),
      day('2026-11-21', 200, 3),
      day('2026-11-22', 400, 4),
      day('2026-11-23', 600, 5),
      day('2026-11-24', 1000, 8),
      day('2026-11-25', 1000, 9),
      day('2026-11-26', 0, 2),
    ];
    const grid = buildIntensityGrid(days, 10);
    expect(grid.bestDay?.date).toBe('2026-11-25');
    expect(grid.cells.map((c) => [c.day.date, c.level, c.isBest])).toEqual([
      ['2026-11-20', 0, false],
      ['2026-11-21', 1, false],
      ['2026-11-22', 2, false],
      ['2026-11-23', 3, false],
      ['2026-11-24', 4, false],
      ['2026-11-25', 4, true],
      ['2026-11-26', 1, false],
    ]);
  });

  it('falls back to message count when all token counts are zero', () => {
    const days = [day('2026-12-07', 0, 0), day('2026-12-08', 0, 5), day('2026-12-09', 0, 10)];
    const grid = buildIntensityGrid(days, 10);
    expect(grid.bestDay?.date).toBe('2026-12-09');
    expect(grid.cells.map((c) => c.level)).toEqual([0, 2, 4]);
  });
});

describe('filterUsageWorkspaces', () => {
  it('过滤 Bot 私有隐藏工作区，保留可见工作区与未归属项', () => {
    const byWorkspace = [
      { workspaceId: 'ws-1', name: 'Repo', totalTokens: 100, cost: 0.1 },
      { workspaceId: 'ws-hidden', name: 'SoloBot', totalTokens: 200, cost: 0.2 },
      { workspaceId: null, name: null, totalTokens: 50, cost: 0.05 },
    ];
    const workspaces = [{ id: 'ws-1' }, { id: 'ws-hidden', hidden: true as const }];
    expect(filterUsageWorkspaces(byWorkspace, workspaces).map((w) => w.workspaceId)).toEqual([
      'ws-1',
      null,
    ]);
  });
});
