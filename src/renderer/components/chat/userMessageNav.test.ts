import type { Message } from '@fynvra/core';
import { appendChatFiles, ORCHESTRATION_NOTICE_PREFIX } from '@shared/types/chat';
import { describe, expect, it } from 'vitest';
import { wakePrompt } from '../../../main/services/agentHost/coordinatorWake';
import { translatorOf } from '../../i18n';
import type { TimelineMessage } from '../../stores/sessions/reducer';
import { buildTimelineRows, type TimelineRow } from '../../stores/sessions/timeline';
import {
  buildNavTicks,
  buildUserNavEntries,
  filterUserNavEntries,
  formatNavTime,
  MAX_NAV_TICKS,
  resolveActiveUserEntry,
  selectVisibleUserNavEntries,
  summarizeUserMessage,
} from './userMessageNav';

const t = translatorOf('zh-CN');

function userMsg(
  id: string,
  text: string,
  createdAt = new Date(2026, 11, 9, 1, 10).getTime(),
  extra?: Partial<TimelineMessage>
): TimelineMessage {
  return {
    id,
    sessionId: 's1',
    role: 'user',
    text,
    toolCalls: [],
    streaming: false,
    createdAt,
    ...extra,
  };
}

function assistantMsg(id: string, text = 'ok', createdAt = 100): TimelineMessage {
  return {
    id,
    sessionId: 's1',
    role: 'assistant',
    text,
    toolCalls: [],
    streaming: false,
    createdAt,
  };
}

describe('formatNavTime', () => {
  const now = new Date(2026, 11, 9, 14, 30).getTime();

  it('当天显示 时:分，同一年显示 月-日，跨年显示 年-月-日', () => {
    expect(formatNavTime(new Date(2026, 11, 9, 1, 5).getTime(), now)).toBe('1:05');
    expect(formatNavTime(new Date(2026, 11, 1, 22, 0).getTime(), now)).toBe('12-01');
    expect(formatNavTime(new Date(2025, 11, 31, 8, 9).getTime(), now)).toBe('2025-12-31');
    expect(formatNavTime(0, now)).toBe('');
  });
});

describe('summarizeUserMessage', () => {
  it('折叠空白字符，并对纯图片或纯文件消息显示占位文案', () => {
    expect(summarizeUserMessage(userMsg('u1', '  第一行\n  第二行  '), t)).toBe('第一行 第二行');
    expect(
      summarizeUserMessage(
        userMsg('u2', '', undefined, {
          images: [{ mimeType: 'image/png', data: 'abc' }],
        }),
        t
      )
    ).toBe(t('chat.imageOnly'));
    expect(
      summarizeUserMessage(
        userMsg('u3', appendChatFiles('', [{ name: 'App.tsx', text: 'code' }])),
        t
      )
    ).toBe(t('chat.fileOnly', { names: 'App.tsx' }));
  });
});

