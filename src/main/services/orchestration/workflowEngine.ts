import type { HostResult } from '@fynvra/agent-runtime';
import {
  assignWorkflowNode,
  autoAssignWorkflowNodes,
  BRANCH_PREFIX,
  type Dispatch,
  describeWorkflowHistory,
  describeWorkflowNodes,
  type ExecFn,
  failWorkflowPart,
  type GitWorktreeManager,
  type Inbox,
  isDispatchSettled,
  isPartUnmerged,
  type Message,
  markWorkflowNodesAssigning,
  markWorkflowPartMerged,
  newId,
  normalizeSlug,
  type OrchestrationStore,
  planWorkflow,
  recordWorkflowNodeReport,
  summarizeTaskWorkflow,
  type Task,
  type TaskWorkflow,
  type TaskWorkflowLaunch,
  type TaskWorkflowPart,
  WORKFLOW_ASSIGN_SUBJECT,
  WORKFLOW_SUMMARY_MAX,
  type Workspace,
  type Worktree,
  withWorkflowLaunches,
  workflowBriefContext,
  workflowNodeState,
  workflowStep,
} from '@fynvra/core';
import { errorMessage } from '@shared/guards';
import { startAttemptSession } from './attempt';
import { renderWorkerBrief } from './brief';
import { fail } from './hostResult';
import type { WorkerSessionLauncher } from './launcher';

/** 引擎自己投递的 worker_done 的发送方（同 host.ts 的 HOST_SENDER） */
const ENGINE_SENDER = 'fynvra';
const IDLE_POLL_MS = 1_000;
/** 已结算节点的会话迟迟不空闲时最多等这么久，然后照常释放（dispose 会中止它） */
const IDLE_TIMEOUT_MS = 120_000;
const MAX_LISTED_FILES = 100;
/** 一次推进最多走这么多步（防御：每一步都会改变状态，正常远到不了） */
const MAX_PUMP_STEPS = 200;
/** 分配通知里每个上游节点摘要的最大字数 */
const NOTICE_SUMMARY_MAX = 600;

export interface WorkflowEngineDeps {
  workspace: Workspace;
  store: OrchestrationStore;
  inbox: Inbox;
  launcher: WorkerSessionLauncher;
  /** 节点 worktree 的创建 / 合并 / 清理（与 Host 共用同一个实现） */
  git: GitWorktreeManager;
  exec: ExecFn;
  /** 节点 worktree 的托管根目录（同 Host） */
  resolveWorktreesRoot: (workspace: Workspace) => Promise<string>;
  now: () => number;
  log: (message: string) => void;
  /** 可启动 worker 会话（launcher 已接线）；false 时 resume 什么也不做，等接线后的对账再来 */
  canLaunch?: () => boolean;
  idlePollMs?: number;
  idleTimeoutMs?: number;
}

/**
 * 工作流的图调度（ARCHITECTURE §7.13）。每个任务一个串行的推进循环（pump）：
 * 落实待启动意图 → 释放已结算的会话、把通过的隔离份合回集成 worktree → 按 {@link planWorkflow}
 * 把就绪节点交给编排者分配（编排者不在时按单人自动分配）/ 启动已分配的份 / 汇总失败后退回 / 结束任务并投 worker_done。
 * 所有状态先落库再动手，崩溃后按快照恢复。
 */
export interface WorkflowEngine {
  /** 异步推进任务，不阻塞调用方、从不抛；正在推进的任务记一笔，当前循环结束后再走一轮。 */
  advance(taskId: string): void;
  /**
   * 派发 / reject_work 用：推进到第一次需要等待（启动首批份，或把首批节点交给编排者分配）。
   * 任一份启动失败时撤掉本次启动的会话、dispatch 与节点 worktree，
   * 在同一临界区里调用 `rollback`（由调用方还原任务）后返回错误。
   */
  start(taskId: string, rollback: () => void): Promise<HostResult<{ dispatches: Dispatch[] }>>;
  /**
   * assign_workflow_node：等待分配的节点按编排者的分工进入运行，确认它的分配通知，
   * 推进到本轮结束后返回最新任务（入参内容由调用方校验）。
   */
  assign(
    taskId: string,
    nodeId: string,
    parts: readonly { title: string; spec: string }[]
  ): Promise<HostResult<{ task: Task }>>;
  isAdvancing(taskId: string): boolean;
  /** 服务加载 / 对账：修补旧快照，推进所有 in-progress 的工作流任务（重启后重新通知等待分配的节点）。 */
  resume(): void;
  /** abandon / cleanup / 整图重跑前：释放所有会话，删掉集成 worktree 以外的节点 worktree 与分支，确认分配通知。 */
  discardNodes(taskId: string): Promise<string>;
}

type WorkflowTask = Task & { workflow: TaskWorkflow };

/** 各节点汇报的改动文件并集（按汇报顺序去重）。 */
function unionFiles(store: OrchestrationStore, taskId: string): string[] {
  const attempts = store.dispatches.list((dispatch) => dispatch.taskId === taskId);
  return [...new Set(attempts.flatMap((dispatch) => dispatch.filesModified ?? []))];
}

/**
 * 工作流结束时给主 agent 的 worker_done 正文：结论、各节点状态、历程、改动文件的并集。
 * `reason` 是额外说明。
 */
