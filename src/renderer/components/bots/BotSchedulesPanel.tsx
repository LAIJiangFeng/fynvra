import type { Bot, BotChat, BotSchedule } from '@fynvra/core';
import {
  MAX_BOT_SCHEDULE_CHATS,
  MAX_BOT_SCHEDULE_INTERVAL_MINUTES,
  MAX_BOT_SCHEDULE_PROMPT_CHARS,
  MIN_BOT_SCHEDULE_INTERVAL_MINUTES,
} from '@fynvra/core';
import type { BotChatRefInput } from '@shared/types/bots';
import { Clock, Pencil, Play, Plus, Trash2 } from 'lucide-react';
import { type FormEvent, useEffect, useId, useState } from 'react';
import { formatRelativeTime } from '@/components/chat/format';
import { Field, InlineMessage } from '@/components/settings/common';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useNow } from '@/hooks/useNow';
import { useT } from '@/i18n/I18nProvider';
import { confirmDialog } from '@/lib/appDialog';
import { cn } from '@/lib/utils';
import { callBots, useBotsStore } from '@/stores/bots';
import { findSession, useSessionsStore } from '@/stores/sessions';
import { useWorkspacesStore } from '@/stores/workspaces';
import { joinedChatsOfBot } from './botView';
import {
  buildScheduleSaveInput,
  formatScheduleSummary,
  initialScheduleForm,
  type ScheduleFormState,
  type ScheduleFrequencyMode,
  scheduleSaveInputFromExisting,
  WEEKDAY_DISPLAY_ORDER,
} from './scheduleView';

const chatKey = (ref: BotChatRefInput) => `${ref.pluginId}\u0000${ref.chatId}`;

const WEEKDAY_LABEL_KEYS = {
  0: 'bots.schedules.weekdays.d0',
  1: 'bots.schedules.weekdays.d1',
  2: 'bots.schedules.weekdays.d2',
  3: 'bots.schedules.weekdays.d3',
  4: 'bots.schedules.weekdays.d4',
  5: 'bots.schedules.weekdays.d5',
  6: 'bots.schedules.weekdays.d6',
} as const;

const STATUS_LABEL_KEYS = {
  ok: 'bots.schedules.statusOk',
  failed: 'bots.schedules.statusFailed',
  skipped: 'bots.schedules.statusSkipped',
} as const;

export interface BotSchedulesPanelProps {
  bot: Bot;
  /** 内嵌在设置页时取消固定高度滚动并在表单上方显示小标题 */
  embedded?: boolean;
  /** 列表与新建/编辑表单切换时通知外层（用于同步弹窗标题） */
  onEditingChange?: (editing: BotSchedule | null | undefined) => void;
  /** 从运行结果跳转到会话后触发（如关闭弹窗或设置页） */
  onOpenSession?: () => void;
}

