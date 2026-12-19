import type { BriefWorkflowContext } from '../briefs/renderBrief';
import type {
  Task,
  TaskWorkflow,
  TaskWorkflowHistoryEntry,
  TaskWorkflowLaunch,
  TaskWorkflowNodeState,
  TaskWorkflowNodeStatus,
  TaskWorkflowPart,
  TaskWorkflowPartStatus,
  TaskWorkflowPlacement,
} from '../types';
import { summarizeWorkflow, workflowAncestors, workflowDescendants } from './graph';
import type { Workflow, WorkflowStep } from './workflow';

/** Task.workflow.history 保留的条数 */
export const WORKFLOW_HISTORY_MAX = 30;
/** 历史里每条摘要的最大字数 */
export const WORKFLOW_SUMMARY_MAX = 2000;
/** 写进任务书的退回反馈的最大字数 */
export const WORKFLOW_FEEDBACK_MAX = 4000;
/** 「节点待分配」通知（escalation）的 subject：唤醒与 wait_for_workers 按它给出下一步 */
export const WORKFLOW_ASSIGN_SUBJECT = 'workflow node awaiting assignment';
/** 任务书里列出的上游节点数 */
const BRIEF_HISTORY_MAX = 10;

function clip(text: string, max: number): string {
  const body = text.trim();
  return body.length <= max ? body : `${body.slice(0, max)}…`;
}

const waitingNode = (id: string, feedback?: string): TaskWorkflowNodeState => ({
  id,
  status: 'waiting',
  ...(feedback?.trim() ? { feedback: clip(feedback, WORKFLOW_FEEDBACK_MAX) } : {}),
});

/** 派发时把工作流定义快照进 Task：全部节点等待，回退次数为 0。 */
export function snapshotTaskWorkflow(workflow: Workflow): TaskWorkflow {
  return {
    id: workflow.id,
    name: workflow.name,
    steps: structuredClone(workflow.steps),
    maxRounds: workflow.maxRounds,
    rounds: 0,
    nodes: workflow.steps.map((step) => waitingNode(step.id)),
    launches: [],
    history: [],
  };
}

/** 节点定义。 */
export function workflowStep(workflow: TaskWorkflow, nodeId: string): WorkflowStep | undefined {
  return workflow.steps.find((step) => step.id === nodeId);
}

/** 节点运行状态。 */
export function workflowNodeState(
  workflow: TaskWorkflow,
  nodeId: string
): TaskWorkflowNodeState | undefined {
  return workflow.nodes.find((node) => node.id === nodeId);
}

/** 本轮绑定了该 dispatch 的一份（任意状态）：所在节点、这一份与它的下标。 */
export function workflowPartOfDispatch(
  workflow: TaskWorkflow,
  dispatchId: string
): { node: TaskWorkflowNodeState; part: TaskWorkflowPart; index: number } | undefined {
  for (const node of workflow.nodes) {
    const index = (node.parts ?? []).findIndex((part) => part.dispatchId === dispatchId);
    const part = node.parts?.[index];
    if (part !== undefined) return { node, part, index };
  }
  return undefined;
}

/** 本轮绑定了该 dispatch 的节点（任意状态）。 */
export function workflowNodeOfDispatch(
  workflow: TaskWorkflow,
  dispatchId: string
): TaskWorkflowNodeState | undefined {
  return workflowPartOfDispatch(workflow, dispatchId)?.node;
}

/** 正在运行的各份的 dispatch id。 */
export function workflowRunningDispatchIds(workflow: TaskWorkflow): string[] {
  return workflow.nodes.flatMap((node) =>
    (node.parts ?? []).flatMap((part) =>
      part.status === 'running' && part.dispatchId !== undefined ? [part.dispatchId] : []
    )
  );
}

/** 这一份已通过、但还没合回集成 worktree。 */
export const isPartUnmerged = (part: TaskWorkflowPart): boolean =>
  part.status === 'passed' && part.merged === false;

/** 节点已通过（每一份都通过并已合回）：下游可以开始。 */
const isDone = (node: TaskWorkflowNodeState | undefined): boolean => node?.status === 'passed';

const isUnsettled = (part: TaskWorkflowPart): boolean =>
  part.status === 'waiting' || part.status === 'running' || isPartUnmerged(part);

