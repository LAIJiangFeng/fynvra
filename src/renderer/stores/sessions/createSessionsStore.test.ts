import type { ApprovalMode, FynvraSessionEventBody } from '@fynvra/core';
import { formatChatMessage } from '@shared/botChatMessage';
import type {
  ApprovalRequest,
  ChatFile,
  ChatFileCopy,
  ChatImage,
  ChatMessage,
  ModelOptions,
  ModelProviderOption,
  SessionEventEnvelope,
  SessionModelRef,
  SessionSummary,
} from '@shared/types/chat';
import { MAX_CHAT_IMAGES } from '@shared/types/chat';
import type { IpcResult } from '@shared/types/ipc';
import { describe, expect, it, vi } from 'vitest';
import type { SessionsApi } from '../../lib/api/sessions';
import { connectSessionsStore, createSessionsStore } from './createSessionsStore';
import {
  findSession,
  selectArchivedSessionsOf,
  selectDraftFilesOf,
  selectDraftImagesOf,
  selectMessagesOf,
  selectQueueHeldOf,
  selectQueueOf,
  selectRecoveryBlockedOf,
  selectSessionsOf,
  selectStatusOf,
} from './selectors';

const WS = 'ws-1';

const PROVIDERS: ModelProviderOption[] = [
  {
    providerId: 'anthropic',
    name: 'Anthropic',
    api: 'anthropic-messages',
    models: [
      {
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
        defaultThinking: 'medium',
      },
    ],
  },
];
const OPUS: SessionModelRef = { providerId: 'anthropic', modelId: 'claude-opus-5-5' };
const GPT: SessionModelRef = { providerId: 'openai', modelId: 'gpt-5.5', thinking: 'xhigh' };

function summary(id: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    workspaceId: WS,
    roleId: 'worker',
    title: id,
    cwd: '/repo',
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    approvalMode: 'auto-edits',
    ...patch,
  };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** 注入的假 SessionsApi：方法都是 vi.fn，推送由 emit* 手动触发 */
function fakeApi(initial: SessionSummary[] = [summary('s1')]) {
  let sessions = initial;
  const listeners = {
    event: new Set<(envelope: SessionEventEnvelope) => void>(),
    changed: new Set<(workspaceId: string) => void>(),
    approval: new Set<(request: ApprovalRequest) => void>(),
  };
  const on =
    <T>(set: Set<(value: T) => void>) =>
    (callback: (value: T) => void) => {
      set.add(callback);
      return () => {
        set.delete(callback);
      };
    };
  const api = {
    list: vi.fn(async (workspaceId: string, _options?: { includeArchived?: boolean }) => ({
      ok: true as const,
      sessions: sessions.filter((session) => session.workspaceId === workspaceId),
    })),
    create: vi.fn(async (input: { workspaceId: string; roleId: string }) => {
      const session = summary(`s${sessions.length + 1}`, { ...input, createdAt: 9, updatedAt: 9 });
      sessions = [...sessions, session];
      return { ok: true as const, session };
    }),
    remove: vi.fn(async (sessionId: string): Promise<IpcResult> => {
      sessions = sessions.filter((session) => session.id !== sessionId);
      return { ok: true };
    }),
    worktreeBlocked: vi.fn(
      async (_ids: string[]): Promise<IpcResult<{ sessionIds: string[] }>> => ({
        ok: true,
        sessionIds: [],
      })
    ),
    prompt: vi.fn(
      async (_input: {
        sessionId: string;
        text: string;
        images?: ChatImage[];
      }): Promise<IpcResult> => ({
        ok: true,
      })
    ),
    steer: vi.fn(
      async (_input: {
        sessionId: string;
        text: string;
        images?: ChatImage[];
      }): Promise<IpcResult> => ({ ok: true })
    ),
    abort: vi.fn(async (_sessionId: string): Promise<IpcResult> => ({ ok: true })),
    retryCompaction: vi.fn(async (_sessionId: string): Promise<IpcResult> => ({ ok: true })),
    compact: vi.fn(async (_sessionId: string): Promise<IpcResult> => ({ ok: true })),
    takeBackQueued: vi.fn(
      async (_sessionId: string): Promise<IpcResult<{ texts: string[] }>> => ({
        ok: true,
        texts: [],
      })
    ),
    history: vi.fn(
      async (_sessionId: string): ReturnType<SessionsApi['history']> => ({
        ok: true,
        messages: [],
      })
    ),
    respondApproval: vi.fn(async (): Promise<IpcResult> => ({ ok: true })),
    setModel: vi.fn(
      async (input: {
        sessionId: string;
        model: SessionModelRef;
      }): Promise<IpcResult<{ session: SessionSummary }>> => {
        const current = sessions.find((session) => session.id === input.sessionId);
        if (!current) return { ok: false, error: '会话不存在' };
        const session = { ...current, model: input.model, updatedAt: 20 };
        sessions = sessions.map((item) => (item.id === session.id ? session : item));
        return { ok: true, session };
      }
    ),
    modelOptions: vi.fn(
      async (_input?: { workspaceId?: string }): Promise<IpcResult<ModelOptions>> => ({
        ok: true,
        providers: PROVIDERS,
      })
    ),
    setApprovalMode: vi.fn(
      async (input: {
        sessionId: string;
        mode: ApprovalMode;
      }): Promise<IpcResult<{ session: SessionSummary }>> => {
        const current = sessions.find((session) => session.id === input.sessionId);
        if (!current) return { ok: false, error: '会话不存在' };
        const session = { ...current, approvalMode: input.mode, updatedAt: 20 };
        sessions = sessions.map((item) => (item.id === session.id ? session : item));
        return { ok: true, session };
      }
    ),
    setPlanMode: vi.fn(
      async (input: {
        sessionId: string;
        enabled: boolean;
      }): Promise<IpcResult<{ session: SessionSummary }>> => {
        const current = sessions.find((session) => session.id === input.sessionId);
        if (!current) return { ok: false, error: '会话不存在' };
        const { planMode: _planMode, ...rest } = current;
        const session = { ...rest, ...(input.enabled ? { planMode: true } : {}), updatedAt: 20 };
        sessions = sessions.map((item) => (item.id === session.id ? session : item));
        return { ok: true, session };
      }
    ),
    archive: vi.fn(async (sessionId: string): Promise<IpcResult<{ session: SessionSummary }>> => {
      const current = sessions.find((session) => session.id === sessionId);
      if (!current) return { ok: false, error: '会话不存在' };
      const session = { ...current, archivedAt: 50 };
      sessions = sessions.map((item) => (item.id === session.id ? session : item));
      return { ok: true, session };
    }),
    unarchive: vi.fn(async (sessionId: string): Promise<IpcResult<{ session: SessionSummary }>> => {
      const current = sessions.find((session) => session.id === sessionId);
      if (!current) return { ok: false, error: '会话不存在' };
      const { archivedAt: _archivedAt, ...rest } = current;
      const session = { ...rest, updatedAt: 60 };
      sessions = sessions.map((item) => (item.id === session.id ? session : item));
      return { ok: true, session };
    }),
    sweep: vi.fn(
      async (): Promise<IpcResult<{ archived: number; removed: number }>> => ({
        ok: true,
        archived: 0,
        removed: 0,
      })
    ),
    suggestReply: vi.fn(async () => ({ ok: true as const, suggestion: null })),
    saveAttachment: vi.fn(
      async (input: {
        sessionId: string;
        name: string;
        content: Uint8Array;
      }): Promise<IpcResult<{ copy: ChatFileCopy }>> => ({
        ok: true,
        copy: {
          path: `/data/session-attachments/${input.sessionId}/0000-${input.name}`,
          bytes: input.content.length,
          lines: 1,
        },
      })
    ),
    onEvent: on(listeners.event),
    onSessionsChanged: on(listeners.changed),
    onApprovalRequest: on(listeners.approval),
  } satisfies SessionsApi;
  return {
    api,
    setSessions(next: SessionSummary[]) {
      sessions = next;
    },
    emitEvent(seq: number, event: FynvraSessionEventBody, sessionId = 's1') {
      const envelope = { sessionId, event: { ...event, seq } } as SessionEventEnvelope;
      for (const listener of listeners.event) listener(envelope);
    },
    emitChanged(workspaceId = WS) {
      for (const listener of listeners.changed) listener(workspaceId);
    },
    emitApproval(request: ApprovalRequest) {
      for (const listener of listeners.approval) listener(request);
    },
    listenerCount: () => listeners.event.size + listeners.changed.size + listeners.approval.size,
  };
}

/** 同步调度：事件到达即归并 */
const immediate = (flush: () => void) => flush();

