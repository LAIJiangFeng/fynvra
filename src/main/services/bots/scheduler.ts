// Bot 定时任务调度器（ARCHITECTURE §7.17）：按本机本地时间每 30 秒检查一次，
// 不补跑错过任务；同计划重入跳过并记 skipped，多计划到期串行排队；运行时无人值守自动拒批。
import { randomUUID } from 'node:crypto';
import type { Bot, BotSchedule, BotScheduleStatus, BotScheduleWhen } from '@fynvra/core';
import { errorMessage } from '@shared/guards';
import type { BotScheduleSaveInput } from '@shared/types/bots';
import type { SessionSummary } from '@shared/types/chat';
import type { IpcResult } from '@shared/types/ipc';
import { translate } from '../../i18n';
import type { AgentHostService } from '../agentHost/agentHost';
import type { DesktopNotification } from '../notifications/notifier';
import type { LocalInfoContext } from '../secrets';
import { filterBotOutbound, runBotRound } from './runtime';
import type { BotStore } from './store';

/** 默认检查间隔：每 30 秒检查一次 */
export const SCHEDULE_CHECK_INTERVAL_MS = 30_000;
/** 单次定时任务运行最长等待时间：30 分钟 */
export const SCHEDULE_RUN_TIMEOUT_MS = 30 * 60_000;
/** 桌面通知正文截断上限 */
export const SCHEDULE_DESKTOP_BODY_CHARS = 120;
/** 无人值守定时任务附加在 prompt 末尾的运行说明（告知模型被拒批时跳过并在结果说明） */
export const UNATTENDED_SCHEDULE_NOTICE =
  '\n\n[定时任务说明] 这是无人值守的定时任务：需要审批的操作会被自动拒绝，被拒绝时不要重试，跳过它并在最后的结果里说明哪些操作没做、需要用户手动处理。';

export interface BotSchedulerDeps {
  store: BotStore;
  agentHost: Pick<
    AgentHostService,
    'prompt' | 'get' | 'observe' | 'abort' | 'setUnattended' | 'isSessionBusy'
  >;
  /** 为 Bot 新建桌面会话（带固定标题） */
  createSession(botId: string, title: string): Promise<IpcResult<{ session: SessionSummary }>>;
  knownSecrets(): Promise<readonly string[]>;
  localInfo(): Promise<LocalInfoContext>;
  emit(pluginId: string, event: string, payload: unknown): void;
  notifyDesktop(notification: DesktopNotification): void;
  desktopSilent?(): boolean;
  onChanged(): void;
  log?(message: string): void;
  newId?(): string;
  now?(): number;
  checkIntervalMs?: number;
  runTimeoutMs?: number;
}

export interface BotScheduler {
  start(): void;
  stop(): void;
  /** 检查并执行此刻到期的计划（暴露以便测试驱动，生产由 30 秒定时器调用） */
  tick(): Promise<void>;
  list(botId?: string): Promise<BotSchedule[]>;
  save(input: BotScheduleSaveInput): Promise<IpcResult<{ schedule: BotSchedule }>>;
  remove(id: string): Promise<IpcResult>;
  runNow(id: string): Promise<IpcResult>;
}

const fail = (error: string) => ({ ok: false as const, error });

/**
 * 按本机本地时间计算严格大于 `afterMs` 的下一次运行时间戳（epoch ms）。
 * 传入 `previousNextMs` 时用于已运行过的间隔任务保持周期步进（若已落后于 `afterMs` 则从 `afterMs` 算，不补跑）。
 */
export function nextScheduleRunAt(
  when: BotScheduleWhen,
  afterMs: number,
  previousNextMs?: number
): number {
  if (when.kind === 'interval') {
    const stepMs = when.minutes * 60_000;
    if (previousNextMs !== undefined) {
      const stepped = previousNextMs + stepMs;
      if (stepped > afterMs) return stepped;
    }
    return afterMs + stepMs;
  }
  const [hoursStr, minutesStr] = when.time.split(':');
  const hours = Number(hoursStr);
  const minutes = Number(minutesStr);
  const allowedDays = when.weekdays && when.weekdays.length > 0 ? new Set(when.weekdays) : null;
  const base = new Date(afterMs);
  for (let offset = 0; offset <= 8; offset++) {
    const candidate = new Date(
      base.getFullYear(),
      base.getMonth(),
      base.getDate() + offset,
      hours,
      minutes,
      0,
      0
    );
    const ts = candidate.getTime();
    if (ts <= afterMs) continue;
    if (allowedDays && !allowedDays.has(candidate.getDay())) continue;
    return ts;
  }
  // 理论上 8 天内必然命中（weekday 范围为 0..6）；兜底按次日同点返回
  return new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate() + 1,
    hours,
    minutes,
    0,
    0
  ).getTime();
}

