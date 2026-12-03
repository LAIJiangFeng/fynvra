import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DispatchTaskInput } from '@fynvra/agent-runtime';
import type { Workspace } from '@fynvra/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createOrchestrationRegistry,
  type OrchestrationRegistry,
  type OrchestrationRegistryOptions,
  UNWIRED_LAUNCHER_ERROR,
} from './registry';
import { createFakeExec, createFakeLauncher, createFakeRoles, type FakeExec } from './testing';

const TASK: DispatchTaskInput = { title: 'Add toggle', spec: 'S', roleId: 'worker', dependsOn: [] };

let dir: string;
let fake: FakeExec;
// 仓库放在临时目录里：默认位置是仓库同级目录，resolver 会真的建出它
let WS1: Workspace;
let WS2: Workspace;

/** 本用例建出的所有 registry，afterEach 删目录前统一等它们写盘完成 */
let registries: OrchestrationRegistry[] = [];

function make(overrides: Partial<OrchestrationRegistryOptions> = {}) {
  const registry = createOrchestrationRegistry({
    userDataPath: join(dir, 'userData'),
    listWorkspaces: () => [WS1, WS2],
    roles: createFakeRoles(),
    notifyChanged: vi.fn(),
    exec: fake.exec,
    runChecks: async () => ({ exitCode: 0, output: '', durationMs: 1 }),
    log: () => {},
    ...overrides,
  });
  registries.push(registry);
  return registry;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fynvra-orchestration-registry-'));
  fake = createFakeExec();
  WS1 = { id: 'ws_1', name: 'one', repoPath: join(dir, 'repos', 'one'), vcs: 'git' };
  WS2 = { id: 'ws_2', name: 'two', repoPath: join(dir, 'repos', 'two'), vcs: 'git' };
  registries = [];
});