/** 等挂起的 promise 链走完 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function setup(initial?: SessionSummary[]) {
  const fake = fakeApi(initial);
  const store = createSessionsStore(fake.api, { schedule: immediate, now: () => 100 });
  const disconnect = connectSessionsStore(store, fake.api);
  store.getState().setWorkspace(WS);
  await settle();
  return { ...fake, store, disconnect };
}

describe('createSessionsStore · 列表与选择', () => {
  it('setWorkspace 拉取该工作区的会话，按最近更新排序', async () => {
    const { store, api } = await setup([
      summary('old', { updatedAt: 1 }),
      summary('new', { updatedAt: 5 }),
      summary('other', { workspaceId: 'ws-2' }),
    ]);

    expect(api.list).toHaveBeenCalledWith(WS, { includeArchived: true });
    expect(store.getState().sessionsByWorkspace[WS]?.map((session) => session.id)).toEqual([
      'new',
      'old',
    ]);
  });

  it('createSession 用当前工作区与角色创建，加入列表并选中', async () => {
    const { store, api } = await setup([]);
    const result = await store.getState().createSession('orchestrator');
    await settle();

    expect(api.create).toHaveBeenCalledWith({ workspaceId: WS, roleId: 'orchestrator' });
    expect(result.ok).toBe(true);
    expect(store.getState().activeSessionId).toBe('s1');
    expect(store.getState().sessionsByWorkspace[WS]?.map((session) => session.id)).toEqual(['s1']);
    expect(api.history).toHaveBeenCalledWith('s1');
  });

  it('createSession 没选工作区时不调用 API', async () => {
    const fake = fakeApi();
    const store = createSessionsStore(fake.api, { schedule: immediate });
    const result = await store.getState().createSession('worker');

    expect(result.ok).toBe(false);
    expect(fake.api.create).not.toHaveBeenCalled();
  });

  it('selectSession 拉 history 并用权威投影替换；失败时给出提示', async () => {
    const { store, api } = await setup();
    const messages: ChatMessage[] = [
      {
        id: 'e1',
        sessionId: 's1',
        role: 'user',
        text: '历史',
        toolCalls: [],
        createdAt: 1,
        streaming: false,
      },
    ];
    api.history.mockResolvedValueOnce({ ok: true, messages });
    await store.getState().selectSession('s1');

    expect(store.getState().activeSessionId).toBe('s1');
    expect(selectMessagesOf('s1')(store.getState())).toEqual(messages);
    expect(store.getState().loadingHistory).toEqual({});

    api.history.mockResolvedValueOnce({ ok: false, error: 'jsonl 读不了' });
    await store.getState().selectSession('s1');
    expect(store.getState().notice).toContain('jsonl 读不了');
    expect(selectMessagesOf('s1')(store.getState())).toEqual(messages);
  });

  it('同一会话的 history 回包乱序时只认最后一次请求', async () => {
    const { store, api } = await setup();
    const first = deferred<IpcResult<{ messages: ChatMessage[] }>>();
    const second = deferred<IpcResult<{ messages: ChatMessage[] }>>();
    api.history.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const message = (text: string): ChatMessage => ({
      id: text,
      sessionId: 's1',
      role: 'user',
      text,
      toolCalls: [],
      createdAt: 1,
      streaming: false,
    });

    const a = store.getState().selectSession('s1');
    const b = store.getState().selectSession('s1');
    second.resolve({ ok: true, messages: [message('新')] });
    await b;
    first.resolve({ ok: true, messages: [message('旧')] });
    await a;

    expect(selectMessagesOf('s1')(store.getState()).map((item) => item.text)).toEqual(['新']);
  });

  it('后台加载其他展开分组及其推送不改变当前工作区或会话', async () => {
    const { store, emitChanged } = await setup([
      summary('s1'),
      summary('other', { workspaceId: 'ws-2' }),
    ]);
    await store.getState().selectSession('s1');
    await store.getState().loadSessions('ws-2');
    emitChanged('ws-2');
    await settle();

    expect(store.getState().sessionsByWorkspace['ws-2']?.[0]?.id).toBe('other');
    expect(store.getState()).toMatchObject({ workspaceId: WS, activeSessionId: 's1' });
  });

  it('跨项目选择同步更新两个选中字段，迟到的列表与 history 不抢回选择', async () => {
    const fake = fakeApi([summary('s1'), summary('other', { workspaceId: 'ws-2' })]);
    const onSelectSession = vi.fn((workspaceId: string) => {
      // 侧栏同步回同一个工作区时，不能清掉刚选的会话
      store.getState().setWorkspace(workspaceId);
    });
    const store = createSessionsStore(fake.api, { onSelectSession });
    store.getState().setWorkspace(WS);
    await store.getState().loadSessions('ws-2');
    await settle();
    const slowList = deferred<Awaited<ReturnType<typeof fake.api.list>>>();
    const slowHistory = deferred<IpcResult<{ messages: ChatMessage[] }>>();
    fake.api.list.mockReturnValueOnce(slowList.promise);
    fake.api.history.mockReturnValueOnce(slowHistory.promise);

    const selectingOther = store.getState().selectSession('other');
    expect(store.getState()).toMatchObject({ workspaceId: 'ws-2', activeSessionId: 'other' });
    expect(onSelectSession).toHaveBeenLastCalledWith(
      'ws-2',
      expect.objectContaining({ id: 'other' })
    );
    await store.getState().selectSession('s1');
    slowList.resolve({ ok: true, sessions: [summary('other', { workspaceId: 'ws-2' })] });
    slowHistory.resolve({ ok: false, error: '旧项目读取失败' });
    await selectingOther;
    await settle();

    expect(store.getState()).toMatchObject({
      workspaceId: WS,
      activeSessionId: 's1',
      notice: null,
    });
    expect(onSelectSession.mock.calls).toEqual([
      ['ws-2', expect.objectContaining({ id: 'other' })],
      [WS, expect.objectContaining({ id: 's1' })],
    ]);
  });

  it('非当前分组新建使用该项目及其模型，并同步选中新会话所在项目', async () => {
    const fake = fakeApi([summary('s1')]);
    const onSelectSession = vi.fn();
    const store = createSessionsStore(fake.api, { onSelectSession });
    store.getState().setWorkspace(WS);
    const result = await store.getState().createSession('worker', GPT, 'ws-2');
    await settle();

    expect(result.ok).toBe(true);
    expect(fake.api.create).toHaveBeenCalledWith({
      workspaceId: 'ws-2',
      roleId: 'worker',
      model: GPT,
    });
    expect(store.getState()).toMatchObject({ workspaceId: 'ws-2', activeSessionId: 's2' });
    expect(store.getState().lastModelByWorkspace).toEqual({ 'ws-2': GPT });
    expect(onSelectSession).toHaveBeenLastCalledWith('ws-2', expect.objectContaining({ id: 's2' }));
  });

  it('创建在途时用户切走又切回，晚到的新会话保留在目标列表但不抢回选中', async () => {
    const { store, api, setSessions } = await setup([summary('s1')]);
    await store.getState().selectSession('s1');
    const answer = deferred<Awaited<ReturnType<typeof api.create>>>();
    api.create.mockReturnValueOnce(answer.promise);
    const creating = store.getState().createSession('worker', GPT, 'ws-2');
    store.getState().setWorkspace('ws-3');
    await store.getState().selectSession('s1');
    const created = summary('new', { workspaceId: 'ws-2', model: GPT });
    setSessions([summary('s1'), created]);
    answer.resolve({ ok: true, session: created });
    await creating;
    await settle();

    expect(store.getState()).toMatchObject({ workspaceId: WS, activeSessionId: 's1' });
    expect(store.getState().sessionsByWorkspace['ws-2']).toEqual([created]);
    expect(api.history).not.toHaveBeenCalledWith('new');
  });

  it('非当前分组归档、恢复与删除只修改该项目的列表', async () => {
    const { store } = await setup([summary('s1'), summary('other', { workspaceId: 'ws-2' })]);
    await store.getState().selectSession('s1');
    await store.getState().loadSessions('ws-2');
    await store.getState().archiveSession('other');
    expect(selectArchivedSessionsOf('ws-2')(store.getState()).map((item) => item.id)).toEqual([
      'other',
    ]);
    await store.getState().unarchiveSession('other');
    expect(selectSessionsOf('ws-2')(store.getState()).map((item) => item.id)).toEqual(['other']);
    await store.getState().removeSession('other');
    expect(selectSessionsOf('ws-2')(store.getState())).toEqual([]);
    expect(store.getState()).toMatchObject({ workspaceId: WS, activeSessionId: 's1' });
  });

  it('切换工作区时，不属于它的选中会话被清空', async () => {
    const { store } = await setup();
    await store.getState().selectSession('s1');
    store.getState().setWorkspace('ws-2');

    expect(store.getState().activeSessionId).toBeNull();
    expect(store.getState().workspaceId).toBe('ws-2');
  });
});

describe('createSessionsStore · 归档', () => {
  const ids = (sessions: SessionSummary[]) => sessions.map((session) => session.id);

  it('列表连同归档的会话一起拉，分进两份列表：会话列表不含归档的，归档的按归档时间倒序', async () => {
    const { store } = await setup([
      summary('active-old', { updatedAt: 1 }),
      summary('active-new', { updatedAt: 9 }),
      summary('archived-early', { updatedAt: 8, archivedAt: 20 }),
      summary('archived-late', { updatedAt: 2, archivedAt: 30 }),
    ]);
    const state = store.getState();
    // sessionsByWorkspace 的含义不变（侧栏的会话），读它的地方（上一个 / 下一个会话等）不会碰到归档的
    expect(ids(state.sessionsByWorkspace[WS] ?? [])).toEqual(['active-new', 'active-old']);
    expect(ids(selectSessionsOf(WS)(state))).toEqual(['active-new', 'active-old']);
    expect(ids(selectArchivedSessionsOf(WS)(state))).toEqual(['archived-late', 'archived-early']);
    expect(selectArchivedSessionsOf('ws-other')(state)).toEqual([]);
    expect(findSession(state, 'archived-early')?.archivedAt).toBe(20);
  });

  it('选中的会话被 Main 归档（闲置扫描）后照常开着；被删除才取消选中', async () => {
    const { store, setSessions, emitChanged } = await setup([summary('s1'), summary('s2')]);
    await store.getState().selectSession('s1');
    setSessions([summary('s1', { archivedAt: 40 }), summary('s2')]);
    emitChanged();
    await settle();
    expect(store.getState().activeSessionId).toBe('s1');
    expect(ids(selectArchivedSessionsOf(WS)(store.getState()))).toEqual(['s1']);
    setSessions([summary('s2')]);
    emitChanged();
    await settle();
    expect(store.getState().activeSessionId).toBeNull();
  });

  it('打开归档的会话也能换审批档位，留在已归档里', async () => {
    const { store, api } = await setup([summary('s1', { archivedAt: 30 })]);
    expect(await store.getState().setApprovalMode('s1', 'full')).toMatchObject({ ok: true });
    expect(api.setApprovalMode).toHaveBeenCalledWith({ sessionId: 's1', mode: 'full' });
    expect(selectArchivedSessionsOf(WS)(store.getState())[0]?.approvalMode).toBe('full');
    expect(selectSessionsOf(WS)(store.getState())).toEqual([]);
  });

  it('archiveSession：先在列表里标上，回包后以 Main 的归档时间为准', async () => {
    const { store, api } = await setup([summary('s1'), summary('s2')]);
    const pending = store.getState().archiveSession('s1');
    expect(ids(selectArchivedSessionsOf(WS)(store.getState()))).toEqual(['s1']);
    expect(await pending).toMatchObject({ ok: true });
    expect(api.archive).toHaveBeenCalledWith('s1');
    expect(findSession(store.getState(), 's1')?.archivedAt).toBe(50);
    expect(ids(selectSessionsOf(WS)(store.getState()))).toEqual(['s2']);
  });

  it('archiveSession 失败：换回原样、提示原因并重拉列表', async () => {
    const { store, api } = await setup([summary('s1')]);
    api.archive.mockResolvedValueOnce({ ok: false, error: '会话正在运行，结束后再归档' });
    api.list.mockClear();
    expect(await store.getState().archiveSession('s1')).toMatchObject({ ok: false });
    expect(findSession(store.getState(), 's1')).not.toHaveProperty('archivedAt');
    expect(store.getState().notice).toBe('归档失败：会话正在运行，结束后再归档');
    expect(api.list).toHaveBeenCalledWith(WS, { includeArchived: true });
  });

  it('运行中或消息在途的会话不归档，不调用 API', async () => {
    const { store, api } = await setup([summary('s1', { status: 'running' }), summary('s2')]);
    expect(await store.getState().archiveSession('s1')).toEqual({
      ok: false,
      error: '会话正在运行，结束后再归档',
    });
    store.getState().selectSession('s2');
    api.prompt.mockReturnValueOnce(new Promise(() => {}));
    void store.getState().send('hi');
    expect(await store.getState().archiveSession('s2')).toMatchObject({ ok: false });
    expect(api.archive).not.toHaveBeenCalled();
  });

  it('unarchiveSession：清掉归档，取 Main 的更新时间，回到列表顶部', async () => {
    const { store, api } = await setup([
      summary('a', { updatedAt: 9 }),
      summary('s1', { updatedAt: 1, archivedAt: 30 }),
    ]);
    expect(await store.getState().unarchiveSession('s1')).toMatchObject({ ok: true });
    expect(api.unarchive).toHaveBeenCalledWith('s1');
    expect(ids(selectSessionsOf(WS)(store.getState()))).toEqual(['s1', 'a']);
    expect(selectArchivedSessionsOf(WS)(store.getState())).toEqual([]);
  });

  it('unarchiveSession 失败：留在已归档里并提示', async () => {
    const { store, api } = await setup([summary('s1', { archivedAt: 30 })]);
    api.unarchive.mockResolvedValueOnce({ ok: false, error: '会话不存在' });
    expect(await store.getState().unarchiveSession('s1')).toMatchObject({ ok: false });
    expect(findSession(store.getState(), 's1')?.archivedAt).toBe(30);
    expect(store.getState().notice).toBe('恢复失败：会话不存在');
  });

  it('compactContext：空闲会话发请求并在 ACK 前标记在途；运行中不发；失败给提示', async () => {
    const { store, api } = await setup([summary('s1'), summary('run', { status: 'running' })]);
    store.getState().selectSession('s1');
    const ack = Promise.withResolvers<IpcResult>();
    api.compact.mockReturnValueOnce(ack.promise);
    const request = store.getState().compactContext('s1');
    expect(store.getState().compactRequests.s1).toBe(true);
    await store.getState().compactContext('s1');
    ack.resolve({ ok: true });
    await request;
    expect(api.compact).toHaveBeenCalledTimes(1);
    expect(store.getState().compactRequests.s1).toBeUndefined();
    await store.getState().compactContext('run');
    expect(api.compact).toHaveBeenCalledTimes(1);
    api.compact.mockResolvedValueOnce({ ok: false, error: 'boom' });
    await store.getState().compactContext('s1');
    expect(store.getState().notice).toBe('无法压缩上下文：boom');
  });
});

describe('createSessionsStore · 批量归档与删除', () => {
  /** 像 Main 一样：每次归档 / 删除成功都广播一次 sessions:changed */
  async function bulkSetup(initial: SessionSummary[]) {
    const harness = await setup(initial);
    const { archive, remove } = harness.api;
    const archiveImpl = archive.getMockImplementation();
    const removeImpl = remove.getMockImplementation();
    if (!archiveImpl || !removeImpl) throw new Error('fakeApi 缺少实现');
    archive.mockImplementation(async (sessionId) => {
      const result = await archiveImpl(sessionId);
      harness.emitChanged();
      return result;
    });
    remove.mockImplementation(async (sessionId) => {
      const result = await removeImpl(sessionId);
      harness.emitChanged();
      return result;
    });
    harness.api.list.mockClear();
    return harness;
  }

  it('一键归档闲置：跳过运行中、等审批、正在查看与已归档的，列表只重拉一次', async () => {
    const { store, api } = await bulkSetup([
      summary('idle1'),
      summary('idle2'),
      summary('run', { status: 'running' }),
      summary('wait', { status: 'waiting-approval' }),
      summary('open'),
      summary('old', { archivedAt: 30 }),
    ]);
    await store.getState().selectSession('open');
    api.list.mockClear();
    const progress: unknown[] = [];
    const unsubscribe = store.subscribe((state, prev) => {
      const next = state.bulkByWorkspace[WS] ?? null;
      if (next !== (prev.bulkByWorkspace[WS] ?? null)) progress.push(next);
    });
    expect(await store.getState().archiveIdleSessions(WS)).toEqual({ done: 2, failed: 0 });
    unsubscribe();
    expect(progress).toEqual([
      { kind: 'archive', done: 0, total: 2 },
      { kind: 'archive', done: 1, total: 2 },
      { kind: 'archive', done: 2, total: 2 },
      null,
    ]);
    expect(api.archive.mock.calls.map(([id]) => id).sort()).toEqual(['idle1', 'idle2']);
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(store.getState().notice).toBeNull();
    expect(store.getState().bulkByWorkspace).toEqual({});
  });

  it('不同工作区的批量操作可同时进行，同一工作区不重入', async () => {
    const { store, api } = await bulkSetup([
      summary('a1'),
      summary('a2'),
      summary('b1', { workspaceId: 'ws-2' }),
      summary('b2', { workspaceId: 'ws-2' }),
    ]);
    await store.getState().loadSessions('ws-2');
    const archiveImpl = api.archive.getMockImplementation();
    if (!archiveImpl) throw new Error('fakeApi 缺少实现');
    const gate = deferred<void>();
    // 工作区 A 的会话归档挂起，直到放行
    api.archive.mockImplementation(async (sessionId) => {
      if (sessionId.startsWith('a')) await gate.promise;
      return archiveImpl(sessionId);
    });

    const runA = store.getState().archiveSessions(WS, ['a1', 'a2']);
    await settle();
    expect(store.getState().bulkByWorkspace[WS]).toEqual({ kind: 'archive', done: 0, total: 2 });

    // A 还在跑时再发起一次：直接拒绝，不调 api
    api.archive.mockClear();
    expect(await store.getState().archiveSessions(WS, ['a2'])).toEqual({ done: 0, failed: 0 });
    expect(api.archive).not.toHaveBeenCalled();

    // B 不受 A 影响，正常完成；A 的进度项一直在
    const seenA: unknown[] = [];
    const unsubscribe = store.subscribe((state) => seenA.push(state.bulkByWorkspace[WS]));
    expect(await store.getState().archiveSessions('ws-2', ['b1', 'b2'])).toEqual({
      done: 2,
      failed: 0,
    });
    unsubscribe();
    expect(api.archive.mock.calls.map(([id]) => id).sort()).toEqual(['b1', 'b2']);
    expect(seenA.length).toBeGreaterThan(0);
    expect(seenA.every((item) => item !== undefined)).toBe(true);
    expect(store.getState().bulkByWorkspace).toEqual({
      [WS]: { kind: 'archive', done: 0, total: 2 },
    });

    gate.resolve();
    expect(await runA).toEqual({ done: 2, failed: 0 });
    expect(store.getState().bulkByWorkspace).toEqual({});
  });

  it('批量归档跳过还有 worker 在跑的主 agent 并提示', async () => {
    const { store, api } = await bulkSetup([
      summary('idle'),
      summary('coord', { awaitingWorkers: true }),
      summary('coord2', { awaitingWorkers: true }),
    ]);
    expect(await store.getState().archiveIdleSessions(WS)).toEqual({
      done: 1,
      failed: 0,
      skipped: 2,
    });
    expect(api.archive.mock.calls.map(([id]) => id)).toEqual(['idle']);
    expect(store.getState().notice).toBe('2 个主 agent 仍有 worker 在运行，已跳过');

    store.getState().dismissNotice();
    api.archive.mockClear();
    expect(await store.getState().archiveSessions(WS, ['coord'])).toEqual({
      done: 0,
      failed: 0,
      skipped: 1,
    });
    expect(api.archive).not.toHaveBeenCalled();
    expect(store.getState().notice).toBe('1 个主 agent 仍有 worker 在运行，已跳过');
  });

  it('批量归档的失败汇总成一条提示，不逐个重拉', async () => {
    const { store, api } = await bulkSetup([
      summary('a'),
      summary('b'),
      summary('run', { status: 'running' }),
    ]);
    api.archive.mockResolvedValueOnce({ ok: false, error: 'worktree 有未合并的改动' });
    expect(await store.getState().archiveSessions(WS, ['a', 'b', 'run'])).toEqual({
      done: 1,
      failed: 2,
    });
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(store.getState().notice).toBe(
      '已归档 1 个，2 个未处理（worktree 有未合并的改动；会话正在运行，结束后再归档）'
    );
  });

  it('批量删除要先确认：登记、取消都不删，确认后才删且只重拉一次', async () => {
    const { store, api } = await bulkSetup([
      summary('a', { archivedAt: 30 }),
      summary('b', { archivedAt: 30 }),
      summary('run', { status: 'running' }),
    ]);
    store.getState().requestRemoveSessions(WS, ['a', 'b']);
    expect(store.getState().pendingRemoval).toEqual({
      workspaceId: WS,
      sessionIds: ['a', 'b'],
      blocked: [],
    });
    expect(api.worktreeBlocked).not.toHaveBeenCalled();
    store.getState().cancelRemoveSessions();
    expect(await store.getState().confirmRemoveSessions()).toEqual({ done: 0, failed: 0 });
    expect(api.remove).not.toHaveBeenCalled();

    store.getState().requestRemoveSessions(WS, ['a', 'b', 'run']);
    expect(api.remove).not.toHaveBeenCalled();
    expect(await store.getState().confirmRemoveSessions()).toEqual({ done: 2, failed: 1 });
    expect(api.remove.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(store.getState().pendingRemoval).toBeNull();
    expect(store.getState().notice).toBe('已删除 2 个，1 个未处理（会话正在运行，结束后再删除）');
    expect(selectSessionsOf(WS)(store.getState()).map((session) => session.id)).toEqual(['run']);
    expect(selectArchivedSessionsOf(WS)(store.getState())).toEqual([]);
  });

  it('worktree 有未合并改动的会话：未确认 force 时跳过并计入提示，确认后带 force 删除', async () => {
    const { store, api } = await bulkSetup([
      summary('a', { worktreeId: 'wt_a' }),
      summary('b', { worktreeId: 'wt_b' }),
      summary('c'),
    ]);
    api.worktreeBlocked.mockResolvedValue({ ok: true, sessionIds: ['b'] });
    store.getState().requestRemoveSessions(WS, ['a', 'b', 'c']);
    expect(store.getState().pendingRemoval?.blocked).toBeNull();
    await vi.waitFor(() => expect(store.getState().pendingRemoval?.blocked).toEqual(['b']));
    expect(api.worktreeBlocked).toHaveBeenCalledWith(['a', 'b']);
    expect(await store.getState().confirmRemoveSessions()).toEqual({ done: 2, failed: 1 });
    expect(api.remove.mock.calls).toEqual([['a'], ['c']]);
    expect(store.getState().notice).toBe(
      '已删除 2 个，1 个未处理（有未合并的改动或任务未结束，已跳过）'
    );

    store.getState().requestRemoveSessions(WS, ['b']);
    await vi.waitFor(() => expect(store.getState().pendingRemoval?.blocked).toEqual(['b']));
    expect(await store.getState().confirmRemoveSessions(true)).toEqual({ done: 1, failed: 0 });
    expect(api.remove).toHaveBeenLastCalledWith('b', { force: true });
  });
});