/** 各份失败原因的汇总：单份就是它自己的原因，多份时先列出哪几份失败，再逐份给原因。 */
function describePartFailures(parts: readonly TaskWorkflowPart[]): string {
  const failed = parts.flatMap((part, index) =>
    part.status === 'passed' ? [] : [{ part, index }]
  );
  if (parts.length === 1) return parts[0]?.failure ?? '(no summary)';
  const each = Math.max(200, Math.floor(WORKFLOW_SUMMARY_MAX / Math.max(failed.length, 1)));
  const name = ({ part, index }: { part: TaskWorkflowPart; index: number }) =>
    `part ${index + 1}/${parts.length} "${part.title || '(untitled)'}"`;
  return [
    `${failed.length} of ${parts.length} parts failed: ${failed.map(name).join(', ')}.`,
    ...failed.map(
      (entry) =>
        `- ${name(entry)} (${entry.part.status}): ${clip(entry.part.failure ?? '(no summary)', each)}`
    ),
  ].join('\n');
}

/** 运行中的节点：各份都结束且通过的都已合回后，记为 passed，否则 failed（汇总各份失败）。 */
function rollUp(node: TaskWorkflowNodeState): TaskWorkflowNodeState {
  const parts = node.parts ?? [];
  if (node.status !== 'running' || parts.length === 0 || parts.some(isUnsettled)) return node;
  const { feedback: _feedback, failure: _failure, ...rest } = node;
  return parts.every((part) => part.status === 'passed')
    ? { ...rest, status: 'passed' }
    : { ...rest, status: 'failed', failure: describePartFailures(parts) };
}

function withNodes(
  workflow: TaskWorkflow,
  change: (node: TaskWorkflowNodeState) => TaskWorkflowNodeState
): TaskWorkflow {
  const copy = structuredClone(workflow);
  return { ...copy, nodes: copy.nodes.map(change) };
}

/** 改一份，再汇总所在节点。 */
function withPart(
  workflow: TaskWorkflow,
  nodeId: string,
  index: number,
  change: (part: TaskWorkflowPart) => TaskWorkflowPart
): TaskWorkflow {
  return withNodes(workflow, (node) => {
    if (node.id !== nodeId || node.parts?.[index] === undefined) return node;
    return rollUp({
      ...node,
      parts: node.parts.map((part, at) => (at === index ? change(part) : part)),
    });
  });
}

function pushHistory(workflow: TaskWorkflow, entry: TaskWorkflowHistoryEntry): TaskWorkflow {
  return { ...workflow, history: [...workflow.history, entry].slice(-WORKFLOW_HISTORY_MAX) };
}

/** 多份分工时历史条目记上是哪一份。 */
function partField(workflow: TaskWorkflow, nodeId: string, index: number): { part?: number } {
  return (workflowNodeState(workflow, nodeId)?.parts?.length ?? 0) > 1 ? { part: index } : {};
}

/**
 * 节点 worker 的 report_done（纯函数）：绑定该 dispatch 的运行中的一份记为 passed（隔离份待合并）
 * 或 failed，汇总所在节点，并记一条历史。没有对应的运行中的一份时返回 undefined。
 */
export function recordWorkflowNodeReport(
  workflow: TaskWorkflow,
  report: { dispatchId: string; outcome: 'succeeded' | 'failed'; summary: string; at: number }
): TaskWorkflow | undefined {
  const found = workflowPartOfDispatch(workflow, report.dispatchId);
  if (found === undefined || found.part.status !== 'running') return undefined;
  const summary = clip(report.summary, WORKFLOW_SUMMARY_MAX);
  const next = withPart(workflow, found.node.id, found.index, (part) => {
    const { failure: _failure, merged: _merged, ...rest } = part;
    return report.outcome === 'succeeded'
      ? { ...rest, status: 'passed', ...(part.placement === 'isolated' ? { merged: false } : {}) }
      : { ...rest, status: 'failed', failure: summary || '(no summary)' };
  });
  return pushHistory(next, {
    nodeId: found.node.id,
    dispatchId: report.dispatchId,
    outcome: report.outcome,
    summary,
    at: report.at,
    ...partField(workflow, found.node.id, found.index),
  });
}

/** 一份记为失败（合并冲突、未提交改动、启动失败等），汇总所在节点，并记一条失败历史。 */
export function failWorkflowPart(
  workflow: TaskWorkflow,
  nodeId: string,
  index: number,
  reason: string,
  at: number
): TaskWorkflow {
  const current = workflowNodeState(workflow, nodeId)?.parts?.[index];
  const failure = clip(reason, WORKFLOW_SUMMARY_MAX);
  const next = withPart(workflow, nodeId, index, (part) => {
    const { merged: _merged, ...rest } = part;
    return { ...rest, status: 'failed', failure };
  });
  return pushHistory(next, {
    nodeId,
    dispatchId: current?.dispatchId ?? '',
    outcome: 'failed',
    summary: failure,
    at,
    ...partField(workflow, nodeId, index),
  });
}

