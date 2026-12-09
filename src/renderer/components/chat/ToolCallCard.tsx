import type { ChatToolCall } from '@shared/types/chat';
import {
  ChevronRight,
  CircleCheck,
  CircleX,
  FilePen,
  FilePlus,
  FileSearch,
  FileText,
  Flag,
  FolderOpen,
  GitBranch,
  GitCompare,
  GitMerge,
  Hourglass,
  ListChecks,
  LoaderCircle,
  type LucideIcon,
  MessageCircleQuestion,
  MessageSquare,
  NotebookPen,
  Plug,
  ScrollText,
  Search,
  Send,
  SquareTerminal,
  Trash2,
  Undo2,
  Users,
  Workflow,
  Wrench,
} from 'lucide-react';
import { memo, type ReactNode, useEffect, useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { useOrchestrationStore } from '@/stores/orchestration';
import { fileChangeOf } from '@/stores/sessions/timeline';
import { useGeneralPreferencesStore, useSettingsStore } from '@/stores/settings';
import {
  ColoredFileChangeDiff,
  computeFileChangeDiff,
  fileChangeCopyText,
} from './ColoredDiffView';
import { CopyButton } from './CopyButton';
import {
  DispatchStatusBadge,
  useDispatchedTask,
  WORKFLOW_TAG_CLASS,
  WorkflowProgressText,
  WorkflowTaskProgress,
} from './DispatchProgress';
import { formatDuration } from './format';
import { Markdown } from './Markdown';
import {
  describeTool,
  dispatchTaskIdOf,
  dispatchTaskView,
  prettyArgs,
  reportDoneView,
  type ToolFamily,
} from './toolDisplay';

const ICONS: Record<string, LucideIcon> = {
  read: FileText,
  bash: SquareTerminal,
  edit: FilePen,
  write: FilePlus,
  grep: Search,
  find: FileSearch,
  ls: FolderOpen,
  git_readonly: GitBranch,
  dispatch_task: Send,
  write_plan: NotebookPen,
  write_doc: FilePen,
  list_workers: Users,
  wait_for_workers: Hourglass,
  read_worker_output: ScrollText,
  send_to_worker: MessageSquare,
  review_diff: GitCompare,
  run_checks: ListChecks,
  merge_worktree: GitMerge,
  reject_work: Undo2,
  cleanup_worktree: Trash2,
  ask_coordinator: MessageCircleQuestion,
  report_done: Flag,
};

/** 编排 / worker 工具有专门的配色，和普通编程工具区分开 */
const FAMILY_STYLE: Record<ToolFamily, { card: string; icon: string }> = {
  builtin: { card: 'bg-card', icon: 'text-muted-foreground' },
  other: { card: 'bg-card', icon: 'text-muted-foreground' },
  mcp: { card: 'bg-card', icon: 'text-muted-foreground' },
  orchestration: {
    card: 'border-violet-500/30 bg-violet-500/5',
    icon: 'text-violet-600 dark:text-violet-400',
  },
  worker: { card: 'border-sky-500/30 bg-sky-500/5', icon: 'text-sky-600 dark:text-sky-400' },
};

function iconOf(name: string, family: ToolFamily): LucideIcon {
  return ICONS[name] ?? (family === 'mcp' ? Plug : Wrench);
}

/**
 * 工具调用卡片：名称、参数摘要、耗时、状态；展开看完整参数与输出。
 * `live`：卡片属于正在跑的这一轮（edit / write 按设置自动展开改动）。
 */
export const ToolCallCard = memo(function ToolCallCard({
  call,
  live = false,
}: {
  call: ChatToolCall;
  live?: boolean;
}) {
  if (call.name === 'dispatch_task') return <DispatchTaskCard call={call} />;
  if (call.name === 'report_done') return <ReportDoneCard call={call} />;
  return <GenericToolCard call={call} live={live} />;
});

function splitFilePath(filePath: string): { fileName: string; dirPath: string } {
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  if (slash < 0) return { fileName: filePath, dirPath: '' };
  return {
    fileName: filePath.slice(slash + 1),
    dirPath: filePath.slice(0, slash),
  };
}

function GenericToolCard({ call, live }: { call: ChatToolCall; live: boolean }) {
  const t = useT();
  const display = describeTool(call.name, call.args, t);
  const style = FAMILY_STYLE[display.family];
  const Icon = iconOf(call.name, display.family);
  const markdownOutput = display.family === 'orchestration' || display.family === 'worker';
  const change = fileChangeOf(call.name, call.args);
  const computedDiff = useMemo(() => (change ? computeFileChangeDiff(change) : null), [change]);
  const autoExpandEdits = useGeneralPreferencesStore((state) => state.timeline.autoExpandEdits);
  // edit / write 在这一轮还在跑时自动展开改动（工具本身常常几毫秒就结束，不看它自己的状态）；
  // 之前轮次的照常折叠。展开后不自动收起，用户收起的也不再弹开
  const autoOpen = change !== null && autoExpandEdits && (live || call.status === 'running');
  const [open, setOpen] = useState(autoOpen);
  useEffect(() => {
    if (autoOpen) setOpen(true);
  }, [autoOpen]);

  const pathParts = change?.path ? splitFilePath(change.path) : null;
  const copyText = change ? fileChangeCopyText(change) : '';

  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => setOpen(next)}
      className={cn('rounded-md border text-sm', style.card)}
    >
      <div className="flex min-w-0 items-center">
        <CardTrigger
          icon={<Icon className={cn('size-3.5 shrink-0', style.icon)} />}
          title={
            change && computedDiff ? (
              <>
                <span className="shrink-0 text-muted-foreground">{display.label}</span>
                {pathParts?.fileName && (
                  <span
                    className="max-w-60 truncate font-mono font-medium text-foreground"
                    title={change.path}
                  >
                    {pathParts.fileName}
                  </span>
                )}
                {computedDiff.added > 0 && (
                  <span className="shrink-0 font-mono text-xs text-emerald-600 dark:text-emerald-400">
                    +{computedDiff.added}
                  </span>
                )}
                {computedDiff.removed > 0 && (
                  <span className="shrink-0 font-mono text-xs text-red-600 dark:text-red-400">
                    -{computedDiff.removed}
                  </span>
                )}
              </>
            ) : (
              <span className="shrink-0 font-medium">{display.label}</span>
            )
          }
          summary={change ? (pathParts?.dirPath ?? '') : display.summary}
          call={call}
        />
        {change && copyText && <CopyButton text={copyText} className="mr-1.5 shrink-0" />}
      </div>
      <CollapsibleContent className="space-y-2 border-t px-3 py-2">
        {change && computedDiff ? (
          <ColoredFileChangeDiff diff={computedDiff} filePath={change.path} />
        ) : (
          call.args !== undefined &&
          prettyArgs(call.args) !== '{}' && (
            <Section title={t('tools.args')}>
              <Pre>{prettyArgs(call.args)}</Pre>
            </Section>
          )
        )}
        {(!change || call.status === 'error') && (
          <Section title={t('tools.output')}>
            <Output call={call} markdown={markdownOutput} />
          </Section>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * 精简显示的只读工具（read / grep / find / ls）：一个就是一行；连续多个合成一条「N 次读取」，
 * 展开看每一行。每行再展开看输出。
 */
export const ReadonlyTools = memo(function ReadonlyTools({ calls }: { calls: ChatToolCall[] }) {
  const t = useT();
  const [first] = calls;
  if (calls.length === 1 && first) return <CompactToolLine call={first} />;
  const status: ChatToolCall['status'] = calls.some((call) => call.status === 'running')
    ? 'running'
    : calls.some((call) => call.status === 'error')
      ? 'error'
      : 'done';
  const summary = calls
    .map((call) => describeTool(call.name, call.args, t).summary)
    .filter(Boolean)
    .join(' · ');
  return (
    <Collapsible className="text-sm">
      <CollapsibleTrigger className="group/reads flex w-full min-w-0 items-center gap-2 rounded-md px-3 py-1 text-left text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50">
        <FileSearch className="size-3.5 shrink-0" />
        <span className="shrink-0">{t('tools.reads', { count: calls.length })}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs">{summary}</span>
        <span className="flex shrink-0 items-center gap-1.5 text-xs">
          <StatusIcon status={status} />
          <ChevronRight className="size-3.5 transition-transform group-data-[panel-open]/reads:rotate-90" />
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="ml-4 border-l pl-1">
        {calls.map((call) => (
          <CompactToolLine key={call.id} call={call} />
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
});

/** 单行的工具调用：没有卡片边框，图标、名称、参数摘要、耗时与状态；展开看输出 */
function CompactToolLine({ call }: { call: ChatToolCall }) {
  const t = useT();
  const display = describeTool(call.name, call.args, t);
  const Icon = iconOf(call.name, display.family);
  return (
    <Collapsible className="text-muted-foreground text-sm">
      <CardTrigger
        compact
        icon={<Icon className="size-3.5 shrink-0" />}
        title={<span className="shrink-0">{display.label}</span>}
        summary={display.summary}
        call={call}
      />
      <CollapsibleContent className="px-3 pb-1.5">
        <Output call={call} markdown={false} />
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * 主 agent 派发任务：突出任务标题与执行角色（工作流任务显示工作流徽标）。
 * 结果里的 task_id 对上快照里的任务后显示实时状态；工作流任务另有进度区。
 * 对不上（结果未到、旧 run、已清理）时是静态卡片。
 */
function DispatchTaskCard({ call }: { call: ChatToolCall }) {
  const t = useT();
  const task = dispatchTaskView(call.args);
  const style = FAMILY_STYLE.orchestration;
  const taskId = dispatchTaskIdOf(call.output);
  const { workspaceId, task: live } = useDispatchedTask(taskId);
  const focusTask = useOrchestrationStore((state) => state.focusTask);
  const workflow = live?.workflow;
  const workflowName = workflow?.name || task.workflow;
  // 进度区：用户没动过时，任务进行中就展开
  const [progressChoice, setProgressChoice] = useState<boolean | null>(null);
  const active = live?.status === 'todo' || live?.status === 'in-progress';
  const progressOpen = progressChoice ?? active;

  /** 打开右侧面板的任务抽屉（可定位到工作流节点） */
  const viewTask = (nodeId?: string) => {
    if (!live || !workspaceId) return;
    const settings = useSettingsStore.getState();
    if (!settings.sidePanelOpen) settings.toggleSidePanel();
    focusTask({ workspaceId, taskId: live.id, ...(nodeId ? { nodeId } : {}) });
  };

  return (
    <Collapsible className={cn('rounded-md border text-sm', style.card)}>
      <div className="flex min-w-0 items-center">
        <CardTrigger
          icon={<Send className={cn('size-3.5 shrink-0', style.icon)} />}
          title={
            <>
              <span className={cn('shrink-0 font-medium text-xs', style.icon)}>
                {t('tools.labels.dispatch_task')}
              </span>
              <span className="min-w-0 truncate font-medium">
                {task.title || t('tools.untitledTask')}
              </span>
              {workflowName ? (
                <Badge className={cn('max-w-40 shrink-0', WORKFLOW_TAG_CLASS)}>
                  <Workflow />
                  <span className="truncate">
                    {t('tools.workflowBadge', { name: workflowName })}
                  </span>
                </Badge>
              ) : (
                <Badge variant="outline" className="shrink-0">
                  {task.role}
                </Badge>
              )}
              {live && <DispatchStatusBadge status={live.status} workflow={!!workflowName} />}
              {workflow && <WorkflowProgressText workflow={workflow} />}
            </>
          }
          call={call}
        />
        {live && !workflow && (
          <Button
            size="sm"
            variant="ghost"
            className="mr-1.5 h-6 shrink-0 px-2 text-xs"
            title={t('tools.viewTaskHint')}
            onClick={() => viewTask()}
          >
            {t('tools.viewTask')}
          </Button>
        )}
      </div>
      {live && workflow && workspaceId && (
        <div className="border-t px-3 py-1.5">
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-expanded={progressOpen}
              className="flex min-w-0 flex-1 items-center gap-1 rounded text-left text-muted-foreground text-xs outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
              onClick={() => setProgressChoice(!progressOpen)}
            >
              <ChevronRight
                className={cn('size-3.5 transition-transform', progressOpen && 'rotate-90')}
              />
              {t('tools.workflowProgress')}
            </button>
            <Button
              size="sm"
              variant="ghost"
              className="h-6 shrink-0 px-2 text-xs"
              title={t('tools.viewTaskHint')}
              onClick={() => viewTask()}
            >
              {t('tools.viewTask')}
            </Button>
          </div>
          {progressOpen && (
            <div className="pt-1.5">
              <WorkflowTaskProgress
                workspaceId={workspaceId}
                task={live}
                workflow={workflow}
                onOpenNode={viewTask}
              />
            </div>
          )}
        </div>
      )}
      <CollapsibleContent className="space-y-2 border-t px-3 py-2">
        {task.dependsOn.length > 0 && (
          <p className="flex flex-wrap items-center gap-1 text-muted-foreground text-xs">
            {t('tools.dependsOn')}
            {task.dependsOn.map((id) => (
              <Badge key={id} variant="outline" className="font-mono">
                {id}
              </Badge>
            ))}
          </p>
        )}
        {task.spec && (
          <Section title={t('tools.brief')}>
            <div className="max-h-80 overflow-auto rounded border bg-background/60 px-3 py-2">
              <Markdown text={task.spec} />
            </div>
          </Section>
        )}
        <Section title={t('tools.result')}>
          <Output call={call} markdown />
        </Section>
      </CollapsibleContent>
    </Collapsible>
  );
}

const OUTCOME = {
  succeeded: {
    card: 'border-emerald-500/30 bg-emerald-500/5',
    badge: 'border-transparent bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  },
  failed: {
    card: 'border-destructive/30 bg-destructive/5',
    badge: 'border-transparent bg-destructive/10 text-destructive dark:bg-destructive/20',
  },
} as const;

const FILES_PREVIEW = 8;

/** worker 汇报结果：结果、总结、改动文件 */
function ReportDoneCard({ call }: { call: ChatToolCall }) {
  const t = useT();
  const report = reportDoneView(call.args);
  const outcome = report.outcome ? OUTCOME[report.outcome] : null;
  const style = FAMILY_STYLE.worker;
  const files = report.filesModified;

  return (
    <Collapsible
      defaultOpen
      className={cn('rounded-md border text-sm', outcome?.card ?? style.card)}
    >
      <CardTrigger
        icon={<Flag className={cn('size-3.5 shrink-0', style.icon)} />}
        title={
          <>
            <span className="shrink-0 font-medium">{t('tools.labels.report_done')}</span>
            {report.outcome && outcome && (
              <Badge className={cn('shrink-0', outcome.badge)}>
                {t(`tools.outcome.${report.outcome}`)}
              </Badge>
            )}
          </>
        }
        call={call}
      />
      <CollapsibleContent className="space-y-2 border-t px-3 py-2">
        {report.summary && <p className="whitespace-pre-wrap break-words">{report.summary}</p>}
        {files.length > 0 && (
          <Section title={t('tools.filesChanged', { count: files.length })}>
            <ul className="space-y-0.5 font-mono text-xs">
              {files.slice(0, FILES_PREVIEW).map((file) => (
                <li key={file} className="truncate" title={file}>
                  {file}
                </li>
              ))}
              {files.length > FILES_PREVIEW && (
                <li className="text-muted-foreground">
                  {t('tools.moreFiles', { count: files.length })}
                </li>
              )}
            </ul>
          </Section>
        )}
        {call.status === 'error' && (
          <Section title={t('tools.output')}>
            <Output call={call} markdown />
          </Section>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

function CardTrigger({
  icon,
  title,
  summary,
  call,
  compact = false,
}: {
  icon: ReactNode;
  title: ReactNode;
  summary?: string;
  call: ChatToolCall;
  /** 单行显示（没有卡片边框）：行更矮，悬停时变亮 */
  compact?: boolean;
}) {
  return (
    <CollapsibleTrigger
      className={cn(
        'group/tool flex w-full min-w-0 items-center gap-2 rounded-md px-3 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
        compact ? 'py-1 hover:text-foreground' : 'py-1.5'
      )}
    >
      {icon}
      {title}
      {summary ? (
        <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground text-xs">
          {summary}
        </span>
      ) : (
        <span className="flex-1" />
      )}
      <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground text-xs">
        {call.durationMs !== undefined && formatDuration(call.durationMs)}
        <StatusIcon status={call.status} />
        <ChevronRight className="size-3.5 transition-transform group-data-[panel-open]/tool:rotate-90" />
      </span>
    </CollapsibleTrigger>
  );
}

function StatusIcon({ status }: { status: ChatToolCall['status'] }) {
  const t = useT();
  if (status === 'running') {
    return <LoaderCircle aria-label={t('tools.running')} className="size-3.5 animate-spin" />;
  }
  if (status === 'error') {
    return <CircleX aria-label={t('tools.failed')} className="size-3.5 text-destructive" />;
  }
  return (
    <CircleCheck
      aria-label={t('tools.done')}
      className="size-3.5 text-emerald-600 dark:text-emerald-400"
    />
  );
}

function Output({ call, markdown }: { call: ChatToolCall; markdown: boolean }) {
  const t = useT();
  if (call.output) {
    return markdown ? (
      <div className="max-h-80 overflow-auto rounded border bg-background/60 px-3 py-2">
        <Markdown text={call.output} />
      </div>
    ) : (
      <Pre className={cn(call.status === 'error' && 'text-destructive')}>{call.output}</Pre>
    );
  }
  const placeholder = t(
    call.status === 'running'
      ? 'tools.runningOutput'
      : call.status === 'error'
        ? 'tools.interrupted'
        : 'tools.noOutput'
  );
  return <p className="text-muted-foreground text-xs">{placeholder}</p>;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <div className="font-medium text-muted-foreground text-xs">{title}</div>
      {children}
    </div>
  );
}

function Pre({ children, className }: { children: string; className?: string }) {
  return (
    <pre
      className={cn(
        'max-h-80 overflow-auto whitespace-pre-wrap break-all rounded border bg-background/60 px-2 py-1.5 font-mono text-xs leading-relaxed',
        className
      )}
    >
      {children}
    </pre>
  );
}