describe('buildUserNavEntries', () => {
  it('未折叠时按出现顺序提取用户提问并记录准确行索引', () => {
    const messages: TimelineMessage[] = [
      assistantMsg('intro', '欢迎'),
      userMsg('u1', '第一个问题'),
      assistantMsg('a1', '回答 1'),
      userMsg('u2', '第二个问题'),
      assistantMsg('a2', '回答 2'),
    ];
    const rows = buildTimelineRows(messages, {
      compactReadonlyTools: true,
      foldHistoryTurns: false,
      openTurns: new Set(),
      lastTurnActive: false,
    });
    const now = new Date(2026, 11, 9, 10, 0).getTime();
    const entries = buildUserNavEntries(rows, t, now);

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      ordinal: 1,
      messageId: 'u1',
      preview: '第一个问题',
      timeText: '1:10',
      turnStartIndex: 1,
      targetRowIndex: 1,
      folded: false,
      fromWorker: false,
    });
    expect(entries[1]).toMatchObject({
      ordinal: 2,
      messageId: 'u2',
      preview: '第二个问题',
      turnStartIndex: 3,
      targetRowIndex: 3,
      folded: false,
      fromWorker: false,
    });
  });

  it('编排唤醒通知标记为 fromWorker 且显示本地化摘要，过滤后重排用户序号并保持原行索引', () => {
    const workerMsg: Message = {
      id: 'm_w1',
      runId: 'run_1',
      dispatchId: 'd_1',
      from: 'session_w1',
      to: 'session_coord',
      type: 'worker_done',
      subject: 'succeeded',
      body: '已实现开关并补充测试。',
      createdAt: 1,
    };
    const wakeText = wakePrompt([workerMsg]);
    expect(wakeText.startsWith(ORCHESTRATION_NOTICE_PREFIX)).toBe(true);

    const messages: TimelineMessage[] = [
      userMsg('u1', '第一项需求'),
      assistantMsg('a1', '收到，已派发'),
      userMsg('w1', wakeText),
      assistantMsg('a2', '已验收合并'),
      userMsg('u2', '第二项需求'),
      assistantMsg('a3', '完成'),
    ];
    const rows = buildTimelineRows(messages, {
      compactReadonlyTools: true,
      foldHistoryTurns: true,
      openTurns: new Set(['u1']),
      lastTurnActive: false,
    });
    const titles = new Map([['d_1', '实现导航过滤']]);
    const allEntries = buildUserNavEntries(rows, t, new Date(2026, 11, 9, 10, 0).getTime(), titles);

    expect(allEntries).toHaveLength(3);
    expect(allEntries[1]).toMatchObject({
      ordinal: 2,
      messageId: 'w1',
      fromWorker: true,
      folded: true,
    });
    expect(allEntries[1]?.preview).toBe('Worker 完成汇报 · 实现导航过滤：已实现开关并补充测试。');
    expect(allEntries[1]?.preview).not.toContain('Fynvra orchestration');

    // 默认隐藏 Worker：仅保留用户消息并重新编号为 1..2，原跳转行索引与折叠态不变
    const ownOnly = selectVisibleUserNavEntries(allEntries, false);
    expect(ownOnly.map((entry) => [entry.ordinal, entry.messageId, entry.targetRowIndex])).toEqual([
      [1, 'u1', 1],
      [2, 'u2', 4],
    ]);

    // 切换开启「含 Worker」：原样返回全部条目并保留准确的跳转行索引
    const withWorker = selectVisibleUserNavEntries(allEntries, true);
    expect(
      withWorker.map((entry) => [
        entry.ordinal,
        entry.messageId,
        entry.targetRowIndex,
        entry.fromWorker,
      ])
    ).toEqual([
      [1, 'u1', 1, false],
      [2, 'w1', 3, true],
      [3, 'u2', 4, false],
    ]);
  });

  it('历史折叠模式下区分未展开与已展开的轮次且不重复计数', () => {
    const messages: TimelineMessage[] = [
      userMsg('u1', '第一轮'),
      assistantMsg('a1', '答 1'),
      userMsg('u2', '第二轮'),
      assistantMsg('a2', '答 2'),
      userMsg('u3', '第三轮'),
      assistantMsg('a3', '答 3'),
    ];
    const rows: TimelineRow[] = buildTimelineRows(messages, {
      compactReadonlyTools: true,
      foldHistoryTurns: true,
      openTurns: new Set(['u2']),
      lastTurnActive: false,
    });

    const entries = buildUserNavEntries(rows, t, new Date(2026, 11, 9, 10, 0).getTime());
    expect(entries.map((entry) => [entry.ordinal, entry.messageId, entry.folded])).toEqual([
      [1, 'u1', true],
      [2, 'u2', false],
      [3, 'u3', false],
    ]);
    expect(entries[0]).toMatchObject({ turnStartIndex: 0, targetRowIndex: 0 });
    expect(entries[1]).toMatchObject({ turnStartIndex: 1, targetRowIndex: 2 });
    expect(entries[2]).toMatchObject({ turnStartIndex: 4, targetRowIndex: 4 });
  });
});