/** 隔离的一份已合回集成 worktree。 */
export function markWorkflowPartMerged(
  workflow: TaskWorkflow,
  nodeId: string,
  index: number
): TaskWorkflow {
  return withPart(workflow, nodeId, index, (part) =>
    isPartUnmerged(part) ? { ...part, merged: true } : part
  );
}

/** 节点进入运行：按给定分工建各份（都等待启动），反馈留到节点结束。 */
function startNode(
  node: TaskWorkflowNodeState,
  parts: readonly { title: string; spec: string }[]
): TaskWorkflowNodeState {
  const { failure: _failure, ...rest } = node;
  return {
    ...rest,
    status: 'running',
    parts: parts.map((part) => ({ title: part.title, spec: part.spec, status: 'waiting' })),
  };
}

/** 就绪的节点改为等待编排者分配。 */
export function markWorkflowNodesAssigning(
  workflow: TaskWorkflow,
  nodeIds: readonly string[]
): TaskWorkflow {
  const ids = new Set(nodeIds);
  return withNodes(workflow, (node) =>
    ids.has(node.id) && node.status === 'waiting' ? { ...node, status: 'assigning' } : node
  );
}

/** 编排者的分工（assign_workflow_node）：节点必须在等待分配；否则返回 undefined。 */
export function assignWorkflowNode(
  workflow: TaskWorkflow,
  nodeId: string,
  parts: readonly { title: string; spec: string }[]
): TaskWorkflow | undefined {
  if (parts.length === 0 || workflowNodeState(workflow, nodeId)?.status !== 'assigning') {
    return undefined;
  }
  return withNodes(workflow, (node) => (node.id === nodeId ? startNode(node, parts) : node));
}

/** 编排者不在时按单人执行：这些等待（或等待分配）的节点各分成一份，标题与说明为空。 */
export function autoAssignWorkflowNodes(
  workflow: TaskWorkflow,
  nodeIds: readonly string[]
): TaskWorkflow {
  const ids = new Set(nodeIds);
  return withNodes(workflow, (node) =>
    ids.has(node.id) && (node.status === 'waiting' || node.status === 'assigning')
      ? startNode(node, [{ title: '', spec: '' }])
      : node
  );
}

/** reject_work：整图从起点重跑。全部节点等待、反馈交给起点，rounds 归零，历史与集成 worktree 保留。 */
export function restartTaskWorkflow(workflow: TaskWorkflow, feedback: string): TaskWorkflow {
  const copy = structuredClone(workflow);
  return {
    ...copy,
    rounds: 0,
    launches: [],
    nodes: copy.steps.map((step) =>
      waitingNode(step.id, step.needs.length === 0 ? feedback : undefined)
    ),
  };
}

/** abandon：运行中 / 等待分配的节点与未结束的各份记为取消，撤掉待启动意图。 */
export function cancelTaskWorkflow(workflow: TaskWorkflow): TaskWorkflow {
  const next = withNodes(workflow, (node) => {
    if (node.status !== 'running' && node.status !== 'assigning') return node;
    const parts = node.parts?.map(
      (part): TaskWorkflowPart =>
        part.status === 'running' || part.status === 'waiting'
          ? { ...part, status: 'cancelled' }
          : part
    );
    return { ...node, status: 'cancelled', ...(parts ? { parts } : {}) };
  });
  return { ...next, launches: [] };
}

/** 是否还有份在运行、待启动或待合并。 */
export function isWorkflowBusy(workflow: TaskWorkflow): boolean {
  return (
    workflow.launches.length > 0 ||
    workflow.nodes.some((node) =>
      (node.parts ?? []).some((part) => part.status === 'running' || isPartUnmerged(part))
    )
  );
}

/** {@link planWorkflow} 要启动的一份。 */
export interface WorkflowPlannedLaunch {
  nodeId: string;
  part: number;
  placement: TaskWorkflowPlacement;
}

/** {@link planWorkflow} 的结论。 */
export type WorkflowPlan =
  /** 等运行中的份结束（或合并完成、编排者分配） */
  | { kind: 'wait' }
  /**
   * `ready`：刚就绪、要交给编排者分配（编排者不在时按单人自动分配）的节点；
   * `launches`：已分配、等待启动的份（按拓扑序）
   */
  | { kind: 'launch'; ready: string[]; launches: WorkflowPlannedLaunch[] }
  /** 汇总失败后退回：新的推进状态（rounds + 1，目标及其后代重置为等待） */
  | { kind: 'retreat'; workflow: TaskWorkflow; target: string }
  /** 整个工作流结束 */
  | { kind: 'done'; outcome: 'succeeded' | 'failed' };

