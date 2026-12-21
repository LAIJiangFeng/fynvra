/// <reference types="vite/client" />
import type { WorkspaceSummary } from '@shared/types/workspace';
import { emptyWorkspaceUi } from '@shared/types/workspaceUi';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspacesApi } from '../../preload/domains/workspaces';
import type { WorkspaceUiApi } from '../../preload/domains/workspaceUi';

const mocks = vi.hoisted(() => ({ confirm: vi.fn(async () => true) }));
vi.mock('../lib/appDialog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/appDialog')>()),
  confirmDialog: mocks.confirm,
}));

const workspace = (id: string): WorkspaceSummary => ({
  id,
  name: id,
  displayPath: `/${id}`,
  vcs: 'git',
});

async function setup(extraSessionsApi?: Record<string, unknown>) {
  let workspaces = ['a', 'b', 'c'].map(workspace);
  const api = {
    list: vi.fn(async () => ({ ok: true as const, workspaces })),
    add: vi.fn(async () => {
      const added = workspace('new');
      workspaces = [...workspaces, added];
      return { ok: true as const, workspace: added, created: true };
    }),
    remove: vi.fn(async (id: string) => {
      workspaces = workspaces.filter((item) => item.id !== id);
      return { ok: true as const };
    }),
    onChanged: vi.fn(() => () => {}),
  } satisfies Pick<WorkspacesApi, 'list' | 'add' | 'remove' | 'onChanged'>;
  const workspaceUi = {
    selection: vi.fn(async (workspaceId?: string) => ({
      ok: true as const,
      workspaceId: workspaceId ?? null,
    })),
    load: vi.fn(async () => ({
      ok: true as const,
      token: 'lease',
      snapshot: emptyWorkspaceUi(),
      warning: false,
    })),
    save: vi.fn(async () => ({ ok: true as const })),
  } satisfies Pick<WorkspaceUiApi, 'selection' | 'load' | 'save'>;
  const confirm = mocks.confirm;
  confirm.mockReset().mockResolvedValue(true);
  const fynvra = {
    workspaceUi,
    workspaces: api,
    notifications: { onFocusSession: vi.fn(), setViewing: vi.fn() },
    ...(extraSessionsApi
      ? {
          sessions: {
            list: vi.fn(async () => ({ ok: true as const, sessions: [] })),
            history: vi.fn(async () => ({ ok: true as const, messages: [] })),
            onEvent: vi.fn(() => () => {}),
            onSessionsChanged: vi.fn(() => () => {}),
            onApprovalRequest: vi.fn(() => () => {}),
            ...extraSessionsApi,
          },
        }
      : {}),
  };
  vi.stubGlobal('window', {
    addEventListener: vi.fn(),
    fynvra,
  });
  // getSessionsApi 从 globalThis.fynvra 读桥接：只有传了 extraSessionsApi 时才替换内存 mock
  if (extraSessionsApi) vi.stubGlobal('fynvra', fynvra);
  const { useWorkspacesStore: store } = await import('./workspaces');
  await store.getState().refresh();
  return { store, api, workspaceUi, confirm };
}

beforeEach(() => vi.resetModules());
afterEach(async () => {
  const { forgetWorkspaceTabs, useWorkspaceTabsStore } = await import('./workspaceTabs');
  for (const id of Object.keys(useWorkspaceTabsStore.getState().views)) forgetWorkspaceTabs(id);
  vi.unstubAllGlobals();
});