describe('createSessionsStore · removeSession', () => {
  const SHOT: ChatImage = { data: 'iVBORw0KGgo=', mimeType: 'image/png' };
  const messages: ChatMessage[] = [
    {
      id: 'entry-1',
      sessionId: 's1',
      role: 'user',
      text: 'history',
      toolCalls: [],
      createdAt: 1,
      streaming: false,
    },
  ];

  async function withCachedState(archivedAt?: number) {
    const env = await setup([
      summary('s1', archivedAt === undefined ? {} : { archivedAt }),
      summary('s2'),
    ]);
    const { store, api } = env;
    api.history.mockResolvedValueOnce({ ok: true, messages });
    await store.getState().selectSession('s1');
    store.getState().setDraft('s1', 'unfinished');
    store.getState().attachImages('s1', [SHOT]);
    store.setState({
      queuedBySession: { s1: [{ id: 'queued-1', text: 'later', images: [SHOT], files: [] }] },
      pendingApprovals: { s1: [] },
    });
    return env;
  }

  it.each([undefined, 50])(
    'optimistically removes an active or archived session and clears its cached state (archivedAt=%s)',
    async (archivedAt) => {
      const { store, api } = await withCachedState(archivedAt);
      const answer = deferred<IpcResult>();
      api.remove.mockReturnValueOnce(answer.promise);
      store.getState().openModelPicker('s1');
      store.getState().setDraft('s2', 'keep this');

      const removing = store.getState().removeSession('s1');
      expect(findSession(store.getState(), 's1')).toBeUndefined();
      expect(store.getState()).toMatchObject({
        drafts: { s2: 'keep this' },
        draftImages: {},
        draftFiles: {},
        queuedBySession: {},
        pendingApprovals: {},
        modelPickerFor: null,
        activeSessionId: 's2',
      });
      expect(store.getState().messagesBySession.s1).toBeUndefined();
      expect(store.getState().runtimeBySession.s1).toBeUndefined();
      expect(store.getState().loadingHistory.s1).toBeUndefined();
      expect(api.remove).toHaveBeenCalledExactlyOnceWith('s1');
      answer.resolve({ ok: true });
      expect(await removing).toEqual({ ok: true });
      expect(findSession(store.getState(), 's1')).toBeUndefined();
    }
  );

  it.each(['running', 'waiting-approval'] as const)(
    'refuses busy sessions, including archived sessions (%s)',
    async (status) => {
      const { store, api } = await setup([
        summary('s1', { status }),
        summary('s2', { status, archivedAt: 50 }),
      ]);
      for (const id of ['s1', 's2']) {
        expect(await store.getState().removeSession(id)).toEqual({
          ok: false,
          error: '会话正在运行，结束后再删除',
        });
        expect(findSession(store.getState(), id)).toBeDefined();
      }
      expect(api.remove).not.toHaveBeenCalled();
    }
  );

  it('refuses a prompt still in flight even if the session has settled', async () => {
    const { store, api, emitEvent } = await setup();
    await store.getState().selectSession('s1');
    const answer = deferred<IpcResult>();
    api.prompt.mockReturnValueOnce(answer.promise);
    const sending = store.getState().send('hello');
    emitEvent(1, { type: 'agent_settled', aborted: false });
    expect(selectStatusOf('s1')(store.getState())).toBe('idle');

    expect(await store.getState().removeSession('s1')).toMatchObject({ ok: false });
    expect(api.remove).not.toHaveBeenCalled();
    answer.resolve({ ok: true });
    await sending;
  });

  it('lists many idle sessions without runtime data in O(1) store notifications', async () => {
    const { api } = fakeApi(Array.from({ length: 200 }, (_, index) => summary(`s${index}`)));
    const store = createSessionsStore(api, { schedule: () => {} });
    const runtimes = store.getState().runtimeBySession;
    let notifications = 0;
    store.subscribe(() => notifications++);
    await store.getState().loadSessions(WS);
    await store.getState().loadSessions(WS);
    expect(store.getState().runtimeBySession).toBe(runtimes);
    expect(notifications).toBeLessThanOrEqual(4);
  });

  it('checks buffered events before deciding whether the session is busy', async () => {
    const { api } = fakeApi();
    const store = createSessionsStore(api, { schedule: () => {} });
    await store.getState().loadSessions(WS);
    store.getState().receiveEvent({
      sessionId: 's1',
      event: { seq: 1, type: 'text_delta', delta: 'working' },
    });
    expect(await store.getState().removeSession('s1')).toMatchObject({ ok: false });
    expect(api.remove).not.toHaveBeenCalled();
  });

  it.each([undefined, 50])(
    'restores the session, drafts, images, queue, timeline and selection after failure (archivedAt=%s)',
    async (archivedAt) => {
      const { store, api } = await withCachedState(archivedAt);
      const before = store.getState();
      const answer = deferred<IpcResult>();
      api.remove.mockReturnValueOnce(answer.promise);
      const removing = store.getState().removeSession('s1');
      store.getState().setDraft('s2', 'new draft');
      answer.resolve({ ok: false, error: 'disk unavailable' });

      expect(await removing).toEqual({ ok: false, error: 'disk unavailable' });
      const state = store.getState();
      expect(findSession(state, 's1')).toEqual(findSession(before, 's1'));
      expect(state.activeSessionId).toBe('s1');
      expect(state.drafts).toEqual({ s1: 'unfinished', s2: 'new draft' });
      expect(state.draftImages.s1).toEqual(before.draftImages.s1);
      expect(state.queuedBySession.s1).toEqual(before.queuedBySession.s1);
      expect(state.messagesBySession.s1).toEqual(before.messagesBySession.s1);
      expect(state.runtimeBySession.s1).toEqual(before.runtimeBySession.s1);
      expect(state.pendingApprovals.s1).toEqual(before.pendingApprovals.s1);
      expect(state.notice).toBe('删除会话失败：disk unavailable');
      // A failed deletion can be retried.
      expect(await state.removeSession('s1')).toEqual({ ok: true });
    }
  );

  it('handles thrown errors and preserves a subsequent user selection on rollback', async () => {
    const { store, api } = await setup([summary('s1'), summary('s2'), summary('s3')]);
    await store.getState().selectSession('s1');
    api.remove.mockRejectedValueOnce(new Error('IPC disconnected'));
    const removing = store.getState().removeSession('s1');
    await store.getState().selectSession('s3');
    expect(await removing).toEqual({ ok: false, error: 'IPC disconnected' });
    expect(findSession(store.getState(), 's1')).toBeDefined();
    expect(store.getState().activeSessionId).toBe('s3');
    expect(store.getState().notice).toContain('IPC disconnected');
  });

  it.each([
    { others: [summary('s2'), summary('archived', { archivedAt: 50 })], next: 's2' },
    { others: [summary('archived', { archivedAt: 50 })], next: 'archived' },
    { others: [], next: null },
  ])('selects $next after deleting the active session', async ({ others, next }) => {
    const { store, api } = await setup([summary('s1'), ...others]);
    await store.getState().selectSession('s1');
    api.history.mockClear();
    await store.getState().removeSession('s1');
    expect(store.getState().activeSessionId).toBe(next);
    if (next) expect(api.history).toHaveBeenCalledExactlyOnceWith(next);
    else expect(api.history).not.toHaveBeenCalled();
  });

  it('keeps the active session when removing another and refuses unknown ids', async () => {
    const { store, api } = await setup([summary('s1'), summary('s2')]);
    await store.getState().selectSession('s2');
    await store.getState().removeSession('s1');
    expect(store.getState().activeSessionId).toBe('s2');
    expect(await store.getState().removeSession('missing')).toEqual({
      ok: false,
      error: '会话不存在',
    });
    expect(api.remove).toHaveBeenCalledTimes(1);
  });

  it('ignores late history, list responses and events during and after deletion', async () => {
    const { store, api, emitEvent, emitApproval } = await setup();
    const history = deferred<IpcResult<{ messages: ChatMessage[] }>>();
    const list = deferred<{ ok: true; sessions: SessionSummary[] }>();
    const answer = deferred<IpcResult>();
    api.history.mockReturnValueOnce(history.promise);
    api.remove.mockReturnValueOnce(answer.promise);
    const selecting = store.getState().selectSession('s1');
    const removing = store.getState().removeSession('s1');

    // Refreshing while Main has not removed the record must not undo the optimistic removal.
    await store.getState().loadSessions(WS);
    expect(findSession(store.getState(), 's1')).toBeUndefined();
    expect(store.getState().loadingHistory).toEqual({});
    api.list.mockReturnValueOnce(list.promise);
    const loading = store.getState().loadSessions(WS);
    answer.resolve({ ok: true });
    await removing;
    list.resolve({ ok: true, sessions: [summary('s1')] });
    history.resolve({ ok: true, messages });
    await Promise.all([loading, selecting]);
    emitEvent(1, { type: 'text_delta', delta: 'late' });
    emitApproval({
      id: 'req-late',
      sessionId: 's1',
      kind: 'command',
      title: 'bash',
      detail: 'echo late',
      expiresAt: 0,
    });
    await store.getState().selectSession('s1');
    expect(findSession(store.getState(), 's1')).toBeUndefined();
    expect(store.getState()).toMatchObject({
      activeSessionId: null,
      messagesBySession: {},
      runtimeBySession: {},
      pendingApprovals: {},
      loadingHistory: {},
      notice: null,
    });
  });
});