const launchKey = (nodeId: string, part: number) => `${nodeId}\u0000${part}`;

/**
 * 调度决定（纯函数），不限并行数。`isolate` 为 false（普通目录）时一次只跑一份、都在工作区目录里，
 * 一次也只把一个节点交给编排者分配。
 * - 有失败节点：等运行中 / 待启动 / 待合并的份都结束后汇总。每个失败节点都有 onFail 且 rounds < maxRounds
 *   → 退回到这些目标里拓扑序最靠前的一个；否则整个工作流失败。
 * - 全部通过 → 成功。
 * - 否则：上游都通过的等待节点交给编排者分配；已分配的份全部启动。只有一份、且没有别的节点在运行 / 待启动 /
 *   待合并 / 就绪 / 等待分配时，它放在集成 worktree，其余各自隔离。
 */
export function planWorkflow(workflow: TaskWorkflow, options: { isolate: boolean }): WorkflowPlan {
  const { nodes, steps } = workflow;
  const parts = nodes.flatMap((node) => node.parts ?? []);
  const busy = parts.filter((part) => part.status === 'running').length + workflow.launches.length;
  const unmerged = parts.some(isPartUnmerged);
  const failed = nodes.filter((node) => node.status === 'failed');
  if (failed.length > 0) {
    if (busy > 0 || unmerged) return { kind: 'wait' };
    return aggregateFailures(workflow, failed);
  }
  if (nodes.every(isDone)) return { kind: 'done', outcome: 'succeeded' };
  const launching = new Set(
    workflow.launches.map((launch) => launchKey(launch.nodeId, launch.part))
  );
  const pending = steps.flatMap((step) => {
    const node = workflowNodeState(workflow, step.id);
    if (node?.status !== 'running') return [];
    return (node.parts ?? []).flatMap((part, index) =>
      part.status === 'waiting' && !launching.has(launchKey(step.id, index))
        ? [{ nodeId: step.id, part: index, count: node.parts?.length ?? 0 }]
        : []
    );
  });
  const ready = steps
    .filter((step) => {
      if (workflowNodeState(workflow, step.id)?.status !== 'waiting') return false;
      return step.needs.every((need) => {
        const parent = workflowNodeState(workflow, need);
        return parent === undefined || isDone(parent);
      });
    })
    .map((step) => step.id);
  const assigning = nodes.some((node) => node.status === 'assigning');
  if (!options.isolate) {
    if (busy > 0 || unmerged) return { kind: 'wait' };
    const first = pending[0];
    if (first !== undefined) {
      return {
        kind: 'launch',
        ready: [],
        launches: [{ nodeId: first.nodeId, part: first.part, placement: 'integration' }],
      };
    }
    const next = ready[0];
    return assigning || next === undefined
      ? { kind: 'wait' }
      : { kind: 'launch', ready: [next], launches: [] };
  }
  if (pending.length === 0 && ready.length === 0) return { kind: 'wait' };
  const sole =
    pending.length === 1 &&
    pending[0]?.count === 1 &&
    ready.length === 0 &&
    !assigning &&
    busy === 0 &&
    !unmerged;
  return {
    kind: 'launch',
    ready,
    launches: pending.map((entry) => ({
      nodeId: entry.nodeId,
      part: entry.part,
      placement: sole ? 'integration' : 'isolated',
    })),
  };
}

function aggregateFailures(workflow: TaskWorkflow, failed: TaskWorkflowNodeState[]): WorkflowPlan {
  const { steps } = workflow;
  const index = new Map(steps.map((step, position) => [step.id, position]));
  const targets = failed.map((node) => workflowStep(workflow, node.id)?.onFail);
  const retreat =
    workflow.rounds < workflow.maxRounds &&
    targets.every((target) => target !== undefined && index.has(target));
  if (!retreat) return { kind: 'done', outcome: 'failed' };
  // steps 按拓扑序存放：下标最小的就是最上游
  const target = (targets as string[]).reduce((best, id) =>
    (index.get(id) ?? 0) < (index.get(best) ?? 0) ? id : best
  );
  const message = (node: TaskWorkflowNodeState) =>
    `Node "${workflowStep(workflow, node.id)?.name ?? node.id}" reported problems and sent the work back:\n\n${node.failure ?? '(no summary)'}`;
  const targetScope = new Set([target, ...workflowDescendants(steps, target)]);
  const feedback = new Map<string, string>([[target, failed.map(message).join('\n\n---\n\n')]]);
  const reset = new Set(targetScope);
  for (const node of failed) {
    reset.add(node.id);
    for (const id of workflowDescendants(steps, node.id)) reset.add(id);
    // 不在退回目标之下的失败节点也要重跑，带上它自己的问题
    if (!targetScope.has(node.id)) feedback.set(node.id, message(node));
  }
  const next = withNodes(workflow, (node) =>
    reset.has(node.id) ? waitingNode(node.id, feedback.get(node.id)) : node
  );
  return {
    kind: 'retreat',
    target,
    workflow: { ...next, rounds: workflow.rounds + 1, launches: [] },
  };
}

