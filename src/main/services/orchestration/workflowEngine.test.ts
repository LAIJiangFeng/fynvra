import { mkdtempSync, rmSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DispatchTaskInput } from '@fynvra/agent-runtime';
import { WORKFLOW_ASSIGN_SUBJECT, type Workflow } from '@fynvra/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseAssignInput } from './host';
import {
  createOrchestrationService,
  type OrchestrationService,
  type OrchestrationServiceOptions,
} from './service';
import {
  createFakeExec,
  createFakeLauncher,
  createFakeRoles,
  type FakeExec,
  type FakeLauncher,
} from './testing';

const WORKSPACE = {
  id: 'ws_1',
  name: 'demo',
  repoPath: '/repo',
  vcs: 'git' as const,
  defaultBranch: 'main',
};
/** dev → test；test 失败退回 dev */
const WORKFLOW: Workflow = {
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
const TASK: DispatchTaskInput = {
  title: 'Add toggle',
  spec: 'S',
  roleId: '',
  workflowId: 'std',
  dependsOn: [],
};

let dir: string;
let statePath: string;
let fake: FakeExec;
let launcher: FakeLauncher;
let services: OrchestrationService[] = [];

function make(overrides: Partial<OrchestrationServiceOptions> = {}) {
  const service = createOrchestrationService({
    workspace: WORKSPACE,
    statePath,
    resolveWorktreesRoot: async () => join(dir, 'worktrees'),
    launcher,
    roles: createFakeRoles(),
    exec: fake.exec,
    runChecks: async () => ({ exitCode: 0, output: '', durationMs: 1 }),
    fs,
    notifyChanged: () => {},
    log: () => {},
    workflows: { list: async () => [WORKFLOW] },
    ...overrides,
  });
  services.push(service);
  return service;
}

const view = (service: OrchestrationService) => service.snapshot({ reconcile: false });

async function notices(service: OrchestrationService) {
  return (await view(service)).messages.filter(
    (message) => message.subject === WORKFLOW_ASSIGN_SUBJECT
  );
}

async function startWorkflow(service: OrchestrationService) {
  const result = await service.hostFor('session_coord').dispatchTask(TASK);
  if (!result.ok) throw new Error(result.error);
  expect(result.dispatch).toBeUndefined();
  return result.task;
}

async function report(
  service: OrchestrationService,
  dispatchId: string,
  outcome: 'succeeded' | 'failed',
  summary = 'done'
) {
  const dispatch = (await view(service)).dispatches.find((entry) => entry.id === dispatchId);
  const worker = dispatch && service.workerHostFor(dispatch.workerSessionId);
  if (!worker) throw new Error(`no worker for ${dispatchId}`);
  expect(await worker.reportDone(outcome, summary, [])).toEqual({ ok: true });
}

const worktreeAdds = () => fake.commands().filter((line) => line.includes(' worktree add '));
const merges = () => fake.commands().filter((line) => line.includes(' merge --no-ff'));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fynvra-workflow-engine-'));
  statePath = join(dir, 'orchestration', 'ws_1.json');
  fake = createFakeExec();
  // 节点分支默认还没合进集成分支：走真正的 merge
  fake.respond((call) =>
    call.args[0] === 'merge-base' && call.args[1] === '--is-ancestor' ? { code: 1 } : undefined
  );
  launcher = createFakeLauncher();
  services = [];
});