/** Bot 定时任务面板：列表（启停、运行结果与跳转会话、编辑 / 删除 / 立即运行）与新建 / 编辑表单 */
export function BotSchedulesPanel({
  bot,
  embedded = false,
  onEditingChange,
  onOpenSession,
}: BotSchedulesPanelProps) {
  const t = useT();
  const view = useBotsStore((state) => state.view);
  const allSchedules = useBotsStore((state) => state.schedules);
  const schedulesError = useBotsStore((state) => state.schedulesError);
  const refreshSchedules = useBotsStore((state) => state.refreshSchedules);
  const currentBot = view?.bots.find((item) => item.id === bot.id) ?? bot;
  const schedules = allSchedules.filter((item) => item.botId === currentBot.id);
  const chats = joinedChatsOfBot(view?.chats ?? [], currentBot.id);
  const connectors = view?.connectors ?? [];
  const now = useNow();

  const [mode, setMode] = useState<'list' | { editing: BotSchedule | null }>('list');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [runningIds, setRunningIds] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void refreshSchedules();
  }, [refreshSchedules]);

  const switchMode = (next: 'list' | { editing: BotSchedule | null }) => {
    setError(null);
    setMode(next);
    onEditingChange?.(next === 'list' ? undefined : next.editing);
  };

  const toggleEnabled = async (schedule: BotSchedule, next: boolean) => {
    if (busyId) return;
    setBusyId(schedule.id);
    setError(null);
    const result = await callBots((api) =>
      api.saveSchedule(scheduleSaveInputFromExisting(schedule, next))
    );
    setBusyId(null);
    if (!result.ok) setError(result.error ?? t('bots.actionFailed'));
    void useBotsStore.getState().refreshSchedules();
  };

  const remove = async (schedule: BotSchedule) => {
    if (busyId) return;
    const confirmed = await confirmDialog({
      message: t('bots.schedules.removeConfirm', { name: schedule.name }),
      confirmLabel: t('bots.schedules.remove'),
      destructive: true,
    });
    if (!confirmed) return;
    setBusyId(schedule.id);
    setError(null);
    const result = await callBots((api) => api.removeSchedule(schedule.id));
    setBusyId(null);
    if (!result.ok) setError(result.error ?? t('bots.actionFailed'));
    void useBotsStore.getState().refreshSchedules();
  };

  const runNow = async (schedule: BotSchedule) => {
    if (runningIds.has(schedule.id)) return;
    setError(null);
    setRunningIds((prev) => new Set(prev).add(schedule.id));
    const result = await callBots((api) => api.runScheduleNow(schedule.id));
    setRunningIds((prev) => {
      const next = new Set(prev);
      next.delete(schedule.id);
      return next;
    });
    if (!result.ok) setError(result.error ?? t('bots.actionFailed'));
    void useBotsStore.getState().refreshSchedules();
  };

  const openSession = async (sessionId: string) => {
    const workspacesStore = useWorkspacesStore.getState();
    if (
      currentBot.workspaceId &&
      !workspacesStore.workspaces.some((workspace) => workspace.id === currentBot.workspaceId)
    ) {
      await workspacesStore.refresh();
    }
    const sessions = useSessionsStore.getState();
    let found = findSession(sessions, sessionId);
    if (!found && currentBot.workspaceId) {
      await sessions.loadSessions(currentBot.workspaceId);
      found = findSession(useSessionsStore.getState(), sessionId);
    }
    if (!found) {
      // Bot 换过工作区时，补查其他未加载过的工作区以定位原会话所在工作区
      const state = useSessionsStore.getState();
      const missing = useWorkspacesStore
        .getState()
        .workspaces.map((item) => item.id)
        .filter((id) => !(id in state.sessionsByWorkspace));
      await Promise.all(missing.map((id) => state.loadSessions(id)));
      found = findSession(useSessionsStore.getState(), sessionId);
    }
    useBotsStore.getState().toggle(currentBot.id, true);
    await useSessionsStore
      .getState()
      .selectSession(sessionId, found?.workspaceId ?? currentBot.workspaceId);
    onOpenSession?.();
  };

  const shownError = error ?? schedulesError;

  return (
    <div className={cn('grid gap-3', !embedded && 'min-h-0 flex-1')}>
      {shownError && (
        <InlineMessage tone="error" className="break-all">
          {shownError}
        </InlineMessage>
      )}
      {mode === 'list' ? (
        <>
          <div className="flex items-center justify-end">
            <Button size="sm" onClick={() => switchMode({ editing: null })}>
              <Plus />
              {t('bots.schedules.add')}
            </Button>
          </div>
          <div className={cn('grid gap-2', !embedded && 'max-h-[55vh] overflow-y-auto pr-0.5')}>
            {schedules.length === 0 ? (
              <div className="flex flex-col items-center gap-1.5 rounded-md border border-dashed py-8 text-center text-muted-foreground text-sm">
                <Clock className="size-5 opacity-60" aria-hidden />
                <p>{t('bots.schedules.empty')}</p>
              </div>
            ) : (
              schedules.map((schedule) => {
                const isRunning = runningIds.has(schedule.id);
                const isBusy = busyId === schedule.id;
                return (
                  <div
                    key={schedule.id}
                    className="grid gap-2 rounded-md border bg-card/50 p-3 text-sm"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-medium" title={schedule.name}>
                            {schedule.name}
                          </span>
                          <Badge variant="outline" className="shrink-0 font-normal text-xs">
                            {formatScheduleSummary(schedule.when, t)}
                          </Badge>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground text-xs">
                          {schedule.lastRunAt !== undefined ? (
                            <>
                              <span title={new Date(schedule.lastRunAt).toLocaleString()}>
                                {t('bots.schedules.lastRun', {
                                  time: formatRelativeTime(schedule.lastRunAt, now, t),
                                })}
                              </span>
                              {schedule.lastStatus &&
                                (schedule.lastSessionId ? (
                                  <button
                                    type="button"
                                    title={t('bots.schedules.openSession')}
                                    onClick={() =>
                                      void openSession(schedule.lastSessionId as string)
                                    }
                                    className={cn(
                                      'cursor-pointer font-medium underline-offset-2 hover:underline',
                                      schedule.lastStatus === 'ok' &&
                                        'text-emerald-600 dark:text-emerald-400',
                                      schedule.lastStatus === 'failed' && 'text-destructive',
                                      schedule.lastStatus === 'skipped' &&
                                        'text-amber-600 dark:text-amber-400'
                                    )}
                                  >
                                    {t(STATUS_LABEL_KEYS[schedule.lastStatus])}
                                  </button>
                                ) : (
                                  <span
                                    className={cn(
                                      'font-medium',
                                      schedule.lastStatus === 'ok' &&
                                        'text-emerald-600 dark:text-emerald-400',
                                      schedule.lastStatus === 'failed' && 'text-destructive',
                                      schedule.lastStatus === 'skipped' &&
                                        'text-amber-600 dark:text-amber-400'
                                    )}
                                  >
                                    {t(STATUS_LABEL_KEYS[schedule.lastStatus])}
                                  </span>
                                ))}
                            </>
                          ) : (
                            <span>{t('bots.schedules.neverRun')}</span>
                          )}
                        </div>
                      </div>
                      <Switch
                        checked={schedule.enabled}
                        disabled={isBusy}
                        aria-label={t('bots.schedules.enableToggle', { name: schedule.name })}
                        onCheckedChange={(checked) => void toggleEnabled(schedule, checked)}
                      />
                    </div>
                    <div className="flex items-center justify-end gap-1.5">
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 px-2 text-xs"
                        disabled={isRunning || isBusy}
                        onClick={() => void runNow(schedule)}
                      >
                        <Play />
                        {t(isRunning ? 'bots.schedules.running' : 'bots.schedules.runNow')}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 px-2 text-xs"
                        disabled={isBusy}
                        onClick={() => switchMode({ editing: schedule })}
                      >
                        <Pencil />
                        {t('bots.schedules.edit')}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={isBusy || isRunning}
                        className="h-7 px-2 text-xs hover:text-destructive"
                        onClick={() => void remove(schedule)}
                      >
                        <Trash2 />
                        {t('bots.schedules.remove')}
                      </Button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
          <p className="text-muted-foreground text-xs leading-relaxed">
            {t('bots.schedules.footerHint')}
          </p>
        </>
      ) : (
        <div className={cn(embedded && 'grid gap-3 rounded-xl border bg-card p-4')}>
          {embedded && (
            <h4 className="font-medium text-sm">
              {t(
                mode.editing ? 'bots.schedules.form.editTitle' : 'bots.schedules.form.createTitle'
              )}
            </h4>
          )}
          <ScheduleForm
            botId={currentBot.id}
            groupsEnabled={currentBot.groups === true}
            editing={mode.editing}
            embedded={embedded}
            chats={chats}
            connectors={connectors}
            onBack={() => switchMode('list')}
            onSaved={() => {
              switchMode('list');
              void useBotsStore.getState().refreshSchedules();
            }}
          />
        </div>
      )}
    </div>
  );
}

export function ScheduleForm({
  botId,
  groupsEnabled = false,
  editing,
  embedded,
  chats,
  connectors,
  onBack,
  onSaved,
}: {
  botId: string;
  groupsEnabled?: boolean;
  editing: BotSchedule | null;
  embedded: boolean;
  chats: readonly BotChat[];
  connectors: readonly { pluginId: string; name: string }[];
  onBack: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const id = useId();
  const [form, setForm] = useState<ScheduleFormState>(() =>
    initialScheduleForm(editing ?? undefined)
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pluginName = (pluginId: string) =>
    connectors.find((connector) => connector.pluginId === pluginId)?.name ?? pluginId;

  const selectedChatKeys = new Set(form.chats.map(chatKey));
  const payload = buildScheduleSaveInput(botId, form, editing ?? undefined);

  const toggleDay = (day: number, checked: boolean) => {
    setForm((prev) => {
      const next = new Set(prev.weekdays);
      if (checked) next.add(day);
      else next.delete(day);
      return { ...prev, weekdays: [...next].sort((a, b) => a - b) };
    });
  };

  const toggleChat = (chat: BotChatRefInput, checked: boolean) => {
    const key = chatKey(chat);
    setForm((prev) => ({
      ...prev,
      chats: checked
        ? [...prev.chats.filter((item) => chatKey(item) !== key), chat]
        : prev.chats.filter((item) => chatKey(item) !== key),
    }));
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !payload) return;
    // 只保留仍存在的群引用，避免已删群占配额；未开启群聊时不展示群选项且保留已有群推送目标
    const validKeys = new Set(chats.map(chatKey));
    const filtered = {
      ...payload,
      deliver: {
        ...payload.deliver,
        chats: groupsEnabled
          ? payload.deliver.chats
              .filter((item) => validKeys.has(chatKey(item)))
              .slice(0, MAX_BOT_SCHEDULE_CHATS)
          : (editing?.deliver.chats ?? []),
      },
    };
    setBusy(true);
    setError(null);
    const result = await callBots((api) => api.saveSchedule(filtered));
    setBusy(false);
    if (!result.ok) {
      setError(result.error ?? t('bots.actionFailed'));
      return;
    }
    onSaved();
  };

  const modes: { value: ScheduleFrequencyMode; label: string }[] = [
    { value: 'daily', label: t('bots.schedules.form.modeDaily') },
    { value: 'weekdays', label: t('bots.schedules.form.modeWeekdays') },
    { value: 'weekly', label: t('bots.schedules.form.modeWeekly') },
    { value: 'interval', label: t('bots.schedules.form.modeInterval') },
  ];

  return (
    <form
      className={cn('grid gap-3.5', !embedded && 'max-h-[65vh] overflow-y-auto pr-0.5')}
      onSubmit={(e) => void submit(e)}
    >
      <Field
        label={t('bots.schedules.form.name')}
        htmlFor={`${id}-name`}
        hint={t('bots.schedules.form.nameHint')}
      >
        <Input
          id={`${id}-name`}
          value={form.name}
          maxLength={40}
          placeholder={t('bots.schedules.form.namePlaceholder')}
          disabled={busy}
          onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
        />
      </Field>

      <Field
        label={t('bots.schedules.form.prompt')}
        htmlFor={`${id}-prompt`}
        hint={t('bots.schedules.form.promptHint')}
      >
        <Textarea
          id={`${id}-prompt`}
          rows={4}
          value={form.prompt}
          maxLength={MAX_BOT_SCHEDULE_PROMPT_CHARS}
          placeholder={t('bots.schedules.form.promptPlaceholder')}
          disabled={busy}
          onChange={(e) => setForm((prev) => ({ ...prev, prompt: e.target.value }))}
        />
      </Field>

      <fieldset className="m-0 grid min-w-0 gap-1.5 border-0 p-0">
        <legend className="mb-1.5 font-medium text-muted-foreground text-xs">
          {t('bots.schedules.form.frequency')}
        </legend>
        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
          {modes.map((item) => (
            <Button
              key={item.value}
              type="button"
              size="sm"
              variant={form.mode === item.value ? 'default' : 'outline'}
              disabled={busy}
              onClick={() => setForm((prev) => ({ ...prev, mode: item.value }))}
            >
              {item.label}
            </Button>
          ))}
        </div>
      </fieldset>

      {form.mode === 'weekly' && (
        <div className="flex flex-wrap gap-1.5">
          {WEEKDAY_DISPLAY_ORDER.map((day) => {
            const active = form.weekdays.includes(day);
            return (
              <Button
                key={day}
                type="button"
                size="sm"
                variant={active ? 'default' : 'outline'}
                className="h-7 px-2 text-xs"
                aria-pressed={active}
                disabled={busy}
                onClick={() => toggleDay(day, !active)}
              >
                {t(WEEKDAY_LABEL_KEYS[day])}
              </Button>
            );
          })}
        </div>
      )}

      {form.mode === 'interval' ? (
        <Field
          label={t('bots.schedules.form.minutes')}
          htmlFor={`${id}-minutes`}
          hint={t('bots.schedules.form.minutesHint')}
        >
          <Input
            id={`${id}-minutes`}
            type="number"
            min={MIN_BOT_SCHEDULE_INTERVAL_MINUTES}
            max={MAX_BOT_SCHEDULE_INTERVAL_MINUTES}
            step={1}
            value={form.minutes}
            disabled={busy}
            onChange={(e) => setForm((prev) => ({ ...prev, minutes: e.target.value }))}
          />
        </Field>
      ) : (
        <Field label={t('bots.schedules.form.time')} htmlFor={`${id}-time`}>
          <Input
            id={`${id}-time`}
            type="time"
            value={form.time}
            disabled={busy}
            onChange={(e) => setForm((prev) => ({ ...prev, time: e.target.value }))}
          />
        </Field>
      )}

      <fieldset className="m-0 grid min-w-0 gap-1.5 border-0 p-0">
        <legend className="mb-1.5 font-medium text-muted-foreground text-xs">
          {t('bots.schedules.form.deliver')}
        </legend>
        <div className="grid gap-2">
          <label
            htmlFor={`${id}-desktop`}
            className="flex cursor-pointer items-center gap-2 text-sm"
          >
            <Checkbox
              id={`${id}-desktop`}
              checked={form.desktop}
              disabled={busy}
              onCheckedChange={(checked) =>
                setForm((prev) => ({ ...prev, desktop: checked === true }))
              }
            />
            <span>{t('bots.schedules.form.deliverDesktop')}</span>
          </label>

          {groupsEnabled && (
            <div className="grid gap-1.5 rounded-md border p-2.5">
              <span className="font-medium text-muted-foreground text-xs">
                {t('bots.schedules.form.deliverChats')}
              </span>
              {chats.length === 0 ? (
                <p className="text-muted-foreground text-xs">
                  {t('bots.schedules.form.noAllowedChats')}
                </p>
              ) : (
                <div className="grid max-h-32 gap-1.5 overflow-y-auto">
                  {chats.map((chat, index) => {
                    const key = chatKey(chat);
                    const chatInputId = `${id}-chat-${index}`;
                    const checked = selectedChatKeys.has(key);
                    return (
                      <label
                        key={key}
                        htmlFor={chatInputId}
                        className="flex cursor-pointer items-center gap-2 text-sm"
                      >
                        <Checkbox
                          id={chatInputId}
                          checked={checked}
                          disabled={busy}
                          onCheckedChange={(value) =>
                            toggleChat(
                              { pluginId: chat.pluginId, chatId: chat.chatId },
                              value === true
                            )
                          }
                        />
                        <span className="min-w-0 flex-1 truncate">{chat.title}</span>
                        <span className="shrink-0 text-muted-foreground text-xs">
                          {pluginName(chat.pluginId)}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </fieldset>

      {error && (
        <InlineMessage tone="error" className="break-all">
          {error}
        </InlineMessage>
      )}

      <p className="text-muted-foreground text-xs leading-relaxed">
        {t('bots.schedules.footerHint')}
      </p>

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onBack}>
          {t('bots.schedules.form.back')}
        </Button>
        <Button type="submit" size="sm" disabled={busy || !payload}>
          {t(editing ? 'bots.schedules.form.save' : 'bots.schedules.form.create')}
        </Button>
      </div>
    </form>
  );
}