/** 新的启动意图。 */
export function withWorkflowLaunches(
  workflow: TaskWorkflow,
  launches: readonly TaskWorkflowLaunch[]
): TaskWorkflow {
  return { ...structuredClone(workflow), launches: [...workflow.launches, ...launches] };
}

/** `名称 (角色)`。 */
export function describeWorkflowNode(workflow: TaskWorkflow, nodeId: string): string {
  const step = workflowStep(workflow, nodeId);
  return `${step?.name ?? nodeId} (${step?.roleId ?? '?'})`;
}

/** 图的文字摘要（W1），节点标签为 `名称 [角色]`。 */
export function summarizeTaskWorkflow(workflow: TaskWorkflow): string {
  return summarizeWorkflow(workflow.steps, (step) => `${step.name} [${step.roleId}]`);
}

/** list_workers 用的一行：`workflow <名称> · <摘要> · rounds r/max`。 */
export function workflowProgressLine(workflow: TaskWorkflow): string {
  return `workflow ${workflow.name} · ${summarizeTaskWorkflow(workflow)} · rounds ${workflow.rounds}/${workflow.maxRounds}`;
}

/** 节点状态的展示词：各份都结束、只剩待合并的运行中节点显示为 `merging`。 */
export function workflowNodeLabel(node: TaskWorkflowNodeState): TaskWorkflowNodeStatus | 'merging' {
  const parts = node.parts ?? [];
  const merging =
    node.status === 'running' &&
    parts.some(isPartUnmerged) &&
    parts.every((part) => part.status !== 'waiting' && part.status !== 'running');
  return merging ? 'merging' : node.status;
}

/** 一份的展示词：通过待合并的隔离份显示为 `merging`。 */
export function workflowPartLabel(part: TaskWorkflowPart): TaskWorkflowPartStatus | 'merging' {
  return isPartUnmerged(part) ? 'merging' : part.status;
}

/** 给模型看的状态词：等待分配写成 `awaiting assignment`。 */
const statusText = (status: string) => (status === 'assigning' ? 'awaiting assignment' : status);

/** 节点（以及多份时每一份）的展示行，供 list_workers / dispatch_task / worker_done 使用。 */
export interface WorkflowNodeRow {
  step: WorkflowStep;
  /** 展示词（starting / awaiting assignment / merging / 节点状态） */
  status: string;
  /** 单份节点的尝试 */
  dispatchId?: string;
  /** 单份节点在自己的 worktree 里 */
  isolated: boolean;
  /** 多份分工时每一份一行；单份为空 */
  parts: {
    index: number;
    title: string;
    status: string;
    dispatchId?: string;
    isolated: boolean;
  }[];
}

/** 按拓扑序列出各节点与各份的展示状态。 */
export function workflowNodeRows(workflow: TaskWorkflow): WorkflowNodeRow[] {
  const launching = new Map(
    workflow.launches.map((launch) => [launchKey(launch.nodeId, launch.part), launch])
  );
  return workflow.steps.map((step) => {
    const node = workflowNodeState(workflow, step.id);
    const parts = node?.parts ?? [];
    const rows = parts.map((part, index) => {
      const launch = launching.get(launchKey(step.id, index));
      return {
        index,
        title: part.title,
        status: launch ? 'starting' : workflowPartLabel(part),
        ...(part.dispatchId && !launch ? { dispatchId: part.dispatchId } : {}),
        isolated: (launch?.placement ?? part.placement) === 'isolated',
      };
    });
    const nodeStatus = statusText(node ? workflowNodeLabel(node) : 'waiting');
    const only = rows.length === 1 ? rows[0] : undefined;
    if (only === undefined) return { step, status: nodeStatus, isolated: false, parts: rows };
    return {
      step,
      status: node?.status === 'running' ? only.status : nodeStatus,
      ...(only.dispatchId ? { dispatchId: only.dispatchId } : {}),
      isolated: only.isolated,
      parts: [],
    };
  });
}

/**
 * 每个节点一行（按拓扑序）：`<状态> · <名称> (<角色>)[ · dispatch <id>][ · own worktree]`；
 * 多份分工时节点行后面跟着每一份一行（缩进两格）。
 */
