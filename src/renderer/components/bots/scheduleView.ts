// Bot 定时任务界面纯逻辑：频率模式判别、摘要文案格式化、表单收窄与校验。不 import 组件与 window。
import {
  type BotSchedule,
  type BotScheduleWhen,
  isValidBotScheduleTime,
  MAX_BOT_SCHEDULE_CHATS,
  MAX_BOT_SCHEDULE_INTERVAL_MINUTES,
  MIN_BOT_SCHEDULE_INTERVAL_MINUTES,
  normalizeBotName,
  normalizeBotSchedulePrompt,
} from '@fynvra/core';
import type { BotChatRefInput, BotScheduleSaveInput } from '@shared/types/bots';
import type { T } from '@/i18n';

export type ScheduleFrequencyMode = 'daily' | 'weekdays' | 'weekly' | 'interval';

/** 周一到周日的展示顺序（0 表示周日） */
export const WEEKDAY_DISPLAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

const WORKDAYS = [1, 2, 3, 4, 5] as const;

const WEEKDAY_KEYS = {
  0: 'bots.schedules.weekdays.d0',
  1: 'bots.schedules.weekdays.d1',
  2: 'bots.schedules.weekdays.d2',
  3: 'bots.schedules.weekdays.d3',
  4: 'bots.schedules.weekdays.d4',
  5: 'bots.schedules.weekdays.d5',
  6: 'bots.schedules.weekdays.d6',
} as const;

export interface ScheduleFormState {
  name: string;
  prompt: string;
  mode: ScheduleFrequencyMode;
  time: string;
  weekdays: number[];
  minutes: string;
  desktop: boolean;
  chats: BotChatRefInput[];
}

export function scheduleFrequencyModeOf(when: BotScheduleWhen): ScheduleFrequencyMode {
  if (when.kind === 'interval') return 'interval';
  const days = when.weekdays;
  if (!days || days.length === 0) return 'daily';
  if (days.length === WORKDAYS.length && WORKDAYS.every((day, index) => days[index] === day)) {
    return 'weekdays';
  }
  return 'weekly';
}

/** 格式化计划频率摘要，如「每个工作日 09:00」「每 60 分钟」 */
export function formatScheduleSummary(when: BotScheduleWhen, t: T): string {
  const mode = scheduleFrequencyModeOf(when);
  if (when.kind === 'interval') {
    return t('bots.schedules.summaryInterval', { minutes: when.minutes });
  }
  if (mode === 'daily') {
    return t('bots.schedules.summaryDaily', { time: when.time });
  }
  if (mode === 'weekdays') {
    return t('bots.schedules.summaryWeekdays', { time: when.time });
  }
  const selected = new Set(when.weekdays ?? []);
  const days = WEEKDAY_DISPLAY_ORDER.filter((day) => selected.has(day))
    .map((day) => t(WEEKDAY_KEYS[day]))
    .join(t('bots.schedules.daysSep'));
  return t('bots.schedules.summaryWeekly', { days, time: when.time });
}

export function initialScheduleForm(schedule?: BotSchedule): ScheduleFormState {
  if (!schedule) {
    return {
      name: '',
      prompt: '',
      mode: 'daily',
      time: '09:00',
      weekdays: [1],
      minutes: '60',
      desktop: true,
      chats: [],
    };
  }
  const mode = scheduleFrequencyModeOf(schedule.when);
  return {
    name: schedule.name,
    prompt: schedule.prompt,
    mode,
    time: schedule.when.kind === 'daily' ? schedule.when.time : '09:00',
    weekdays:
      schedule.when.kind === 'daily' && schedule.when.weekdays?.length
        ? [...schedule.when.weekdays]
        : [1],
    minutes: schedule.when.kind === 'interval' ? String(schedule.when.minutes) : '60',
    desktop: schedule.deliver.desktop,
    chats: schedule.deliver.chats.map((chat) => ({ pluginId: chat.pluginId, chatId: chat.chatId })),
  };
}

/** 把表单转换为可提交给 IPC 的输入；不合法时返回 null */
export function buildScheduleSaveInput(
  botId: string,
  form: ScheduleFormState,
  editing?: Pick<BotSchedule, 'id' | 'enabled'>
): BotScheduleSaveInput | null {
  const name = normalizeBotName(form.name);
  const prompt = normalizeBotSchedulePrompt(form.prompt);
  if (!name || !prompt) return null;
  if (form.chats.length > MAX_BOT_SCHEDULE_CHATS) return null;

  let when: BotScheduleWhen;
  if (form.mode === 'interval') {
    const minutes = Number(form.minutes.trim());
    if (
      !Number.isSafeInteger(minutes) ||
      minutes < MIN_BOT_SCHEDULE_INTERVAL_MINUTES ||
      minutes > MAX_BOT_SCHEDULE_INTERVAL_MINUTES
    ) {
      return null;
    }
    when = { kind: 'interval', minutes };
  } else {
    if (!isValidBotScheduleTime(form.time)) return null;
    if (form.mode === 'daily') {
      when = { kind: 'daily', time: form.time };
    } else if (form.mode === 'weekdays') {
      when = { kind: 'daily', time: form.time, weekdays: [...WORKDAYS] };
    } else {
      if (form.weekdays.length === 0) return null;
      when = { kind: 'daily', time: form.time, weekdays: [...form.weekdays].sort((a, b) => a - b) };
    }
  }

  return {
    ...(editing ? { id: editing.id } : {}),
    botId,
    name,
    prompt,
    when,
    deliver: {
      desktop: form.desktop,
      chats: form.chats.map((chat) => ({ pluginId: chat.pluginId, chatId: chat.chatId })),
    },
    enabled: editing ? editing.enabled : true,
  };
}

export function scheduleSaveInputFromExisting(
  schedule: BotSchedule,
  enabled: boolean
): BotScheduleSaveInput {
  return {
    id: schedule.id,
    botId: schedule.botId,
    name: schedule.name,
    prompt: schedule.prompt,
    when: schedule.when,
    deliver: schedule.deliver,
    enabled,
  };
}
