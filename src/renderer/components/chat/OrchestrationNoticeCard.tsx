import type { Task } from '@fynvra/core';
import {
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleX,
  ListChecks,
  type LucideIcon,
  MessageCircleQuestion,
} from 'lucide-react';
import { memo, useEffect, useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { useOrchestrationStore } from '@/stores/orchestration';
import { findSession, type TimelineMessage, useSessionsStore } from '@/stores/sessions';
import { useSettingsStore } from '@/stores/settings';
import { ChatMarkdown } from './ChatMarkdown';
import {
  type OrchestrationNoticeTone,
  type ParsedOrchestrationMessage,
  type ParsedOrchestrationNotice,
  type ParsedOrchestrationReview,
  parseOrchestrationNotice,
  summarizeOrchestrationNotice,
} from './orchestrationNotice';

const TONE_STYLE: Record<OrchestrationNoticeTone, { card: string; icon: string; badge: string }> = {
  success: {
    card: 'border-emerald-500/30 bg-emerald-500/5',
    icon: 'text-emerald-600 dark:text-emerald-400',
    badge: 'border-transparent bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  },
  danger: {
    card: 'border-destructive/30 bg-destructive/5',
    icon: 'text-destructive',
    badge: 'border-transparent bg-destructive/10 text-destructive dark:bg-destructive/20',
  },
  warning: {
    card: 'border-amber-500/30 bg-amber-500/5',
    icon: 'text-amber-600 dark:text-amber-400',
    badge: 'border-transparent bg-amber-500/15 text-amber-700 dark:text-amber-300',
  },
  info: {
    card: 'border-sky-500/30 bg-sky-500/5',
    icon: 'text-sky-600 dark:text-sky-400',
    badge: 'border-transparent bg-sky-500/15 text-sky-700 dark:text-sky-300',
  },
};

/** 卡片共用的工作区编排快照订阅，避免虚拟列表滚动时频繁退订重载 */
const RELEASE_DELAY_MS = 10_000;
const workspaceHolds = new Map<
  string,
  { count: number; release: () => void; timer: ReturnType<typeof setTimeout> | null }
>();

function holdWorkspace(workspaceId: string): () => void {
  let hold = workspaceHolds.get(workspaceId);
  if (!hold) {
    hold = {
      count: 0,
      release: useOrchestrationStore.getState().watchWorkspace(workspaceId),
      timer: null,
    };
    workspaceHolds.set(workspaceId, hold);
  }
  const current = hold;
  current.count += 1;
  if (current.timer !== null) {
    clearTimeout(current.timer);
    current.timer = null;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    current.count -= 1;
    if (current.count > 0) return;
    current.timer = setTimeout(() => {
      if (current.count > 0) return;
      current.release();
      workspaceHolds.delete(workspaceId);
    }, RELEASE_DELAY_MS);
  };
}

function pickNoticeIcon(
  parsed: ParsedOrchestrationNotice,
  tone: OrchestrationNoticeTone
): LucideIcon {
  if (tone === 'success') return CircleCheck;
  if (tone === 'warning') return MessageCircleQuestion;
  if (tone === 'danger') {
    const hasFailedReport = parsed.messages.some(
      (msg) => msg.type === 'worker_done' && msg.outcome === 'failed'
    );
    return hasFailedReport ? CircleX : CircleAlert;
  }
  return ListChecks;
}

/**
 * 分派者会话中的 Worker 自动唤醒通知卡片：默认折叠，展开后隐藏英文调度规则并渲染结构化汇报。
 */
export const OrchestrationNoticeCard = memo(function OrchestrationNoticeCard({
  message,
}: {
  message: TimelineMessage;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const parsed = useMemo(() => parseOrchestrationNotice(message.text), [message.text]);

  const workspaceId = useSessionsStore(
    (state) => findSession(state, message.sessionId)?.workspaceId
  );
  const hasRefs = Boolean(
    parsed && (parsed.messages.some((msg) => msg.dispatchId) || parsed.standaloneReviews.length > 0)
  );
  useEffect(() => {
    if (!hasRefs || !workspaceId) return;
    return holdWorkspace(workspaceId);
  }, [hasRefs, workspaceId]);

  const snapshot = useOrchestrationStore((state) =>
    workspaceId ? (state.snapshots[workspaceId]?.view ?? null) : null
  );
  const focusTask = useOrchestrationStore((state) => state.focusTask);

  const snapshotIndex = useMemo(() => {
    if (!snapshot) return null;
    const taskById = new Map(snapshot.tasks.map((task) => [task.id, task]));
    const dispatchById = new Map(snapshot.dispatches.map((dispatch) => [dispatch.id, dispatch]));
    const titlesByDispatch = new Map<string, string>();
    for (const dispatch of snapshot.dispatches) {
      const task = taskById.get(dispatch.taskId);
      if (task?.title) titlesByDispatch.set(dispatch.id, task.title);
    }
    return { taskById, dispatchById, titlesByDispatch };
  }, [snapshot]);

  const summary = useMemo(
    () => summarizeOrchestrationNotice(message.text, t, snapshotIndex?.titlesByDispatch),
    [message.text, t, snapshotIndex]
  );

  if (!parsed || !summary) return null;

  const style = TONE_STYLE[summary.tone];
  const Icon = pickNoticeIcon(parsed, summary.tone);
  const totalItems = parsed.messages.length + parsed.standaloneReviews.length;

  const resolveTaskTarget = (
    taskId?: string,
    dispatchId?: string
  ): { task: Task; nodeId?: string } | undefined => {
    if (!snapshotIndex) return undefined;
    const dispatch = dispatchId ? snapshotIndex.dispatchById.get(dispatchId) : undefined;
    const task =
      (dispatch ? snapshotIndex.taskById.get(dispatch.taskId) : undefined) ??
      (taskId ? snapshotIndex.taskById.get(taskId) : undefined);
    if (!task) return undefined;
    return dispatch?.nodeId ? { task, nodeId: dispatch.nodeId } : { task };
  };

  const openTaskPanel = (taskId: string, nodeId?: string) => {
    if (!workspaceId) return;
    const settings = useSettingsStore.getState();
    if (!settings.sidePanelOpen) settings.toggleSidePanel();
    focusTask({ workspaceId, taskId, ...(nodeId ? { nodeId } : {}) });
  };

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className={cn('min-w-0 rounded-md border text-sm', style.card)}
    >
      <CollapsibleTrigger className="group/notice flex w-full min-w-0 items-center gap-2 rounded-md px-3 py-1.5 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
        <Icon className={cn('size-3.5 shrink-0', style.icon)} aria-hidden />
        <span className={cn('shrink-0 font-medium text-xs', style.icon)}>{summary.label}</span>
        {summary.title ? (
          <span
            className="max-w-52 shrink-0 truncate font-medium text-foreground text-xs"
            title={summary.title}
          >
            {summary.title}
          </span>
        ) : (
          totalItems > 1 && (
            <Badge variant="outline" className="shrink-0">
              {t('chat.orchestrationNotice.countBadge', { count: totalItems })}
            </Badge>
          )
        )}
        {summary.statusLabel && (
          <Badge className={cn('shrink-0', style.badge)}>{summary.statusLabel}</Badge>
        )}
        {summary.preview ? (
          <span
            className="min-w-0 flex-1 truncate text-muted-foreground text-xs"
            title={summary.preview}
          >
            {summary.preview}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[panel-open]/notice:rotate-90" />
      </CollapsibleTrigger>

      <CollapsibleContent className="space-y-3 border-t px-3 py-2.5">
        {parsed.messages.map((item, index) => {
          const target = resolveTaskTarget(item.taskId, item.dispatchId);
          return (
            <NoticeMessageSection
              key={item.messageId || `${item.type}-${index}`}
              sessionId={message.sessionId}
              item={item}
              taskTitle={item.taskTitle ?? target?.task.title}
              canViewTask={Boolean(target && workspaceId)}
              onViewTask={target ? () => openTaskPanel(target.task.id, target.nodeId) : undefined}
              separated={index > 0}
            />
          );
        })}

        {parsed.standaloneReviews.map((review, index) => {
          const target = resolveTaskTarget(review.taskId, review.dispatchId);
          return (
            <NoticeReviewSection
              key={`${review.taskId}-${review.dispatchId}`}
              sessionId={message.sessionId}
              review={review}
              canViewTask={Boolean(target && workspaceId)}
              onViewTask={target ? () => openTaskPanel(target.task.id, target.nodeId) : undefined}
              separated={parsed.messages.length > 0 || index > 0}
            />
          );
        })}

        {parsed.fallbackBody && (
          <div className="min-w-0">
            <ChatMarkdown sessionId={message.sessionId} text={parsed.fallbackBody} />
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
});

function itemTone(item: ParsedOrchestrationMessage): OrchestrationNoticeTone {
  if (item.type === 'question') return 'warning';
  if (item.type === 'escalation') return 'danger';
  if (item.outcome === 'succeeded') return 'success';
  if (item.outcome === 'failed') return 'danger';
  return 'info';
}

function NoticeMessageSection({
  sessionId,
  item,
  taskTitle,
  canViewTask,
  onViewTask,
  separated,
}: {
  sessionId: string;
  item: ParsedOrchestrationMessage;
  taskTitle?: string;
  canViewTask: boolean;
  onViewTask?: () => void;
  separated: boolean;
}) {
  const t = useT();
  const tone = itemTone(item);
  const style = TONE_STYLE[tone];

  let statusLabel: string | undefined;
  if (item.type === 'worker_done') {
    if (item.outcome === 'succeeded' || item.outcome === 'failed') {
      const base = t(`orchestration.outcome.${item.outcome}`);
      statusLabel = item.followUp ? t('orchestration.followUp', { outcome: base }) : base;
    } else if (item.subject) {
      statusLabel = item.subject;
    }
  } else if (item.type === 'question') {
    statusLabel = t('orchestration.awaitingReply');
  } else if (item.subject) {
    statusLabel = item.subject;
  }

  return (
    <section className={cn('space-y-2', separated && 'border-t pt-2.5')}>
      <header className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className={cn('font-medium', style.icon)}>
          {t(`orchestration.messageTypes.${item.type}`)}
        </span>
        {statusLabel && <Badge className={style.badge}>{statusLabel}</Badge>}
        {taskTitle && <span className="font-medium text-foreground">{taskTitle}</span>}
        {item.dispatchId && (
          <Badge variant="outline" className="font-mono text-[11px]">
            {item.dispatchId}
          </Badge>
        )}
        {canViewTask && onViewTask && (
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto h-6 shrink-0 px-2 text-xs"
            title={t('tools.viewTaskHint')}
            onClick={onViewTask}
          >
            {t('tools.viewTask')}
          </Button>
        )}
      </header>

      {item.body && (
        <div className="min-w-0">
          <ChatMarkdown sessionId={sessionId} text={item.body} />
        </div>
      )}

      {item.filesModified.length > 0 && (
        <div className="space-y-1.5">
          <div className="font-medium text-muted-foreground text-xs">
            {t('tools.filesChanged', { count: item.filesModified.length })}
          </div>
          <ul className="flex flex-wrap gap-1.5">
            {item.filesModified.map((file, index) => (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: 存在同名或省略项时结合索引保证稳定唯一
                key={`${index}-${file}`}
                className="max-w-full break-all rounded border bg-background/60 px-1.5 py-0.5 font-mono text-foreground text-xs"
              >
                {file}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function NoticeReviewSection({
  sessionId,
  review,
  canViewTask,
  onViewTask,
  separated,
}: {
  sessionId: string;
  review: ParsedOrchestrationReview;
  canViewTask: boolean;
  onViewTask?: () => void;
  separated: boolean;
}) {
  const t = useT();
  return (
    <section className={cn('space-y-2', separated && 'border-t pt-2.5')}>
      <header className="flex flex-wrap items-center gap-1.5 text-xs">
        <Badge className={TONE_STYLE.info.badge}>{t('tools.taskStatus.in-review')}</Badge>
        <span className="font-medium text-foreground">{review.title}</span>
        <Badge variant="outline" className="font-mono text-[11px]">
          {review.dispatchId}
        </Badge>
        {canViewTask && onViewTask && (
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto h-6 shrink-0 px-2 text-xs"
            title={t('tools.viewTaskHint')}
            onClick={onViewTask}
          >
            {t('tools.viewTask')}
          </Button>
        )}
      </header>

      {review.summary && (
        <div className="min-w-0">
          <ChatMarkdown sessionId={sessionId} text={review.summary} />
        </div>
      )}
    </section>
  );
}
