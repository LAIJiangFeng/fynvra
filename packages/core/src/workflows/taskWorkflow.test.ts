import { describe, expect, it } from 'vitest';
import type { TaskWorkflow } from '../types';
import {
  assignWorkflowNode,
  autoAssignWorkflowNodes,
  failWorkflowPart,
  isTaskWorkflow,
  markWorkflowNodesAssigning,
  markWorkflowPartMerged,
  planWorkflow,
  recordWorkflowNodeReport,
  snapshotTaskWorkflow,
  workflowBriefContext,
  workflowNodeState,
} from './taskWorkflow';
import type { Workflow } from './workflow';

/** dev → test，test 失败退回 dev */
const LINEAR: Workflow = {
  id: 'std',
  name: 'Standard',
  maxRounds: 2,
  steps: [
    { id: 'dev', name: 'Dev', roleId: 'worker', instructions: 'Build it.', needs: [] },
    {
      id: 'test',
      name: 'Test',
      roleId: 'tester',
      instructions: 'Test it.',
      needs: ['dev'],
      onFail: 'dev',
    },
  ],
};

const isolate = { isolate: true };

/** 把计划里的启动意图落实成运行中的份（dispatch id 为 `d-<节点>-<下标>`）。 */
function launchAll(workflow: TaskWorkflow): TaskWorkflow {
  const plan = planWorkflow(workflow, isolate);
  if (plan.kind !== 'launch') throw new Error(`expected launch, got ${plan.kind}`);
  const next = structuredClone(workflow);
  for (const entry of plan.launches) {
    const node = next.nodes.find((item) => item.id === entry.nodeId);
    const part = node?.parts?.[entry.part];
    if (part === undefined) throw new Error('missing part');
    Object.assign(part, {
      status: 'running',
      dispatchId: `d-${entry.nodeId}-${entry.part}`,
      placement: entry.placement,
    });
  }
  return next;
}

const report = (dispatchId: string, outcome: 'succeeded' | 'failed', summary = 'ok') => ({
  dispatchId,
  outcome,
  summary,
  at: 1,
});

function must(workflow: TaskWorkflow | undefined): TaskWorkflow {
  if (workflow === undefined) throw new Error('unexpected undefined');
  return workflow;
}