/** 格式化计划会话标题：「<计划名> · <MM-DD HH:mm>」（本机本地时间） */
export function formatScheduleSessionTitle(name: string, timestamp: number): string {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${name} · ${month}-${day} ${hour}:${minute}`;
}

function sameWhen(a: BotScheduleWhen, b: BotScheduleWhen): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'interval' && b.kind === 'interval') return a.minutes === b.minutes;
  if (a.kind === 'daily' && b.kind === 'daily') {
    const daysA = a.weekdays ?? [];
    const daysB = b.weekdays ?? [];
    return (
      a.time === b.time &&
      daysA.length === daysB.length &&
      daysA.every((day, idx) => day === daysB[idx])
    );
  }
  return false;
}

export function createBotScheduler(deps: BotSchedulerDeps): BotScheduler {
  const { store, agentHost } = deps;
  const log = deps.log ?? ((message: string) => console.warn(`[bots:scheduler] ${message}`));
  const newId = deps.newId ?? (() => `sched-${randomUUID()}`);
  const now = deps.now ?? Date.now;
  const checkIntervalMs = deps.checkIntervalMs ?? SCHEDULE_CHECK_INTERVAL_MS;
  const runTimeoutMs = deps.runTimeoutMs ?? SCHEDULE_RUN_TIMEOUT_MS;

  /** 各已启用计划的下一次运行时间戳（只在内存维护，重启时重算「现在之后」） */
  const nextRuns = new Map<string, number>();
  /** 正在运行或已排入执行队列的计划 id */
  const activeIds = new Set<string>();
  let runningSessionId: string | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let runChain: Promise<void> = Promise.resolve();

  function initMissingRuns(baselineMs: number): void {
    for (const schedule of store.data().schedules ?? []) {
      if (schedule.enabled && !nextRuns.has(schedule.id)) {
        nextRuns.set(schedule.id, nextScheduleRunAt(schedule.when, baselineMs));
      }
    }
  }

  async function recordRun(
    scheduleId: string,
    patch: { lastRunAt: number; lastStatus: BotScheduleStatus; lastSessionId?: string }
  ): Promise<void> {
    try {
      await store.mutate((data) => {
        const schedules = data.schedules ?? [];
        if (!schedules.some((item) => item.id === scheduleId)) return data;
        return {
          ...data,
          schedules: schedules.map((item) => {
            if (item.id !== scheduleId) return item;
            return {
              ...item,
              lastRunAt: patch.lastRunAt,
              lastStatus: patch.lastStatus,
              ...(patch.lastSessionId !== undefined ? { lastSessionId: patch.lastSessionId } : {}),
            };
          }),
        };
      });
      deps.onChanged();
    } catch (error) {
      log(`写回定时任务 ${scheduleId} 状态失败：${errorMessage(error)}`);
    }
  }

  function notifyDesktopResult(
    botName: string,
    scheduleName: string,
    body: string,
    target?: { sessionId: string; workspaceId: string }
  ): void {
    try {
      deps.notifyDesktop({
        title: `${botName} · ${scheduleName}`,
        body,
        silent: deps.desktopSilent?.() ?? false,
        ...(target ? { target } : {}),
      });
    } catch (error) {
      log(`发送桌面通知失败：${errorMessage(error)}`);
    }
  }

  async function deliverChats(schedule: BotSchedule, bot: Bot, resultText: string): Promise<void> {
    if (schedule.deliver.chats.length === 0) return;
    const latestBot = store.data().bots.find((item) => item.id === bot.id) ?? bot;
    if (latestBot.groups !== true) {
      log(`定时任务 ${schedule.id} 跳过推送群消息：Bot ${latestBot.id} 未开启群聊`);
      return;
    }
    const botChats = (store.data().chats ?? []).filter((chat) =>
      chat.botIds.includes(schedule.botId)
    );
    const targets: { pluginId: string; chatId: string }[] = [];
    for (const ref of schedule.deliver.chats) {
      if (botChats.some((chat) => chat.pluginId === ref.pluginId && chat.chatId === ref.chatId)) {
        targets.push(ref);
      } else {
        log(`定时任务 ${schedule.id} 跳过群 ${ref.chatId}：Bot ${schedule.botId} 已不在该群中`);
      }
    }
    if (targets.length === 0) return;

    let filtered: string;
    try {
      filtered =
        (await filterBotOutbound(
          { localInfo: deps.localInfo, knownSecrets: deps.knownSecrets, log },
          resultText
        )) ?? translate('bots.replyBlocked');
    } catch (error) {
      log(`定时任务 ${schedule.id} 出站过滤失败，已取消推送群消息：${errorMessage(error)}`);
      return;
    }
    const text = `【${latestBot.name}】${filtered}`;
    for (const target of targets) {
      try {
        deps.emit(target.pluginId, 'bots.reply', { chatId: target.chatId, text });
      } catch (error) {
        log(`推送群 ${target.chatId} 失败：${errorMessage(error)}`);
      }
    }
  }

  async function executeOne(scheduleId: string, force: boolean): Promise<void> {
    if (stopped) return;
    await store.load();
    const data = store.data();
    const schedule = (data.schedules ?? []).find((item) => item.id === scheduleId);
    if (!schedule || (!force && !schedule.enabled)) return;
    const bot = data.bots.find((item) => item.id === schedule.botId);
    if (!bot) return;

    const title = formatScheduleSessionTitle(schedule.name, now());
    const created = await deps.createSession(bot.id, title);
    if (!created.ok) {
      await recordRun(schedule.id, { lastRunAt: now(), lastStatus: 'failed' });
      if (schedule.deliver.desktop) {
        notifyDesktopResult(bot.name, schedule.name, created.error);
      }
      return;
    }

    const { session } = created;
    const target = { sessionId: session.id, workspaceId: session.workspaceId };
    runningSessionId = session.id;
    agentHost.setUnattended(session.id, true);
    try {
      const resultText = await runBotRound(
        agentHost,
        session.id,
        `${schedule.prompt}${UNATTENDED_SCHEDULE_NOTICE}`,
        [],
        {
          timeoutMs: runTimeoutMs,
          timeoutError: translate('bots.scheduleTimedOut'),
        }
      );
      await recordRun(schedule.id, {
        lastRunAt: now(),
        lastStatus: 'ok',
        lastSessionId: session.id,
      });
      if (schedule.deliver.desktop) {
        notifyDesktopResult(
          bot.name,
          schedule.name,
          resultText.trim().slice(0, SCHEDULE_DESKTOP_BODY_CHARS),
          target
        );
      }
      await deliverChats(schedule, bot, resultText);
    } catch (error) {
      const reason = errorMessage(error);
      await recordRun(schedule.id, {
        lastRunAt: now(),
        lastStatus: 'failed',
        lastSessionId: session.id,
      });
      if (schedule.deliver.desktop) {
        notifyDesktopResult(bot.name, schedule.name, reason, target);
      }
    } finally {
      agentHost.setUnattended(session.id, false);
      if (runningSessionId === session.id) runningSessionId = null;
    }
  }

  function enqueueExecution(scheduleId: string, force: boolean): Promise<void> {
    const task = runChain
      .then(() => executeOne(scheduleId, force))
      .catch((error: unknown) => log(`定时任务 ${scheduleId} 执行异常：${errorMessage(error)}`))
      .finally(() => {
        activeIds.delete(scheduleId);
      });
    runChain = task;
    return task;
  }

  async function tick(): Promise<void> {
    if (stopped) return;
    await store.load();
    if (stopped) return;
    const currentNow = now();
    const schedules = store.data().schedules ?? [];
    const enabledIds = new Set(schedules.filter((item) => item.enabled).map((item) => item.id));
    for (const id of [...nextRuns.keys()]) {
      if (!enabledIds.has(id)) nextRuns.delete(id);
    }

    const skippedIds: string[] = [];
    const dueIds: string[] = [];
    for (const schedule of schedules) {
      if (!schedule.enabled) continue;
      let dueAt = nextRuns.get(schedule.id);
      if (dueAt === undefined) {
        dueAt = nextScheduleRunAt(schedule.when, currentNow);
        nextRuns.set(schedule.id, dueAt);
        continue;
      }
      if (currentNow < dueAt) continue;
      nextRuns.set(schedule.id, nextScheduleRunAt(schedule.when, currentNow, dueAt));
      if (activeIds.has(schedule.id)) {
        skippedIds.push(schedule.id);
      } else {
        activeIds.add(schedule.id);
        dueIds.push(schedule.id);
      }
    }

    const tasks: Promise<void>[] = [];
    for (const id of skippedIds) {
      tasks.push(recordRun(id, { lastRunAt: currentNow, lastStatus: 'skipped' }));
    }
    for (const id of dueIds) {
      tasks.push(enqueueExecution(id, false));
    }
    if (tasks.length > 0) await Promise.all(tasks);
  }

  return {
    start() {
      stopped = false;
      const startTime = now();
      initMissingRuns(startTime);
      void store
        .load()
        .then(() => {
          if (!stopped) initMissingRuns(startTime);
        })
        .catch(() => undefined);
      if (!timer) {
        timer = setInterval(() => {
          void tick();
        }, checkIntervalMs);
        timer.unref?.();
      }
    },
    stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      if (runningSessionId) {
        const sessionId = runningSessionId;
        runningSessionId = null;
        agentHost.setUnattended(sessionId, false);
        void Promise.resolve(agentHost.abort(sessionId)).catch(() => undefined);
      }
    },
    tick,
    async list(botId) {
      await store.load();
      const schedules = store.data().schedules ?? [];
      return botId
        ? schedules.filter((item) => item.botId === botId).map((item) => ({ ...item }))
        : schedules.map((item) => ({ ...item }));
    },
    async save(input) {
      await store.load();
      const data = store.data();
      if (!data.bots.some((bot) => bot.id === input.botId)) {
        return fail(translate('bots.notFound'));
      }
      const existingList = data.schedules ?? [];
      const existing =
        input.id !== undefined ? existingList.find((item) => item.id === input.id) : undefined;
      if (input.id !== undefined && (!existing || existing.botId !== input.botId)) {
        return fail(translate('bots.scheduleNotFound'));
      }
      const schedule: BotSchedule = {
        id: input.id ?? newId(),
        botId: input.botId,
        name: input.name,
        prompt: input.prompt,
        when: input.when,
        deliver: input.deliver,
        enabled: input.enabled,
        ...(existing?.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
        ...(existing?.lastStatus !== undefined ? { lastStatus: existing.lastStatus } : {}),
        ...(existing?.lastSessionId !== undefined ? { lastSessionId: existing.lastSessionId } : {}),
      };
      try {
        await store.mutate((current) => {
          const list = current.schedules ?? [];
          const next = existing
            ? list.map((item) => (item.id === schedule.id ? schedule : item))
            : [...list, schedule];
          return { ...current, schedules: next };
        });
      } catch (error) {
        return fail(translate('bots.saveFailed', { error: errorMessage(error) }));
      }
      if (!schedule.enabled) {
        nextRuns.delete(schedule.id);
      } else if (!existing?.enabled || !sameWhen(existing.when, schedule.when)) {
        nextRuns.set(schedule.id, nextScheduleRunAt(schedule.when, now()));
      }
      deps.onChanged();
      return { ok: true, schedule };
    },
    async remove(id) {
      await store.load();
      const schedules = store.data().schedules ?? [];
      if (!schedules.some((item) => item.id === id)) {
        return fail(translate('bots.scheduleNotFound'));
      }
      try {
        await store.mutate((current) => ({
          ...current,
          schedules: (current.schedules ?? []).filter((item) => item.id !== id),
        }));
      } catch (error) {
        return fail(translate('bots.saveFailed', { error: errorMessage(error) }));
      }
      nextRuns.delete(id);
      deps.onChanged();
      return { ok: true };
    },
    async runNow(id) {
      await store.load();
      const data = store.data();
      const schedule = (data.schedules ?? []).find((item) => item.id === id);
      if (!schedule) return fail(translate('bots.scheduleNotFound'));
      if (!data.bots.some((bot) => bot.id === schedule.botId)) {
        return fail(translate('bots.notFound'));
      }
      if (activeIds.has(id)) {
        return fail(translate('bots.scheduleAlreadyRunning'));
      }
      activeIds.add(id);
      await enqueueExecution(id, true);
      return { ok: true };
    },
  };
}