describe('createSessionsStore · send', () => {
  it('拒绝空文本与纯空白，不调用 prompt', async () => {
    const { store, api } = await setup();
    await store.getState().selectSession('s1');

    expect(await store.getState().send('')).toBe(false);
    expect(await store.getState().send('  \n\t ')).toBe(false);
    expect(api.prompt).not.toHaveBeenCalled();
    expect(selectMessagesOf('s1')(store.getState())).toEqual([]);
  });

  it('没有选中会话时不发送', async () => {
    const { store, api } = await setup();
    expect(await store.getState().send('hi')).toBe(false);
    expect(api.prompt).not.toHaveBeenCalled();
  });

  it('发送：乐观回显、清空草稿、置 running，prompt 只带 sessionId 与文本', async () => {
    const { store, api } = await setup();
    await store.getState().selectSession('s1');
    store.getState().setDraft('s1', '你好');

    expect(await store.getState().send('\n你好\n')).toBe(true);
    expect(api.prompt).toHaveBeenCalledWith({ sessionId: 's1', text: '你好' });
    expect(selectMessagesOf('s1')(store.getState())).toEqual([
      expect.objectContaining({ role: 'user', text: '你好', optimistic: true }),
    ]);
    expect(store.getState().drafts.s1).toBeUndefined();
    expect(selectStatusOf('s1')(store.getState())).toBe('running');
  });

  it('queues instead of sending while a prompt is in flight or the session is running', async () => {
    const { store, api, emitEvent } = await setup();
    await store.getState().selectSession('s1');
    const pending = deferred<IpcResult>();
    api.prompt.mockReturnValueOnce(pending.promise);

    const first = store.getState().send('first');
    store.getState().setDraft('s1', 'second');
    expect(await store.getState().send('second')).toBe(true);
    expect(store.getState().drafts.s1).toBeUndefined();
    pending.resolve({ ok: true });
    expect(await first).toBe(true);

    // prompt returned but the session is still running (the agent has not settled)
    emitEvent(1, { type: 'message_end', role: 'user', text: 'first' });
    emitEvent(2, { type: 'text_delta', delta: '…' });
    expect(await store.getState().send('third')).toBe(true);
    expect(api.prompt).toHaveBeenCalledTimes(1);
    expect(selectQueueOf('s1')(store.getState()).map((item) => item.text)).toEqual([
      'second',
      'third',
    ]);
    // queued messages are not echoed in the timeline
    const users = selectMessagesOf('s1')(store.getState()).filter((m) => m.role === 'user');
    expect(users.map((message) => message.text)).toEqual(['first']);
  });

  it('prompt 失败：撤回回显、恢复草稿与状态、记录错误', async () => {
    const { store, api } = await setup();
    await store.getState().selectSession('s1');
    api.prompt.mockResolvedValueOnce({ ok: false, error: '没有可用的模型' });

    expect(await store.getState().send('帮我看看')).toBe(false);
    expect(selectMessagesOf('s1')(store.getState())).toEqual([]);
    expect(store.getState().drafts.s1).toBe('帮我看看');
    expect(selectStatusOf('s1')(store.getState())).toBe('idle');
    expect(store.getState().runtimeBySession.s1?.error).toBe('没有可用的模型');
  });

  it('prompt 抛异常也按失败处理', async () => {
    const { store, api } = await setup();
    await store.getState().selectSession('s1');
    api.prompt.mockRejectedValueOnce(new Error('IPC 断开'));

    expect(await store.getState().send('hi')).toBe(false);
    expect(store.getState().runtimeBySession.s1?.error).toBe('IPC 断开');
  });

  it('草稿按会话保存，切换会话后保留', async () => {
    const { store } = await setup([summary('s1'), summary('s2')]);
    await store.getState().selectSession('s1');
    store.getState().setDraft('s1', '写了一半');
    await store.getState().selectSession('s2');
    store.getState().setDraft('s2', '另一个');
    await store.getState().selectSession('s1');

    expect(store.getState().drafts).toEqual({ s1: '写了一半', s2: '另一个' });
    store.getState().setDraft('s1', '');
    expect(store.getState().drafts).toEqual({ s2: '另一个' });
  });
});

describe('createSessionsStore · setDraftImages', () => {
  const SHOT: ChatImage = { data: 'iVBORw0KGgo=', mimeType: 'image/png' };
  const PHOTO: ChatImage = { data: '/9j/4AAQ', mimeType: 'image/jpeg' };

  it('replaces images exactly for one session, preserving other drafts', () => {
    const store = createSessionsStore(fakeApi().api);
    const { setDraft, setDraftImages } = store.getState();
    setDraft('s1', 'unfinished');
    setDraftImages('s1', [SHOT]);
    setDraftImages('s2', [PHOTO]);
    const before = store.getState();

    setDraftImages('s1', [PHOTO, SHOT]);

    expect(selectDraftImagesOf('s1')(store.getState())).toEqual([PHOTO, SHOT]);
    expect(store.getState().draftImages.s2).toBe(before.draftImages.s2);
    expect(store.getState().drafts).toBe(before.drafts);
    expect(before.draftImages.s1).toEqual([SHOT]);
  });

  it('clears the session key for an empty array, including an already empty draft', () => {
    const store = createSessionsStore(fakeApi().api);
    const { setDraftImages } = store.getState();
    setDraftImages('s1', [SHOT]);
    setDraftImages('s2', [PHOTO]);

    setDraftImages('s1', []);
    setDraftImages('missing', []);

    expect(store.getState().draftImages).toEqual({ s2: [PHOTO] });
    expect(selectDraftImagesOf('s1')(store.getState())).toEqual([]);
  });

  it('restores all images without applying attachment limits', () => {
    const store = createSessionsStore(fakeApi().api);
    const images = Array.from({ length: 12 }, () => SHOT);
    store.getState().setDraftImages('s1', images);

    expect(selectDraftImagesOf('s1')(store.getState())).toEqual(images);
  });
});

describe('createSessionsStore · 粘贴的图片', () => {
  const SHOT: ChatImage = { data: 'iVBORw0KGgo=', mimeType: 'image/png' };
  const PHOTO: ChatImage = { data: '/9j/4AAQ', mimeType: 'image/jpeg' };
  const MiB = 1024 * 1024;
  /** 解码后正好 bytes 字节的图片（内容无关紧要，只看 base64 的长度与末尾的 =） */
  const sized = (bytes: number): ChatImage => {
    const groups = Math.ceil(bytes / 3);
    const padding = groups * 3 - bytes;
    return { data: 'A'.repeat(groups * 4 - padding) + '='.repeat(padding), mimeType: 'image/png' };
  };
  const RESIZED =
    '[Image: original 3773x1017, displayed at 2000x539. Multiply coordinates by 1.89 to map to original image.]';

  it('草稿图片按会话保存，切换会话不丢；可以逐张移除', async () => {
    const { store } = await setup([summary('s1'), summary('s2')]);
    const state = () => store.getState();
    await state().selectSession('s1');
    expect(state().attachImages('s1', [SHOT, PHOTO])).toBeUndefined();
    await state().selectSession('s2');
    expect(state().attachImages('s2', [PHOTO])).toBeUndefined();
    await state().selectSession('s1');

    expect(selectDraftImagesOf('s1')(state())).toEqual([SHOT, PHOTO]);
    expect(selectDraftImagesOf('s2')(state())).toEqual([PHOTO]);
    expect(selectDraftImagesOf('s3')(state())).toEqual([]);
    state().removeDraftImage('s1', 0);
    expect(selectDraftImagesOf('s1')(state())).toEqual([PHOTO]);
    state().removeDraftImage('s1', 0);
    expect(state().draftImages).toEqual({ s2: [PHOTO] });
  });

  it('超过张数、单张或合计大小上限的不加并给出原因，放得下的照加', async () => {
    const { store } = await setup();
    const state = () => store.getState();

    expect(
      state().attachImages(
        's1',
        Array.from({ length: 12 }, () => SHOT)
      )
    ).toBe('count');
    expect(selectDraftImagesOf('s1')(state())).toHaveLength(10);
    expect(state().attachImages('s1', [PHOTO])).toBe('count');
    expect(selectDraftImagesOf('s1')(state())).toHaveLength(10);

    expect(state().attachImages('s2', [sized(20 * MiB + 1), SHOT])).toBe('size');
    expect(selectDraftImagesOf('s2')(state())).toEqual([SHOT]);

    const big = [sized(20 * MiB), sized(20 * MiB)];
    expect(state().attachImages('s3', big)).toBeUndefined();
    expect(state().attachImages('s3', [sized(10 * MiB + 1)])).toBe('size');
    // 合计正好 50 MiB 还放得下，再多 1 字节就不行（SHOT 解码后 8 字节）
    expect(state().attachImages('s3', [sized(10 * MiB - 7), SHOT])).toBe('size');
    expect(selectDraftImagesOf('s3')(state()).map((image) => image.data.length)).toEqual([
      ...big.map((image) => image.data.length),
      sized(10 * MiB - 7).data.length,
    ]);
    expect(state().attachImages('s5', [...big, sized(10 * MiB)])).toBeUndefined();

    // 读出来的不是可用的图片（空文件、不是 base64、格式不在白名单里）
    expect(
      state().attachImages('s4', [
        { data: '', mimeType: 'image/png' },
        { data: 'not base64!', mimeType: 'image/png' },
        { data: SHOT.data, mimeType: 'image/bmp' as ChatImage['mimeType'] },
      ])
    ).toBe('invalid');
    expect(state().draftImages.s4).toBeUndefined();
  });

  it('只有图片也能发：回显带图片，prompt 带上图片，文字与图片草稿都清空', async () => {
    const { store, api } = await setup();
    const state = () => store.getState();
    await state().selectSession('s1');
    state().attachImages('s1', [SHOT, PHOTO]);

    expect(await state().send('')).toBe(true);
    expect(api.prompt).toHaveBeenCalledWith({ sessionId: 's1', text: '', images: [SHOT, PHOTO] });
    expect(selectMessagesOf('s1')(state())).toEqual([
      expect.objectContaining({ role: 'user', text: '', images: [SHOT, PHOTO], optimistic: true }),
    ]);
    expect(state().draftImages).toEqual({});
    expect(selectStatusOf('s1')(state())).toBe('running');
  });

  it('文字加图片一起发；没有图片时 prompt 不带 images', async () => {
    const { store, api, emitEvent } = await setup();
    const state = () => store.getState();
    await state().selectSession('s1');
    state().setDraft('s1', '哪里不对？');
    state().attachImages('s1', [SHOT]);
    expect(await state().send('哪里不对？\n')).toBe(true);
    expect(api.prompt).toHaveBeenLastCalledWith({
      sessionId: 's1',
      text: '哪里不对？',
      images: [SHOT],
    });
    expect(state().drafts.s1).toBeUndefined();

    emitEvent(1, { type: 'message_end', role: 'user', text: `哪里不对？\n\n${RESIZED}` });
    emitEvent(2, { type: 'agent_settled', aborted: false });
    expect(selectMessagesOf('s1')(state())).toEqual([
      expect.objectContaining({ role: 'user', text: '哪里不对？', images: [SHOT] }),
    ]);
    expect(selectMessagesOf('s1')(state())[0]?.optimistic).toBeUndefined();

    expect(await state().send('只有文字')).toBe(true);
    expect(api.prompt.mock.calls.at(-1)?.[0]).toEqual({ sessionId: 's1', text: '只有文字' });
  });

  it('没有文字也没有图片时不发', async () => {
    const { store, api } = await setup();
    await store.getState().selectSession('s1');
    expect(await store.getState().send(' \n')).toBe(false);
    expect(api.prompt).not.toHaveBeenCalled();
  });

  it('发送失败：文字与图片都放回草稿', async () => {
    const { store, api } = await setup();
    const state = () => store.getState();
    await state().selectSession('s1');
    state().attachImages('s1', [SHOT]);
    api.prompt.mockResolvedValueOnce({ ok: false, error: '没有可用的模型' });

    expect(await state().send('看看这张')).toBe(false);
    expect(selectMessagesOf('s1')(state())).toEqual([]);
    expect(state().drafts.s1).toBe('看看这张');
    expect(selectDraftImagesOf('s1')(state())).toEqual([SHOT]);
    expect(state().runtimeBySession.s1?.error).toBe('没有可用的模型');

    // 只有图片：没有文字可放回，只放回图片
    api.prompt.mockResolvedValueOnce({ ok: false, error: '没有可用的模型' });
    state().setDraft('s1', '');
    expect(await state().send('')).toBe(false);
    expect(state().drafts).toEqual({});
    expect(selectDraftImagesOf('s1')(state())).toEqual([SHOT]);
  });

  it('发送失败时用户已经开始写新草稿：新的文字、新的图片都不被覆盖', async () => {
    const { store, api } = await setup();
    const state = () => store.getState();
    await state().selectSession('s1');
    state().attachImages('s1', [SHOT]);
    const answer = deferred<IpcResult>();
    api.prompt.mockReturnValueOnce(answer.promise);

    const sending = state().send('第一条');
    state().setDraft('s1', '新写的');
    state().attachImages('s1', [PHOTO]);
    answer.resolve({ ok: false, error: '没有可用的模型' });
    expect(await sending).toBe(false);

    expect(state().drafts.s1).toBe('新写的');
    expect(selectDraftImagesOf('s1')(state())).toEqual([PHOTO]);
  });
});

describe('createSessionsStore · 文档附件', () => {
  const DOC: ChatFile = { name: 'a.md', text: '# 标题' };
  const CSV: ChatFile = { name: 'b.csv', text: 'x,y' };

  it('带附件发送：prompt 与乐观回显都是拼好的正文，草稿附件清空', async () => {
    const { store, api } = await setup();
    const state = () => store.getState();
    await state().selectSession('s1');
    expect(await state().attachFiles('s1', [DOC, CSV])).toBeUndefined();
    expect(selectDraftFilesOf('s1')(state())).toEqual([DOC, CSV]);

    expect(await state().send('总结')).toBe(true);
    const text = '<file name="a.md">\n# 标题\n</file>\n<file name="b.csv">\nx,y\n</file>\n总结';
    expect(api.prompt).toHaveBeenCalledWith({ sessionId: 's1', text });
    expect(selectMessagesOf('s1')(state())).toEqual([
      expect.objectContaining({ role: 'user', text, optimistic: true }),
    ]);
    expect(state().draftFiles).toEqual({});
  });

  it('只有附件也能发；发送失败时附件放回草稿', async () => {
    const { store, api } = await setup();
    const state = () => store.getState();
    await state().selectSession('s1');
    await state().attachFiles('s1', [DOC]);
    api.prompt.mockResolvedValueOnce({ ok: false, error: '没有可用的模型' });
    expect(await state().send('')).toBe(false);
    expect(api.prompt).toHaveBeenCalledWith({
      sessionId: 's1',
      text: '<file name="a.md">\n# 标题\n</file>',
    });
    expect(selectDraftFilesOf('s1')(state())).toEqual([DOC]);
  });

  it('排队消息带着附件：发出时是拼好的正文，撤回编辑时附件回到草稿', async () => {
    const { store, api, emitEvent } = await setup();
    const state = () => store.getState();
    await state().selectSession('s1');
    await state().send('first');
    emitEvent(1, { type: 'message_end', role: 'user', text: 'first' });

    await state().attachFiles('s1', [DOC]);
    await state().send('second');
    const [queued] = selectQueueOf('s1')(state());
    expect(queued).toEqual(expect.objectContaining({ text: 'second', files: [DOC] }));
    expect(state().draftFiles).toEqual({});
    // 交给 pi 的是拼好的正文
    const handed = '<file name="a.md">\n# 标题\n</file>\nsecond';
    expect(api.steer).toHaveBeenLastCalledWith({ sessionId: 's1', text: handed });

    // 草稿里还有附件时不撤回
    await state().attachFiles('s1', [CSV]);
    expect(await state().recallQueued('s1', queued?.id ?? '')).toBe('draft-exists');
    state().removeDraftFile('s1', 0);
    api.takeBackQueued.mockResolvedValueOnce({ ok: true, texts: [handed] });
    expect(await state().recallQueued('s1', queued?.id ?? '')).toBe('recalled');
    expect(selectDraftFilesOf('s1')(state())).toEqual([DOC]);
    expect(state().drafts.s1).toBe('second');

    // 作为 prompt 发出时同样拼好正文
    emitEvent(2, { type: 'agent_settled', aborted: false });
    await state().send('second');
    expect(api.prompt).toHaveBeenLastCalledWith({ sessionId: 's1', text: handed });
  });

  it('超过个数上限的不加；合计字数放不下的存副本，草稿里换成路径说明', async () => {
    const { store, api } = await setup();
    const state = () => store.getState();
    const many = Array.from({ length: 12 }, (_, at) => ({ name: `${at}.txt`, text: 'x' }));
    expect(await state().attachFiles('s1', many)).toBe('count');
    expect(selectDraftFilesOf('s1')(state())).toHaveLength(10);
    expect(api.saveAttachment).not.toHaveBeenCalled();

    const half = { name: 'half.txt', text: 'x'.repeat(100_000) };
    expect(await state().attachFiles('s2', [half, half, DOC])).toBeUndefined();
    const s2 = selectDraftFilesOf('s2')(state());
    expect(s2.slice(0, 2)).toEqual([half, half]);
    expect(s2[2]?.name).toBe('a.md');
    expect(s2[2]?.text).toContain('path: /data/session-attachments/s2/0000-a.md');
    expect(api.saveAttachment).toHaveBeenLastCalledWith({
      sessionId: 's2',
      name: 'a.md',
      content: new TextEncoder().encode(DOC.text),
    });

    const big = { name: 'big.log', text: 'x'.repeat(250_000) };
    expect(await state().attachFiles('s3', [half, big, DOC])).toBeUndefined();
    const s3 = selectDraftFilesOf('s3')(state());
    expect(s3).toHaveLength(3);
    expect(s3[0]).toEqual(half);
    expect(s3[1]?.name).toBe('big.log');
    expect(s3[1]?.text).toContain('size: 250000 bytes');
    expect(s3[1]?.text).not.toContain('xxxx');
    expect(s3[2]).toEqual(DOC);
  });

  it('副本保存失败的不加，原因是 copy', async () => {
    const { store, api } = await setup();
    const state = () => store.getState();
    api.saveAttachment.mockResolvedValueOnce({ ok: false, error: 'disk full' });
    const big = { name: 'big.log', text: 'x'.repeat(250_000) };
    expect(await state().attachFiles('s1', [big, DOC])).toBe('copy');
    expect(selectDraftFilesOf('s1')(state())).toEqual([DOC]);
  });
});