describe('工作区独立展开', () => {
  it('展开非当前项目不改变选中，切换与折叠只影响指定项目', async () => {
    const { store, workspaceUi } = await setup();
    store.getState().select('a');
    expect(workspaceUi.selection).toHaveBeenLastCalledWith('a');
    store.getState().toggleSessions('b');
    store.getState().toggleSessions('c');
    expect(store.getState().selectedId).toBe('a');
    expect(store.getState().expandedWorkspaces).toEqual({ a: true, b: true, c: true });

    store.getState().select('b');
    store.getState().toggleSessions('a');
    expect(store.getState().expandedWorkspaces).toEqual({ a: false, b: true, c: true });
    store.getState().select('c');
    expect(store.getState().expandedWorkspaces).toEqual({ a: false, b: true, c: true });
    // 点击项目行会选择并打开它；再次选择不会折叠
    store.getState().select('a');
    store.getState().select('a');
    expect(store.getState().expandedWorkspaces).toEqual({ a: true, b: true, c: true });
  });

  it('会话入口同步侧栏、聊天与文件视图，延后挂载同步也不清掉新选择', async () => {
    const { store } = await setup();
    const { useSessionsStore: sessions, connectSessionsWorkspace } = await import('./sessions');
    const { filesStoreFor } = await import('./files');
    store.getState().select('a');
    const inB = await sessions.getState().createSession('worker', undefined, 'b');
    expect(inB.ok).toBe(true);
    if (!inB.ok) return;
    // 先选中跨项目会话，App 的 effect 随后才挂载：同步必须读取最新 b
    const disconnect = connectSessionsWorkspace();
    try {
      expect(store.getState().selectedId).toBe('b');
      expect(sessions.getState()).toMatchObject({
        workspaceId: 'b',
        activeSessionId: inB.session.id,
      });
      store.getState().select('a');
      expect(sessions.getState()).toMatchObject({ workspaceId: 'a', activeSessionId: null });
      filesStoreFor('b', undefined).setState({ selectedId: 'file-in-b' });
      filesStoreFor('a', undefined).setState({ selectedId: 'file-in-a' });
      const selecting = sessions.getState().selectSession(inB.session.id);
      // 在 history 回包前就已切好所有视图
      expect(store.getState().selectedId).toBe('b');
      expect(sessions.getState()).toMatchObject({
        workspaceId: 'b',
        activeSessionId: inB.session.id,
      });
      expect(filesStoreFor('b', undefined).getState().selectedId).toBeNull();
      expect(filesStoreFor('a', undefined).getState().selectedId).toBe('file-in-a');
      await selecting;
      store.getState().toggleSessions('a');
      expect(sessions.getState().activeSessionId).toBe(inB.session.id);
      expect(store.getState().expandedWorkspaces).toEqual({ a: false, b: true });
    } finally {
      disconnect();
    }
  });

  it('快捷键展开当前项目时保留其他项目的展开偏好', async () => {
    const { store } = await setup();
    store.getState().select('a');
    store.getState().toggleSessions('a');
    store.getState().toggleSessions('b');
    store.getState().expandSessions();
    expect(store.getState().selectedId).toBe('a');
    expect(store.getState().expandedWorkspaces).toEqual({ a: true, b: true });
  });

  it('取消移除确认时保留项目和保存的标签', async () => {
    const { store, api, confirm } = await setup();
    store.getState().select('a');
    confirm.mockResolvedValue(false);
    await store.getState().remove('a');
    expect(confirm).toHaveBeenCalledOnce();
    expect(api.remove).not.toHaveBeenCalled();
    expect(store.getState().selectedId).toBe('a');
    expect(store.getState().workspaces.map((item) => item.id)).toEqual(['a', 'b', 'c']);
  });

  it('新挂入的项目展开，刷新保留偏好，移除清理展开记录', async () => {
    const { store } = await setup();
    store.getState().select('a');
    store.getState().toggleSessions('b');
    await store.getState().add();
    expect(store.getState().selectedId).toBe('new');
    expect(store.getState().expandedWorkspaces).toEqual({ a: true, b: true, new: true });
    store.getState().toggleSessions('a');
    await store.getState().refresh();
    expect(store.getState().expandedWorkspaces).toEqual({ a: false, b: true, new: true });
    await store.getState().remove('a');
    expect(store.getState().expandedWorkspaces).toEqual({ b: true, new: true });
    await store.getState().remove('new');
    expect(store.getState().expandedWorkspaces).toEqual({ b: true });
    expect(store.getState().selectedId).toBeNull();
  });

  it('add({ select: false }) 挂入项目后只刷新列表并返回工作区，不在侧栏选中或展开', async () => {
    const { store } = await setup();
    store.getState().select('a');
    const added = await store.getState().add({ select: false });
    expect(added?.id).toBe('new');
    expect(store.getState().workspaces.some((item) => item.id === 'new')).toBe(true);
    expect(store.getState().selectedId).toBe('a');
    expect(store.getState().expandedWorkspaces).toEqual({ a: true });
  });

  it('选中 Bot 会话时切工作区上下文，但不展开该工作区的会话列表（refresh 也不意外展开）', async () => {
    const botSession = {
      id: 'bot-s1',
      workspaceId: 'b',
      roleId: 'worker',
      title: 'Bot chat',
      cwd: '/b',
      status: 'idle' as const,
      createdAt: 1,
      updatedAt: 1,
      approvalMode: 'auto-edits' as const,
      bot: { id: 'b1' },
    };
    const { store } = await setup({
      list: vi.fn(async (workspaceId: string) => ({
        ok: true as const,
        sessions: workspaceId === 'b' ? [botSession] : [],
      })),
    });
    const { useSessionsStore: sessions } = await import('./sessions');
    store.getState().select('a');
    expect(store.getState().expandedWorkspaces).toEqual({ a: true });

    await sessions.getState().loadSessions('b');
    await sessions.getState().selectSession(botSession.id, 'b');

    expect(store.getState().selectedId).toBe('b');
    expect(store.getState().expandedWorkspaces).toEqual({ a: true });
    expect(store.getState().expandedWorkspaces.b).toBeUndefined();

    // 刷新工作区列表后仍不展开 b
    await store.getState().refresh();
    expect(store.getState().expandedWorkspaces).toEqual({ a: true });
  });
});
