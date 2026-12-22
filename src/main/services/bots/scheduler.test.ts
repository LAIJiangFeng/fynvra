import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Bot, type BotChat, type BotSchedule, defaultBotConfig } from '@fynvra/core';
import type { SessionSummary } from '@shared/types/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionObserver } from '../agentHost/agentHost';
import type { DesktopNotification } from '../notifications/notifier';
import {
  createBotScheduler,
  formatScheduleSessionTitle,
  nextScheduleRunAt,
  UNATTENDED_SCHEDULE_NOTICE,
} from './scheduler';
import { createBotStore } from './store';

const SECRET = 'sched-secret-token-987654321';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fynvra-bot-sched-'));
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

function localMs(year: number, month: number, day: number, hour: number, minute: number): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

describe('nextScheduleRunAt 时间计算', () => {
  it('每天模式：当天未过则今天运行，已过或正好等于当前时间则跨天到明天', () => {
    const morning = localMs(2026, 6, 15, 8, 59);
    const exact = localMs(2026, 6, 15, 9, 0);
    const late = localMs(2026, 6, 15, 23, 30);
    const when = { kind: 'daily' as const, time: '09:00' };

    expect(nextScheduleRunAt(when, morning)).toBe(localMs(2026, 6, 15, 9, 0));
    expect(nextScheduleRunAt(when, exact)).toBe(localMs(2026, 6, 16, 9, 0));
    expect(nextScheduleRunAt(when, late)).toBe(localMs(2026, 6, 16, 9, 0));
  });

  it('每个工作日模式：周五过后跳过周六周日，跨周到下周一', () => {
    // 2026-06-19 是周五
    const fridayAfter = localMs(2026, 6, 19, 9, 1);
    const saturday = localMs(2026, 6, 20, 8, 0);
    const sunday = localMs(2026, 6, 21, 8, 0);
    const when = { kind: 'daily' as const, time: '09:00', weekdays: [1, 2, 3, 4, 5] };

    // 2026-06-22 是下周一
    const monday = localMs(2026, 6, 22, 9, 0);
    expect(nextScheduleRunAt(when, fridayAfter)).toBe(monday);
    expect(nextScheduleRunAt(when, saturday)).toBe(monday);
    expect(nextScheduleRunAt(when, sunday)).toBe(monday);
  });

  it('指定每周几模式：命中本周或跨周到下一周对应星期', () => {
    // 2026-06-17 是周三（3），指定周三与周日（0）
    const wedBefore = localMs(2026, 6, 17, 17, 59);
    const wedAfter = localMs(2026, 6, 17, 18, 0);
    const monAfterSun = localMs(2026, 6, 22, 10, 0);
    const when = { kind: 'daily' as const, time: '18:00', weekdays: [0, 3] };

    expect(nextScheduleRunAt(when, wedBefore)).toBe(localMs(2026, 6, 17, 18, 0));
    expect(nextScheduleRunAt(when, wedAfter)).toBe(localMs(2026, 6, 21, 18, 0));
    expect(nextScheduleRunAt(when, monAfterSun)).toBe(localMs(2026, 6, 24, 18, 0));
  });

  it('间隔模式：从当前时间或上一次计划时间步进，落后时跳过错过的周期不补跑', () => {
    const start = localMs(2026, 6, 15, 10, 0);
    const when = { kind: 'interval' as const, minutes: 30 };

    const first = nextScheduleRunAt(when, start);
    expect(first).toBe(localMs(2026, 6, 15, 10, 30));

    // 正常推进（10:30:05 触发，下一次仍落在 11:00）
    expect(nextScheduleRunAt(when, first + 5_000, first)).toBe(localMs(2026, 6, 15, 11, 0));

    // 错过多个周期（如 12:10 醒来），不补跑，从 12:10 + 30m 算
    const wake = localMs(2026, 6, 15, 12, 10);
    expect(nextScheduleRunAt(when, wake, first)).toBe(wake + 30 * 60_000);
  });

  it('formatScheduleSessionTitle 按本地时间拼装 <计划名> · <MM-DD HH:mm>', () => {
    expect(formatScheduleSessionTitle('晨报', localMs(2026, 6, 5, 9, 7))).toBe(
      '晨报 · 06-05 09:07'
    );
  });
});

interface PendingPrompt {
  sessionId: string;
  text: string;
  finish(reply: string): void;
  fail(message?: string): void;
}