describe('createSessionsStore · 推送与审批', () => {
  it('onEvent 经 reducer 归并；onSessionsChanged 重新拉该工作区的列表', async () => {
    const { store, api, emitEvent, emitChanged, setSessions } = await setup();
    emitEvent(1, { type: 'text_delta', delta: '你' });
    emitEvent(2, { type: 'text_delta', delta: '好' });
    expect(selectMessagesOf('s1')(store.getState())[0]?.text).toBe('你好');

    setSessions([summary('s1', { status: 'running', title: '新标题' })]);
    api.list.mockClear();
    emitChanged();
    emitChanged('ws-unrelated');
    await settle();

    expect(api.list).toHaveBeenCalledTimes(1);
    expect(store.getState().sessionsByWorkspace[WS]?.[0]?.title).toBe('新标题');
  });

  it('事件按调度攒批，一批只通知订阅者一次', async () => {
    const fake = fakeApi();
    const queued: Array<() => void> = [];
    const store = createSessionsStore(fake.api, { schedule: (flush) => queued.push(flush) });
    connectSessionsStore(store, fake.api);
    const listener = vi.fn();
    store.subscribe(listener);

    fake.emitEvent(1, { type: 'text_delta', delta: 'a' });
    fake.emitEvent(2, { type: 'text_delta', delta: 'b' });
    fake.emitEvent(3, { type: 'text_delta', delta: 'c' });
    expect(queued).toHaveLength(1);
    expect(listener).not.toHaveBeenCalled();

    queued[0]?.();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(selectMessagesOf('s1')(store.getState())[0]?.text).toBe('abc');
  });

  it('交错的后台增量每个会话只扫描一次历史，并保留首包消息 id 和末包水位', () => {
    const fake = fakeApi();
    const queued: Array<() => void> = [];
    const store = createSessionsStore(fake.api, { schedule: (flush) => queued.push(flush) });
    connectSessionsStore(store, fake.api);
    let scans = 0;
    const history = (sessionId: string) => [
      {
        id: 'old',
        sessionId,
        role: 'user' as const,
        text: '历史',
        createdAt: 1,
        streaming: false,
        toolCalls: [],
        get optimistic() {
          scans++;
          return undefined;
        },
      },
    ];
    const visible = history('s1');
    store.setState({
      activeSessionId: 's1',
      messagesBySession: { s1: visible, a: history('a'), b: history('b') },
    });
    for (let seq = 1; seq <= 8; seq++) {
      fake.emitEvent(seq, { type: 'thinking_delta', delta: `${seq}` }, 'a');
      fake.emitEvent(seq, { type: 'text_delta', delta: `${seq}` }, 'b');
      fake.emitEvent(seq, { type: 'text_delta', delta: '重复' }, 'b');
    }
    queued[0]?.();
    const { messagesBySession, runtimeBySession } = store.getState();
    expect(scans).toBe(2);
    expect(messagesBySession.s1).toBe(visible);
    expect(messagesBySession.a?.at(-1)).toMatchObject({ id: 'live-1', thinking: '12345678' });
    expect(messagesBySession.b?.at(-1)).toMatchObject({ id: 'live-1', text: '12345678' });
    expect(runtimeBySession.a).toMatchObject({ lastSeq: 8, activitySeq: 8 });
    expect(runtimeBySession.b).toMatchObject({ lastSeq: 8, activitySeq: 8 });

    fake.emitEvent(7, { type: 'text_delta', delta: '过期' }, 'b');
    fake.emitEvent(9, { type: 'text_delta', delta: '9' }, 'b');
    fake.emitEvent(10, { type: 'message_end', role: 'assistant', text: '权威正文' }, 'b');
    fake.emitEvent(11, { type: 'text_delta', delta: '新' }, 'b');
    fake.emitEvent(13, { type: 'text_delta', delta: '段' }, 'b');
    fake.emitEvent(12, { type: 'text_delta', delta: '乱序' }, 'b');
    queued[1]?.();
    expect(store.getState().messagesBySession.b?.slice(1)).toMatchObject([
      { id: 'live-1', text: '权威正文', streaming: false },
      { id: 'live-11', text: '新段', streaming: true },
    ]);
  });

  it('列表刷新以 Main 的状态为准，但不覆盖 prompt 在途会话的乐观 running', async () => {
    const { store, api, emitEvent, emitChanged } = await setup();
    await store.getState().selectSession('s1');
    emitEvent(1, { type: 'text_delta', delta: 'x' });
    expect(selectStatusOf('s1')(store.getState())).toBe('running');

    emitChanged();
    await settle();
    expect(selectStatusOf('s1')(store.getState())).toBe('idle');

    const pending = deferred<IpcResult>();
    api.prompt.mockReturnValueOnce(pending.promise);
    const sent = store.getState().send('hi');
    emitChanged();
    await settle();
    expect(selectStatusOf('s1')(store.getState())).toBe('running');
    pending.resolve({ ok: true });
    await sent;
  });

  it('列表里消失的选中会话被取消选中', async () => {
    const { store, emitChanged, setSessions } = await setup();
    await store.getState().selectSession('s1');
    setSessions([]);
    emitChanged();
    await settle();

    expect(store.getState().activeSessionId).toBeNull();
  });

  it('onApprovalRequest 入队；提交中保留请求并防重复，送达后出队', async () => {
    const { store, api, emitApproval } = await setup();
    const request: ApprovalRequest = {
      id: 'req-1',
      sessionId: 's1',
      kind: 'command',
      title: 'bash',
      detail: 'pnpm test',
      expiresAt: 0,
    };
    emitApproval(request);
    emitApproval(request);
    expect(store.getState().pendingApprovals.s1).toEqual([request]);
    expect(selectStatusOf('s1')(store.getState())).toBe('waiting-approval');

    const answer = deferred<IpcResult>();
    api.respondApproval.mockReturnValueOnce(answer.promise);
    const responding = store.getState().respondApproval('req-1', 'allowSession');
    expect(store.getState().pendingApprovals.s1).toEqual([request]);
    expect(store.getState().approvalSubmissions['req-1']).toEqual({ pending: true });
    await store.getState().respondApproval('req-1', 'deny');
    expect(api.respondApproval).toHaveBeenCalledTimes(1);
    expect(api.respondApproval).toHaveBeenCalledWith({
      sessionId: 's1',
      requestId: 'req-1',
      decision: 'allowSession',
    });
    answer.resolve({ ok: true });
    await responding;
    expect(store.getState().pendingApprovals.s1).toEqual([]);
    expect(store.getState().approvalSubmissions['req-1']).toBeUndefined();
    expect(selectStatusOf('s1')(store.getState())).toBe('running');
  });

  it('答复没送达且会话还在等待时保留请求、显示错误，并可重试', async () => {
    const { store, api, emitApproval } = await setup();
    const request: ApprovalRequest = {
      id: 'req-1',
      sessionId: 's1',
      kind: 'command',
      title: 'bash',
      detail: 'rm -rf dist',
      expiresAt: 0,
    };
    emitApproval(request);
    api.respondApproval.mockResolvedValueOnce({ ok: false, error: 'worker 不可用' });
    await store.getState().respondApproval('req-1', 'deny');

    expect(store.getState().pendingApprovals.s1).toEqual([request]);
    expect(store.getState().notice).toContain('worker 不可用');
    expect(store.getState().approvalSubmissions['req-1']).toEqual({
      pending: false,
      error: '审批答复没有送达：worker 不可用',
    });
    expect(selectStatusOf('s1')(store.getState())).toBe('waiting-approval');

    await store.getState().respondApproval('req-1', 'deny');
    expect(api.respondApproval).toHaveBeenCalledTimes(2);
    expect(store.getState().pendingApprovals.s1).toEqual([]);
    expect(store.getState().approvalSubmissions['req-1']).toBeUndefined();
  });

  it('请求过期或取消后不发送答复，取消后的迟到失败不复活请求', async () => {
    const { store, api, emitApproval, emitEvent } = await setup();
    const request: ApprovalRequest = {
      id: 'req-1',
      sessionId: 's1',
      kind: 'command',
      title: 'bash',
      detail: 'pnpm test',
      expiresAt: 1,
    };
    emitApproval(request);
    await store.getState().respondApproval(request.id, 'allow');
    await store.getState().respondApproval('missing', 'allow');
    expect(api.respondApproval).not.toHaveBeenCalled();

    emitApproval({ ...request, expiresAt: 0 });
    const answer = deferred<IpcResult>();
    api.respondApproval.mockReturnValueOnce(answer.promise);
    const responding = store.getState().respondApproval(request.id, 'allow');
    emitEvent(1, { type: 'agent_settled', aborted: true });
    answer.resolve({ ok: false, error: 'worker 已停止' });
    await responding;
    expect(store.getState().pendingApprovals.s1).toEqual([]);
    expect(store.getState().approvalSubmissions[request.id]).toBeUndefined();
    expect(selectStatusOf('s1')(store.getState())).toBe('idle');
    expect(store.getState().notice).toBeNull();
    await store.getState().respondApproval(request.id, 'allow');
    expect(api.respondApproval).toHaveBeenCalledTimes(1);
  });

  it('abort 转发给选中的会话', async () => {
    const { store, api } = await setup();
    await store.getState().abort();
    expect(api.abort).not.toHaveBeenCalled();

    await store.getState().selectSession('s1');
    await store.getState().abort();
    expect(api.abort).toHaveBeenCalledWith('s1');
  });

  it('断开连接后不再接收推送', async () => {
    const { disconnect, listenerCount } = await setup();
    expect(listenerCount()).toBe(3);
    disconnect();
    expect(listenerCount()).toBe(0);
  });
});

