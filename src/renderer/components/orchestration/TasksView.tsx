import type { Run, Task, TaskStatus } from '@fynvra/core';
import { ChevronRight, GitBranch, GitPullRequest, Link2, Loader2, Target } from 'lucide-react';
import { type Ref, useRef, useState } from 'react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Progress } from '@/components/ui/progress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useT } from '@/i18n/I18nProvider';
import type { OrchestrationSnapshotView } from '@/lib/api/orchestration';
import { cn } from '@/lib/utils';
import {
  activeDispatchOf,
  dispatchesOf,
  latestDispatchOf,
  latestMessageOfTask,
  tasksByStatus,
} from '@/stores/orchestration';
import { findSession, useSessionsStore } from '@/stores/sessions';
import { RoleBadge, StatusDot, WorkflowNodeDots, WorkflowProgress } from './common';
import {
  attemptDisplay,
  formatDuration,
  formatRelative,
  messageSummary,
  oneLine,
  progressCounts,
  TASK_STATUS_ORDER,
  taskStatusLabel,
} from './format';
import { useNow } from './hooks';

/** 「任务」tab：Run 目标一行 + 按状态分组的任务卡片。 */
export function TasksView({
  view,
  run,
  runs,
  onSelectRun,
  onOpenTask,
}: {
  view: OrchestrationSnapshotView;
  run: Run;
  runs: Run[];
  onSelectRun: (runId: string) => void;
  onOpenTask: (taskId: string, trigger: HTMLElement) => void;
}) {
  const groups = tasksByStatus(view, run.id);
  const { completed, total, abandoned } = progressCounts(groups);
  const [expandedAbandonedRunId, setExpandedAbandonedRunId] = useState<string | null>(null);
  const abandonedGroupRef = useRef<HTMLDivElement>(null);
  const now = useNow(30_000);
  const t = useT();

  const revealAbandoned = () => {
    setExpandedAbandonedRunId(run.id);
    requestAnimationFrame(() =>
      abandonedGroupRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    );
  };

  return (
    <div className="flex flex-col gap-3 p-3">
      <RunHeader
        run={run}
        runs={runs}
        onSelectRun={onSelectRun}
        completed={completed}
        total={total}
        abandoned={abandoned}
        onShowAbandoned={revealAbandoned}
        now={now}
      />
      {total + abandoned === 0 ? (
        <p className="py-6 text-center text-muted-foreground text-xs">
          {t('orchestration.emptyRun')}
        </p>
      ) : (
        TASK_STATUS_ORDER.filter((status) => groups[status].length > 0).map((status) => (
          <TaskGroup
            key={status}
            status={status}
            tasks={groups[status]}
            view={view}
            now={now}
            onOpenTask={onOpenTask}
            {...(status === 'abandoned'
              ? {
                  groupRef: abandonedGroupRef,
                  open: expandedAbandonedRunId === run.id,
                  onOpenChange: (open: boolean) => setExpandedAbandonedRunId(open ? run.id : null),
                }
              : {})}
          />
        ))
      )}
    </div>
  );
}

function RunHeader({
  run,
  runs,
  onSelectRun,
  completed,
  total,
  abandoned,
  onShowAbandoned,
  now,
}: {
  run: Run;
  runs: Run[];
  onSelectRun: (runId: string) => void;
  completed: number;
  total: number;
  abandoned: number;
  onShowAbandoned: () => void;
  now: number;
}) {
  const t = useT();
  return (
    <div className="rounded-md border bg-card px-2.5 py-2">
      <div className="flex min-w-0 items-center gap-1.5">
        <Target className="size-3.5 shrink-0 text-muted-foreground" />
        <p className="min-w-0 flex-1 truncate font-medium text-sm" title={run.objective}>
          {run.objective || t('orchestration.untitledRun')}
        </p>
        <span className="shrink-0 text-[11px] text-muted-foreground">
          {formatRelative(run.createdAt, now, t)}
        </span>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-1 text-muted-foreground text-xs">
        <span>{t('orchestration.completedOf', { completed, total })}</span>
        {abandoned > 0 && (
          <>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              className="rounded outline-none hover:text-foreground hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
              title={t('orchestration.showAbandoned')}
              onClick={onShowAbandoned}
            >
              {t('orchestration.abandonedCount', { count: abandoned })}
            </button>
          </>
        )}
      </div>
      <Progress
        className="mt-1"
        value={total === 0 ? 0 : (completed / total) * 100}
        aria-label={t('orchestration.progress')}
        aria-valuetext={t('orchestration.completedOf', { completed, total })}
        indicatorClassName="bg-emerald-500"
      />
      {runs.length > 1 && (
        <RunSelect runs={runs} value={run.id} onSelectRun={onSelectRun} className="mt-2" />
      )}
    </div>
  );
}