function setupScheduler(
  options: {
    initialNow?: number;
    bots?: Bot[];
    chats?: BotChat[];
    schedules?: BotSchedule[];
    autoReply?: (text: string) => string;
    runTimeoutMs?: number;
    localInfo?: () => Promise<{ paths: readonly string[] }>;
  } = {}
) {
  const clock = { now: options.initialNow ?? localMs(2026, 6, 15, 8, 59) };
  const store = createBotStore({ filePath: join(dir, 'bots.json') });
  const observers = new Set<SessionObserver>();
  const sessions: SessionSummary[] = [];
  const pendingPrompts: PendingPrompt[] = [];
  const unattendedHistory: Array<{ sessionId: string; enabled: boolean }> = [];
  const notifications: DesktopNotification[] = [];
  const emitted: Array<{ pluginId: string; event: string; payload: unknown }> = [];
  let seq = 0;

  const emitEvent = (sessionId: string, event: Record<string, unknown>) => {
    for (const observer of observers) {
      observer.event?.({ sessionId, event: { seq: 1, ...event } } as never);
    }
  };

  const agentHost = {
    prompt: vi.fn(async (sessionId: string, text: string) => {
      const session = sessions.find((item) => item.id === sessionId);
      if (!session) return { ok: false as const, error: 'session not found' };
      session.status = 'running';
      const item: PendingPrompt = {
        sessionId,
        text,
        finish: (reply) => {
          emitEvent(sessionId, { type: 'message_end', role: 'assistant', text: reply });
          session.status = 'idle';
          emitEvent(sessionId, { type: 'agent_settled', aborted: false });
        },
        fail: (message = 'model error') => {
          emitEvent(sessionId, { type: 'error', source: 'model', message });
          session.status = 'error';
          emitEvent(sessionId, { type: 'agent_settled', aborted: false });
        },
      };
      pendingPrompts.push(item);
      if (options.autoReply) {
        const reply = options.autoReply(text);
        queueMicrotask(() => item.finish(reply));
      }
      return { ok: true as const };
    }),
    get: vi.fn((id: string) => sessions.find((item) => item.id === id)),
    isSessionBusy: vi.fn((id: string) => {
      const status = sessions.find((item) => item.id === id)?.status;
      return status === 'running' || status === 'waiting-approval';
    }),
    observe: vi.fn((observer: SessionObserver) => {
      observers.add(observer);
      return () => observers.delete(observer);
    }),
    abort: vi.fn(async (sessionId: string) => {
      const session = sessions.find((item) => item.id === sessionId);
      if (session) session.status = 'idle';
      for (const observer of observers) observer.activity?.(sessionId, 'abort');
      return { ok: true as const };
    }),
    setUnattended: vi.fn((sessionId: string, enabled: boolean) => {
      unattendedHistory.push({ sessionId, enabled });
    }),
  };

  const onChanged = vi.fn();
  const log = vi.fn();
  const createSession = vi.fn(async (botId: string, title: string) => {
    seq += 1;
    const session: SessionSummary = {
      id: `sess-${seq}`,
      workspaceId: 'ws-1',
      roleId: 'worker',
      title,
      cwd: '/home/ann/repo',
      bot: { id: botId },
      status: 'idle',
      createdAt: clock.now,
      updatedAt: clock.now,
      approvalMode: 'supervised',
    };
    sessions.push(session);
    return { ok: true as const, session };
  });

  const initStore = async () => {
    await store.mutate(() => ({
      version: 1,
      bots: options.bots ?? [
        { id: 'b1', name: '小助理', config: defaultBotConfig(), workspaceId: 'ws-1' },
      ],
      chats: options.chats ?? [],
      candidates: [],
      schedules: options.schedules ?? [],
    }));
  };

  let nextSchedSeq = 0;
  const scheduler = createBotScheduler({
    store,
    agentHost,
    createSession,
    knownSecrets: async () => [SECRET],
    localInfo: options.localInfo ?? (async () => ({ paths: ['/home/ann'] })),
    emit: (pluginId, event, payload) => emitted.push({ pluginId, event, payload }),
    notifyDesktop: (n) => notifications.push(n),
    onChanged,
    log,
    newId: () => `sched-${++nextSchedSeq}`,
    now: () => clock.now,
    runTimeoutMs: options.runTimeoutMs,
  });

  return {
    clock,
    store,
    initStore,
    scheduler,
    agentHost,
    createSession,
    sessions,
    pendingPrompts,
    unattendedHistory,
    notifications,
    emitted,
    onChanged,
    log,
  };
}