describe('createSessionsStore · 模型选择', () => {
  it('setSessionModel 乐观更新：先换上新模型，成功后以 Main 的记录为准', async () => {
    const { store, api } = await setup([summary('s1', { model: OPUS })]);
    const answer = deferred<IpcResult<{ session: SessionSummary }>>();
    api.setModel.mockReturnValueOnce(answer.promise);

    const switching = store.getState().setSessionModel('s1', GPT);
    expect(api.setModel).toHaveBeenCalledWith({ sessionId: 's1', model: GPT });
    expect(store.getState().sessionsByWorkspace[WS]?.[0]?.model).toEqual(GPT);

    const fromMain = summary('s1', { model: GPT, updatedAt: 30 });
    answer.resolve({ ok: true, session: fromMain });
    expect(await switching).toEqual({ ok: true, session: fromMain });
    expect(store.getState().sessionsByWorkspace[WS]?.[0]).toEqual(fromMain);
    expect(store.getState().lastModelByWorkspace[WS]).toEqual(GPT);
  });

  it('setSessionModel 失败时回滚到原来的模型、提示原因，并按 Main 重新拉列表', async () => {
    const { store, api } = await setup([summary('s1', { model: OPUS })]);
    api.list.mockClear();
    api.setModel.mockResolvedValueOnce({ ok: false, error: '模型服务「OpenAI」已停用' });

    const result = await store.getState().setSessionModel('s1', GPT);
    expect(result).toEqual({ ok: false, error: '模型服务「OpenAI」已停用' });
    expect(store.getState().sessionsByWorkspace[WS]?.[0]?.model).toEqual(OPUS);
    expect(store.getState().notice).toBe('切换模型失败：模型服务「OpenAI」已停用');
    expect(api.list).toHaveBeenCalledWith(WS, { includeArchived: true });
    expect(store.getState().lastModelByWorkspace[WS]).toBeUndefined();
  });

  it('setSessionModel 在会话运行中或消息在途时不发请求', async () => {
    const { store, api, emitEvent } = await setup([summary('s1', { model: OPUS })]);
    await store.getState().selectSession('s1');
    const prompt = deferred<IpcResult>();
    api.prompt.mockReturnValueOnce(prompt.promise);
    const sending = store.getState().send('hello');

    const refused = { ok: false, error: expect.stringContaining('等本轮结束') };
    expect(await store.getState().setSessionModel('s1', GPT)).toEqual(refused);
    prompt.resolve({ ok: true });
    await sending;
    emitEvent(1, { type: 'message_end', role: 'user', text: 'hello' });
    expect(await store.getState().setSessionModel('s1', GPT)).toEqual(refused);

    expect(api.setModel).not.toHaveBeenCalled();
    expect(store.getState().sessionsByWorkspace[WS]?.[0]?.model).toEqual(OPUS);
  });

  it('切换在途时列表刷新不会把模型改回去', async () => {
    const { store, api, emitChanged } = await setup([summary('s1', { model: OPUS })]);
    const answer = deferred<IpcResult<{ session: SessionSummary }>>();
    api.setModel.mockReturnValueOnce(answer.promise);
    const switching = store.getState().setSessionModel('s1', GPT);

    // Main 还没回包：列表里仍是旧模型
    emitChanged();
    await settle();
    expect(store.getState().sessionsByWorkspace[WS]?.[0]?.model).toEqual(GPT);

    answer.resolve({ ok: true, session: summary('s1', { model: GPT, updatedAt: 30 }) });
    await switching;
    expect(store.getState().sessionsByWorkspace[WS]?.[0]?.model).toEqual(GPT);
  });

  it('loadModelOptions 读可选模型与该工作区上次用过的模型；失败时保留已有列表并记下原因', async () => {
    const { store, api } = await setup();
    api.modelOptions.mockResolvedValueOnce({ ok: true, providers: PROVIDERS, lastUsed: OPUS });
    await store.getState().loadModelOptions();
    expect(api.modelOptions).toHaveBeenLastCalledWith({ workspaceId: WS });
    expect(store.getState().modelProviders).toEqual(PROVIDERS);
    expect(store.getState().lastModelByWorkspace[WS]).toEqual(OPUS);

    api.modelOptions.mockResolvedValueOnce({ ok: false, error: 'agent worker 未就绪' });
    await store.getState().loadModelOptions();
    expect(store.getState().modelProviders).toEqual(PROVIDERS);
    expect(store.getState().modelOptionsError).toBe('agent worker 未就绪');
  });

  it('loadModelOptions 丢弃晚到的旧回包', async () => {
    const { store, api } = await setup();
    const slow = deferred<IpcResult<ModelOptions>>();
    api.modelOptions.mockReturnValueOnce(slow.promise);
    const first = store.getState().loadModelOptions();
    api.modelOptions.mockResolvedValueOnce({ ok: true, providers: [] });
    await store.getState().loadModelOptions();
    slow.resolve({ ok: true, providers: PROVIDERS });
    await first;
    expect(store.getState().modelProviders).toEqual([]);
  });

  it('不同项目的模型选项并发加载，各自保留记忆模型且不切换工作区', async () => {
    const { store, api } = await setup();
    const first = deferred<IpcResult<ModelOptions>>();
    api.modelOptions.mockReturnValueOnce(first.promise);
    const loading = store.getState().loadModelOptions(WS);
    api.modelOptions.mockResolvedValueOnce({ ok: true, providers: [], lastUsed: GPT });
    await store.getState().loadModelOptions('ws-2');
    first.resolve({ ok: true, providers: PROVIDERS, lastUsed: OPUS });
    await loading;

    expect(store.getState().lastModelByWorkspace).toEqual({ [WS]: OPUS, 'ws-2': GPT });
    expect(store.getState().modelProviders).toEqual([]);
    expect(store.getState().workspaceId).toBe(WS);
  });

  it('createSession 带上选的模型，并记作该工作区上次用过的模型', async () => {
    const { store, api } = await setup([]);
    api.create.mockImplementationOnce(async (input) => ({
      ok: true as const,
      session: summary('s9', { ...input, model: GPT }),
    }));
    const result = await store.getState().createSession('worker', GPT);
    expect(api.create).toHaveBeenCalledWith({ workspaceId: WS, roleId: 'worker', model: GPT });
    expect(result.ok).toBe(true);
    expect(store.getState().lastModelByWorkspace[WS]).toEqual(GPT);
  });

  it('setApprovalMode 乐观更新：先换上新档位，成功后以 Main 的记录为准', async () => {
    const { store, api } = await setup();
    const answer = deferred<IpcResult<{ session: SessionSummary }>>();
    api.setApprovalMode.mockReturnValueOnce(answer.promise);

    const switching = store.getState().setApprovalMode('s1', 'full');
    expect(api.setApprovalMode).toHaveBeenCalledWith({ sessionId: 's1', mode: 'full' });
    expect(store.getState().sessionsByWorkspace[WS]?.[0]?.approvalMode).toBe('full');

    answer.resolve({ ok: true, session: summary('s1', { approvalMode: 'full', updatedAt: 30 }) });
    expect(await switching).toMatchObject({ ok: true });
    expect(store.getState().sessionsByWorkspace[WS]?.[0]).toMatchObject({
      approvalMode: 'full',
      updatedAt: 30,
    });
    expect(store.getState().notice).toBeNull();
  });

  it('setApprovalMode 失败时回滚到原来的档位、提示原因，并按 Main 重新拉列表', async () => {
    const { store, api } = await setup([summary('s1', { approvalMode: 'supervised' })]);
    api.list.mockClear();
    api.setApprovalMode.mockResolvedValueOnce({ ok: false, error: '会话不存在' });

    const result = await store.getState().setApprovalMode('s1', 'full');
    expect(result).toEqual({ ok: false, error: '会话不存在' });
    expect(store.getState().sessionsByWorkspace[WS]?.[0]?.approvalMode).toBe('supervised');
    expect(store.getState().notice).toBe('切换审批档位失败：会话不存在');
    expect(api.list).toHaveBeenCalledWith(WS, { includeArchived: true });

    api.setApprovalMode.mockRejectedValueOnce(new Error('IPC 断开'));
    expect(await store.getState().setApprovalMode('s1', 'auto-edits')).toEqual({
      ok: false,
      error: 'IPC 断开',
    });
    expect(store.getState().sessionsByWorkspace[WS]?.[0]?.approvalMode).toBe('supervised');
  });

  it('setApprovalMode 运行中、等审批时也照样切（与换模型不同）', async () => {
    const { store, api, emitEvent, emitApproval } = await setup();
    await store.getState().selectSession('s1');
    await store.getState().send('long task');
    emitEvent(1, { type: 'message_end', role: 'user', text: 'long task' });
    expect(selectStatusOf('s1')(store.getState())).toBe('running');
    expect(await store.getState().setApprovalMode('s1', 'full')).toMatchObject({ ok: true });

    emitApproval({
      id: 'req-1',
      sessionId: 's1',
      kind: 'command',
      title: 'bash',
      detail: 'git push',
      expiresAt: 0,
    });
    expect(selectStatusOf('s1')(store.getState())).toBe('waiting-approval');
    expect(await store.getState().setApprovalMode('s1', 'supervised')).toMatchObject({ ok: true });
    expect(api.setApprovalMode.mock.calls).toEqual([
      [{ sessionId: 's1', mode: 'full' }],
      [{ sessionId: 's1', mode: 'supervised' }],
    ]);
  });

  it('切换审批档位在途时列表刷新不会把档位改回去；连着切只认最后一次回包', async () => {
    const { store, api, emitChanged } = await setup([
      summary('s1', { approvalMode: 'supervised' }),
    ]);
    const first = deferred<IpcResult<{ session: SessionSummary }>>();
    const second = deferred<IpcResult<{ session: SessionSummary }>>();
    api.setApprovalMode.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const toAutoEdits = store.getState().setApprovalMode('s1', 'auto-edits');
    const toFull = store.getState().setApprovalMode('s1', 'full');
    // Main 还没回包：列表里仍是旧档位
    emitChanged();
    await settle();
    expect(store.getState().sessionsByWorkspace[WS]?.[0]?.approvalMode).toBe('full');

    second.resolve({ ok: true, session: summary('s1', { approvalMode: 'full' }) });
    await toFull;
    // 先发的那次晚到且失败：不回滚、不提示，以最后一次为准
    first.resolve({ ok: false, error: '迟到的失败' });
    await toAutoEdits;
    expect(store.getState().sessionsByWorkspace[WS]?.[0]?.approvalMode).toBe('full');
    expect(store.getState().notice).toBeNull();
  });

  it('setApprovalMode 找不到会话时不发请求', async () => {
    const { store, api } = await setup();
    expect(await store.getState().setApprovalMode('ghost', 'full')).toEqual({
      ok: false,
      error: '会话不存在',
    });
    expect(api.setApprovalMode).not.toHaveBeenCalled();
  });

  it('输入框胶囊与状态栏共用一个模型选择器', async () => {
    const { store } = await setup();
    store.getState().openModelPicker('s1');
    expect(store.getState().modelPickerFor).toBe('s1');
    store.getState().closeModelPicker();
    expect(store.getState().modelPickerFor).toBeNull();
  });
});