/** 切换 Run 的下拉；value 为 null 时（当前会话没有 Run）显示占位。 */
export function RunSelect({
  runs,
  value,
  onSelectRun,
  className,
}: {
  runs: Run[];
  value: string | null;
  onSelectRun: (runId: string) => void;
  className?: string;
}) {
  const t = useT();
  const items = runs.map((candidate) => ({
    value: candidate.id,
    label: oneLine(candidate.objective, 40) || candidate.id,
  }));
  return (
    <Select
      items={items}
      value={value}
      onValueChange={(next) => {
        if (typeof next === 'string') onSelectRun(next);
      }}
    >
      <SelectTrigger
        size="sm"
        className={cn('h-7 text-xs', className)}
        aria-label={t('orchestration.switchRun')}
      >
        <SelectValue placeholder={t('orchestration.switchRun')} />
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value} className="text-xs">
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function TaskGroup({
  status,
  tasks,
  view,
  now,
  onOpenTask,
  groupRef,
  open,
  onOpenChange,
}: {
  status: TaskStatus;
  tasks: Task[];
  view: OrchestrationSnapshotView;
  now: number;
  onOpenTask: (taskId: string, trigger: HTMLElement) => void;
  groupRef?: Ref<HTMLDivElement>;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const t = useT();
  return (
    <Collapsible
      ref={groupRef}
      defaultOpen={status !== 'abandoned'}
      open={open}
      onOpenChange={onOpenChange}
    >
      <CollapsibleTrigger className="group flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left font-medium text-muted-foreground text-xs outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50">
        <ChevronRight className="size-3.5 transition-transform group-data-[panel-open]:rotate-90" />
        <StatusDot status={status} />
        {taskStatusLabel(status, t)}
        <span className="ml-auto tabular-nums">{tasks.length}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="mt-1 flex flex-col divide-y divide-foreground/20 border-foreground/20 border-y">
          {tasks.map((task) => (
            <li key={task.id}>
              <TaskCard task={task} view={view} now={now} onOpen={onOpenTask} />
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** 「PR #7」；链接里没有编号时只写「PR」 */
export function pullRequestLabel(url: string, label: string): string {
  const number = /\/pull\/(\d+)/.exec(url)?.[1];
  return number ? `${label} #${number}` : label;
}

function TaskCard({
  task,
  view,
  now,
  onOpen,
}: {
  task: Task;
  view: OrchestrationSnapshotView;
  now: number;
  onOpen: (taskId: string, trigger: HTMLElement) => void;
}) {
  const latest = latestDispatchOf(view, task.id);
  const running = activeDispatchOf(view, task.id);
  const attempts = dispatchesOf(view, task.id).length;
  const message = latestMessageOfTask(view, task.id);
  // statusOf 对未知会话返回 'idle'，这里要区分「未知」，故直接取。
  const workerStatus = useSessionsStore((state) =>
    running
      ? (state.runtimeBySession[running.workerSessionId]?.status ??
        findSession(state, running.workerSessionId)?.status)
      : undefined
  );
  const display = attemptDisplay(running !== undefined, workerStatus);
  const tick = useNow(1_000, display === 'running');
  const t = useT();
  const dependencies = task.dependsOn.map(
    (id) => view.tasks.find((candidate) => candidate.id === id) ?? { id, title: id, missing: true }
  );

  return (
    <button
      type="button"
      className="-mx-3 block w-[calc(100%+1.5rem)] px-3 py-2.5 text-left outline-none transition-colors hover:bg-accent/50 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset"
      onClick={(event) => onOpen(task.id, event.currentTarget)}
    >
      <div className="flex min-w-0 items-center gap-2">
        <StatusDot status={task.status} />
        <span
          className="min-w-0 flex-1 truncate font-semibold text-sm leading-snug"
          title={task.title}
        >
          {task.title}
        </span>
        {message && (
          <span className="shrink-0 text-[11px] text-muted-foreground">
            {formatRelative(message.createdAt, now, t)}
          </span>
        )}
      </div>

      {message && (
        <p className="mt-1 line-clamp-2 text-muted-foreground text-xs leading-relaxed">
          {messageSummary(message, t)}
        </p>
      )}

      <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-muted-foreground">
        <RoleBadge roleId={task.roleId} />
        {latest && latest.mode !== 'in-place' && (
          <span className="flex min-w-0 max-w-full items-center gap-1 font-mono">
            <GitBranch className="size-3 shrink-0" />
            <span className="truncate">{latest.branch}</span>
          </span>
        )}
        {display === 'stopped' && (
          <span
            className="rounded bg-amber-500/15 px-1 text-amber-700 dark:text-amber-300"
            title={t('orchestration.stoppedNotReportedHint')}
          >
            {t('orchestration.stoppedNotReported')}
          </span>
        )}
        {running && display === 'running' && (
          <span className="flex items-center gap-1 text-sky-700 tabular-nums dark:text-sky-300">
            <Loader2 className="size-3 animate-spin" />
            {formatDuration(tick - running.startedAt, t)}
          </span>
        )}
        {attempts > 1 && <span>{t('orchestration.attemptNth', { count: attempts })}</span>}
        {task.pullRequest && (
          // 卡片本身是按钮，不能嵌链接：这里只显示，可点的链接在任务抽屉
          <span
            className="flex items-center gap-1 text-sky-700 dark:text-sky-300"
            title={task.pullRequest.url}
          >
            <GitPullRequest className="size-3 shrink-0" />
            {pullRequestLabel(task.pullRequest.url, t('orchestration.pullRequest'))}
          </span>
        )}
      </div>

      {task.workflow && (
        <>
          <WorkflowProgress workflow={task.workflow} className="mt-1" />
          <WorkflowNodeDots workflow={task.workflow} className="mt-1" />
        </>
      )}

      {dependencies.length > 0 && (
        <p className="mt-1 flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
          <Link2 className="size-3 shrink-0" />
          <span className="truncate">
            {t('orchestration.dependsOn')}
            {dependencies.map((dependency, index) => (
              <span
                key={dependency.id}
                className={cn(
                  'status' in dependency && dependency.status === 'completed'
                    ? ''
                    : 'text-amber-700 dark:text-amber-300'
                )}
              >
                {index > 0 && t('orchestration.nameSeparator')}
                {dependency.title}
              </span>
            ))}
          </span>
        </p>
      )}
    </button>
  );
}