describe('BotScheduler 执行、无人值守与推送', () => {
  it('启动时不补跑错过的运行，到期后执行一次并写回 lastRunAt / lastStatus / lastSessionId', async () => {
    vi.useFakeTimers();
    const t = setupScheduler({
      // 启动时间 09:05，今天的 09:00 已错过，09:06 还没到
      initialNow: localMs(2026, 6, 15, 9, 5),
      autoReply: () => '今日总结已完成',
      schedules: [
        {
          id: 's-missed',
          botId: 'b1',
          name: '早报',
          prompt: '总结今天日程',
          when: { kind: 'daily', time: '09:00' },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
        {
          id: 's-due',
          botId: 'b1',
          name: '巡检',
          prompt: '检查状态',
          when: { kind: 'daily', time: '09:06' },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
      ],
    });
    await t.initStore();
    t.scheduler.start();

    // 先推进 30 秒到 09:05:30，不应该补跑 09:00
    t.clock.now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.createSession).not.toHaveBeenCalled();

    // 再推进 30 秒到 09:06:00，s-due 到期执行，s-missed 依然不跑
    t.clock.now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(t.notifications).toHaveLength(1));
    t.scheduler.stop();

    expect(t.createSession).toHaveBeenCalledTimes(1);
    expect(t.createSession).toHaveBeenCalledWith('b1', '巡检 · 06-15 09:06');
    expect(t.agentHost.prompt).toHaveBeenCalledWith(
      'sess-1',
      `检查状态${UNATTENDED_SCHEDULE_NOTICE}`,
      undefined
    );
    expect(t.unattendedHistory).toEqual([
      { sessionId: 'sess-1', enabled: true },
      { sessionId: 'sess-1', enabled: false },
    ]);

    const saved = (await t.scheduler.list('b1')).find((item) => item.id === 's-due');
    expect(saved).toMatchObject({
      lastRunAt: t.clock.now,
      lastStatus: 'ok',
      lastSessionId: 'sess-1',
    });
    expect(t.notifications).toEqual([
      {
        title: '小助理 · 巡检',
        body: '今日总结已完成',
        silent: false,
        target: { sessionId: 'sess-1', workspaceId: 'ws-1' },
      },
    ]);
  });

  it('上一次还没跑完时跳过本次并记成 skipped；多计划同时到期排队一个一个跑', async () => {
    const t = setupScheduler({
      initialNow: localMs(2026, 6, 15, 9, 59),
      schedules: [
        {
          id: 's1',
          botId: 'b1',
          name: '高频任务',
          prompt: 'p1',
          when: { kind: 'interval', minutes: 15 },
          deliver: { desktop: false, chats: [] },
          enabled: true,
        },
        {
          id: 's2',
          botId: 'b1',
          name: '整点任务',
          prompt: 'p2',
          when: { kind: 'daily', time: '10:14' },
          deliver: { desktop: false, chats: [] },
          enabled: true,
        },
      ],
    });
    await t.initStore();

    // 首次 tick 初始化下一次时间（s1: 10:14, s2: 10:14）
    await t.scheduler.tick();
    expect(t.createSession).not.toHaveBeenCalled();

    // 推进到 10:14：两个计划同时到期，先只启动 s1，s2 排队等待
    t.clock.now = localMs(2026, 6, 15, 10, 14);
    const tickDue = t.scheduler.tick();
    await vi.waitFor(() => expect(t.pendingPrompts).toHaveLength(1));
    expect(t.pendingPrompts[0]?.sessionId).toBe('sess-1');
    // s2 还没开始建会话（保证串行一个一个跑）
    expect(t.createSession).toHaveBeenCalledTimes(1);

    // 推进 15 分钟到 10:29：s1 上一次还没跑完，再次 tick 应跳过并记为 skipped
    t.clock.now = localMs(2026, 6, 15, 10, 29);
    await t.scheduler.tick();
    const s1Skipped = (await t.scheduler.list('b1')).find((item) => item.id === 's1');
    expect(s1Skipped?.lastStatus).toBe('skipped');
    expect(s1Skipped?.lastRunAt).toBe(localMs(2026, 6, 15, 10, 29));

    // 完成 s1，随后排队中的 s2 才开始执行
    t.pendingPrompts[0]?.finish('s1 done');
    await vi.waitFor(() => expect(t.pendingPrompts).toHaveLength(2));
    expect(t.pendingPrompts[1]?.sessionId).toBe('sess-2');
    t.pendingPrompts[1]?.finish('s2 done');
    await tickDue;

    const list = await t.scheduler.list('b1');
    expect(list.find((item) => item.id === 's1')?.lastStatus).toBe('ok');
    expect(list.find((item) => item.id === 's2')?.lastStatus).toBe('ok');
  });

  it('推送只发给这个 Bot 仍在其中的群，其余跳过并记日志，先过出站过滤再加【Bot 名】前缀，不带 replyToMessageId', async () => {
    const t = setupScheduler({
      bots: [
        {
          id: 'b1',
          name: '值班助手',
          config: defaultBotConfig(),
          workspaceId: 'ws-1',
          groups: true,
        },
      ],
      chats: [
        {
          pluginId: 'feishu',
          chatId: 'c-joined',
          type: 'group',
          title: '研发群',
          botIds: ['b1', 'b2'],
        },
        {
          pluginId: 'feishu',
          chatId: 'c-other',
          type: 'group',
          title: '其他 Bot 群',
          botIds: ['b2'],
        },
      ],
      schedules: [
        {
          id: 's1',
          botId: 'b1',
          name: '日报',
          prompt: '生成日报',
          when: { kind: 'interval', minutes: 60 },
          deliver: {
            desktop: true,
            chats: [
              { pluginId: 'feishu', chatId: 'c-joined' },
              { pluginId: 'feishu', chatId: 'c-other' },
              { pluginId: 'feishu', chatId: 'c-removed' },
            ],
          },
          enabled: true,
        },
      ],
    });
    await t.initStore();

    // 1. 正常输出带本机路径（sanitizeLocalInfo 会脱敏），长度超过 120 字时桌面通知截断到 120 字
    const longResult = `检查目录 /home/ann/repo 完成，${'详情'.repeat(80)}`;
    const firstRun = t.scheduler.runNow('s1');
    await vi.waitFor(() => expect(t.pendingPrompts).toHaveLength(1));
    t.pendingPrompts[0]?.finish(longResult);
    expect(await firstRun).toEqual({ ok: true });

    expect(t.notifications[0]?.body).toHaveLength(120);
    expect(t.emitted).toHaveLength(1);
    expect(t.emitted[0]).toEqual({
      pluginId: 'feishu',
      event: 'bots.reply',
      payload: {
        chatId: 'c-joined',
        text: expect.stringMatching(/^【值班助手】检查目录 <本机路径>\/repo 完成/),
      },
    });
    // 未加入的群和已移除的群被跳过并记日志
    expect(t.log).toHaveBeenCalledWith(expect.stringContaining('c-other'));
    expect(t.log).toHaveBeenCalledWith(expect.stringContaining('c-removed'));
    // 确保不带 replyToMessageId
    expect(
      (t.emitted[0]?.payload as Record<string, unknown> | undefined)?.replyToMessageId
    ).toBeUndefined();

    // 2. 命中密钥被 filterOutbound 拦下时，改发「回复被拦截」文案并加【Bot 名】前缀
    t.emitted.length = 0;
    const secondRun = t.scheduler.runNow('s1');
    await vi.waitFor(() => expect(t.pendingPrompts).toHaveLength(2));
    t.pendingPrompts[1]?.finish(`泄漏 ${SECRET}`);
    expect(await secondRun).toEqual({ ok: true });

    expect(t.emitted).toEqual([
      {
        pluginId: 'feishu',
        event: 'bots.reply',
        payload: {
          chatId: 'c-joined',
          text: '【值班助手】回复里可能包含密钥，已拦截。',
        },
      },
    ]);
  });

  it('超时未结束时中止这一轮并记为 failed，关闭无人值守且推送桌面失败原因', async () => {
    vi.useFakeTimers();
    const t = setupScheduler({
      runTimeoutMs: 5_000,
      schedules: [
        {
          id: 's1',
          botId: 'b1',
          name: '耗时检查',
          prompt: '一直跑',
          when: { kind: 'interval', minutes: 60 },
          deliver: { desktop: true, chats: [{ pluginId: 'feishu', chatId: 'c1' }] },
          enabled: true,
        },
      ],
      chats: [{ pluginId: 'feishu', chatId: 'c1', type: 'group', title: '群', botIds: ['b1'] }],
    });
    await t.initStore();

    const running = t.scheduler.runNow('s1');
    await vi.waitFor(() => expect(t.pendingPrompts).toHaveLength(1));
    // 运行期间再点一次立即运行应被拒
    expect(await t.scheduler.runNow('s1')).toMatchObject({ ok: false });

    await vi.advanceTimersByTimeAsync(5_000);
    await running;

    expect(t.agentHost.abort).toHaveBeenCalledWith('sess-1');
    expect(t.unattendedHistory).toEqual([
      { sessionId: 'sess-1', enabled: true },
      { sessionId: 'sess-1', enabled: false },
    ]);
    const saved = (await t.scheduler.list('b1'))[0];
    expect(saved).toMatchObject({ lastStatus: 'failed', lastSessionId: 'sess-1' });
    expect(t.notifications[0]?.body).toContain('超时');
    // 失败时不向群聊发送消息
    expect(t.emitted).toEqual([]);
  });

  it('未开启允许群聊时：只发桌面通知、不调用 bots.reply 且只记日志；保留已存群目标并在重新开启群聊后恢复推送', async () => {
    const t = setupScheduler({
      bots: [{ id: 'b1', name: '小助理', config: defaultBotConfig(), workspaceId: 'ws-1' }],
      chats: [{ pluginId: 'feishu', chatId: 'c1', type: 'group', title: '研发群', botIds: ['b1'] }],
      schedules: [
        {
          id: 's1',
          botId: 'b1',
          name: '早报',
          prompt: '生成早报',
          when: { kind: 'interval', minutes: 60 },
          deliver: { desktop: true, chats: [{ pluginId: 'feishu', chatId: 'c1' }] },
          enabled: true,
        },
      ],
    });
    await t.initStore();

    // 1. Bot 未开 groups 时运行：发桌面通知，不调用 bots.reply，记录跳过日志，且不删掉已存的群目标
    const first = t.scheduler.runNow('s1');
    await vi.waitFor(() => expect(t.pendingPrompts).toHaveLength(1));
    t.pendingPrompts[0]?.finish('今日早报内容');
    expect(await first).toEqual({ ok: true });

    expect(t.notifications).toHaveLength(1);
    expect(t.notifications[0]).toMatchObject({ title: '小助理 · 早报', body: '今日早报内容' });
    expect(t.emitted).toEqual([]);
    expect(t.log).toHaveBeenCalledWith(expect.stringContaining('未开启群聊'));
    const keptSchedule = (await t.scheduler.list('b1'))[0];
    expect(keptSchedule?.deliver.chats).toEqual([{ pluginId: 'feishu', chatId: 'c1' }]);

    // 2. 重新开启群聊后再运行：无需重新勾选群，自动恢复 bots.reply 推送
    await t.store.mutate((current) => ({
      ...current,
      bots: current.bots.map((item) => (item.id === 'b1' ? { ...item, groups: true } : item)),
    }));
    const second = t.scheduler.runNow('s1');
    await vi.waitFor(() => expect(t.pendingPrompts).toHaveLength(2));
    t.pendingPrompts[1]?.finish('恢复后的早报');
    expect(await second).toEqual({ ok: true });

    expect(t.emitted).toEqual([
      {
        pluginId: 'feishu',
        event: 'bots.reply',
        payload: { chatId: 'c1', text: '【小助理】恢复后的早报' },
      },
    ]);
  });

  it('间隔为 1 分钟时按每分钟触发，上一轮未结束仍跳过重叠触发', async () => {
    const t = setupScheduler({
      bots: [{ id: 'b1', name: '分钟助手', config: defaultBotConfig(), workspaceId: 'ws-1' }],
      schedules: [
        {
          id: 's-1m',
          botId: 'b1',
          name: '每分钟巡检',
          prompt: '检查状态',
          when: { kind: 'interval', minutes: 1 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
      ],
      initialNow: localMs(2026, 6, 15, 10, 0),
    });
    await t.initStore();

    // 初始化：下一次落在 10:01
    await t.scheduler.tick();
    expect(t.pendingPrompts).toHaveLength(0);

    // 到 10:01：触发第 1 次，保持未完成状态
    t.clock.now = localMs(2026, 6, 15, 10, 1);
    const firstTick = t.scheduler.tick();
    await vi.waitFor(() => expect(t.pendingPrompts).toHaveLength(1));

    // 到 10:02：第 1 次尚未结束，跳过重叠触发并记 skipped
    t.clock.now = localMs(2026, 6, 15, 10, 2);
    await t.scheduler.tick();
    expect(t.pendingPrompts).toHaveLength(1);
    expect((await t.scheduler.list('b1'))[0]?.lastStatus).toBe('skipped');

    t.pendingPrompts[0]?.finish('第 1 次完成');
    await firstTick;
    expect((await t.scheduler.list('b1'))[0]?.lastStatus).toBe('ok');

    // 到 10:03：触发第 2 次
    t.clock.now = localMs(2026, 6, 15, 10, 3);
    const thirdTick = t.scheduler.tick();
    await vi.waitFor(() => expect(t.pendingPrompts).toHaveLength(2));
    t.pendingPrompts[1]?.finish('第 2 次完成');
    await thirdTick;
    expect(t.notifications).toHaveLength(2);
  });
});