export function describeWorkflowNodes(workflow: TaskWorkflow): string[] {
  return workflowNodeRows(workflow).flatMap((row) => {
    const dispatch = row.dispatchId ? ` · dispatch ${row.dispatchId}` : '';
    const own = row.isolated ? ' · own worktree' : '';
    const count = row.parts.length > 1 ? ` · ${row.parts.length} parts` : '';
    return [
      `${row.status} · ${row.step.name} (${row.step.roleId})${dispatch}${own}${count}`,
      ...row.parts.map(
        (part) =>
          `  - part ${part.index + 1}/${row.parts.length} · ${part.status} · ${part.title || '(untitled)'}${part.dispatchId ? ` · dispatch ${part.dispatchId}` : ''}${part.isolated ? ' · own worktree' : ''}`
      ),
    ];
  });
}

/** 历史条目的节点名：多份时带上是哪一份。 */
function historyNodeName(workflow: TaskWorkflow, entry: TaskWorkflowHistoryEntry): string {
  if (entry.part === undefined) return describeWorkflowNode(workflow, entry.nodeId);
  const title = workflowNodeState(workflow, entry.nodeId)?.parts?.[entry.part]?.title;
  return `${describeWorkflowNode(workflow, entry.nodeId)} · part ${entry.part + 1}${title ? ` "${title}"` : ''}`;
}

/** 工作流历程（各节点结果与摘要），用于给主 agent 的 worker_done 正文。 */
export function describeWorkflowHistory(workflow: TaskWorkflow): string {
  if (workflow.history.length === 0) return '(no node has reported yet)';
  return workflow.history
    .map((entry) => {
      const summary = entry.summary.trim() || '(no summary)';
      const dispatch = entry.dispatchId ? ` · dispatch ${entry.dispatchId}` : '';
      return `### Node ${historyNodeName(workflow, entry)} · ${entry.outcome}${dispatch}\n\n${summary}`;
    })
    .join('\n\n');
}

/**
 * 上游节点的结果：每个上游节点取本轮各份的最新结算（找不到时取该节点最近一条），按时间排序。
 */
function upstreamResults(workflow: TaskWorkflow, nodeId: string): TaskWorkflowHistoryEntry[] {
  const results: TaskWorkflowHistoryEntry[] = [];
  for (const id of workflowAncestors(workflow.steps, nodeId)) {
    const own = workflow.history.filter((entry) => entry.nodeId === id);
    const current = new Set(
      (workflowNodeState(workflow, id)?.parts ?? []).flatMap((part) =>
        part.dispatchId ? [part.dispatchId] : []
      )
    );
    const latest = new Map<string, TaskWorkflowHistoryEntry>();
    for (const entry of own) if (current.has(entry.dispatchId)) latest.set(entry.dispatchId, entry);
    const last = own.at(-1);
    if (latest.size > 0) results.push(...latest.values());
    else if (last !== undefined) results.push(last);
  }
  return results.sort((a, b) => a.at - b.at).slice(-BRIEF_HISTORY_MAX);
}

/** 节点任务书的工作流上下文：已完成上游节点的最新摘要 + 反馈 + 编排者给这一份的说明。 */
export function workflowBriefContext(
  workflow: TaskWorkflow,
  nodeId: string,
  feedback?: string,
  partIndex?: number
): BriefWorkflowContext {
  const index = workflow.steps.findIndex((step) => step.id === nodeId);
  const step = workflow.steps[index];
  const previous = upstreamResults(workflow, nodeId).map((entry) => {
    const name = workflowStep(workflow, entry.nodeId)?.name ?? entry.nodeId;
    const title =
      entry.part === undefined
        ? undefined
        : workflowNodeState(workflow, entry.nodeId)?.parts?.[entry.part]?.title;
    return {
      stepName:
        entry.part === undefined
          ? name
          : `${name} · part ${entry.part + 1}${title ? ` (${title})` : ''}`,
      outcome: entry.outcome,
      summary: entry.summary,
    };
  });
  const parts = workflowNodeState(workflow, nodeId)?.parts ?? [];
  const part = partIndex === undefined ? undefined : parts[partIndex];
  // 自动分配（编排者不在、旧快照）的一份没有标题和说明：任务书与以前一致
  const assigned = part !== undefined && (part.title.trim() !== '' || part.spec.trim() !== '');
  return {
    name: workflow.name,
    stepIndex: Math.max(index, 0),
    stepCount: workflow.steps.length,
    stepName: step?.name ?? nodeId,
    instructions: step?.instructions ?? '',
    previous,
    ...(feedback?.trim() ? { feedback: feedback.trim() } : {}),
    ...(assigned && partIndex !== undefined
      ? { part: { index: partIndex, count: parts.length, title: part.title, spec: part.spec } }
      : {}),
  };
}

