import type { Dispatch, Task, TaskWorkflow } from '@fynvra/core';
import {
  ArrowLeft,
  ChevronRight,
  CircleCheck,
  CircleX,
  FileCode2,
  FileText,
  GitBranch,
  GitCompareArrows,
  GitPullRequest,
  History,
  Link2,
  Loader2,
  type LucideIcon,
  MessagesSquare,
  Terminal,
} from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { FileTypeIcon } from '@/components/files/FileTypeIcon';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { useT } from '@/i18n/I18nProvider';
import type { OrchestrationSnapshotView } from '@/lib/api/orchestration';
import { cn } from '@/lib/utils';
import { dispatchesOf, latestDispatchOf, messagesOf } from '@/stores/orchestration';
import { CompactMarkdown } from './CompactMarkdown';
import {
  RoleBadge,
  StatusBadge,
  StatusDot,
  WorkflowProgress,
  workflowNodeDispatchId,
  workflowPartOf,
} from './common';
import { formatClock, formatDuration, splitSummary } from './format';
import { useNow } from './hooks';
import { MessageStream } from './MessageStream';
import { pullRequestLabel } from './TasksView';
import { WorkerOutput } from './WorkerOutput';
import { WorkflowRunGraph } from './WorkflowRunGraph';

/**
 * 任务详情：盖在面板上的抽屉（非模态，Esc 或「返回」关闭）。只读：合并 / 打回是主 agent 的事，
 * 用户通过对话指挥它。
 */