export function workflowDoneBody(
  store: OrchestrationStore,
  task: WorkflowTask,
  outcome: 'succeeded' | 'failed',
  reason?: string
): string {
  const workflow = task.workflow;
  const rounds = `rounds ${workflow.rounds}/${workflow.maxRounds}`;
  const headline =
    outcome === 'succeeded'
      ? `Workflow "${workflow.name}" finished: every node passed and was merged into the task worktree (${rounds}). Review, check and merge this dispatch as usual; it covers the combined result.`
      : `Workflow "${workflow.name}" failed (${rounds}).`;
  const files = unionFiles(store, task.id);
  const listed = files.slice(0, MAX_LISTED_FILES).map((file) => `- ${file}`);
  if (files.length > MAX_LISTED_FILES)
    listed.push(`- … and ${files.length - MAX_LISTED_FILES} more`);
  return [
    headline,
    ...(reason ? ['', reason] : []),
    '',
    `Graph: ${summarizeTaskWorkflow(workflow)}`,
    '',
    '## Nodes',
    '',
    ...describeWorkflowNodes(workflow).map((line) => `- ${line}`),
    '',
    '## Workflow history',
    '',
    describeWorkflowHistory(workflow),
    ...(files.length > 0
      ? ['', `Files modified across all nodes (${files.length}):`, ...listed]
      : []),
  ].join('\n');
}