afterEach(async () => {
  await Promise.all(services.map((service) => service.flush()));
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('workflow node assignment', () => {
  it('linear workflow with one part per node runs in the task worktree without extra merges', async () => {
    const service = make();
    const host = service.hostFor('session_coord');
    const task = await startWorkflow(service);
    expect(await notices(service)).toEqual([
      expect.objectContaining({
        type: 'escalation',
        to: 'session_coord',
        body: expect.stringContaining('node "Dev" (role worker)'),
      }),
    ]);
    const assigned = await host.assignWorkflowNode({
      taskId: task.id,
      nodeId: 'dev',
      parts: [{ title: 'All', spec: 'Do it all.' }],
    });
    expect(assigned).toMatchObject({ ok: true });
    // 分配通知随之确认
    expect((await notices(service))[0]?.ackedAt).toBeDefined();
    const integration = (await view(service)).tasks[0]?.workflow?.worktreeId;
    const [dev] = (await view(service)).dispatches;
    expect(dev).toMatchObject({ nodeId: 'dev', worktreeId: integration });
    expect(dev?.part).toBeUndefined();
    expect(launcher.created()[0]?.brief).toContain('Your part (1/1): All');

    await report(service, dev?.id ?? '', 'succeeded');
    await vi.waitFor(async () => expect(await notices(service)).toHaveLength(2));
    expect((await notices(service))[1]?.body).toContain('**Dev** (succeeded): done');
    await host.assignWorkflowNode({
      dispatchId: dev?.id ?? '',
      nodeId: 'test',
      parts: [{ title: 'All', spec: 'Test it all.' }],
    });
    const test = (await view(service)).dispatches[1];
    expect(test).toMatchObject({ nodeId: 'test', worktreeId: integration });
    await report(service, test?.id ?? '', 'succeeded');
    await vi.waitFor(async () => expect((await view(service)).tasks[0]?.status).toBe('in-review'));
    expect(worktreeAdds()).toHaveLength(1);
    expect(merges()).toEqual([]);
  });

  it('runs three parts in parallel and starts downstream only after all merged back', async () => {
    const service = make();
    const host = service.hostFor('session_coord');
    const task = await startWorkflow(service);
    await host.assignWorkflowNode({
      taskId: task.id,
      nodeId: 'dev',
      parts: [
        { title: 'API', spec: 'own src/api/**' },
        { title: 'UI', spec: 'own src/ui/**' },
        { title: 'Docs', spec: 'own docs/**' },
      ],
    });
    const snapshot = await view(service);
    const integration = snapshot.tasks[0]?.workflow?.worktreeId;
    const parts = snapshot.dispatches;
    expect(parts.map((entry) => entry.part)).toEqual([0, 1, 2]);
    expect(parts.every((entry) => entry.settledAt === undefined)).toBe(true);
    expect(new Set(parts.map((entry) => entry.worktreeId)).size).toBe(3);
    expect(parts.some((entry) => entry.worktreeId === integration)).toBe(false);
    expect(parts.map((entry) => entry.branch)).toEqual([
      expect.stringMatching(/-dev-1$/),
      expect.stringMatching(/-dev-2$/),
      expect.stringMatching(/-dev-3$/),
    ]);
    expect(launcher.created()[1]?.brief).toContain('Your part (2/3): UI');

    await report(service, parts[0]?.id ?? '', 'succeeded');
    await report(service, parts[1]?.id ?? '', 'succeeded');
    await vi.waitFor(() => expect(merges()).toHaveLength(2));
    expect(await notices(service)).toHaveLength(1);
    await report(service, parts[2]?.id ?? '', 'succeeded');
    await vi.waitFor(async () => expect(await notices(service)).toHaveLength(2));
    expect(merges()).toHaveLength(3);
    // 合回后各份的 worktree 已清理
    expect((await view(service)).worktrees.map((entry) => entry.id)).toEqual([integration]);
  });

  it('a failed part fails the node; onFail sends it back and the rerun is announced again', async () => {
    const service = make();
    const host = service.hostFor('session_coord');
    const task = await startWorkflow(service);
    await host.assignWorkflowNode({
      taskId: task.id,
      nodeId: 'dev',
      parts: [{ title: 'All', spec: 'Do it.' }],
    });
    await report(service, (await view(service)).dispatches[0]?.id ?? '', 'succeeded');
    await vi.waitFor(async () => expect(await notices(service)).toHaveLength(2));
    await host.assignWorkflowNode({
      taskId: task.id,
      nodeId: 'test',
      parts: [
        { title: 'Unit', spec: 'unit' },
        { title: 'E2E', spec: 'e2e' },
      ],
    });
    const [, unit, e2e] = (await view(service)).dispatches;
    await report(service, e2e?.id ?? '', 'failed', 'login flow broken');
    await report(service, unit?.id ?? '', 'succeeded');
    await vi.waitFor(async () => expect(await notices(service)).toHaveLength(3));
    const rerun = (await notices(service))[2];
    expect(rerun?.body).toContain('node "Dev"');
    expect(rerun?.body).toContain('1 of 2 parts failed: part 2/2 "E2E"');
    expect(rerun?.body).toContain('login flow broken');
    const workflow = (await view(service)).tasks[0]?.workflow;
    expect(workflow?.rounds).toBe(1);
    expect(workflow?.nodes.map((node) => node.status)).toEqual(['assigning', 'waiting']);
    // 通过的那一份已合回
    expect(merges()).toHaveLength(1);
  });

  it('persists awaiting assignment and announces it again after a restart', async () => {
    const first = make();
    await startWorkflow(first);
    const [notice] = await notices(first);
    first.ackMessages([notice?.id ?? '']);
    await first.flush();

    const restored = make();
    await restored.snapshot();
    await vi.waitFor(async () =>
      expect((await notices(restored)).filter((message) => !message.ackedAt)).toHaveLength(1)
    );
    expect((await view(restored)).tasks[0]?.workflow?.nodes[0]?.status).toBe('assigning');
    // 未确认的通知还在时不重复投
    restored.reconcileWorkers();
    await restored.flush();
    expect(await notices(restored)).toHaveLength(2);
  });

  it('runs the node as a single worker when the coordinator session is gone', async () => {
    const service = make();
    await startWorkflow(service);
    launcher.sessionFailure = (sessionId) =>
      sessionId === 'session_coord' ? 'session is missing' : undefined;
    service.reconcileWorkers();
    await vi.waitFor(async () => expect((await view(service)).dispatches).toHaveLength(1));
    const snapshot = await view(service);
    expect(snapshot.dispatches[0]?.worktreeId).toBe(snapshot.tasks[0]?.workflow?.worktreeId);
    expect(launcher.created()[0]?.brief).not.toContain('Your part');
  });

  it('cleanup_worktree abandons an undispatched workflow task by task_id only', async () => {
    const service = make();
    const host = service.hostFor('session_coord');
    const task = await startWorkflow(service);
    expect(await host.cleanupWorktree({ taskId: task.id })).toMatchObject({ ok: false });
    expect(await host.cleanupWorktree({ taskId: task.id, abandon: true })).toEqual({
      ok: true,
      removedWorktree: true,
      deletedBranch: true,
    });
    const snapshot = await view(service);
    expect(snapshot.tasks[0]?.status).toBe('abandoned');
    expect(snapshot.worktrees).toEqual([]);
    expect((await notices(service)).every((message) => message.ackedAt !== undefined)).toBe(true);

    const other = await startWorkflow(service);
    await host.assignWorkflowNode({
      taskId: other.id,
      nodeId: 'dev',
      parts: [{ title: 'All', spec: 'Do it.' }],
    });
    expect(await host.cleanupWorktree({ taskId: other.id, abandon: true })).toMatchObject({
      ok: false,
      error: expect.stringContaining('dispatch_id'),
    });
  });

  it('only the coordinator of the run can assign, and only a node awaiting assignment', async () => {
    const service = make();
    const task = await startWorkflow(service);
    const parts = [{ title: 'All', spec: 'Do it.' }];
    expect(
      await service
        .hostFor('session_other')
        .assignWorkflowNode({ taskId: task.id, nodeId: 'dev', parts })
    ).toMatchObject({ ok: false });
    expect(
      await service
        .hostFor('session_coord')
        .assignWorkflowNode({ taskId: task.id, nodeId: 'test', parts })
    ).toMatchObject({ ok: false, error: expect.stringContaining('not awaiting assignment') });
  });
});

describe('parseAssignInput', () => {
  const parts = [{ title: 'A', spec: 'a' }];
  it('narrows a valid assignment', () => {
    expect(parseAssignInput({ taskId: ' t1 ', nodeId: ' dev ', parts })).toEqual({
      ok: true,
      taskId: 't1',
      nodeId: 'dev',
      parts,
    });
  });

  it.each([
    ['not an object', 'x'],
    ['both ids', { taskId: 't', dispatchId: 'd', nodeId: 'dev', parts }],
    ['no id', { nodeId: 'dev', parts }],
    ['empty id', { taskId: ' ', nodeId: 'dev', parts }],
    ['no node', { taskId: 't', parts }],
    ['no parts', { taskId: 't', nodeId: 'dev', parts: [] }],
    ['empty title', { taskId: 't', nodeId: 'dev', parts: [{ title: '', spec: 'a' }] }],
    ['long title', { taskId: 't', nodeId: 'dev', parts: [{ title: 'x'.repeat(121), spec: 'a' }] }],
    ['empty spec', { taskId: 't', nodeId: 'dev', parts: [{ title: 'A', spec: ' ' }] }],
    ['extra part key', { taskId: 't', nodeId: 'dev', parts: [{ ...parts[0], role: 'x' }] }],
    ['extra key', { taskId: 't', nodeId: 'dev', parts, extra: true }],
  ])('refuses %s', (_name, input) => {
    expect(parseAssignInput(input)).toMatchObject({ ok: false });
  });
});