describe('createSessionsStore · queue while running', () => {
  const SHOT: ChatImage = { data: 'iVBORw0KGgo=', mimeType: 'image/png' };

  /** s1 selected and running a first turn */
  async function running(initial?: SessionSummary[]) {
    const env = await setup(initial);
    await env.store.getState().selectSession('s1');
    await env.store.getState().send('first');
    env.emitEvent(1, { type: 'message_end', role: 'user', text: 'first' });
    return env;
  }

  const texts = (store: Awaited<ReturnType<typeof running>>['store']) =>
    selectQueueOf('s1')(store.getState()).map((item) => item.text);

  it('queues text with the draft images and clears the draft', async () => {
    const { store, api } = await running();
    store.getState().attachImages('s1', [SHOT]);
    expect(await store.getState().send('look at this')).toBe(true);
    expect(selectQueueOf('s1')(store.getState())).toEqual([
      expect.objectContaining({ text: 'look at this', images: [SHOT] }),
    ]);
    expect(store.getState().draftImages.s1).toBeUndefined();
    expect(api.prompt).toHaveBeenCalledTimes(1);
  });

  it('drains the queue in order, one prompt per settled turn', async () => {
    const { store, api, emitEvent } = await running();
    // 交出失败的留在本地，本轮结束后按顺序作为 prompt 发出
    api.steer.mockResolvedValue({ ok: false, error: 'busy' });
    await store.getState().send('second');
    await store.getState().send('third');

    emitEvent(2, { type: 'agent_settled', aborted: false });
    await settle();
    expect(api.prompt).toHaveBeenCalledTimes(2);
    expect(api.prompt).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'second' });
    expect(texts(store)).toEqual(['third']);
    expect(selectStatusOf('s1')(store.getState())).toBe('running');

    emitEvent(3, { type: 'message_end', role: 'user', text: 'second' });
    // 新回合开始后再次尝试交出，等它失败回到本地
    await settle();
    emitEvent(4, { type: 'agent_settled', aborted: false });
    await settle();
    expect(api.prompt).toHaveBeenCalledTimes(3);
    expect(api.prompt).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'third' });
    expect(texts(store)).toEqual([]);
  });

  it('一次停止冻结已排批和迟到的思考、正文，其他会话不受影响', async () => {
    const env = fakeApi([summary('s1'), summary('s2')]);
    let flush = () => {};
    const store = createSessionsStore(env.api, {
      schedule: (next) => {
        flush = next;
      },
    });
    connectSessionsStore(store, env.api);
    store.getState().setWorkspace(WS);
    await settle();
    await store.getState().selectSession('s1');
    await store.getState().send('第一轮');
    env.emitEvent(1, { type: 'message_end', role: 'user', text: '第一轮' });
    env.emitEvent(2, { type: 'thinking_delta', delta: '已显示' });
    env.emitEvent(3, { type: 'text_delta', delta: '半句' });
    flush();
    env.emitEvent(4, { type: 'text_delta', delta: '已排批' });
    env.setSessions([summary('s1', { status: 'running' }), summary('s2')]);
    const ack = deferred<IpcResult>();
    env.api.abort.mockReturnValueOnce(ack.promise);
    const stopped = store.getState().abort();
    expect(store.getState().stopping.s1).toBe(true);
    env.emitEvent(5, { type: 'thinking_delta', delta: '迟到' });
    env.emitEvent(6, {
      type: 'message_end',
      role: 'assistant',
      text: '完整回复',
      stopReason: 'stop',
    });
    env.emitEvent(1, { type: 'text_delta', delta: '正常' }, 's2');
    flush();
    expect(selectMessagesOf('s1')(store.getState()).at(-1)).toMatchObject({
      text: '半句',
      thinking: '已显示',
    });
    expect(selectMessagesOf('s2')(store.getState()).at(-1)?.text).toBe('正常');
    ack.resolve({ ok: true });
    await stopped;
    await store.getState().abort();
    expect(env.api.abort).toHaveBeenCalledTimes(1);
    expect(store.getState().stopping.s1).toBe(true);
    env.emitEvent(7, { type: 'agent_settled', aborted: true });
    flush();
    expect(store.getState().stopping.s1).toBeUndefined();
    await store.getState().send('第二轮');
    env.emitEvent(6, { type: 'text_delta', delta: '重复旧包' });
    env.emitEvent(8, { type: 'message_end', role: 'user', text: '第二轮' });
    env.emitEvent(9, { type: 'text_delta', delta: '新回复' });
    flush();
    expect(selectMessagesOf('s1')(store.getState()).at(-1)?.text).toBe('新回复');
  });

  it('显式停止保留队列，手动继续后仍能自动派送', async () => {
    const { store, api, emitEvent } = await running();
    await store.getState().send('second');
    await store.getState().abort();
    emitEvent(2, { type: 'agent_settled', aborted: true });
    await settle();
    expect(api.prompt).toHaveBeenCalledTimes(1);
    expect(texts(store)).toEqual(['second']);
    await store.getState().steer('s1');
    expect(api.prompt).toHaveBeenCalledTimes(2);
    expect(api.prompt).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'second' });
    expect(texts(store)).toEqual([]);

    await store.getState().send('third');
    expect(texts(store)).toEqual(['third']);
    emitEvent(3, { type: 'error', source: 'host', message: 'boom' });
    emitEvent(4, { type: 'agent_settled', aborted: false });
    await settle();
    expect(api.prompt).toHaveBeenCalledTimes(3);
    expect(api.prompt).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'third' });
    expect(texts(store)).toEqual([]);
  });

  it('停止未送达时继续显示本轮输出，提示失败并允许重试', async () => {
    const { store, api, emitEvent } = await running([summary('s1', { status: 'running' })]);
    api.abort.mockResolvedValueOnce({ ok: false, error: 'worker unavailable' });
    await store.getState().abort();
    expect(store.getState().notice).toContain('worker unavailable');
    expect(store.getState().stopping.s1).toBeUndefined();
    emitEvent(2, { type: 'text_delta', delta: '仍在回复' });
    expect(selectMessagesOf('s1')(store.getState()).at(-1)?.text).toBe('仍在回复');
    await store.getState().abort();
    expect(api.abort).toHaveBeenCalledTimes(2);
    emitEvent(3, { type: 'agent_settled', aborted: true });
    expect(selectStatusOf('s1')(store.getState())).toBe('idle');
  });

  it('drains exactly once when settled arrives before the prompt acknowledgement', async () => {
    const { store, api, emitEvent } = await setup();
    await store.getState().selectSession('s1');
    const ack = deferred<IpcResult>();
    api.prompt.mockReturnValueOnce(ack.promise);
    const first = store.getState().send('first');
    await store.getState().send('second');
    await store.getState().send('third');
    emitEvent(1, { type: 'message_end', role: 'user', text: 'first' });
    emitEvent(2, { type: 'agent_settled', aborted: false });
    expect(api.prompt).toHaveBeenCalledTimes(1);
    ack.resolve({ ok: true });
    await first;
    expect(api.prompt).toHaveBeenCalledTimes(2);
    expect(texts(store)).toEqual(['third']);
    emitEvent(2, { type: 'agent_settled', aborted: false });
    await settle();
    expect(api.prompt).toHaveBeenCalledTimes(2);
  });

  it('停止后迟到的 prompt 回执不自动派送，明确发送时保留原顺序', async () => {
    const { store, api, emitEvent } = await setup();
    await store.getState().selectSession('s1');
    const ack = deferred<IpcResult>();
    api.prompt.mockReturnValueOnce(ack.promise);
    const first = store.getState().send('first');
    await store.getState().send('second');
    await store.getState().send('third');
    await store.getState().abort();
    emitEvent(1, { type: 'agent_settled', aborted: true });
    ack.resolve({ ok: true });
    await first;
    expect(api.prompt).toHaveBeenCalledTimes(1);
    expect(texts(store)).toEqual(['second', 'third']);
    await store.getState().send('fourth');
    expect(api.prompt).toHaveBeenCalledTimes(2);
    expect(api.prompt).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'second' });
    expect(texts(store)).toEqual(['third', 'fourth']);
  });

  it('stale aborted events do not disturb a newer active queue', async () => {
    const { store, api, emitEvent } = await running();
    await store.getState().send('second');
    emitEvent(3, { type: 'text_delta', delta: 'reply' });
    emitEvent(2, { type: 'agent_settled', aborted: true });
    emitEvent(4, { type: 'agent_settled', aborted: false });
    await settle();
    // 过期的中断结算没把已交出项恢复为本地项；正常结算视为已交付
    expect(api.prompt).toHaveBeenCalledTimes(1);
    expect(texts(store)).toEqual([]);
  });

  const isHanded = (store: Awaited<ReturnType<typeof running>>['store']) =>
    selectQueueOf('s1')(store.getState()).map((item) => item.handed !== undefined);

  it('运行中按 Enter：交给 pi，模型读到后移出队列并作为普通用户消息显示', async () => {
    const { store, api, emitEvent } = await running();
    await store.getState().send('second');
    expect(api.steer).toHaveBeenCalledWith({ sessionId: 's1', text: 'second' });
    expect(isHanded(store)).toEqual([true]);

    emitEvent(2, { type: 'message_end', role: 'user', text: 'second' });
    expect(texts(store)).toEqual([]);
    expect(api.prompt).toHaveBeenCalledTimes(1);
    expect(
      selectMessagesOf('s1')(store.getState()).filter((message) => message.role === 'user')
    ).toEqual([
      expect.objectContaining({ text: 'first' }),
      expect.objectContaining({ text: 'second' }),
    ]);
  });

  it('运行中连续排队多条带图消息：经 steer 交出后，message_end 确认上屏准确保留各自图片并去掉提示行', async () => {
    const photo: ChatImage = { data: '/9j/4AAQ', mimeType: 'image/jpeg' };
    const { store, api, emitEvent } = await running();

    // 连续排队两条正文相同但配图不同的消息，以及第三条带多张图的消息
    store.getState().attachImages('s1', [SHOT]);
    await store.getState().send('如图');
    store.getState().attachImages('s1', [photo]);
    await store.getState().send('如图');
    store.getState().attachImages('s1', [SHOT, photo]);
    await store.getState().send('再看这两张');

    expect(api.steer.mock.calls).toEqual([
      [{ sessionId: 's1', text: '如图', images: [SHOT] }],
      [{ sessionId: 's1', text: '如图', images: [photo] }],
      [{ sessionId: 's1', text: '再看这两张', images: [SHOT, photo] }],
    ]);
    expect(isHanded(store)).toEqual([true, true, true]);

    // 分别覆盖带 pi 图片提示行与原样文本的 message_end 确认
    emitEvent(2, {
      type: 'message_end',
      role: 'user',
      text: '如图\n\n[Image: original 2000x1000, displayed at 1000x500.]',
    });
    emitEvent(3, { type: 'message_end', role: 'user', text: '如图' });
    emitEvent(4, {
      type: 'message_end',
      role: 'user',
      text: '再看这两张\n\n[Image converted from image/webp to image/png.]',
    });

    expect(selectQueueOf('s1')(store.getState())).toEqual([]);
    const users = selectMessagesOf('s1')(store.getState()).filter(
      (message) => message.role === 'user'
    );
    expect(users).toHaveLength(4);
    expect(users[0]).toMatchObject({ text: 'first' });
    expect(users[0]?.images).toBeUndefined();
    expect(users[1]).toMatchObject({ text: '如图', images: [SHOT] });
    expect(users[2]).toMatchObject({ text: '如图', images: [photo] });
    expect(users[3]).toMatchObject({ text: '再看这两张', images: [SHOT, photo] });
  });

  it('同批攒批到达的多条 message_end（含纯图片消息）也能按序逐条保留各自图片', async () => {
    const photo: ChatImage = { data: '/9j/4AAQ', mimeType: 'image/jpeg' };
    const fake = fakeApi();
    const flushes: Array<() => void> = [];
    const store = createSessionsStore(fake.api, {
      schedule: (flush) => flushes.push(flush),
      now: () => 100,
    });
    connectSessionsStore(store, fake.api);
    store.getState().setWorkspace(WS);
    await settle();
    await store.getState().selectSession('s1');
    await store.getState().send('first');
    fake.emitEvent(1, { type: 'message_end', role: 'user', text: 'first' });
    for (const flush of flushes.splice(0)) flush();

    // 连续排队：第一条纯图片，第二条带图带字
    store.getState().attachImages('s1', [SHOT]);
    await store.getState().send('');
    store.getState().attachImages('s1', [photo]);
    await store.getState().send('补充说明');
    expect(isHanded(store)).toEqual([true, true]);

    // 两条 message_end 在同一批事件里一起冲刷
    fake.emitEvent(2, {
      type: 'message_end',
      role: 'user',
      text: '[Image: original 2000x1000, displayed at 1000x500.]',
    });
    fake.emitEvent(3, {
      type: 'message_end',
      role: 'user',
      text: '补充说明\n\n[Image: original 1200x800, displayed at 1000x667.]',
    });
    for (const flush of flushes.splice(0)) flush();

    expect(selectQueueOf('s1')(store.getState())).toEqual([]);
    const users = selectMessagesOf('s1')(store.getState()).filter(
      (message) => message.role === 'user'
    );
    expect(users).toHaveLength(3);
    expect(users[1]).toMatchObject({ text: '', images: [SHOT] });
    expect(users[2]).toMatchObject({ text: '补充说明', images: [photo] });
  });

  it('`/` 开头的命令运行中不交出，本轮结束后作为 prompt 发出', async () => {
    const { store, api, emitEvent } = await running();
    await store.getState().send('/compact');
    expect(api.steer).not.toHaveBeenCalled();
    expect(isHanded(store)).toEqual([false]);
    emitEvent(2, { type: 'agent_settled', aborted: false });
    await settle();
    expect(api.prompt).toHaveBeenLastCalledWith({ sessionId: 's1', text: '/compact' });
  });

  it('正常结算：剩下的已交出项视为已交付并移除', async () => {
    const { store, api, emitEvent } = await running();
    await store.getState().send('second');
    await store.getState().send('third');
    emitEvent(2, { type: 'message_end', role: 'user', text: 'second' });
    expect(texts(store)).toEqual(['third']);
    emitEvent(3, { type: 'agent_settled', aborted: false });
    await settle();
    expect(texts(store)).toEqual([]);
    expect(api.prompt).toHaveBeenCalledTimes(1);
  });

  it('中断结算：已交出项恢复为本地项，队首作为 prompt 发出，其余在新回合开始后再交出', async () => {
    const { store, api, emitEvent } = await running();
    await store.getState().send('second');
    await store.getState().send('third');
    expect(isHanded(store)).toEqual([true, true]);
    emitEvent(2, { type: 'agent_settled', aborted: true });
    await settle();
    expect(api.prompt).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'second' });
    expect(texts(store)).toEqual(['third']);
    expect(isHanded(store)).toEqual([false]);

    emitEvent(3, { type: 'message_end', role: 'user', text: 'second' });
    await settle();
    expect(api.steer).toHaveBeenCalledTimes(3);
    expect(api.steer).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'third' });
    expect(isHanded(store)).toEqual([true]);
  });

  // 列表快照给 running：停止后的兜底 loadSessions 不会在结算前就把会话当成 idle 发出队首
  it('立即发送：草稿排到队尾，全部交出后打断本轮，结算后接着发出', async () => {
    const { store, api, emitEvent } = await running([summary('s1', { status: 'running' })]);
    api.steer.mockResolvedValueOnce({ ok: false, error: 'busy' });
    await store.getState().send('second');
    expect(isHanded(store)).toEqual([false]);
    store.getState().setDraft('s1', 'also check docs');

    expect(await store.getState().steer('s1')).toBe(true);
    expect(store.getState().drafts.s1).toBeUndefined();
    expect(api.abort).toHaveBeenCalledWith('s1');
    expect(texts(store)).toEqual(['second', 'also check docs']);

    emitEvent(2, { type: 'agent_settled', aborted: true });
    await settle();
    expect(api.prompt).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'second' });
    expect(texts(store)).toEqual(['also check docs']);
  });

  it('立即发送：队列和草稿都为空时返回 false', async () => {
    const { store, api } = await running([summary('s1', { status: 'running' })]);
    expect(await store.getState().steer('s1')).toBe(false);
    expect(api.abort).not.toHaveBeenCalled();
  });

  it('立即发送：停止失败时返回 false 并提示错误', async () => {
    const { store, api } = await running([summary('s1', { status: 'running' })]);
    await store.getState().send('second');
    api.abort.mockResolvedValueOnce({ ok: false, error: 'gone' });
    expect(await store.getState().steer('s1')).toBe(false);
    expect(texts(store)).toEqual(['second']);
    expect(store.getState().notice).toContain('gone');
  });

  const toolStart = { type: 'tool_start', toolCallId: 'c1', toolName: 'bash', args: {} } as const;

  it('工具执行中立即发送：不打断，消息已交给 pi', async () => {
    const { store, api, emitEvent } = await running([summary('s1', { status: 'running' })]);
    emitEvent(2, toolStart);
    store.getState().setDraft('s1', 'second');
    expect(await store.getState().steer('s1')).toBe(true);
    expect(api.abort).not.toHaveBeenCalled();
    expect(api.steer).toHaveBeenCalledWith({ sessionId: 's1', text: 'second' });
    expect(isHanded(store)).toEqual([true]);
  });

  it('等审批时立即发送：立刻打断', async () => {
    const { store, api, emitEvent, emitApproval } = await running([
      summary('s1', { status: 'running' }),
    ]);
    await store.getState().send('second');
    emitEvent(2, toolStart);
    emitApproval({
      id: 'req-1',
      sessionId: 's1',
      kind: 'command',
      title: 'bash',
      detail: 'pnpm test',
      expiresAt: 0,
    });
    expect(selectStatusOf('s1')(store.getState())).toBe('waiting-approval');
    expect(await store.getState().steer('s1')).toBe(true);
    expect(api.abort).toHaveBeenCalledWith('s1');
  });

  it('worker 会话立即发送：交出但不打断', async () => {
    const { store, api } = await running([summary('s1', { dispatchId: 'd1' })]);
    await store.getState().send('second');
    expect(await store.getState().steer('s1')).toBe(true);
    expect(api.steer).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'second' });
    expect(api.abort).not.toHaveBeenCalled();
  });

  it('sends a queued message as a prompt when the session is idle', async () => {
    const { store, api, emitEvent } = await running();
    api.steer.mockResolvedValueOnce({ ok: false, error: 'busy' });
    await store.getState().send('second');
    // A rejected prompt puts it back and leaves the session idle; it is not retried by itself
    api.prompt.mockResolvedValueOnce({ ok: false, error: 'gone' });
    emitEvent(2, { type: 'agent_settled', aborted: false });
    await settle();
    expect(texts(store)).toEqual(['second']);
    expect(await store.getState().steer('s1')).toBe(true);
    await settle();
    expect(api.prompt).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'second' });
    expect(texts(store)).toEqual([]);
  });

  it('撤回全部：只有本地项时不去宿主撤回，文字逐行放在草稿之前，图片并入草稿', async () => {
    const { store, api } = await setup();
    await store.getState().selectSession('s1');
    // 第一条的回显还没确认（回合没开始），排队的都是本地项
    await store.getState().send('first');
    await store.getState().send('second');
    store.getState().attachImages('s1', [SHOT]);
    await store.getState().send('third');
    store.getState().setDraft('s1', 'draft');
    expect(api.steer).not.toHaveBeenCalled();

    expect(await store.getState().recallAllQueued('s1')).toBe('recalled');
    expect(api.takeBackQueued).not.toHaveBeenCalled();
    expect(texts(store)).toEqual([]);
    expect(store.getState().drafts.s1).toBe('second\nthird\ndraft');
    expect(store.getState().draftImages.s1).toEqual([SHOT]);
  });

  it('撤回全部：有已交出项时先去宿主撤回，按返回原文恢复，没返回的视为已交付', async () => {
    const { store, api } = await running();
    await store.getState().send('second');
    await store.getState().send('third');
    api.takeBackQueued.mockResolvedValueOnce({ ok: true, texts: ['third'] });
    expect(await store.getState().recallAllQueued('s1')).toBe('recalled');
    expect(api.takeBackQueued).toHaveBeenCalledWith('s1');
    expect(texts(store)).toEqual([]);
    expect(store.getState().drafts.s1).toBe('third');
  });

  it('撤回全部：宿主撤回失败时提示，不改动队列', async () => {
    const { store, api } = await running();
    await store.getState().send('second');
    api.takeBackQueued.mockResolvedValueOnce({ ok: false, error: 'gone' });
    expect(await store.getState().recallAllQueued('s1')).toBe('failed');
    expect(texts(store)).toEqual(['second']);
    expect(isHanded(store)).toEqual([true]);
    expect(store.getState().notice).toContain('gone');
  });

  it('撤回全部：合并后超出图片上限时不撤回', async () => {
    const { store } = await setup();
    await store.getState().selectSession('s1');
    await store.getState().send('first');
    store.getState().attachImages('s1', [SHOT]);
    await store.getState().send('second');
    store.getState().attachImages(
      's1',
      Array.from({ length: MAX_CHAT_IMAGES }, () => SHOT)
    );
    expect(await store.getState().recallAllQueued('s1')).toBe('too-many');
    expect(texts(store)).toEqual(['second']);
    expect(store.getState().draftImages.s1).toHaveLength(MAX_CHAT_IMAGES);
  });

  it('删除已交出的一条：先撤回，其余项重新交出', async () => {
    const { store, api } = await running();
    await store.getState().send('second');
    await store.getState().send('third');
    api.takeBackQueued.mockResolvedValueOnce({ ok: true, texts: ['second', 'third'] });
    const [second] = selectQueueOf('s1')(store.getState());
    await store.getState().removeQueued('s1', second?.id ?? '');
    expect(api.takeBackQueued).toHaveBeenCalledWith('s1');
    expect(texts(store)).toEqual(['third']);
    await settle();
    expect(api.steer).toHaveBeenCalledTimes(3);
    expect(api.steer).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'third' });
    expect(isHanded(store)).toEqual([true]);
  });

  it('撤回编辑已交出的一条：先撤回，放进草稿，其余项重新交出', async () => {
    const { store, api } = await running();
    await store.getState().send('second');
    await store.getState().send('third');
    api.takeBackQueued.mockResolvedValueOnce({ ok: true, texts: ['second', 'third'] });
    const [second] = selectQueueOf('s1')(store.getState());
    expect(await store.getState().recallQueued('s1', second?.id ?? '')).toBe('recalled');
    expect(store.getState().drafts.s1).toBe('second');
    expect(texts(store)).toEqual(['third']);
    await settle();
    expect(api.steer).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'third' });
    expect(isHanded(store)).toEqual([true]);
  });

  it('原地编辑已交出的一条：先撤回并暂停交出，保存后保留原排队顺序并重新按序交出', async () => {
    const { store, api } = await running();
    await store.getState().send('second');
    await store.getState().send('third');
    await store.getState().send('fourth');
    api.takeBackQueued.mockResolvedValueOnce({ ok: true, texts: ['second', 'third', 'fourth'] });
    const [, third] = selectQueueOf('s1')(store.getState());

    expect(await store.getState().startEditingQueued('s1', third?.id ?? '')).toBe(true);
    expect(store.getState().editingQueuedBySession.s1).toBe(third?.id);
    expect(isHanded(store)).toEqual([false, false, false]);

    // 编辑期间新发送的排队消息也不提前交出，立即发送同样阻塞
    await store.getState().send('fifth');
    expect(isHanded(store)).toEqual([false, false, false, false]);
    expect(api.steer).toHaveBeenCalledTimes(3);
    expect(await store.getState().steer('s1')).toBe(false);

    expect(
      await store.getState().updateQueued('s1', third?.id ?? '', {
        text: 'third-edited',
        images: [SHOT],
        files: [],
      })
    ).toBe(true);
    expect(store.getState().editingQueuedBySession.s1).toBeUndefined();
    expect(texts(store)).toEqual(['second', 'third-edited', 'fourth', 'fifth']);

    await settle();
    expect(api.steer.mock.calls.slice(3)).toEqual([
      [{ sessionId: 's1', text: 'second' }],
      [{ sessionId: 's1', text: 'third-edited', images: [SHOT] }],
      [{ sessionId: 's1', text: 'fourth' }],
      [{ sessionId: 's1', text: 'fifth' }],
    ]);
    expect(isHanded(store)).toEqual([true, true, true, true]);
  });

  it('取消排队消息编辑恢复队列；编辑期间回合结算后保存会按顺序立即发出队首', async () => {
    const { store, api, emitEvent } = await running();
    await store.getState().send('second');
    await store.getState().send('third');
    api.takeBackQueued.mockResolvedValueOnce({ ok: true, texts: ['second', 'third'] });
    const [second, third] = selectQueueOf('s1')(store.getState());

    expect(await store.getState().startEditingQueued('s1', second?.id ?? '')).toBe(true);
    store.getState().cancelEditingQueued('s1');
    await settle();
    expect(store.getState().editingQueuedBySession.s1).toBeUndefined();
    expect(texts(store)).toEqual(['second', 'third']);
    expect(isHanded(store)).toEqual([true, true]);

    api.takeBackQueued.mockResolvedValueOnce({ ok: true, texts: ['second', 'third'] });
    expect(await store.getState().startEditingQueued('s1', third?.id ?? '')).toBe(true);
    emitEvent(2, { type: 'agent_settled', aborted: false });
    await settle();
    expect(api.prompt).toHaveBeenCalledTimes(1);

    expect(
      await store.getState().updateQueued('s1', third?.id ?? '', {
        text: 'third-updated',
        images: [],
        files: [],
      })
    ).toBe(true);
    await settle();
    expect(api.prompt).toHaveBeenCalledTimes(2);
    expect(api.prompt).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'second' });
    expect(texts(store)).toEqual(['third-updated']);
  });

  it('删除正在编辑的排队消息：清除编辑态并立即恢复其余排队消息发送', async () => {
    const { store, api } = await running();
    await store.getState().send('second');
    await store.getState().send('third');
    api.takeBackQueued.mockResolvedValueOnce({ ok: true, texts: ['second', 'third'] });
    const [second] = selectQueueOf('s1')(store.getState());

    expect(await store.getState().startEditingQueued('s1', second?.id ?? '')).toBe(true);
    await store.getState().removeQueued('s1', second?.id ?? '');
    await settle();
    expect(store.getState().editingQueuedBySession.s1).toBeUndefined();
    expect(texts(store)).toEqual(['third']);
    expect(api.steer).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'third' });
    expect(isHanded(store)).toEqual([true]);
  });

  it('worker 意外崩溃中断后解除恢复阻塞并暂停自动重发，立即发送或清空后重发均可正常发出', async () => {
    const { store, api, emitEvent } = await running();
    await store.getState().send('second');
    await store.getState().send('third');
    expect(isHanded(store)).toEqual([true, true]);

    emitEvent(2, {
      type: 'context_runtime',
      snapshot: {
        configuredStrategy: 'native',
        effectiveStrategy: 'native',
        compactionTimeoutMs: 600_000,
        context: { tokens: 1000, contextWindow: 100_000, source: 'sdk' },
        recoveryRequired: false,
        pendingPromptCount: 2,
      },
    });
    emitEvent(3, {
      type: 'error',
      source: 'host',
      message: 'agent worker 进程意外退出（code 4294930435），正在重启；这一轮已中断，可以重新发送',
    });
    emitEvent(4, { type: 'agent_settled', aborted: true });
    await settle();

    expect(selectStatusOf('s1')(store.getState())).toBe('error');
    expect(store.getState().runtimeBySession.s1?.pendingPromptCount).toBeUndefined();
    expect(selectQueueHeldOf('s1')(store.getState())).toBe(false);
    expect(selectRecoveryBlockedOf('s1')(store.getState())).toBe(false);
    expect(isHanded(store)).toEqual([false, false]);
    expect(texts(store)).toEqual(['second', 'third']);
    expect(api.prompt).toHaveBeenCalledTimes(1);

    // 撤回全部排队消息到草稿后清空草稿，再发送新消息应直接作为 prompt 发出
    expect(await store.getState().recallAllQueued('s1')).toBe('recalled');
    expect(store.getState().drafts.s1).toBe('second\nthird');
    store.getState().setDraft('s1', '');
    expect(await store.getState().send('继续')).toBe(true);
    expect(api.prompt).toHaveBeenCalledTimes(2);
    expect(api.prompt).toHaveBeenLastCalledWith({ sessionId: 's1', text: '继续' });
    expect(texts(store)).toEqual([]);
  });
});

