import type { Task } from '@fynvra/core';
import {
  Bot,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleX,
  ListChecks,
  type LucideIcon,
  MessageCircleQuestion,
  Workflow,
} from 'lucide-react';
import { memo, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { useOrchestrationStore } from '@/stores/orchestration';
import {
  findSession,
  selectArchivedSessionsOf,
  selectMessagesOf,
  selectSessionsOf,
  type TimelineMessage,
  useSessionsStore,
} from '@/stores/sessions';
import { useSettingsStore } from '@/stores/settings';
import { ChatMarkdown } from './ChatMarkdown';
import { WORKFLOW_TAG_CLASS } from './DispatchProgress';
import {
  buildWorkerIdentityIndex,
  cleanMarkdownToPlainText,
  isIdentityToolCallName,
  messageActionMeta,
  type OrchestrationNoticeTone,
  type ParsedOrchestrationMessage,
  type ParsedOrchestrationNotice,
  type ParsedOrchestrationReview,
  parseOrchestrationNotice,
  type ResolvedWorkerIdentity,
  resolveMessageWorkerIdentity,
  resolveReviewWorkerIdentity,
  shortIdTag,
  summarizeOrchestrationNotice,
} from './orchestrationNotice';
import { useRoles } from './roles';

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

/** 与 DispatchTaskCard 呼应的角色/工作流徽标 */
function WorkerRoleBadge({
  identity,
  className,
}: {
  identity: ResolvedWorkerIdentity;
  className?: string;
}) {
  if (!identity.roleBadge) return null;
  const tooltip =
    identity.isWorkflow && identity.roleName
      ? `${identity.roleBadge} (${identity.roleName})`
      : identity.roleBadge;
  if (identity.isWorkflow) {
    return (
      <Badge className={cn('max-w-44 shrink-0', WORKFLOW_TAG_CLASS, className)} title={tooltip}>
        <Workflow />
        <span className="truncate">{identity.roleBadge}</span>
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className={cn('max-w-36 shrink-0', className)} title={tooltip}>
      <Bot />
      <span className="truncate">{identity.roleBadge}</span>
    </Badge>
  );
}

/** 批量合并通知卡片头部展示的单个 Worker 身份胶囊 */
function WorkerCapsuleBadge({ identity }: { identity: ResolvedWorkerIdentity }) {
  if (!identity.fullLabel) return null;
  if (identity.isWorkflow) {
    return (
      <Badge
        className={cn('max-w-44 min-w-0 shrink', WORKFLOW_TAG_CLASS)}
        title={identity.fullLabel}
      >
        <Workflow />
        <span className="truncate">{identity.fullLabel}</span>
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className="max-w-44 min-w-0 shrink" title={identity.fullLabel}>
      <Bot />
      <span className="truncate">{identity.fullLabel}</span>
    </Badge>
  );
}

/**
 * 分派者会话中的 Worker 自动唤醒通知卡片：默认折叠，突出展示回复来源 Worker（角色/工作流 + 任务描述），
 * 展开后隐藏英文调度规则并渲染结构化汇报。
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
  const sessions = useSessionsStore(selectSessionsOf(workspaceId ?? ''));
  const archivedSessions = useSessionsStore(selectArchivedSessionsOf(workspaceId ?? ''));
  const roles = useRoles();

  // 仅订阅涉及身份回溯的工具调用引用，避免助手流式文本增量触发无谓重算
  const orchestrationToolCalls = useSessionsStore(
    useShallow((state) => {
      const msgs = selectMessagesOf(message.sessionId)(state);
      return msgs.flatMap((msg) =>
        msg.toolCalls.filter((call) => isIdentityToolCallName(call.name))
      );
    })
  );

  const identityIndex = useMemo(
    () =>
      buildWorkerIdentityIndex({
        snapshot,
        sessions,
        archivedSessions,
        messages: [{ toolCalls: orchestrationToolCalls }],
        roles,
      }),
    [snapshot, sessions, archivedSessions, orchestrationToolCalls, roles]
  );

  const snapshotIndex = useMemo(() => {
    if (!snapshot) return null;
    const taskById = new Map(snapshot.tasks.map((task) => [task.id, task]));
    const dispatchById = new Map(snapshot.dispatches.map((dispatch) => [dispatch.id, dispatch]));
    return { taskById, dispatchById };
  }, [snapshot]);

  const summary = useMemo(
    () => summarizeOrchestrationNotice(message.text, t, identityIndex, roles),
    [message.text, t, identityIndex, roles]
  );

  const messageIdentities = useMemo(
    () =>
      parsed
        ? parsed.messages.map((item) => resolveMessageWorkerIdentity(item, identityIndex, roles, t))
        : [],
    [parsed, identityIndex, roles, t]
  );
  const reviewIdentities = useMemo(
    () =>
      parsed
        ? parsed.standaloneReviews.map((review) =>
            resolveReviewWorkerIdentity(review, identityIndex, roles, t)
          )
        : [],
    [parsed, identityIndex, roles, t]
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

  const renderCollapsedHeader = () => {
    if (totalItems === 1) {
      const singleMessage = parsed.messages[0];
      const singleReview = parsed.standaloneReviews[0];
      const singleIdentity = singleMessage ? messageIdentities[0] : reviewIdentities[0];
      const actionBadge = singleMessage
        ? messageActionMeta(singleMessage, t).actionStatusBadge
        : t('tools.taskStatus.in-review');
      const fullDispatchRef = singleMessage?.dispatchId ?? singleReview?.dispatchId;
      const titleHint =
        singleIdentity?.workerTitle &&
        singleIdentity.workerTitle === singleIdentity.shortId &&
        fullDispatchRef
          ? fullDispatchRef
          : singleIdentity?.workerTitle;

      return (
        <>
          <Icon className={cn('size-3.5 shrink-0', style.icon)} aria-hidden />
          {singleIdentity && <WorkerRoleBadge identity={singleIdentity} />}
          {singleIdentity?.workerTitle && (
            <span
              className="max-w-52 shrink-0 truncate font-medium text-foreground text-xs"
              title={titleHint}
            >
              {singleIdentity.workerTitle}
            </span>
          )}
          <Badge className={cn('shrink-0', style.badge)}>{actionBadge}</Badge>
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
        </>
      );
    }

    if (totalItems > 1) {
      const namedIdentities = [...messageIdentities, ...reviewIdentities].filter(
        (identity) => identity.fullLabel !== ''
      );
      const separator = t('orchestration.nameSeparator');
      const onlyReviews = parsed.messages.length === 0 && parsed.standaloneReviews.length > 0;
      const countText = t('chat.orchestrationNotice.countBadge', { count: totalItems });
      const batchBadge = onlyReviews
        ? t('chat.orchestrationNotice.actionStatusPair', {
            action: t('tools.taskStatus.in-review'),
            status: countText,
          })
        : summary.statusLabel
          ? t('chat.orchestrationNotice.actionStatusPair', {
              action: countText,
              status: summary.statusLabel,
            })
          : countText;

      // 头部胶囊已列出参与回复的 Worker 名称，右侧预览优先展示正文摘要以免重复
      const bodySnippets = [
        ...parsed.messages.map((msg) =>
          cleanMarkdownToPlainText(msg.body.replace(/^\[Workflow "[^"]+" · node "[^"]+"\]\s*/, ''))
        ),
        ...parsed.standaloneReviews.map((review) => cleanMarkdownToPlainText(review.summary)),
      ].filter((part) => part !== '');
      const batchPreview =
        bodySnippets.length > 0 ? bodySnippets.join(' · ') : summary.preview || '';

      return (
        <>
          <Icon className={cn('size-3.5 shrink-0', style.icon)} aria-hidden />
          {namedIdentities.slice(0, 2).map((identity, idx) => (
            <WorkerCapsuleBadge
              // biome-ignore lint/suspicious/noArrayIndexKey: 同批有序胶囊按顺序与标签共同定位
              key={`${idx}-${identity.fullLabel}`}
              identity={identity}
            />
          ))}
          {namedIdentities.length > 2 && (
            <Badge
              variant="outline"
              className="shrink-0"
              title={t('chat.orchestrationNotice.moreWorkersHint', {
                names: namedIdentities.map((identity) => identity.fullLabel).join(separator),
              })}
            >
              {t('chat.orchestrationNotice.moreWorkers', { count: namedIdentities.length - 2 })}
            </Badge>
          )}
          <Badge className={cn('shrink-0', style.badge)}>{batchBadge}</Badge>
          {batchPreview ? (
            <span
              className="min-w-0 flex-1 truncate text-muted-foreground text-xs"
              title={batchPreview}
            >
              {batchPreview}
            </span>
          ) : (
            <span className="flex-1" />
          )}
        </>
      );
    }

    return (
      <>
        <Icon className={cn('size-3.5 shrink-0', style.icon)} aria-hidden />
        <span className={cn('shrink-0 font-medium text-xs', style.icon)}>{summary.label}</span>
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
      </>
    );
  };

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className={cn('min-w-0 rounded-md border text-sm', style.card)}
    >
      <CollapsibleTrigger className="group/notice flex w-full min-w-0 items-center gap-2 rounded-md px-3 py-1.5 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
        {renderCollapsedHeader()}
        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[panel-open]/notice:rotate-90" />
      </CollapsibleTrigger>

      <CollapsibleContent className="space-y-3 border-t px-3 py-2.5">
        {parsed.messages.map((item, index) => {
          const identity = messageIdentities[index];
          if (!identity) return null;
          const target = resolveTaskTarget(identity.taskId ?? item.taskId, item.dispatchId);
          return (
            <NoticeMessageSection
              key={item.messageId || `${item.type}-${index}`}
              sessionId={message.sessionId}
              item={item}
              identity={identity}
              canViewTask={Boolean(target && workspaceId)}
              onViewTask={target ? () => openTaskPanel(target.task.id, target.nodeId) : undefined}
              separated={index > 0}
            />
          );
        })}

        {parsed.standaloneReviews.map((review, index) => {
          const identity = reviewIdentities[index];
          if (!identity) return null;
          const target = resolveTaskTarget(review.taskId, review.dispatchId);
          return (
            <NoticeReviewSection
              key={`${review.taskId}-${review.dispatchId}`}
              sessionId={message.sessionId}
              review={review}
              identity={identity}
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

function NoticeMessageSection({
  sessionId,
  item,
  identity,
  canViewTask,
  onViewTask,
  separated,
}: {
  sessionId: string;
  item: ParsedOrchestrationMessage;
  identity: ResolvedWorkerIdentity;
  canViewTask: boolean;
  onViewTask?: () => void;
  separated: boolean;
}) {
  const t = useT();
  const meta = messageActionMeta(item, t);
  const style = TONE_STYLE[meta.tone];
  const shortDispatch = shortIdTag(item.dispatchId);
  const showShortDispatch = Boolean(shortDispatch && shortDispatch !== identity.workerTitle);

  return (
    <section className={cn('space-y-2', separated && 'border-t pt-2.5')}>
      <header className="flex flex-wrap items-center gap-1.5 text-xs">
        <WorkerRoleBadge identity={identity} />
        {identity.workerTitle && (
          <span
            className="font-semibold text-foreground"
            title={
              identity.workerTitle === identity.shortId && item.dispatchId
                ? item.dispatchId
                : identity.workerTitle
            }
          >
            {identity.workerTitle}
          </span>
        )}
        <span className={cn('font-medium', style.icon)}>{meta.shortAction}</span>
        {meta.statusLabel && <Badge className={style.badge}>{meta.statusLabel}</Badge>}
        {showShortDispatch && (
          <Badge
            variant="outline"
            className="border-border/60 font-mono font-normal text-[11px] text-muted-foreground"
            title={item.dispatchId}
          >
            {shortDispatch}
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
  identity,
  canViewTask,
  onViewTask,
  separated,
}: {
  sessionId: string;
  review: ParsedOrchestrationReview;
  identity: ResolvedWorkerIdentity;
  canViewTask: boolean;
  onViewTask?: () => void;
  separated: boolean;
}) {
  const t = useT();
  const shortDispatch = shortIdTag(review.dispatchId);
  const showShortDispatch = Boolean(shortDispatch && shortDispatch !== identity.workerTitle);

  return (
    <section className={cn('space-y-2', separated && 'border-t pt-2.5')}>
      <header className="flex flex-wrap items-center gap-1.5 text-xs">
        <WorkerRoleBadge identity={identity} />
        <span className="font-semibold text-foreground">{identity.workerTitle}</span>
        <Badge className={TONE_STYLE.info.badge}>{t('tools.taskStatus.in-review')}</Badge>
        {showShortDispatch && (
          <Badge
            variant="outline"
            className="border-border/60 font-mono font-normal text-[11px] text-muted-foreground"
            title={review.dispatchId}
          >
            {shortDispatch}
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

      {review.summary && (
        <div className="min-w-0">
          <ChatMarkdown sessionId={sessionId} text={review.summary} />
        </div>
      )}
    </section>
  );
}