describe('planWorkflow with assignment', () => {
  it('announces ready nodes, and a single part of a sole node runs in the task worktree', () => {
    let workflow = snapshotTaskWorkflow(LINEAR);
    expect(planWorkflow(workflow, isolate)).toEqual({
      kind: 'launch',
      ready: ['dev'],
      launches: [],
    });
    workflow = markWorkflowNodesAssigning(workflow, ['dev']);
    expect(planWorkflow(workflow, isolate)).toEqual({ kind: 'wait' });
    workflow = must(assignWorkflowNode(workflow, 'dev', [{ title: 'All', spec: 'Everything' }]));
    expect(planWorkflow(workflow, isolate)).toEqual({
      kind: 'launch',
      ready: [],
      launches: [{ nodeId: 'dev', part: 0, placement: 'integration' }],
    });
    workflow = launchAll(workflow);
    workflow = must(recordWorkflowNodeReport(workflow, report('d-dev-0', 'succeeded')));
    // 集成份没有待合并：节点直接通过，下游就绪
    expect(workflowNodeState(workflow, 'dev')?.status).toBe('passed');
    expect(planWorkflow(workflow, isolate)).toEqual({
      kind: 'launch',
      ready: ['test'],
      launches: [],
    });
  });

  it('runs every part isolated without a parallel cap and passes the node only after all merged', () => {
    let workflow = markWorkflowNodesAssigning(snapshotTaskWorkflow(LINEAR), ['dev']);
    const parts = Array.from({ length: 6 }, (_, index) => ({
      title: `P${index}`,
      spec: `S${index}`,
    }));
    workflow = must(assignWorkflowNode(workflow, 'dev', parts));
    const plan = planWorkflow(workflow, isolate);
    expect(plan.kind === 'launch' && plan.launches).toHaveLength(6);
    expect(
      plan.kind === 'launch' && plan.launches.every((entry) => entry.placement === 'isolated')
    ).toBe(true);
    workflow = launchAll(workflow);
    for (let index = 0; index < 6; index++) {
      workflow = must(recordWorkflowNodeReport(workflow, report(`d-dev-${index}`, 'succeeded')));
    }
    expect(workflowNodeState(workflow, 'dev')?.status).toBe('running');
    // 待合并时下游还不能开始
    expect(planWorkflow(workflow, isolate)).toEqual({ kind: 'wait' });
    for (let index = 0; index < 6; index++)
      workflow = markWorkflowPartMerged(workflow, 'dev', index);
    expect(workflowNodeState(workflow, 'dev')?.status).toBe('passed');
    expect(workflow.history.map((entry) => entry.part)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(planWorkflow(workflow, isolate)).toMatchObject({ ready: ['test'] });
  });

  it('fails the node when any part fails, lists the failed parts, retreats along onFail', () => {
    let workflow = autoAssignWorkflowNodes(snapshotTaskWorkflow(LINEAR), ['dev']);
    workflow = launchAll(workflow);
    workflow = must(recordWorkflowNodeReport(workflow, report('d-dev-0', 'succeeded')));
    workflow = markWorkflowNodesAssigning(workflow, ['test']);
    workflow = must(
      assignWorkflowNode(workflow, 'test', [
        { title: 'Unit', spec: 'unit tests' },
        { title: 'E2E', spec: 'e2e tests' },
        { title: 'Lint', spec: 'lint' },
      ])
    );
    workflow = launchAll(workflow);
    workflow = must(recordWorkflowNodeReport(workflow, report('d-test-1', 'failed', 'e2e broke')));
    // 其他份还在跑：节点不结束，调度等待
    expect(workflowNodeState(workflow, 'test')?.status).toBe('running');
    expect(planWorkflow(workflow, isolate)).toEqual({ kind: 'wait' });
    workflow = must(recordWorkflowNodeReport(workflow, report('d-test-0', 'succeeded')));
    workflow = failWorkflowPart(workflow, 'test', 2, 'merge conflicted', 2);
    workflow = markWorkflowPartMerged(workflow, 'test', 0);
    const node = workflowNodeState(workflow, 'test');
    expect(node?.status).toBe('failed');
    expect(node?.failure).toContain('2 of 3 parts failed: part 2/3 "E2E", part 3/3 "Lint"');
    expect(node?.failure).toContain('e2e broke');
    expect(node?.failure).toContain('merge conflicted');
    const plan = planWorkflow(workflow, isolate);
    expect(plan.kind).toBe('retreat');
    if (plan.kind !== 'retreat') return;
    expect(plan.workflow.rounds).toBe(1);
    // 退回目标重置为等待并带上反馈；重新就绪时再交给编排者
    expect(workflowNodeState(plan.workflow, 'dev')).toMatchObject({ status: 'waiting' });
    expect(workflowNodeState(plan.workflow, 'dev')?.feedback).toContain('e2e broke');
    expect(planWorkflow(plan.workflow, isolate)).toEqual({
      kind: 'launch',
      ready: ['dev'],
      launches: [],
    });
  });

  it('runs parts one at a time in a plain directory', () => {
    let workflow = markWorkflowNodesAssigning(snapshotTaskWorkflow(LINEAR), ['dev']);
    workflow = must(
      assignWorkflowNode(workflow, 'dev', [
        { title: 'A', spec: 'a' },
        { title: 'B', spec: 'b' },
      ])
    );
    const inPlace = { isolate: false };
    expect(planWorkflow(workflow, inPlace)).toEqual({
      kind: 'launch',
      ready: [],
      launches: [{ nodeId: 'dev', part: 0, placement: 'integration' }],
    });
    const first = workflow.nodes[0]?.parts?.[0];
    if (first === undefined) throw new Error('missing part');
    first.status = 'running';
    expect(planWorkflow(workflow, inPlace)).toEqual({ kind: 'wait' });
  });

  it('rejects assignment of a node that is not awaiting it', () => {
    const workflow = snapshotTaskWorkflow(LINEAR);
    expect(assignWorkflowNode(workflow, 'dev', [{ title: 'A', spec: 'a' }])).toBeUndefined();
  });

  it('puts the assigned part into the brief context', () => {
    let workflow = markWorkflowNodesAssigning(snapshotTaskWorkflow(LINEAR), ['dev']);
    workflow = must(
      assignWorkflowNode(workflow, 'dev', [
        { title: 'A', spec: 'own a/**' },
        { title: 'B', spec: 'own b/**' },
      ])
    );
    expect(workflowBriefContext(workflow, 'dev', undefined, 1).part).toEqual({
      index: 1,
      count: 2,
      title: 'B',
      spec: 'own b/**',
    });
    const auto = autoAssignWorkflowNodes(snapshotTaskWorkflow(LINEAR), ['dev']);
    expect(workflowBriefContext(auto, 'dev', undefined, 0).part).toBeUndefined();
  });
});

describe('isTaskWorkflow snapshot upgrade', () => {
  it('reads a W2 snapshot without parts as single-worker nodes', () => {
    const legacy = {
      ...snapshotTaskWorkflow(LINEAR),
      worktreeId: 'wt_task',
      nodes: [
        {
          id: 'dev',
          status: 'passed',
          dispatchId: 'd1',
          placement: 'isolated',
          worktreeId: 'wt1',
          merged: false,
        },
        { id: 'test', status: 'waiting' },
      ],
      launches: [],
    };
    expect(isTaskWorkflow(legacy)).toBe(true);
    const workflow = legacy as unknown as TaskWorkflow;
    expect(workflow.nodes[0]).toEqual({
      id: 'dev',
      status: 'running',
      parts: [
        {
          title: '',
          spec: '',
          status: 'passed',
          dispatchId: 'd1',
          placement: 'isolated',
          worktreeId: 'wt1',
          merged: false,
        },
      ],
    });
    expect(markWorkflowPartMerged(workflow, 'dev', 0).nodes[0]?.status).toBe('passed');
  });

  it('turns a W2 launch intent into a waiting part', () => {
    const legacy = {
      ...snapshotTaskWorkflow(LINEAR),
      launches: [{ nodeId: 'dev', dispatchId: 'd9', placement: 'integration' }],
    };
    expect(isTaskWorkflow(legacy)).toBe(true);
    const workflow = legacy as unknown as TaskWorkflow;
    expect(workflow.launches).toEqual([
      { nodeId: 'dev', part: 0, dispatchId: 'd9', placement: 'integration' },
    ]);
    expect(workflow.nodes[0]).toMatchObject({ status: 'running', parts: [{ status: 'waiting' }] });
  });

  it('reads W1 snapshots (step index) into parts', () => {
    const { nodes: _nodes, launches: _launches, ...rest } = snapshotTaskWorkflow(LINEAR);
    const legacy = { ...rest, step: 1, history: [] };
    expect(isTaskWorkflow(legacy)).toBe(true);
    const workflow = legacy as unknown as TaskWorkflow;
    expect(workflow.nodes.map((node) => node.status)).toEqual(['passed', 'running']);
    expect(workflow.nodes[1]?.parts).toEqual([
      { title: '', spec: '', status: 'running', placement: 'integration' },
    ]);
  });
});