afterEach(async () => {
  // 先等所有服务写盘完成，再删目录；重试只用于 Windows 句柄延迟释放
  await Promise.all(registries.map((registry) => registry.flushAll()));
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('createOrchestrationRegistry', () => {
  it('历史模式只读限定大小的落盘快照；读不到不恢复服务、不修改文件', async () => {
    const first = make({ launcher: createFakeLauncher() });
    await first.hostFor('session_coord', 'ws_1')?.dispatchTask(TASK);
    await first.flushAll();
    const registry = make();
    expect(await registry.readSnapshot('ws_1', 16)).toBeUndefined();
    expect((await registry.readSnapshot('ws_1', 1024 * 1024))?.tasks[0]?.status).toBe(
      'in-progress'
    );
    expect((await registry.readSnapshot('ws_2', 1024))?.tasks).toEqual([]);
    expect(await registry.readSnapshot('../ws_1', 1024)).toBeUndefined();
    expect(registry.hasActiveWork('session_coord')).toBe(false);
  });
  it('does not reconcile while unwired, then checks persisted sessions when the launcher connects', async () => {
    const first = make({ launcher: createFakeLauncher() });
    await first.hostFor('session_coord', 'ws_1')?.dispatchTask(TASK);
    await first.flushAll();
    const restored = make();
    await restored.openAll();
    expect((await restored.readSnapshot('ws_1'))?.tasks[0]?.status).toBe('in-progress');
    const launcher = createFakeLauncher();
    launcher.sessionFailure = () => 'Worker session removed';
    restored.setLauncher(launcher);
    expect((await restored.readSnapshot('ws_1'))?.tasks[0]?.status).toBe('failed');
    await restored.flushAll();
  });

  it('usage reads remain read-only; a failure event reconciles already loaded services', async () => {
    const launcher = createFakeLauncher();
    let reason: string | undefined;
    let notify: () => void = () => {};
    launcher.sessionFailure = () => reason;
    launcher.onSessionFailure = (listener) => {
      notify = listener;
      return () => {};
    };
    const registry = make({ launcher });
    await registry.hostFor('session_coord', 'ws_1')?.dispatchTask(TASK);
    reason = 'Worker process exited';
    expect((await registry.readSnapshot('ws_1'))?.tasks[0]?.status).toBe('in-progress');
    notify();
    expect((await registry.readSnapshot('ws_1'))?.tasks[0]?.status).toBe('failed');
    await registry.flushAll();
  });

  it('按工作区 id 打开服务（同一个实例）；未知工作区为 undefined / null', () => {
    const registry = make();
    const service = registry.serviceFor('ws_1');
    expect(service?.workspace).toEqual(WS1);
    expect(registry.serviceFor('ws_1')).toBe(service);
    expect(registry.serviceFor('ws_missing')).toBeUndefined();
    expect(registry.hostFor('session_coord', 'ws_missing')).toBeNull();
  });

  it('launcher 接线前派发失败；setLauncher 后已打开的服务改用它；快照在 userData，worktree 默认在仓库同级', async () => {
    const registry = make();
    const host = registry.hostFor('session_coord', 'ws_1');
    expect(await host?.dispatchTask(TASK)).toMatchObject({
      ok: false,
      error: expect.stringContaining(UNWIRED_LAUNCHER_ERROR),
    });

    const launcher = createFakeLauncher();
    registry.setLauncher(launcher);
    expect(await host?.dispatchTask(TASK)).toMatchObject({ ok: true });
    expect(launcher.created()[0]?.cwd).toBe(
      join(dir, 'repos', 'one-worktrees', 'ws_1', 'add-toggle')
    );
    await registry.flushAll();
    expect(existsSync(join(dir, 'userData', 'orchestration', 'ws_1.json'))).toBe(true);
  });

  it('worktree 根目录每次建 worktree 时现算：改设置后同一会话新派的任务落到新目录，已有的不动', async () => {
    let worktreesRoot: string | undefined;
    const launcher = createFakeLauncher();
    const registry = make({ launcher, worktreesRoot: () => worktreesRoot });
    const host = registry.hostFor('session_coord', 'ws_1');

    expect(await host?.dispatchTask(TASK)).toMatchObject({ ok: true });
    worktreesRoot = join(dir, 'custom');
    expect(await host?.dispatchTask({ ...TASK, title: 'Second task' })).toMatchObject({ ok: true });

    const expected = [
      join(dir, 'repos', 'one-worktrees', 'ws_1', 'add-toggle'),
      join(dir, 'custom', 'one', 'ws_1', 'second-task'),
    ];
    expect(launcher.created().map((input) => input.cwd)).toEqual(expected);
    const snapshot = await registry.serviceFor('ws_1')?.snapshot();
    expect(snapshot?.worktrees.map((worktree) => worktree.path)).toEqual(expected);
  });

  it('仓库父目录不可写时 worktree 退回 userData/worktrees，并记 warning', async () => {
    const blocker = join(dir, 'blocker.txt');
    writeFileSync(blocker, '');
    WS2 = { ...WS2, repoPath: join(blocker, 'two') };
    const launcher = createFakeLauncher();
    const log = vi.fn();
    const registry = make({ launcher, log });

    expect(await registry.hostFor('session_coord', 'ws_2')?.dispatchTask(TASK)).toMatchObject({
      ok: true,
    });
    expect(launcher.created()[0]?.cwd).toBe(
      join(dir, 'userData', 'worktrees', 'ws_2', 'add-toggle')
    );
    expect(log).toHaveBeenCalledWith(expect.stringContaining(join(dir, 'userData', 'worktrees')));
  });

  it('普通目录工作区：派发原地进行，不建仓库同级的 worktree 目录，也不跑 git；worker 照样反查得到', async () => {
    WS2 = { id: 'ws_2', name: 'notes', repoPath: join(dir, 'notes'), vcs: 'none' };
    const launcher = createFakeLauncher();
    const registry = make({ launcher });

    const result = await registry.hostFor('session_coord', 'ws_2')?.dispatchTask(TASK);
    expect(result).toMatchObject({ ok: true, dispatch: { mode: 'in-place' } });
    expect(launcher.created()[0]?.cwd).toBe(join(dir, 'notes'));
    expect(existsSync(join(dir, 'notes-worktrees'))).toBe(false);
    expect(fake.calls).toEqual([]);
    expect(registry.workerHostFor('session_w1')).not.toBeNull();
  });

  it('工作区 vcs 变了：服务空闲后才落盘重开，已完成的任务仍在', async () => {
    WS2 = { id: 'ws_2', name: 'notes', repoPath: join(dir, 'notes'), vcs: 'none' };
    const launcher = createFakeLauncher();
    const registry = make({ launcher });
    const host = registry.hostFor('session_coord', 'ws_2');
    const dispatched = await host?.dispatchTask(TASK);
    if (!dispatched?.ok || !dispatched.dispatch) throw new Error('dispatch failed');
    await registry
      .workerHostFor(dispatched.dispatch.workerSessionId)
      ?.reportDone('succeeded', 'Done.');
    const old = registry.serviceFor('ws_2');

    WS2 = { ...WS2, vcs: 'git' };
    // in-review 不空闲：继续用旧服务
    expect(registry.serviceFor('ws_2')).toBe(old);
    await old?.flush();
    expect(registry.serviceFor('ws_2')).toBe(old);

    expect(await host?.mergeWorktree({ dispatchId: dispatched.dispatch.id })).toMatchObject({
      ok: true,
    });
    registry.serviceFor('ws_2');
    await vi.waitFor(() => expect(registry.serviceFor('ws_2')).not.toBe(old));
    const reopened = registry.serviceFor('ws_2');
    expect(reopened?.workspace.vcs).toBe('git');
    await reopened?.ready;
    expect((await reopened?.snapshot())?.tasks.map((task) => task.status)).toEqual(['completed']);
  });

  it('workerHostFor / serviceForDispatch 跨工作区查找', async () => {
    const launcher = createFakeLauncher();
    const registry = make({ launcher });
    const result = await registry.hostFor('session_coord', 'ws_2')?.dispatchTask(TASK);
    const dispatchId = result?.ok ? result.dispatch?.id : undefined;

    expect(registry.workerHostFor('session_w1')).not.toBeNull();
    expect(registry.workerHostFor('session_coord')).toBeNull();
    expect((await registry.serviceForDispatch(dispatchId ?? ''))?.workspace.id).toBe('ws_2');
    expect(await registry.serviceForDispatch('dispatch_missing')).toBeUndefined();
  });

  it('coordinatorOf：按工作区与 run id 查到派发它的主 agent 会话', async () => {
    const launcher = createFakeLauncher();
    const registry = make({ launcher });
    await registry.hostFor('session_coord', 'ws_2')?.dispatchTask(TASK);
    const runId = launcher.created()[0]?.runId ?? '';

    expect(registry.coordinatorOf('ws_2', runId)).toBe('session_coord');
    expect(registry.coordinatorOf('ws_1', runId)).toBeUndefined();
    expect(registry.coordinatorOf('ws_missing', runId)).toBeUndefined();
    expect(registry.coordinatorOf('ws_2', 'run_missing')).toBeUndefined();
  });

  it('coordinatorWork aggregates workspaces and restores acknowledged reviews without replaying message events', async () => {
    const first = make({ launcher: createFakeLauncher() });
    for (const workspaceId of ['ws_1', 'ws_2']) {
      const dispatched = await first.hostFor('session_coord', workspaceId)?.dispatchTask(TASK);
      if (!dispatched?.ok || !dispatched.dispatch) throw new Error('dispatch failed');
      await first
        .workerHostFor(dispatched.dispatch.workerSessionId)
        ?.reportDone('succeeded', 'Done.');
    }
    const pending = first.coordinatorWork('session_coord');
    expect(pending.messages).toHaveLength(2);
    expect(pending.reviews).toHaveLength(2);
    first.ackMessages(pending.messages.map(({ id }) => id));
    await first.flushAll();

    const restored = make();
    const onMessage = vi.fn();
    restored.onMessage(onMessage);
    expect(restored.coordinatorWork('session_coord')).toEqual({ messages: [], reviews: [] });
    await restored.openAll();
    expect(restored.coordinatorWork('session_coord')).toEqual({
      messages: [],
      reviews: pending.reviews,
    });
    expect(restored.coordinatorWork('unrelated')).toEqual({ messages: [], reviews: [] });
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('hasActiveWork 跨工作区查找；activeWorkChanged 只在主 agent 的标志翻转时调用', async () => {
    const notifyChanged = vi.fn();
    const activeWorkChanged = vi.fn();
    const registry = make({ launcher: createFakeLauncher(), notifyChanged, activeWorkChanged });
    expect(registry.hasActiveWork('session_coord')).toBe(false);
    const result = await registry.hostFor('session_coord', 'ws_2')?.dispatchTask(TASK);
    if (!result?.ok || result.dispatch === undefined) throw new Error('dispatch failed');
    await registry.flushAll();
    expect(registry.hasActiveWork('session_coord')).toBe(true);
    expect(registry.hasActiveWork('session_other')).toBe(false);
    // 派发产生多次编排变更，标志只翻转一次
    expect(notifyChanged.mock.calls.length).toBeGreaterThan(1);
    expect(activeWorkChanged.mock.calls).toEqual([['ws_2']]);

    // 最后一个任务失败：标志清除，再通知一次
    const changes = notifyChanged.mock.calls.length;
    const worker = registry.workerHostFor(result.dispatch.workerSessionId);
    await worker?.reportDone('failed', 'Cannot compile.');
    await registry.flushAll();
    expect(notifyChanged.mock.calls.length).toBeGreaterThan(changes);
    expect((await registry.readSnapshot('ws_2'))?.tasks[0]?.status).toBe('failed');
    expect(registry.hasActiveWork('session_coord')).toBe(false);
    expect(activeWorkChanged.mock.calls).toEqual([['ws_2'], ['ws_2']]);
  });

  it('retryRequired 跨工作区查找失败任务的 worker 会话', async () => {
    const registry = make({ launcher: createFakeLauncher() });
    const result = await registry.hostFor('session_coord', 'ws_2')?.dispatchTask(TASK);
    if (!result?.ok || result.dispatch === undefined) throw new Error('dispatch failed');
    const session = result.dispatch.workerSessionId;
    expect(registry.retryRequired(session)).toBeUndefined();
    await registry.workerHostFor(session)?.reportDone('failed', 'Cannot compile.');
    expect(registry.retryRequired(session)).toEqual({
      taskId: result.dispatch.taskId,
      title: TASK.title,
    });
    expect(registry.retryRequired('session_coord')).toBeUndefined();
    await registry.flushAll();
  });

  it('openAll 之后 workerHostFor 能找到磁盘快照里的 worker 会话', async () => {
    const first = make({ launcher: createFakeLauncher() });
    await first.hostFor('session_coord', 'ws_1')?.dispatchTask(TASK);
    await first.flushAll();

    const registry = make();
    expect(registry.workerHostFor('session_w1')).toBeNull();
    await registry.openAll();
    expect(registry.workerHostFor('session_w1')).not.toBeNull();
  });
});