// ---- 快照读入 ----

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isIndex = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

const isOptionalString = (value: unknown) => value === undefined || typeof value === 'string';

const NODE_STATUSES: readonly string[] = [
  'waiting',
  'assigning',
  'running',
  'passed',
  'failed',
  'cancelled',
];
const PART_STATUSES: readonly string[] = ['waiting', 'running', 'passed', 'failed', 'cancelled'];
const isPlacement = (value: unknown) => value === 'integration' || value === 'isolated';

function isStepSnapshot(value: unknown): value is WorkflowStep {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.roleId === 'string' &&
    typeof value.instructions === 'string' &&
    (value.needs === undefined ||
      (Array.isArray(value.needs) && value.needs.every((need) => typeof need === 'string'))) &&
    isOptionalString(value.onFail)
  );
}

/** 旧快照（W1 之前）的步骤没有 needs：全部缺省时按列表顺序补成线性链，否则缺的补 []。就地修改。 */
function fillLegacyNeeds(steps: Record<string, unknown>[]): void {
  const legacy = steps.every((step) => step.needs === undefined);
  steps.forEach((step, index) => {
    if (step.needs !== undefined) return;
    const previous = steps[index - 1];
    step.needs = legacy && previous ? [previous.id] : [];
  });
}

function isHistoryShape(value: unknown, legacy: boolean): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    (legacy ? isIndex(value.step) : typeof value.nodeId === 'string') &&
    typeof value.dispatchId === 'string' &&
    (value.outcome === 'succeeded' || value.outcome === 'failed') &&
    typeof value.summary === 'string' &&
    typeof value.at === 'number' &&
    Number.isFinite(value.at) &&
    (value.part === undefined || isIndex(value.part))
  );
}

/** 一份的运行字段（分工里的每一份，以及没有分工字段的旧节点上的同名字段）。 */
function hasRunFields(value: Record<string, unknown>): boolean {
  return (
    isOptionalString(value.dispatchId) &&
    (value.placement === undefined || isPlacement(value.placement)) &&
    isOptionalString(value.worktreeId) &&
    (value.merged === undefined || typeof value.merged === 'boolean') &&
    isOptionalString(value.failure)
  );
}

function isPart(value: unknown): value is TaskWorkflowPart {
  return (
    isRecord(value) &&
    typeof value.title === 'string' &&
    typeof value.spec === 'string' &&
    PART_STATUSES.includes(value.status as string) &&
    hasRunFields(value)
  );
}

function isNodeState(value: unknown, id: string | undefined): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    value.id === id &&
    NODE_STATUSES.includes(value.status as string) &&
    hasRunFields(value) &&
    (value.parts === undefined || (Array.isArray(value.parts) && value.parts.every(isPart))) &&
    isOptionalString(value.feedback)
  );
}

function isLaunch(value: unknown, ids: Set<string>): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    typeof value.nodeId === 'string' &&
    ids.has(value.nodeId) &&
    (value.part === undefined || isIndex(value.part)) &&
    typeof value.dispatchId === 'string' &&
    isPlacement(value.placement) &&
    isOptionalString(value.worktreeId)
  );
}

/**
 * 旧快照（W2 之前：`step` 下标 + 单个 `pending`）就地转成按节点记录的状态（节点上的单份运行字段，
 * 随后由 {@link upgradeNodes} 转成一份分工）：
 * - 有 pending：它之前的节点通过，它与之后的节点等待，pending 的反馈交给它；
 * - 没有 pending：当前步之前的节点通过，当前步记为运行中（dispatch 由引擎在加载时按最近一次尝试补上），之后的等待。
 * 历史条目的下标换成节点 id。
 */
function convertLegacy(value: Record<string, unknown>, steps: WorkflowStep[]): void {
  const step = value.step as number;
  const pending = value.pending as { step: number; feedback?: string } | undefined;
  const nodes = steps.map((entry, index): Record<string, unknown> => {
    if (pending !== undefined) {
      if (index < pending.step) return { id: entry.id, status: 'passed', placement: 'integration' };
      return { ...waitingNode(entry.id, index === pending.step ? pending.feedback : undefined) };
    }
    if (index < step) return { id: entry.id, status: 'passed', placement: 'integration' };
    if (index === step) return { id: entry.id, status: 'running', placement: 'integration' };
    return { ...waitingNode(entry.id) };
  });
  value.history = (value.history as Record<string, unknown>[]).flatMap((entry) => {
    const id = steps[entry.step as number]?.id;
    if (id === undefined) return [];
    const { step: _step, ...rest } = entry;
    return [{ ...rest, nodeId: id }];
  });
  value.nodes = nodes;
  value.launches = [];
  delete value.step;
  delete value.pending;
}