/** 分配通知里标识任务与节点的一行（也用来认出同一节点还没确认的通知）。 */
function noticeMarker(taskId: string, nodeId?: string): string {
  return `task_id \`${taskId}\` · node_id${nodeId === undefined ? '' : ` \`${nodeId}\``}`;
}

function clip(text: string, max: number): string {
  const body = text.trim();
  return body.length <= max ? body : `${body.slice(0, max)}…`;
}

/** 「节点待分配」通知正文：工作流名、节点名、角色、节点说明、已完成上游节点的摘要、退回反馈与下一步。 */
export function workflowAssignmentBody(task: WorkflowTask, nodeId: string): string {
  const workflow = task.workflow;
  const step = workflowStep(workflow, nodeId);
  const node = workflowNodeState(workflow, nodeId);
  const context = workflowBriefContext(workflow, nodeId, node?.feedback);
  const role = step?.roleId ?? '?';
  return [
    `Workflow "${workflow.name}" (task "${task.title}") · node "${step?.name ?? nodeId}" (role ${role}) is ready. Decide how many ${role} workers run it and what each one does.`,
    noticeMarker(task.id, nodeId),
    '',
    '## Node instructions',
    '',
    step?.instructions.trim() || '(none)',
    ...(context.previous.length > 0
      ? [
          '',
          '## Finished upstream nodes',
          '',
          ...context.previous.map(
            (entry) =>
              `- **${entry.stepName}** (${entry.outcome}): ${clip(entry.summary || '(no summary)', NOTICE_SUMMARY_MAX)}`
          ),
        ]
      : []),
    ...(context.feedback ? ['', '## Feedback (the node was sent back)', '', context.feedback] : []),
    '',
    `Next: call assign_workflow_node with task_id "${task.id}", node_id "${nodeId}" and parts [{ title, spec }]. ` +
      `One part runs the node as usual with one ${role} worker. Several parts start that many ${role} workers in parallel, ` +
      'each in its own worktree; each spec must state that part’s scope and the files it owns. ' +
      'Every part must pass and is merged back before downstream nodes start. ' +
      'To abandon the whole task instead, use cleanup_worktree with abandon: true (task_id while no node has started, otherwise a dispatch_id from list_workers).',
  ].join('\n');
}

/** 节点分支的 slug：`<任务分支 slug>-<节点 id>[-<序号>]`，看得出属于哪个任务、哪个节点、哪一份。 */
function nodeSlug(
  integration: Worktree | undefined,
  title: string,
  nodeId: string,
  part?: number
): string {
  const base = integration?.branch.startsWith(BRANCH_PREFIX)
    ? integration.branch.slice(BRANCH_PREFIX.length)
    : normalizeSlug(title);
  const suffix = part === undefined ? '' : `-${part + 1}`;
  const node = `${normalizeSlug(nodeId).slice(0, 16).replace(/-+$/, '')}${suffix}`;
  return `${base.slice(0, 40 - node.length - 1).replace(/-+$/, '')}-${node}`;
}

/** 每一份（节点 id、下标、内容）。 */
function partsOf(
  workflow: TaskWorkflow
): { nodeId: string; index: number; part: TaskWorkflowPart }[] {
  return workflow.nodes.flatMap((node) =>
    (node.parts ?? []).map((part, index) => ({ nodeId: node.id, index, part }))
  );
}

export function createWorkflowEngine(deps: WorkflowEngineDeps): WorkflowEngine {
  const { workspace, store, inbox, launcher, git, exec, now, log } = deps;
  const repoPath = workspace.repoPath;
  const isolate = workspace.vcs !== 'none';
  const pollMs = deps.idlePollMs ?? IDLE_POLL_MS;
  const idleTimeoutMs = deps.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const busy = new Set<string>();
  const again = new Set<string>();
  /** 正在进行的推进（advance 的循环或 start），assign 等它结束 */
  const loops = new Map<string, Promise<void>>();
  /** 已释放会话的 dispatch（进程内；重启后会话本来就不在了，重复释放无害） */
  const released = new Set<string>();
  /** 本进程里已通知过的等待分配节点（`任务\0节点`）；重启后为空，于是重新通知 */
  const notified = new Set<string>();

  function workflowTask(taskId: string): WorkflowTask | undefined {
    const task = store.tasks.get(taskId);
    return task?.workflow === undefined ? undefined : (task as WorkflowTask);
  }

  function activeTask(taskId: string): WorkflowTask | undefined {
    const task = workflowTask(taskId);
    return task?.status === 'in-progress' ? task : undefined;
  }

  /** 读最新状态 → 变换 → 写回（同步，中间没有 await）；任务不在 in-progress 或变换放弃时返回 false。 */
  function mutate(
    taskId: string,
    change: (workflow: TaskWorkflow, task: WorkflowTask) => TaskWorkflow | undefined,
    extra: Partial<Pick<Task, 'roleId' | 'status'>> = {}
  ): boolean {
    const task = activeTask(taskId);
    if (task === undefined) return false;
    const next = change(task.workflow, task);
    if (next === undefined) return false;
    const saved = store.tasks.update(taskId, { ...extra, workflow: next });
    if (!saved.ok) log(`workflow task ${taskId}: ${saved.error}`);
    return saved.ok;
  }

  /**
   * 派发该任务的编排者会话已经不在：就绪节点按单人执行。
   * shortcut: sessionFailure 不区分「会话已删」与「运行异常中断」，后者也按不在处理；需要时给 launcher 加存在性查询。
   */
  function coordinatorGone(task: Task): boolean {
    const run = store.runs.get(task.runId);
    return run === undefined || launcher.sessionFailure?.(run.coordinatorSessionId) !== undefined;
  }

  /** 该任务（或其中一个节点）还没确认的分配通知。 */
  function pendingNotices(taskId: string, nodeId?: string): Message[] {
    const marker = noticeMarker(taskId, nodeId);
    return inbox.peek(
      (message) =>
        message.type === 'escalation' &&
        message.from === ENGINE_SENDER &&
        message.subject === WORKFLOW_ASSIGN_SUBJECT &&
        message.body.includes(marker)
    );
  }

  function ackNotices(taskId: string, nodeId?: string): void {
    for (const message of pendingNotices(taskId, nodeId)) inbox.ack(message.id);
  }

  /** 给编排者投「节点待分配」通知（已有未确认的同一通知时不重复投）。状态必须已经落库。 */
  function notify(taskId: string, nodeIds: readonly string[]): void {
    const task = activeTask(taskId);
    const run = task && store.runs.get(task.runId);
    if (task === undefined || run === undefined) return;
    for (const nodeId of nodeIds) {
      notified.add(`${taskId}\u0000${nodeId}`);
      if (pendingNotices(taskId, nodeId).length > 0) continue;
      inbox.post({
        runId: run.id,
        from: ENGINE_SENDER,
        to: run.coordinatorSessionId,
        type: 'escalation',
        subject: WORKFLOW_ASSIGN_SUBJECT,
        body: workflowAssignmentBody(task, nodeId),
      });
    }
  }

  /** 等待分配的节点：编排者已不在 → 按单人自动分配；本进程还没通知过（如刚重启）→ 重新通知。返回是否改了状态。 */
  function handleAssigning(task: WorkflowTask): boolean {
    const assigning = task.workflow.nodes
      .filter((node) => node.status === 'assigning')
      .map((node) => node.id);
    if (assigning.length === 0) return false;
    if (coordinatorGone(task)) {
      const changed = mutate(task.id, (workflow) => autoAssignWorkflowNodes(workflow, assigning));
      if (changed) ackNotices(task.id);
      return changed;
    }
    notify(
      task.id,
      assigning.filter((nodeId) => !notified.has(`${task.id}\u0000${nodeId}`))
    );
    return false;
  }

  async function dispose(sessionId: string): Promise<void> {
    try {
      await launcher.disposeSession(sessionId);
    } catch {
      // 会话可能已经不在了
    }
  }

  /** 等节点 worker 会话结束当前 run（report_done 之后它通常马上收尾）；读不到时视为空闲。 */
  async function waitIdle(sessionId: string): Promise<void> {
    const deadline = Date.now() + idleTimeoutMs;
    for (;;) {
      let idle = true;
      try {
        const read = await launcher.readTranscript(sessionId, Number.MAX_SAFE_INTEGER);
        idle = !read.ok || read.done;
      } catch {
        idle = true;
      }
      if (idle || Date.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  /** 已结算的会话：空闲后释放；它的 dispatch 与 pi jsonl 保留，read_worker_output 仍可读。 */
  async function release(dispatchId: string | undefined): Promise<void> {
    if (dispatchId === undefined || released.has(dispatchId)) return;
    const dispatch = store.dispatches.get(dispatchId);
    if (dispatch === undefined || !isDispatchSettled(dispatch)) return;
    await waitIdle(dispatch.workerSessionId);
    await dispose(dispatch.workerSessionId);
    released.add(dispatchId);
  }

  async function releaseSettled(taskId: string): Promise<void> {
    const task = workflowTask(taskId);
    if (task === undefined) return;
    for (const { part } of partsOf(task.workflow)) {
      if (part.status !== 'running') await release(part.dispatchId);
    }
  }

  /** 删掉节点 worktree 与分支（尽力而为），并删掉它的记录；返回失败说明。 */
  async function removeNodeWorktree(worktreeId: string | undefined): Promise<string> {
    const worktree = worktreeId === undefined ? undefined : store.worktrees.get(worktreeId);
    if (worktree === undefined) return '';
    const removed = await git.remove({ repoPath, path: worktree.path, force: true });
    const deleted = await git.deleteBranch({ repoPath, branch: worktree.branch, force: true });
    if (removed.ok) store.worktrees.delete(worktree.id);
    const problems = [removed, deleted].flatMap((result) => (result.ok ? [] : [result.error]));
    return problems.join('; ');
  }

  function integrationOf(workflow: TaskWorkflow): Worktree | undefined {
    return workflow.worktreeId === undefined ? undefined : store.worktrees.get(workflow.worktreeId);
  }

  /** 错误信息里的名字：单份是 `Node "X"`，多份是 `Part 2/3 "标题" of node "X"`。 */
  function partName(workflow: TaskWorkflow, nodeId: string, index: number): string {
    const node = `node "${workflowStep(workflow, nodeId)?.name ?? nodeId}"`;
    const parts = workflowNodeState(workflow, nodeId)?.parts ?? [];
    if (parts.length <= 1) return `N${node.slice(1)}`;
    return `Part ${index + 1}/${parts.length} "${parts[index]?.title ?? ''}" of ${node}`;
  }

  // ---- 待启动意图 ----

  type LaunchResult = { ok: true; dispatch?: Dispatch } | { ok: false; error: string };

  const isLaunch = (launch: TaskWorkflowLaunch) => (entry: TaskWorkflowLaunch) =>
    entry.dispatchId === launch.dispatchId;

  /** 落实一条启动意图：已有对应 dispatch 时只补状态；否则（必要时建节点 worktree）起会话并同步落库。 */
  async function runLaunch(taskId: string, launch: TaskWorkflowLaunch): Promise<LaunchResult> {
    const pendingLaunch = (workflow: TaskWorkflow) => workflow.launches.find(isLaunch(launch));
    const finish = (workflow: TaskWorkflow, worktreeId: string | undefined): TaskWorkflow => ({
      ...workflow,
      launches: workflow.launches.filter((entry) => !isLaunch(launch)(entry)),
      nodes: workflow.nodes.map((node) => {
        if (node.id !== launch.nodeId || node.parts === undefined) return node;
        return {
          ...node,
          parts: node.parts.map((part, index): TaskWorkflowPart => {
            if (index !== launch.part) return part;
            const { failure: _failure, merged: _merged, ...rest } = part;
            return {
              ...rest,
              status: 'running',
              dispatchId: launch.dispatchId,
              placement: launch.placement,
              ...(worktreeId === undefined ? {} : { worktreeId }),
            };
          }),
        };
      }),
    });
    const isolated = isolate && launch.placement === 'isolated';
    if (store.dispatches.get(launch.dispatchId) !== undefined) {
      // 崩溃前已经启动并落库：只补这一份的状态，不重复启动
      mutate(taskId, (workflow) =>
        pendingLaunch(workflow)
          ? finish(workflow, isolated ? launch.worktreeId : undefined)
          : undefined
      );
      return { ok: true };
    }
    // 先释放已结算的会话（线性部分：上一步空闲后释放，再在同一 worktree 起下一步）
    await releaseSettled(taskId);
    let task = activeTask(taskId);
    if (task === undefined || pendingLaunch(task.workflow) === undefined) return { ok: true };
    const step = workflowStep(task.workflow, launch.nodeId);
    if (step === undefined)
      return { ok: false, error: `workflow node ${launch.nodeId} does not exist` };
    const count = workflowNodeState(task.workflow, launch.nodeId)?.parts?.length ?? 0;
    if (launch.part >= count) {
      return { ok: false, error: `workflow node ${launch.nodeId} has no part ${launch.part + 1}` };
    }
    const multi = count > 1;

    let worktree: Worktree | undefined;
    if (isolate) {
      const integration = integrationOf(task.workflow);
      if (integration === undefined) {
        return { ok: false, error: 'the task worktree of this workflow was already cleaned up' };
      }
      if (!isolated) {
        worktree = integration;
      } else if (launch.worktreeId !== undefined && store.worktrees.get(launch.worktreeId)) {
        worktree = store.worktrees.get(launch.worktreeId);
      } else {
        const created = await git.create({
          repoPath,
          workspaceId: workspace.id,
          slug: nodeSlug(integration, task.title, launch.nodeId, multi ? launch.part : undefined),
          baseRef: integration.branch,
          worktreesRoot: await deps.resolveWorktreesRoot(workspace),
        });
        if (!created.ok)
          return { ok: false, error: `could not create a worktree: ${created.error}` };
        worktree = created.worktree;
        const createdId = worktree.id;
        // 建好就落库（记录 + 意图上的 worktreeId），崩溃后复用或随 abandon 清理
        const inserted = store.worktrees.insert(worktree);
        const kept =
          inserted.ok &&
          mutate(taskId, (workflow) =>
            pendingLaunch(workflow)
              ? {
                  ...workflow,
                  launches: workflow.launches.map((entry) =>
                    isLaunch(launch)(entry) ? { ...entry, worktreeId: createdId } : entry
                  ),
                }
              : undefined
          );
        if (!kept) {
          if (inserted.ok) store.worktrees.delete(createdId);
          await git.remove({ repoPath, path: created.worktree.path, force: true });
          await git.deleteBranch({ repoPath, branch: created.worktree.branch, force: true });
          return { ok: true };
        }
      }
    }
    // 意图被撤掉（abandon 等）时，它建的节点 worktree 不再被任何状态引用：顺手删掉
    const dropped = async (): Promise<LaunchResult> => {
      if (isolated && worktree !== undefined) await removeNodeWorktree(worktree.id);
      return { ok: true };
    };
    task = activeTask(taskId);
    if (task === undefined || pendingLaunch(task.workflow) === undefined) return dropped();
    const node = workflowNodeState(task.workflow, launch.nodeId);
    const brief = renderWorkerBrief({
      title: task.title,
      spec: task.spec,
      dispatchId: launch.dispatchId,
      workflow: workflowBriefContext(task.workflow, launch.nodeId, node?.feedback, launch.part),
    });
    const started = await startAttemptSession(
      { workspace, launcher, now },
      { ...task, roleId: step.roleId },
      // nodeId（+ 多份时的 part）让同一任务下并行的尝试可以同时未结算（store 按 (nodeId, part) 校验）
      {
        dispatchId: launch.dispatchId,
        worktree,
        brief,
        nodeId: launch.nodeId,
        ...(multi ? { part: launch.part } : {}),
      }
    );
    if (!started.ok) return { ok: false, error: started.error };
    // 必须紧跟在 launcher resolve 之后同步落库，中间不能有 await（同 host.start）：
    // worker 的 report_done / ask_coordinator 经 Dispatch.workerSessionId 找到这次尝试
    const current = activeTask(taskId);
    if (current === undefined || pendingLaunch(current.workflow) === undefined) {
      await dispose(started.dispatch.workerSessionId);
      return dropped();
    }
    const inserted = store.dispatches.insert(started.dispatch);
    if (!inserted.ok) {
      void dispose(started.dispatch.workerSessionId);
      return { ok: false, error: inserted.error };
    }
    const recorded = mutate(
      taskId,
      (workflow) => finish(workflow, isolated ? worktree?.id : undefined),
      { roleId: step.roleId }
    );
    if (!recorded) {
      store.dispatches.delete(started.dispatch.id);
      void dispose(started.dispatch.workerSessionId);
      return { ok: false, error: `could not record workflow node ${step.name}` };
    }
    return { ok: true, dispatch: started.dispatch };
  }

  /** 启动失败（非 strict）：这一份记 failed，撤掉意图与已建的节点 worktree。 */
  async function failLaunch(taskId: string, launch: TaskWorkflowLaunch, error: string) {
    const task = workflowTask(taskId);
    const name = task ? partName(task.workflow, launch.nodeId, launch.part) : 'Node';
    log(`workflow task ${taskId}: could not start node ${launch.nodeId}: ${error}`);
    // 意图上的 worktreeId 可能是启动途中刚写的：按最新状态取
    const worktreeId =
      task?.workflow.launches.find(isLaunch(launch))?.worktreeId ?? launch.worktreeId;
    mutate(taskId, (workflow) => {
      if (!workflow.launches.some(isLaunch(launch))) return;
      const without = {
        ...workflow,
        launches: workflow.launches.filter((entry) => !isLaunch(launch)(entry)),
      };
      return failWorkflowPart(
        without,
        launch.nodeId,
        launch.part,
        `Could not start workflow ${name.charAt(0).toLowerCase()}${name.slice(1)}: ${error}`,
        now()
      );
    });
    if (launch.placement === 'isolated' && worktreeId !== task?.workflow.worktreeId) {
      await removeNodeWorktree(worktreeId);
    }
  }

  // ---- 合并 ----

  const unmergedPart = (workflow: TaskWorkflow, nodeId: string, index: number) => {
    const part = workflowNodeState(workflow, nodeId)?.parts?.[index];
    return part !== undefined && isPartUnmerged(part) ? part : undefined;
  };

  /** 隔离的一份通过后：释放会话 → 检查未提交改动 → 合回集成 worktree（幂等）→ 清理它的 worktree 与分支。 */
  async function mergePart(taskId: string, nodeId: string, index: number): Promise<void> {
    const before = activeTask(taskId);
    const first = before && unmergedPart(before.workflow, nodeId, index);
    if (first === undefined) return;
    await release(first.dispatchId);
    const task = activeTask(taskId);
    const current = task && unmergedPart(task.workflow, nodeId, index);
    if (task === undefined || current === undefined) return;
    // 集成 worktree 里有 worker 时绝不往里合并
    if (
      partsOf(task.workflow).some(
        ({ part }) => part.status === 'running' && part.placement === 'integration'
      )
    ) {
      return;
    }
    const name = partName(task.workflow, nodeId, index);
    const failPart = (reason: string) =>
      mutate(taskId, (workflow) =>
        unmergedPart(workflow, nodeId, index)
          ? failWorkflowPart(workflow, nodeId, index, reason, now())
          : undefined
      );
    const integration = integrationOf(task.workflow);
    const worktree =
      current.worktreeId === undefined ? undefined : store.worktrees.get(current.worktreeId);
    if (integration === undefined || worktree === undefined) {
      failPart(`${name} could not be merged: its worktree or the task worktree is gone.`);
      return;
    }
    const status = await git.status(worktree);
    if (!status.ok || status.status.dirty) {
      failPart(
        status.ok
          ? `${name} left uncommitted changes or untracked files in its worktree; only committed work is merged. Commit everything before reporting.`
          : `${name} could not be merged: ${status.error}`
      );
      return;
    }
    let merged = false;
    try {
      const ancestor = await exec(
        'git',
        ['merge-base', '--is-ancestor', `refs/heads/${worktree.branch}`, 'HEAD'],
        integration.path
      );
      merged = ancestor.code === 0;
    } catch {
      merged = false;
    }
    if (!merged) {
      const result = await git.merge({ repoPath: integration.path, branch: worktree.branch });
      if (!result.ok) {
        failPart(
          result.conflicts && result.conflicts.length > 0
            ? `Merging ${name} back into the task worktree conflicted; the merge was aborted. Conflicting files:\n${result.conflicts.map((file) => `- ${file}`).join('\n')}`
            : `Merging ${name} back into the task worktree failed: ${result.error}`
        );
        return;
      }
    }
    if (!mutate(taskId, (workflow) => markWorkflowPartMerged(workflow, nodeId, index))) return;
    const problems = await removeNodeWorktree(worktree.id);
    if (problems) log(`workflow task ${taskId}: cleaning up node ${nodeId}: ${problems}`);
  }

  // ---- 结束 ----

  /** 节点本轮的总结：各份最近一次结算的摘要（多份时标出是哪一份）。 */
  function nodeSummary(workflow: TaskWorkflow, nodeId: string): string {
    const parts = workflowNodeState(workflow, nodeId)?.parts ?? [];
    const entries = [...workflow.history].reverse();
    const lines = parts.map((part, index) => {
      const entry = entries.find((item) => item.dispatchId && item.dispatchId === part.dispatchId);
      const summary = entry?.summary || '(no summary)';
      return parts.length > 1
        ? `Part ${index + 1} "${part.title}" (${part.status}): ${summary}`
        : summary;
    });
    if (lines.length > 0) return lines.join('\n\n');
    return entries.find((item) => item.nodeId === nodeId)?.summary || '(no summary)';
  }

  /**
   * 代表整个任务的 dispatch（review / merge / cleanup 用）：最后一次尝试就在集成 worktree（或普通目录）里时用它，
   * 否则补一条已结算的汇总 dispatch，指向集成 worktree。
   */
  function representative(
    task: WorkflowTask,
    outcome: 'succeeded' | 'failed'
  ): Dispatch | undefined {
    const attempts = store.dispatches.list((dispatch) => dispatch.taskId === task.id);
    const last = attempts.at(-1);
    if (!isolate) return last;
    const integration = integrationOf(task.workflow);
    if (last !== undefined && (integration === undefined || last.worktreeId === integration.id)) {
      return last;
    }
    if (integration === undefined) return last;
    const settledAt = now();
    const summary = task.workflow.nodes
      .map((node) => {
        const step = workflowStep(task.workflow, node.id);
        return `### ${step?.name ?? node.id} (${node.status})\n\n${nodeSummary(task.workflow, node.id)}`;
      })
      .join('\n\n');
    const latestSettled = [...attempts].reverse().find((dispatch) => dispatch.settledAt);
    const dispatch: Dispatch = {
      id: newId('dispatch'),
      taskId: task.id,
      workerSessionId: latestSettled?.workerSessionId ?? last?.workerSessionId ?? '',
      worktreeId: integration.id,
      branch: integration.branch,
      startedAt: settledAt,
      settledAt,
      outcome,
      summary:
        summary.length <= WORKFLOW_SUMMARY_MAX * 4
          ? summary
          : `${summary.slice(0, WORKFLOW_SUMMARY_MAX * 4)}…`,
      filesModified: unionFiles(store, task.id),
    };
    const inserted = store.dispatches.insert(dispatch);
    return inserted.ok ? dispatch : last;
  }

  /** 任务结束：in-review / failed，投 worker_done（dispatch 指向集成 worktree）。 */
  function finish(taskId: string, outcome: 'succeeded' | 'failed', reason?: string): void {
    const task = activeTask(taskId);
    if (task === undefined) return;
    const dispatch = representative(task, outcome);
    const moved = store.tasks.update(taskId, {
      status: outcome === 'succeeded' ? 'in-review' : 'failed',
      workflow: { ...task.workflow, launches: [] },
    });
    if (!moved.ok) {
      log(`workflow task ${taskId}: could not record the result: ${moved.error}`);
      return;
    }
    ackNotices(taskId);
    const run = store.runs.get(task.runId);
    if (run === undefined) return;
    inbox.post({
      runId: run.id,
      ...(dispatch ? { dispatchId: dispatch.id } : {}),
      from: ENGINE_SENDER,
      to: run.coordinatorSessionId,
      type: 'worker_done',
      subject: outcome,
      body: workflowDoneBody(store, task, outcome, reason),
    });
  }

  // ---- 推进循环 ----

  /** 旧快照：运行中却没有 dispatch 的一份按最近一次尝试补上；集成 worktree 按第一次尝试补上。 */
  function repair(taskId: string): void {
    const task = workflowTask(taskId);
    if (task === undefined) return;
    const workflow = task.workflow;
    const orphan = partsOf(workflow).find(
      ({ part }) => part.status === 'running' && part.dispatchId === undefined
    );
    const attempts = store.dispatches.list((dispatch) => dispatch.taskId === taskId);
    const needsWorktree =
      isolate && workflow.worktreeId === undefined && attempts.some((entry) => entry.worktreeId);
    if (orphan === undefined && !needsWorktree) return;
    let next: TaskWorkflow = structuredClone(workflow);
    if (needsWorktree) {
      const first = attempts.find((entry) => store.worktrees.get(entry.worktreeId));
      if (first) next = { ...next, worktreeId: first.worktreeId };
    }
    if (orphan !== undefined) {
      // 带 nodeId 的尝试只归它自己的节点（并行节点各有各的）；旧快照没有 nodeId，按最近一次
      const last = attempts
        .filter((entry) => entry.nodeId === undefined || entry.nodeId === orphan.nodeId)
        .at(-1);
      next = {
        ...next,
        nodes: next.nodes.map((node) => {
          if (node.id !== orphan.nodeId) return node;
          if (last === undefined) return { id: node.id, status: 'waiting' };
          return {
            ...node,
            parts: (node.parts ?? []).map((part, index) =>
              index === orphan.index ? { ...part, dispatchId: last.id } : part
            ),
          };
        }),
      };
      if (last !== undefined && isDispatchSettled(last)) {
        next =
          recordWorkflowNodeReport(next, {
            dispatchId: last.id,
            outcome: last.outcome ?? 'failed',
            summary: last.summary ?? '(no summary)',
            at: last.settledAt ?? now(),
          }) ?? next;
      }
    }
    store.tasks.update(taskId, { workflow: next });
  }

  type PumpResult = { dispatches: Dispatch[]; error?: string };

  async function pump(taskId: string, strict: boolean): Promise<PumpResult> {
    const dispatches: Dispatch[] = [];
    repair(taskId);
    for (let steps = 0; steps < MAX_PUMP_STEPS; steps++) {
      const task = activeTask(taskId);
      if (task === undefined) return { dispatches };
      const workflow = task.workflow;

      // 0. 等待分配的节点：编排者不在了就按单人执行，重启后重新通知
      if (handleAssigning(task)) continue;

      // 1. 待启动意图（先落库的意图，或崩溃前没走完的）
      const launch = workflow.launches[0];
      if (launch !== undefined) {
        let result: LaunchResult;
        try {
          result = await runLaunch(taskId, launch);
        } catch (error) {
          result = fail(errorMessage(error));
        }
        if (result.ok) {
          if (result.dispatch) dispatches.push(result.dispatch);
          // 意图没被消费（并发改动）时不要原地打转
          const still = activeTask(taskId)?.workflow.launches[0];
          if (still?.dispatchId === launch.dispatchId) {
            mutate(taskId, (current) => ({
              ...current,
              launches: current.launches.filter((entry) => !isLaunch(launch)(entry)),
            }));
          }
          continue;
        }
        if (strict) return { dispatches, error: result.error };
        await failLaunch(taskId, launch, result.error);
        continue;
      }

      // 2. 通过的隔离份串行合回集成 worktree
      const unmerged = partsOf(workflow).find(({ part }) => isPartUnmerged(part));
      if (unmerged !== undefined) {
        const integrationBusy = partsOf(workflow).some(
          ({ part }) => part.status === 'running' && part.placement === 'integration'
        );
        if (integrationBusy) return { dispatches };
        await mergePart(taskId, unmerged.nodeId, unmerged.index);
        const after = activeTask(taskId);
        if (after && unmergedPart(after.workflow, unmerged.nodeId, unmerged.index)) {
          return { dispatches };
        }
        continue;
      }

      // 3. 调度
      const plan = planWorkflow(workflow, { isolate });
      if (plan.kind === 'wait') return { dispatches };
      if (plan.kind === 'done') {
        finish(taskId, plan.outcome);
        return { dispatches };
      }
      if (plan.kind === 'retreat') {
        // 失败节点各份的会话与隔离 worktree 不再需要：重置后它们会从集成 worktree 重新分出
        const failed = workflow.nodes
          .filter((node) => node.status === 'failed')
          .flatMap((node) => node.parts ?? []);
        for (const part of failed) await release(part.dispatchId);
        for (const part of failed) {
          if (part.placement === 'isolated') await removeNodeWorktree(part.worktreeId);
        }
        mutate(taskId, (current) => {
          const fresh = planWorkflow(current, { isolate });
          return fresh.kind === 'retreat' ? fresh.workflow : undefined;
        });
        continue;
      }
      if (plan.ready.length > 0) {
        // 就绪节点先落库为「等待分配」再通知编排者；编排者不在时直接按单人分配
        const gone = coordinatorGone(task);
        let ready: string[] = [];
        const changed = mutate(taskId, (current) => {
          const fresh = planWorkflow(current, { isolate });
          if (fresh.kind !== 'launch' || fresh.ready.length === 0) return undefined;
          ready = fresh.ready;
          return gone
            ? autoAssignWorkflowNodes(current, ready)
            : markWorkflowNodesAssigning(current, ready);
        });
        if (changed && !gone) notify(taskId, ready);
        continue;
      }
      // 先写意图再启动（崩溃恢复：意图里的 dispatch 已存在就不会重复启动）
      mutate(taskId, (current) => {
        const fresh = planWorkflow(current, { isolate });
        if (fresh.kind !== 'launch' || fresh.launches.length === 0) return undefined;
        return withWorkflowLaunches(
          current,
          fresh.launches.map((entry) => ({
            nodeId: entry.nodeId,
            part: entry.part,
            dispatchId: newId('dispatch'),
            placement: entry.placement,
          }))
        );
      });
    }
    log(`workflow task ${taskId}: stopped advancing after ${MAX_PUMP_STEPS} steps`);
    return { dispatches };
  }

  function advance(taskId: string): void {
    if (busy.has(taskId)) {
      again.add(taskId);
      return;
    }
    busy.add(taskId);
    const loop = (async () => {
      try {
        do {
          again.delete(taskId);
          await pump(taskId, false);
        } while (again.has(taskId));
      } catch (error) {
        log(`workflow task ${taskId}: ${errorMessage(error)}`);
      } finally {
        busy.delete(taskId);
        again.delete(taskId);
        loops.delete(taskId);
      }
    })();
    loops.set(taskId, loop);
  }

  /** 推进并等到这一轮（以及期间排上的后续轮）结束。 */
  async function advanceAndWait(taskId: string): Promise<void> {
    advance(taskId);
    for (let rounds = 0; busy.has(taskId) && rounds < MAX_PUMP_STEPS; rounds++) {
      await (loops.get(taskId) ?? Promise.resolve());
    }
  }

  async function discardNodes(taskId: string): Promise<string> {
    const task = workflowTask(taskId);
    if (task === undefined) return '';
    ackNotices(taskId);
    const integration = task.workflow.worktreeId;
    const attempts = store.dispatches.list((dispatch) => dispatch.taskId === taskId);
    for (const dispatch of attempts) {
      if (released.has(dispatch.id)) continue;
      await dispose(dispatch.workerSessionId);
      released.add(dispatch.id);
    }
    const ids = new Set<string>([
      ...attempts.map((dispatch) => dispatch.worktreeId),
      ...partsOf(task.workflow).flatMap(({ part }) => (part.worktreeId ? [part.worktreeId] : [])),
      ...task.workflow.launches.flatMap((launch) => (launch.worktreeId ? [launch.worktreeId] : [])),
    ]);
    const problems: string[] = [];
    for (const id of ids) {
      if (id === '' || id === integration) continue;
      const problem = await removeNodeWorktree(id);
      if (problem) problems.push(problem);
    }
    return problems.join('; ');
  }

  return {
    advance,
    async start(taskId, rollback) {
      if (busy.has(taskId)) return fail(`task ${taskId} is already advancing its workflow`);
      busy.add(taskId);
      const body = (async (): Promise<HostResult<{ dispatches: Dispatch[] }>> => {
        let result: PumpResult;
        try {
          try {
            result = await pump(taskId, true);
          } catch (error) {
            result = { dispatches: [], error: errorMessage(error) };
          }
          if (result.error !== undefined) {
            // 撤掉本次启动的一切：会话、dispatch、节点 worktree，然后由调用方还原任务
            for (const dispatch of result.dispatches) {
              await dispose(dispatch.workerSessionId);
            }
            const task = workflowTask(taskId);
            const created = new Set<string>([
              ...(task?.workflow.launches.flatMap((launch) =>
                launch.worktreeId ? [launch.worktreeId] : []
              ) ?? []),
              ...result.dispatches.map((dispatch) => dispatch.worktreeId),
            ]);
            for (const dispatch of result.dispatches) store.dispatches.delete(dispatch.id);
            for (const id of created) {
              if (id !== '' && id !== task?.workflow.worktreeId) await removeNodeWorktree(id);
            }
            ackNotices(taskId);
            rollback();
            return fail(result.error);
          }
          return { ok: true, dispatches: result.dispatches };
        } finally {
          busy.delete(taskId);
          loops.delete(taskId);
          if (again.has(taskId)) {
            again.delete(taskId);
            advance(taskId);
          }
        }
      })();
      loops.set(
        taskId,
        body.then(() => undefined)
      );
      return body;
    },
    async assign(taskId, nodeId, parts) {
      const task = workflowTask(taskId);
      if (task === undefined) return fail(`task ${taskId} is not a workflow task`);
      if (task.status !== 'in-progress') {
        return fail(`task ${taskId} is ${task.status}; its workflow is not running`);
      }
      const node = workflowNodeState(task.workflow, nodeId);
      if (node === undefined) {
        return fail(
          `workflow "${task.workflow.name}" has no node "${nodeId}". Nodes: ${task.workflow.steps.map((step) => step.id).join(', ')}`
        );
      }
      if (node.status !== 'assigning') {
        return fail(
          `node "${nodeId}" is ${node.status}, not awaiting assignment; only a node announced as ready can be assigned (list_workers shows the current state)`
        );
      }
      if (!mutate(taskId, (workflow) => assignWorkflowNode(workflow, nodeId, parts))) {
        return fail(`task ${taskId} changed while assigning node "${nodeId}"; call list_workers`);
      }
      ackNotices(taskId, nodeId);
      notified.delete(`${taskId}\u0000${nodeId}`);
      await advanceAndWait(taskId);
      const current = store.tasks.get(taskId);
      return current === undefined
        ? fail(`task ${taskId} no longer exists`)
        : { ok: true, task: current };
    },
    isAdvancing: (taskId) => busy.has(taskId),
    resume() {
      if (deps.canLaunch && !deps.canLaunch()) return;
      for (const task of store.tasks.list((entry) => entry.workflow !== undefined)) {
        if (task.status !== 'in-progress') {
          repair(task.id);
          continue;
        }
        advance(task.id);
      }
    },
    discardNodes,
  };
}