export function TaskDrawer({
  view,
  task,
  onClose,
  onOpenTask,
  onReview,
  focusNode,
}: {
  view: OrchestrationSnapshotView;
  task: Task;
  onClose: () => void;
  onOpenTask: (taskId: string) => void;
  onReview: (dispatchId: string) => void;
  /** 从对话里请求定位的工作流节点；`seq` 变化时把输出切到该节点最新一次尝试 */
  focusNode?: { nodeId: string; seq: number } | null;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const t = useT();
  const dispatches = dispatchesOf(view, task.id);
  const latest = latestDispatchOf(view, task.id);
  // 无 git 的尝试原地进行：没有分支，也没有 diff 可看
  const inPlace = latest?.mode === 'in-place';
  const reviewable =
    latest && !inPlace && (task.status === 'in-review' || task.status === 'completed');
  // 在流程图里点选的节点及其尝试；没有时输出区显示最新一次尝试
  const [picked, setPicked] = useState<{ nodeId: string; dispatchId: string } | null>(null);
  const pickedValid = picked && dispatches.some((dispatch) => dispatch.id === picked.dispatchId);
  const outputId = pickedValid ? picked.dispatchId : latest?.id;
  const outputRef = useRef<HTMLDivElement>(null);
  const outputSettled =
    dispatches.find((dispatch) => dispatch.id === outputId)?.settledAt !== undefined;
  // 已结算的输出默认收起（收起时不挂载、不加载）；定位到节点时自动展开
  const [outputOpen, setOutputOpen] = useState(false);
  const revealOutput = () => {
    setOutputOpen(true);
    window.requestAnimationFrame(() =>
      outputRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    );
  };
  const settledTask = task.status === 'completed' || task.status === 'abandoned';
  const messageCount = dispatches.reduce(
    (sum, dispatch) => sum + messagesOf(view, dispatch.id).length,
    0
  );
  const pickedName =
    pickedValid && task.workflow && Array.isArray(task.workflow.steps)
      ? (task.workflow.steps.find((step) => step.id === picked.nodeId)?.name ?? picked.nodeId)
      : null;
  // 多份分工时正在查看的是哪一份
  const pickedPart =
    pickedValid && task.workflow
      ? workflowPartOf(task.workflow, picked.nodeId, picked.dispatchId)
      : undefined;

  useEffect(() => {
    containerRef.current?.focus();
  }, []);

  // 只在请求序号变化时定位一次，之后快照更新不再覆盖用户在图里的选择
  const focusSeq = focusNode?.seq;
  // biome-ignore lint/correctness/useExhaustiveDependencies: 按请求序号触发
  useEffect(() => {
    if (!focusNode || !task.workflow) return;
    const dispatchId = workflowNodeDispatchId(task.workflow, dispatches, focusNode.nodeId);
    if (!dispatchId) return;
    setPicked({ nodeId: focusNode.nodeId, dispatchId });
    revealOutput();
  }, [focusSeq]);

  const attemptAside = latest ? (
    latest.settledAt === undefined ? (
      <Badge className="border-transparent bg-sky-500/15 px-1.5 py-0 text-[10px] text-sky-700 dark:text-sky-300">
        {t('orchestration.running')}
      </Badge>
    ) : latest.outcome === 'failed' ? (
      <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
        {t('orchestration.outcome.failed')}
      </Badge>
    ) : (
      <Badge className="border-transparent bg-emerald-500/15 px-1.5 py-0 text-[10px] text-emerald-700 dark:text-emerald-300">
        {t('orchestration.outcome.succeeded')}
      </Badge>
    )
  ) : undefined;

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="false"
      aria-label={t('orchestration.taskDetails', { title: task.title })}
      tabIndex={-1}
      className="absolute inset-0 z-20 flex flex-col bg-sidebar outline-none transition-[opacity,translate] duration-150 starting:translate-x-3 starting:opacity-0"
      onKeyDown={(event) => {
        // 下拉等经 Portal 渲染在抽屉之外：它们自己处理 Esc
        if (event.key === 'Escape' && containerRef.current?.contains(event.target as Node)) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="shrink-0 border-b border-border/80 bg-background/40 px-3.5 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t('orchestration.backToTasks')}
              title={t('orchestration.backToTasksHint')}
              onClick={onClose}
            >
              <ArrowLeft />
            </Button>
            <StatusBadge status={task.status} />
            <RoleBadge roleId={task.roleId} />
          </div>
          {reviewable && (
            <Button
              size="sm"
              variant="outline"
              className="h-7 shrink-0 px-2.5 text-xs"
              onClick={() => onReview(latest.id)}
            >
              <GitCompareArrows />
              {t('orchestration.viewChanges')}
            </Button>
          )}
        </div>

        <h2 className="mt-2 font-semibold text-foreground text-sm leading-snug">{task.title}</h2>

        {((latest && !inPlace) || task.pullRequest) && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
            {latest && !inPlace && (
              <span
                className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted/60 px-1.5 py-0.5 font-mono"
                title={latest.branch}
              >
                <GitBranch className="size-3 shrink-0" />
                <span className="truncate">{latest.branch}</span>
              </span>
            )}
            {task.pullRequest && (
              <a
                href={task.pullRequest.url}
                target="_blank"
                rel="noreferrer"
                title={t('orchestration.openPullRequest', { url: task.pullRequest.url })}
                className="inline-flex items-center gap-1 rounded-md bg-sky-500/10 px-1.5 py-0.5 font-medium text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
              >
                <GitPullRequest className="size-3 shrink-0" />
                {pullRequestLabel(task.pullRequest.url, t('orchestration.pullRequest'))}
              </a>
            )}
          </div>
        )}

        {task.workflow && <WorkflowProgress workflow={task.workflow} className="mt-2" />}
      </header>

      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
        {latest && latest.settledAt !== undefined && latest.summary?.trim() && (
          <ResultCard dispatch={latest} attempt={dispatches.length} />
        )}

        {latest?.filesModified && latest.filesModified.length > 0 && (
          <ChangedFilesCard
            files={latest.filesModified}
            onReview={reviewable ? () => onReview(latest.id) : undefined}
          />
        )}

        <BriefSection spec={task.spec} />

        {task.dependsOn.length > 0 && (
          <DependencySection view={view} task={task} onOpenTask={onOpenTask} />
        )}

        {task.workflow && (
          <WorkflowRunGraph
            workflow={task.workflow}
            dispatches={dispatches}
            selectedNodeId={pickedValid ? picked.nodeId : null}
            onOpenOutput={(nodeId, dispatchId) => {
              setPicked({ nodeId, dispatchId });
              revealOutput();
            }}
          />
        )}

        {task.workflow && <WorkflowHistory workflow={task.workflow} />}

        <FoldCard
          icon={History}
          label={t('orchestration.attempts')}
          badge={dispatches.length}
          aside={attemptAside}
          defaultOpen={!settledTask || dispatches.length > 1}
        >
          {dispatches.length === 0 ? (
            <p className="text-muted-foreground text-xs">
              {t(
                task.status === 'todo' ? 'orchestration.waitingDeps' : 'orchestration.notDispatched'
              )}
            </p>
          ) : (
            <div className="max-h-72 overflow-y-auto overscroll-contain pr-1">
              <DispatchTimeline dispatches={dispatches} latestId={latest?.id} />
            </div>
          )}
        </FoldCard>

        <FoldCard
          icon={MessagesSquare}
          label={t('orchestration.messages')}
          badge={messageCount}
          defaultOpen={!settledTask}
        >
          <div className="max-h-72 overflow-y-auto overscroll-contain pr-1">
            <MessageStream view={view} dispatches={dispatches} />
          </div>
        </FoldCard>

        {outputId && (
          <div ref={outputRef} className="flex flex-col gap-1.5">
            {pickedName !== null && (
              <p className="flex min-w-0 items-center gap-1.5 px-1 text-[11px] text-muted-foreground">
                <span className="truncate">
                  {pickedPart && pickedPart.count > 1
                    ? t('orchestration.workflow.viewingPart', {
                        name: pickedName,
                        index: pickedPart.index + 1,
                        count: pickedPart.count,
                        title: pickedPart.part.title,
                      })
                    : t('orchestration.workflow.viewingNode', { name: pickedName })}
                </span>
                {outputId !== latest?.id && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-5 shrink-0 px-1.5 text-[11px]"
                    onClick={() => setPicked(null)}
                  >
                    {t('orchestration.workflow.viewLatest')}
                  </Button>
                )}
              </p>
            )}
            {outputSettled ? (
              <FoldCard
                icon={Terminal}
                label={t('orchestration.output')}
                open={outputOpen}
                onOpenChange={setOutputOpen}
              >
                <WorkerOutput key={outputId} dispatchId={outputId} hideTitle />
              </FoldCard>
            ) : (
              <div className="rounded-xl border border-foreground/12 bg-card/60 p-3">
                <WorkerOutput key={outputId} dispatchId={outputId} />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** 抽屉里的折叠卡片：标题栏带图标、计数徽标与展开箭头，收起时不挂载内容。 */
function FoldCard({
  icon: Icon,
  iconClassName,
  label,
  ariaLabel,
  badge,
  aside,
  className,
  defaultOpen = false,
  open,
  onOpenChange,
  children,
}: {
  icon: LucideIcon;
  iconClassName?: string;
  label: ReactNode;
  ariaLabel?: string;
  badge?: ReactNode;
  aside?: ReactNode;
  className?: string;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={ariaLabel}
      className={cn(
        'shrink-0 overflow-hidden rounded-xl border border-foreground/12 bg-card/60',
        className
      )}
    >
      <Collapsible defaultOpen={defaultOpen} open={open} onOpenChange={onOpenChange}>
        <CollapsibleTrigger className="group flex w-full items-center gap-2 px-3 py-2.5 text-left outline-none transition-colors hover:bg-accent/40 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset">
          <Icon
            aria-hidden="true"
            className={cn('size-3.5 shrink-0 text-muted-foreground', iconClassName)}
          />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground/90 text-xs">
            {label}
          </span>
          {badge !== undefined && (
            <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
              {badge}
            </span>
          )}
          {aside}
          <ChevronRight
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[panel-open]:rotate-90"
          />
        </CollapsibleTrigger>
        <CollapsibleContent className="border-t border-border/60 px-3 py-2.5">
          {children}
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}

function BriefSection({ spec }: { spec: string }) {
  const t = useT();
  return (
    <FoldCard icon={FileText} label={t('orchestration.brief')}>
      {spec.trim() === '' ? (
        <p className="text-muted-foreground text-xs">{t('orchestration.emptyBrief')}</p>
      ) : (
        <div className="max-h-64 overflow-y-auto overscroll-contain pr-1">
          <CompactMarkdown text={spec} className="text-xs leading-relaxed" />
        </div>
      )}
    </FoldCard>
  );
}

/** 顶部结果卡：支持整体折叠收起；长汇报在卡内平滑滚动查看，不挤占下方卡片空间。 */
function ResultCard({ dispatch, attempt }: { dispatch: Dispatch; attempt: number }) {
  const t = useT();
  const failed = dispatch.outcome === 'failed';
  const title = t(failed ? 'orchestration.whyFailed' : 'orchestration.whatWasDone');
  const trimmed = (dispatch.summary ?? '').trim();

  const durationText =
    dispatch.settledAt !== undefined
      ? t('orchestration.took', {
          duration: formatDuration(dispatch.settledAt - dispatch.startedAt, t),
        })
      : '';
  const metaText = [
    attempt > 1 ? t('orchestration.attemptNth', { count: attempt }) : '',
    durationText,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <FoldCard
      defaultOpen
      icon={failed ? CircleX : CircleCheck}
      iconClassName={failed ? 'text-destructive' : 'text-emerald-500'}
      label={title}
      ariaLabel={title}
      aside={
        metaText ? (
          <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
            {metaText}
          </span>
        ) : undefined
      }
      className="bg-card shadow-xs"
    >
      <div className="max-h-60 overflow-y-auto overscroll-contain pr-1">
        <CompactMarkdown text={trimmed} className="text-xs leading-relaxed text-foreground/90" />
      </div>
    </FoldCard>
  );
}

function splitFilePath(path: string): { name: string; dir: string } {
  const normalized = path.replaceAll('\\', '/');
  const slash = normalized.lastIndexOf('/');
  if (slash < 0) return { name: path, dir: '' };
  return { name: normalized.slice(slash + 1), dir: normalized.slice(0, slash) };
}

/** 独立改动文件卡：可整卡折叠，文件多时在卡内滚动查看，一眼看出改了哪些文件。 */
function ChangedFilesCard({
  files,
  onReview,
}: {
  files: readonly string[];
  onReview?: () => void;
}) {
  const t = useT();
  const uniqueFiles = Array.from(new Set(files));

  return (
    <section
      aria-label={t('orchestration.filesChanged', { count: uniqueFiles.length })}
      className="shrink-0 overflow-hidden rounded-xl border border-foreground/12 bg-card shadow-xs"
    >
      <Collapsible defaultOpen>
        <div className="flex items-center gap-2 bg-muted/30 px-3 py-2">
          <CollapsibleTrigger className="group flex min-w-0 flex-1 items-center gap-1.5 rounded text-left outline-none hover:text-foreground focus-visible:ring-[2px] focus-visible:ring-ring/50">
            <FileCode2 aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <h3 className="truncate font-medium text-foreground text-xs">
              {t('orchestration.filesChanged', { count: uniqueFiles.length })}
            </h3>
            <ChevronRight
              aria-hidden="true"
              className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[panel-open]:rotate-90"
            />
          </CollapsibleTrigger>
          {onReview && (
            <button
              type="button"
              onClick={onReview}
              className="inline-flex shrink-0 items-center gap-0.5 rounded text-[11px] text-sky-600 outline-none hover:underline focus-visible:ring-[2px] focus-visible:ring-ring/50 dark:text-sky-400"
            >
              {t('orchestration.viewChanges')}
              <ChevronRight aria-hidden="true" className="size-3" />
            </button>
          )}
        </div>

        <CollapsibleContent className="border-t border-border/60">
          <ul className="max-h-52 divide-y divide-border/40 overflow-y-auto overscroll-contain">
            {uniqueFiles.map((file) => {
              const { name, dir } = splitFilePath(file);
              const content = (
                <>
                  <FileTypeIcon name={name} className="size-3.5 shrink-0" />
                  <span className="max-w-[58%] shrink-0 truncate font-medium text-foreground/90">
                    {name}
                  </span>
                  {dir && (
                    <span className="min-w-0 flex-1 truncate text-right font-mono text-[10px] text-muted-foreground/75">
                      {dir}
                    </span>
                  )}
                </>
              );
              return (
                <li key={file}>
                  {onReview ? (
                    <button
                      type="button"
                      title={file}
                      onClick={onReview}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs outline-none transition-colors hover:bg-accent/50 focus-visible:bg-accent"
                    >
                      {content}
                    </button>
                  ) : (
                    <div
                      title={file}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-xs"
                    >
                      {content}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}

/** 工作流各步的结算记录（最近 30 条），新的在下。 */
function WorkflowHistory({ workflow }: { workflow: TaskWorkflow }) {
  const t = useT();
  // 旧快照可能缺少字段
  const history = Array.isArray(workflow.history) ? workflow.history : [];
  const steps = Array.isArray(workflow.steps) ? workflow.steps : [];
  return (
    <FoldCard
      icon={History}
      label={t('orchestration.workflow.history')}
      badge={history.length > 0 ? history.length : undefined}
    >
      {history.length === 0 ? (
        <p className="text-muted-foreground text-xs">{t('orchestration.workflow.historyEmpty')}</p>
      ) : (
        <ol className="flex flex-col gap-2">
          {history.map((entry) => (
            <li key={`${entry.dispatchId}:${entry.at}`} className="text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium">
                  {entry.part === undefined
                    ? t('orchestration.workflow.entry', {
                        step: steps.findIndex((step) => step.id === entry.nodeId) + 1,
                        stepName: steps.find((step) => step.id === entry.nodeId)?.name ?? '?',
                      })
                    : t('orchestration.workflow.entryPart', {
                        step: steps.findIndex((step) => step.id === entry.nodeId) + 1,
                        stepName: steps.find((step) => step.id === entry.nodeId)?.name ?? '?',
                        part: entry.part + 1,
                      })}
                </span>
                {entry.outcome === 'failed' ? (
                  <Badge variant="destructive">{t('orchestration.outcome.failed')}</Badge>
                ) : (
                  <Badge className="border-transparent bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                    {t('orchestration.outcome.succeeded')}
                  </Badge>
                )}
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  {formatClock(entry.at)}
                </span>
              </div>
              {entry.summary && (
                <p className="mt-0.5 line-clamp-4 whitespace-pre-wrap break-words text-muted-foreground">
                  {entry.summary}
                </p>
              )}
            </li>
          ))}
        </ol>
      )}
    </FoldCard>
  );
}

function DependencySection({
  view,
  task,
  onOpenTask,
}: {
  view: OrchestrationSnapshotView;
  task: Task;
  onOpenTask: (taskId: string) => void;
}) {
  const t = useT();
  const hasUnfinished = task.dependsOn.some(
    (id) => view.tasks.find((candidate) => candidate.id === id)?.status !== 'completed'
  );
  return (
    <FoldCard
      icon={Link2}
      label={t('orchestration.dependencies')}
      badge={task.dependsOn.length}
      defaultOpen={hasUnfinished}
    >
      <ul className="flex flex-col gap-1">
        {task.dependsOn.map((id) => {
          const dependency = view.tasks.find((candidate) => candidate.id === id);
          return (
            <li key={id}>
              {dependency ? (
                <button
                  type="button"
                  className="flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-xs outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  onClick={() => onOpenTask(id)}
                >
                  <StatusDot status={dependency.status} />
                  <span className="min-w-0 flex-1 truncate">{dependency.title}</span>
                  {dependency.status !== 'completed' && (
                    <span className="shrink-0 text-amber-700 text-[11px] dark:text-amber-300">
                      {t('orchestration.unfinished')}
                    </span>
                  )}
                </button>
              ) : (
                <span className="px-1 font-mono text-muted-foreground text-xs">
                  {t('orchestration.missingTask', { id })}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </FoldCard>
  );
}

function DispatchTimeline({
  dispatches,
  latestId,
}: {
  dispatches: Dispatch[];
  latestId: string | undefined;
}) {
  const running = dispatches.some((dispatch) => dispatch.settledAt === undefined);
  const now = useNow(1_000, running);
  const t = useT();
  return (
    <ol className="relative ml-1.5 flex flex-col gap-3 border-l border-border/80 pl-3.5">
      {dispatches.map((dispatch, index) => {
        const { settledAt } = dispatch;
        const superseded = dispatch.id !== latestId;
        return (
          <li key={dispatch.id} className={cn('relative', superseded && 'opacity-70')}>
            <span
              aria-hidden
              className={cn(
                'absolute top-1.5 -left-[18.5px] size-2 rounded-full ring-2 ring-card',
                settledAt === undefined
                  ? 'bg-sky-500'
                  : dispatch.outcome === 'failed'
                    ? 'bg-destructive'
                    : 'bg-emerald-500'
              )}
            />
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="font-medium">
                {t('orchestration.attemptShort', { count: index + 1 })}
              </span>
              {settledAt === undefined ? (
                <Badge className="border-transparent bg-sky-500/15 text-sky-700 dark:text-sky-300">
                  <Loader2 className="animate-spin" />
                  {t('orchestration.running')}
                </Badge>
              ) : dispatch.outcome === 'failed' ? (
                <Badge variant="destructive">{t('orchestration.outcome.failed')}</Badge>
              ) : (
                <Badge className="border-transparent bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                  {t('orchestration.outcome.succeeded')}
                </Badge>
              )}
              {superseded && (
                <span className="text-[11px] text-muted-foreground">
                  {t('orchestration.superseded')}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
              {t('orchestration.started', { time: formatClock(dispatch.startedAt, now) })}
              {settledAt !== undefined
                ? t('orchestration.ended', {
                    time: formatClock(settledAt, now),
                    duration: formatDuration(settledAt - dispatch.startedAt, t),
                  })
                : t('orchestration.elapsed', {
                    duration: formatDuration(now - dispatch.startedAt, t),
                  })}
            </p>
            {superseded && dispatch.summary && (
              <p
                className="mt-1 line-clamp-2 whitespace-pre-wrap break-words text-muted-foreground text-xs"
                title={dispatch.summary}
              >
                {splitSummary(dispatch.summary).lead}
              </p>
            )}
            {(superseded || !dispatch.summary?.trim()) &&
              dispatch.filesModified &&
              dispatch.filesModified.length > 0 && <FilesModified files={dispatch.filesModified} />}
          </li>
        );
      })}
    </ol>
  );
}

function FilesModified({ files }: { files: string[] }) {
  const t = useT();
  return (
    <Collapsible defaultOpen={files.length <= 5} className="mt-1">
      <CollapsibleTrigger className="group flex items-center gap-1 rounded text-[11px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50">
        <ChevronRight className="size-3 transition-transform group-data-[panel-open]:rotate-90" />
        {t('orchestration.filesChanged', { count: files.length })}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="mt-0.5 flex flex-col pl-4 font-mono text-[11px] text-muted-foreground">
          {files.map((file) => (
            <li key={file} className="truncate" title={file}>
              {file}
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}