/**
 * 没有分工字段的旧节点（W2）就地转成单份分工：节点上的 dispatchId / placement / worktreeId / merged 搬进
 * 唯一的一份（标题与说明为空，按单人节点处理）；通过待合并的隔离节点记为运行中、它那份待合并；
 * 有启动意图的等待节点记为运行中、那份等待启动。启动意图补上 `part: 0`，指不到等待中的一份的意图丢弃。
 */
function upgradeNodes(value: Record<string, unknown>): void {
  const nodes = value.nodes as Record<string, unknown>[];
  const launches = value.launches as Record<string, unknown>[];
  for (const node of nodes) {
    const { dispatchId, placement, worktreeId, merged, failure } = node;
    delete node.dispatchId;
    delete node.placement;
    delete node.worktreeId;
    delete node.merged;
    if (node.parts !== undefined) continue;
    const launched = launches.some((launch) => launch.nodeId === node.id);
    if (node.status === 'waiting' || node.status === 'assigning') {
      if (launched) {
        node.status = 'running';
        node.parts = [{ title: '', spec: '', status: 'waiting' }];
      }
      continue;
    }
    const part: Record<string, unknown> = {
      title: '',
      spec: '',
      status: node.status === 'cancelled' ? 'cancelled' : node.status,
      ...(dispatchId === undefined ? {} : { dispatchId }),
      ...(placement === undefined ? {} : { placement }),
      ...(worktreeId === undefined ? {} : { worktreeId }),
      ...(merged === undefined ? {} : { merged }),
      ...(node.status === 'failed' && failure !== undefined ? { failure } : {}),
    };
    if (node.status === 'passed' && merged === false) node.status = 'running';
    node.parts = [part];
  }
  value.launches = launches.flatMap((launch) => {
    const part = launch.part ?? 0;
    const node = nodes.find((entry) => entry.id === launch.nodeId);
    const target = (node?.parts as Record<string, unknown>[] | undefined)?.[part as number];
    return node?.status === 'running' && target?.status === 'waiting' ? [{ ...launch, part }] : [];
  });
}

/**
 * 快照读入时的 Task.workflow 守卫。通过时就地补齐旧快照：步骤缺的 needs（见 {@link fillLegacyNeeds}），
 * W2 之前按下标记录的推进状态（见 {@link convertLegacy}），以及没有分工字段的节点（见 {@link upgradeNodes}），
 * 让读出的值符合 {@link TaskWorkflow}。
 */
export function isTaskWorkflow(value: unknown): value is TaskWorkflow {
  if (!isRecord(value)) return false;
  const { steps, history } = value;
  if (
    typeof value.id !== 'string' ||
    typeof value.name !== 'string' ||
    !Array.isArray(steps) ||
    steps.length === 0 ||
    !steps.every(isStepSnapshot) ||
    !isIndex(value.maxRounds) ||
    !isIndex(value.rounds) ||
    !Array.isArray(history)
  ) {
    return false;
  }
  const legacy = value.nodes === undefined;
  if (!history.every((entry) => isHistoryShape(entry, legacy))) return false;
  if (legacy) {
    const { pending } = value;
    if (!isIndex(value.step) || value.step >= steps.length) return false;
    const pendingOk =
      pending === undefined ||
      (isRecord(pending) &&
        isIndex(pending.step) &&
        pending.step < steps.length &&
        isOptionalString(pending.feedback));
    if (!pendingOk) return false;
    fillLegacyNeeds(steps as unknown as Record<string, unknown>[]);
    convertLegacy(value, steps);
    upgradeNodes(value);
    return true;
  }
  const ids = new Set(steps.map((step) => step.id));
  const { nodes, launches } = value;
  if (
    !Array.isArray(nodes) ||
    nodes.length !== steps.length ||
    !nodes.every((node, index) => isNodeState(node, steps[index]?.id)) ||
    !Array.isArray(launches) ||
    !launches.every((launch) => isLaunch(launch, ids)) ||
    !isOptionalString(value.worktreeId)
  ) {
    return false;
  }
  fillLegacyNeeds(steps as unknown as Record<string, unknown>[]);
  upgradeNodes(value);
  return true;
}

/** 任务是否按工作流执行。 */
export function isWorkflowTask(task: Task): task is Task & { workflow: TaskWorkflow } {
  return task.workflow !== undefined;
}