describe('resolveActiveUserEntry', () => {
  const entries = [
    {
      ordinal: 1,
      messageId: 'u1',
      preview: '一',
      timeText: '1:00',
      turnStartIndex: 1,
      targetRowIndex: 1,
      folded: false,
      fromWorker: false,
    },
    {
      ordinal: 2,
      messageId: 'u2',
      preview: '二',
      timeText: '1:05',
      turnStartIndex: 4,
      targetRowIndex: 4,
      folded: false,
      fromWorker: false,
    },
    {
      ordinal: 3,
      messageId: 'u3',
      preview: '三',
      timeText: '1:10',
      turnStartIndex: 8,
      targetRowIndex: 8,
      folded: false,
      fromWorker: false,
    },
  ];

  it('贴底时高亮最后一条；固定选中优先；上滑按可视首行回推', () => {
    expect(resolveActiveUserEntry([], { startIndex: 0, atBottom: true })).toBeUndefined();
    expect(resolveActiveUserEntry(entries, { startIndex: 0, atBottom: true })?.messageId).toBe(
      'u3'
    );
    expect(
      resolveActiveUserEntry(entries, {
        startIndex: 0,
        atBottom: true,
        pinnedMessageId: 'u1',
      })?.messageId
    ).toBe('u1');
    expect(resolveActiveUserEntry(entries, { startIndex: 0, atBottom: false })?.messageId).toBe(
      'u1'
    );
    expect(resolveActiveUserEntry(entries, { startIndex: 5, atBottom: false })?.messageId).toBe(
      'u2'
    );
  });
});

describe('filterUserNavEntries', () => {
  const entries = [
    {
      ordinal: 1,
      messageId: 'u1',
      preview: 'Fix Settings overflow',
      timeText: '1:00',
      turnStartIndex: 0,
      targetRowIndex: 0,
      folded: false,
      fromWorker: false,
    },
    {
      ordinal: 2,
      messageId: 'u2',
      preview: '添加消息导航栏',
      timeText: '1:05',
      turnStartIndex: 2,
      targetRowIndex: 2,
      folded: false,
      fromWorker: false,
    },
  ];

  it('支持关键词大小写无关匹配和序号精确匹配', () => {
    expect(filterUserNavEntries(entries, '  ')).toHaveLength(2);
    expect(filterUserNavEntries(entries, 'settings').map((e) => e.messageId)).toEqual(['u1']);
    expect(filterUserNavEntries(entries, '2').map((e) => e.messageId)).toEqual(['u2']);
  });
});

describe('buildNavTicks', () => {
  function makeEntries(count: number) {
    return Array.from({ length: count }, (_, idx) => ({
      ordinal: idx + 1,
      messageId: `u${idx + 1}`,
      preview: `第 ${idx + 1} 条消息`,
      timeText: '1:10',
      turnStartIndex: idx * 2,
      targetRowIndex: idx * 2,
      folded: false,
      fromWorker: false,
    }));
  }

  it('未超过上限时一一对应并标记激活项', () => {
    const entries = makeEntries(5);
    const ticks = buildNavTicks(entries, 'u3');
    expect(ticks).toHaveLength(5);
    expect(ticks.map((tick) => [tick.entry.messageId, tick.active])).toEqual([
      ['u1', false],
      ['u2', false],
      ['u3', true],
      ['u4', false],
      ['u5', false],
    ]);
  });

  it('超过上限时抽样到最大刻度数，保证 key 唯一且必含当前激活项', () => {
    const entries = makeEntries(30);
    const ticks = buildNavTicks(entries, 'u12');
    expect(ticks).toHaveLength(MAX_NAV_TICKS);
    expect(new Set(ticks.map((tick) => tick.entry.messageId)).size).toBe(MAX_NAV_TICKS);
    expect(ticks.filter((tick) => tick.active).map((tick) => tick.entry.messageId)).toEqual([
      'u12',
    ]);
  });
});