describe('createSessionsStore · slash command settlement', () => {
  it('settles after command_end even when sessions:changed reloads the list meanwhile', async () => {
    const fake = fakeApi();
    // Events stay buffered until the test flushes them, like the renderer's frame batching.
    const flushes: (() => void)[] = [];
    const store = createSessionsStore(fake.api, {
      schedule: (flush) => flushes.push(flush),
      now: () => 100,
    });
    connectSessionsStore(store, fake.api);
    store.getState().setWorkspace(WS);
    await settle();
    await store.getState().selectSession('s1');
    await store.getState().send('/mcp login mobbin');
    expect(selectStatusOf('s1')(store.getState())).toBe('running');

    fake.emitEvent(1, { type: 'command', text: '/mcp login mobbin' });
    fake.emitEvent(2, { type: 'notice', level: 'error', text: 'No MCP server named "mobbin"' });
    fake.emitEvent(3, { type: 'command_end', aborted: false });
    // Main broadcasts right after the command's events; the list says idle.
    fake.emitChanged();
    await settle();
    for (const flush of flushes.splice(0)) flush();
    expect(selectStatusOf('s1')(store.getState())).toBe('idle');
    expect(fake.api.suggestReply).not.toHaveBeenCalled();
  });

  it('sends a queued message after command_end, without a reply suggestion', async () => {
    const { store, api, emitEvent } = await setup();
    await store.getState().selectSession('s1');
    await store.getState().send('/slow');
    await store.getState().send('next');
    expect(selectQueueOf('s1')(store.getState())).toHaveLength(1);
    emitEvent(1, { type: 'command', text: '/slow' });
    emitEvent(2, { type: 'command_end', aborted: false });
    await settle();
    expect(api.prompt).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'next' });
    expect(selectQueueOf('s1')(store.getState())).toEqual([]);
    expect(api.suggestReply).not.toHaveBeenCalled();
  });

  it('settles a manual compaction from its events and sends the queue, even if the list sync is skipped', async () => {
    const fake = fakeApi();
    const flushes: (() => void)[] = [];
    const store = createSessionsStore(fake.api, {
      schedule: (flush) => flushes.push(flush),
      now: () => 100,
    });
    connectSessionsStore(store, fake.api);
    store.getState().setWorkspace(WS);
    await settle();
    await store.getState().selectSession('s1');
    const base = {
      operationId: 'compaction-1',
      reason: 'manual' as const,
      startedAt: 100,
      deadlineAt: 600_100,
      attempt: 1,
      maxAttempts: 1,
    };
    fake.emitEvent(1, { type: 'compaction', state: { ...base, phase: 'running' } });
    for (const flush of flushes.splice(0)) flush();
    expect(selectStatusOf('s1')(store.getState())).toBe('running');
    await store.getState().send('next');
    expect(selectQueueOf('s1')(store.getState())).toHaveLength(1);

    fake.emitEvent(2, {
      type: 'compaction',
      state: {
        ...base,
        phase: 'succeeded',
        endedAt: 105,
        durationMs: 5,
        outcome: { compactedMessages: 0, appliesOnNextMessage: false },
      },
    });
    // The list reload sees a newer local seq and skips this session's status.
    fake.emitChanged();
    await settle();
    for (const flush of flushes.splice(0)) flush();
    await settle();
    expect(fake.api.prompt).toHaveBeenLastCalledWith({ sessionId: 's1', text: 'next' });
    expect(selectQueueOf('s1')(store.getState())).toEqual([]);
  });

  it('Stop resyncs a stuck status from the session list', async () => {
    const { store, api } = await setup();
    await store.getState().selectSession('s1');
    await store.getState().send('/mcp login x');
    expect(selectStatusOf('s1')(store.getState())).toBe('running');
    api.list.mockClear();
    await store.getState().abort();
    await settle();
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(selectStatusOf('s1')(store.getState())).toBe('idle');
  });

  it('群会话（bot.chat）的历史与实时用户消息显示为「发送者：内容」，普通会话与桌面 Bot 会话不变，且 Bot 会话换模型不写 lastModelByWorkspace', async () => {
    const rawGroup = formatChatMessage('研发群', 'Ann', '请查一下');
    const groupSession = summary('s-group', {
      bot: { id: 'b1', chat: { pluginId: 'p1', chatId: 'g1' } },
      profile: 'group',
    });
    const desktopBot = summary('s-bot', { bot: { id: 'b1' }, model: OPUS });
    const normal = summary('s-normal');
    const { store, api, emitEvent } = await setup([groupSession, desktopBot, normal]);

    // 群会话：history 与实时 message_end 都去掉包装
    api.history.mockResolvedValueOnce({
      ok: true,
      messages: [
        {
          id: 'm1',
          sessionId: 's-group',
          role: 'user',
          text: rawGroup,
          toolCalls: [],
          createdAt: 10,
          streaming: false,
        },
      ],
    });
    await store.getState().selectSession('s-group');
    expect(selectMessagesOf('s-group')(store.getState()).map((m) => m.text)).toEqual([
      'Ann：请查一下',
    ]);
    emitEvent(
      1,
      { type: 'message_end', role: 'user', text: formatChatMessage('研发群', 'Bob', '再来一条') },
      's-group'
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(selectMessagesOf('s-group')(store.getState()).map((m) => m.text)).toEqual([
      'Ann：请查一下',
      'Bob：再来一条',
    ]);

    // 普通会话：不受影响
    api.history.mockResolvedValueOnce({
      ok: true,
      messages: [
        {
          id: 'm2',
          sessionId: 's-normal',
          role: 'user',
          text: rawGroup,
          toolCalls: [],
          createdAt: 11,
          streaming: false,
        },
      ],
    });
    await store.getState().selectSession('s-normal');
    expect(selectMessagesOf('s-normal')(store.getState()).map((m) => m.text)).toEqual([rawGroup]);

    // 桌面 Bot 会话切模型不改 lastModelByWorkspace
    api.setModel.mockResolvedValueOnce({
      ok: true,
      session: { ...desktopBot, model: GPT, updatedAt: 20 },
    });
    await store.getState().setSessionModel('s-bot', GPT);
    expect(store.getState().lastModelByWorkspace[WS]).toBeUndefined();
  });
});
