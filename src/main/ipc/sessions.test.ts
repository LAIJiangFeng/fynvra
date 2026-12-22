import type { ChatImage, SessionSummary } from '@shared/types/chat';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { translate } from '../i18n';
import type { AgentHostService } from '../services/agentHost/agentHost';
import { setBotService } from '../services/bots/instance';
import type { BotService } from '../services/bots/service';
import type { SessionArchive } from '../services/sessions/archive';
import type { ArchiveSweeper } from '../services/sessions/archiveSweeper';
import type { SessionAttachments } from '../services/sessions/attachments';
import type { SessionStore } from '../services/sessions/sessionStore';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  appListeners: new Map<string, (...args: unknown[]) => unknown>(),
  retryRequired: vi.fn(
    (_sessionId: string): { taskId: string; title: string } | undefined => undefined
  ),
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/fynvra-test/userData',
    on: (event: string, listener: (...args: unknown[]) => unknown) =>
      mocks.appListeners.set(event, listener),
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(channel, handler),
  },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
  dialog: {},
  nativeTheme: { themeSource: 'system', shouldUseDarkColors: false },
}));
// `?modulePath` 只有 electron-vite 构建认得；这里不会真的 fork
vi.mock('../services/agentHost/electronWorker', () => ({ forkAgentWorker: vi.fn() }));
vi.mock('./orchestration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./orchestration')>();
  return {
    ...actual,
    getOrchestrationRegistry: () => ({
      ...actual.getOrchestrationRegistry(),
      retryRequired: mocks.retryRequired,
    }),
  };
});

const host = {
  list: vi.fn((_workspaceId: string): SessionSummary[] => []),
  create: vi.fn(async () => ({ ok: true })),
  remove: vi.fn(async () => ({ ok: true })),
  prompt: vi.fn(async () => ({ ok: true })),
  steer: vi.fn(async () => ({ ok: true })),
  abort: vi.fn(async () => ({ ok: true })),
  retryCompaction: vi.fn(async () => ({ ok: true })),
  compact: vi.fn(async () => ({ ok: true })),
  takeBackQueued: vi.fn(async () => ({ ok: true, texts: [] })),
  history: vi.fn(async () => ({ ok: true, messages: [] })),
  respondApproval: vi.fn(async () => ({ ok: true })),
  setModel: vi.fn(async () => ({ ok: true })),
  modelOptions: vi.fn(async () => ({ ok: true, providers: [] })),
  setApprovalMode: vi.fn(async () => ({ ok: true })),
  suggestReply: vi.fn(async () => ({ ok: true, suggestion: null })),
  refreshBranches: vi.fn(),
  get: vi.fn((sessionId: string): SessionSummary | undefined =>
    sessionId === 's-1' ? summary(sessionId) : undefined
  ),
};

const attachments = {
  save: vi.fn(async (sessionId: string, name: string, content: Uint8Array) => ({
    path: `/copies/${sessionId}/0000-${name}`,
    bytes: content.length,
    lines: 1,
  })),
};

const archive = {
  archive: vi.fn(async () => ({ ok: true })),
  unarchive: vi.fn(async () => ({ ok: true })),
};

const sweeper = {
  sweep: vi.fn(async () => ({ archived: 2, removed: 1 })),
  start: vi.fn(),
  stop: vi.fn(),
};

const memoryUserPrompt = vi.fn();
const sessionStore = {
  update: vi.fn(),
};
const invoke = (channel: string, ...args: unknown[]) =>
  mocks.handlers.get(channel)?.({ sender: {} }, ...args);

const screenshot: ChatImage = { data: 'iVBORw0KGgo=', mimeType: 'image/png' };

beforeAll(async () => {
  const { registerSessionHandlers } = await import('./sessions');
  registerSessionHandlers(
    () => host as unknown as AgentHostService,
    () => archive as unknown as SessionArchive,
    () => sweeper as unknown as ArchiveSweeper,
    () => attachments as unknown as SessionAttachments,
    memoryUserPrompt,
    () => sessionStore as unknown as SessionStore
  );
});

beforeEach(() => {
  attachments.save.mockClear();
  memoryUserPrompt.mockClear();
  sessionStore.update.mockClear();
  setBotService(undefined);
  for (const fn of [...Object.values(host), ...Object.values(archive), sweeper.sweep]) {
    fn.mockClear();
  }
  mocks.retryRequired.mockClear();
});

function summary(id: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    workspaceId: 'ws-1',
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

describe('sessions:save-attachment', () => {
  const content = new TextEncoder().encode('boot\nready');

  it('parseSaveAttachmentInput 收窄入参：会话 id、显示名与内容，不带其他字段', async () => {
    const { parseSaveAttachmentInput } = await import('./sessions');
    expect(parseSaveAttachmentInput({ sessionId: 's-1', name: 'a.log', content })).toEqual({
      sessionId: 's-1',
      name: 'a.log',
      content,
    });
    // ArrayBuffer 也可以
    expect(
      parseSaveAttachmentInput({ sessionId: 's-1', name: 'a.log', content: content.slice().buffer })
        ?.content
    ).toEqual(content);
    for (const bad of [
      undefined,
      { sessionId: '../s-1', name: 'a.log', content },
      { sessionId: 's/1', name: 'a.log', content },
      { sessionId: 's-1', name: '../a.log', content },
      { sessionId: 's-1', name: 'a\nb', content },
      { sessionId: 's-1', name: 'x'.repeat(256), content },
      { sessionId: 's-1', name: 'a.log', content: 'text' },
      { sessionId: 's-1', name: 'a.log', content: [1, 2] },
      { sessionId: 's-1', name: 'a.log', content: new Uint8Array() },
      { sessionId: 's-1', name: 'a.log', content: new Uint8Array(32 * 1024 * 1024 + 1) },
      { sessionId: 's-1', name: 'a.log', content, path: '/etc/passwd' },
    ]) {
      expect(parseSaveAttachmentInput(bad)).toBeNull();
    }
  });

  it('合法入参交给副本服务；不存在的会话与非法入参不写', async () => {
    expect(
      await invoke(IPC_CHANNELS.SESSIONS_SAVE_ATTACHMENT, {
        sessionId: 's-1',
        name: 'a.log',
        content,
      })
    ).toEqual({ ok: true, copy: { path: '/copies/s-1/0000-a.log', bytes: 10, lines: 1 } });
    expect(attachments.save).toHaveBeenCalledWith('s-1', 'a.log', content);

    attachments.save.mockClear();
    expect(
      await invoke(IPC_CHANNELS.SESSIONS_SAVE_ATTACHMENT, {
        sessionId: 's-2',
        name: 'a.log',
        content,
      })
    ).toMatchObject({ ok: false });
    expect(
      await invoke(IPC_CHANNELS.SESSIONS_SAVE_ATTACHMENT, {
        sessionId: 's-1',
        name: 'a/b',
        content,
      })
    ).toMatchObject({ ok: false });
    expect(attachments.save).not.toHaveBeenCalled();
  });
});

describe('parsePromptInput', () => {
  let parsePromptInput: typeof import('./sessions').parsePromptInput;
  let MAX_PROMPT_CHARS: number;

  beforeAll(async () => {
    ({ parsePromptInput, MAX_PROMPT_CHARS } = await import('./sessions'));
  });

  it('keeps the text as it is and takes the images along', () => {
    expect(parsePromptInput({ sessionId: 's-1', text: '  keep spacing  ' })).toEqual({
      sessionId: 's-1',
      text: '  keep spacing  ',
    });
    expect(
      parsePromptInput({ sessionId: 's-1', text: 'What is wrong?', images: [screenshot] })
    ).toEqual({ sessionId: 's-1', text: 'What is wrong?', images: [screenshot] });
  });

  it('accepts a message with only images: the text may then be empty or blank', () => {
    expect(parsePromptInput({ sessionId: 's-1', text: '', images: [screenshot] })).toEqual({
      sessionId: 's-1',
      text: '',
      images: [screenshot],
    });
    expect(parsePromptInput({ sessionId: 's-1', text: ' \n', images: [screenshot] })).toEqual({
      sessionId: 's-1',
      text: ' \n',
      images: [screenshot],
    });
  });

  it('refuses an empty message: blank text without images', () => {
    for (const text of ['', '   ', '\n\t']) {
      expect(parsePromptInput({ sessionId: 's-1', text })).toBeNull();
    }
    expect(parsePromptInput({ sessionId: 's-1', text: '', images: [] })).toBeNull();
  });

  it('refuses the whole message when an image is not acceptable', () => {
    const many = Array.from({ length: 11 }, () => screenshot);
    for (const images of [
      null,
      screenshot,
      [{ ...screenshot, mimeType: 'image/svg+xml' }],
      [{ ...screenshot, data: 'data:image/png;base64,iVBORw0KGgo=' }],
      [{ ...screenshot, name: 'shot.png' }],
      [screenshot, 'not an image'],
      many,
    ]) {
      expect(parsePromptInput({ sessionId: 's-1', text: 'look', images })).toBeNull();
    }
  });

  it('still requires a string text within the limit and only the known keys', () => {
    expect(parsePromptInput({ sessionId: 's-1', images: [screenshot] })).toBeNull();
    expect(parsePromptInput({ sessionId: 's-1', text: 42, images: [screenshot] })).toBeNull();
    expect(
      parsePromptInput({
        sessionId: 's-1',
        text: 'x'.repeat(MAX_PROMPT_CHARS + 1),
        images: [screenshot],
      })
    ).toBeNull();
    expect(
      parsePromptInput({ sessionId: 's-1', text: 'hi', images: [screenshot], cwd: '/' })
    ).toBeNull();
    expect(parsePromptInput({ sessionId: '../s', text: '', images: [screenshot] })).toBeNull();
  });
});

describe('sessions IPC', () => {
  it('registers every sessions channel', () => {
    const channels = Object.entries(IPC_CHANNELS)
      .filter(([name]) => name.startsWith('SESSIONS_'))
      .map(([, channel]) => channel)
      .filter((channel) => mocks.handlers.has(channel));
    expect(channels.sort()).toEqual(
      [
        'sessions:retry-compaction',
        'sessions:compact',
        'sessions:take-back-queued',
        'sessions:abort',
        'sessions:archive',
        'sessions:create',
        'sessions:history',
        'sessions:list',
        'sessions:model-options',
        'sessions:prompt',
        'sessions:remove',
        'sessions:respond-approval',
        'sessions:save-attachment',
        'sessions:set-model',
        'sessions:set-approval-mode',
        'sessions:set-plan-mode',
        'sessions:steer',
        'sessions:suggest-reply',
        'sessions:sweep',
        'sessions:unarchive',
        'sessions:worktree-blocked',
      ].sort()
    );
  });

  it('starts the idle sweeper once at registration and stops it before quitting', () => {
    expect(sweeper.start).toHaveBeenCalledTimes(1);
    expect(sweeper.stop).not.toHaveBeenCalled();
    mocks.appListeners.get('before-quit')?.({});
    expect(sweeper.stop).toHaveBeenCalledTimes(1);
  });

  it('lists only sessions that are not archived unless includeArchived is set', async () => {
    const sessions = [summary('active'), summary('archived', { archivedAt: 5 })];
    for (let call = 0; call < 3; call++) host.list.mockReturnValueOnce(sessions);
    expect(await invoke(IPC_CHANNELS.SESSIONS_LIST, 'ws-1')).toEqual({
      ok: true,
      sessions: [sessions[0]],
    });
    expect(await invoke(IPC_CHANNELS.SESSIONS_LIST, { workspaceId: 'ws-1' })).toEqual({
      ok: true,
      sessions: [sessions[0]],
    });
    expect(
      await invoke(IPC_CHANNELS.SESSIONS_LIST, { workspaceId: 'ws-1', includeArchived: true })
    ).toEqual({ ok: true, sessions });
    expect(host.list.mock.calls).toEqual([['ws-1'], ['ws-1'], ['ws-1']]);
  });

  it('archives and restores by session id only', async () => {
    await invoke(IPC_CHANNELS.SESSIONS_ARCHIVE, 's-1');
    await invoke(IPC_CHANNELS.SESSIONS_UNARCHIVE, 's-1');
    expect(archive.archive).toHaveBeenCalledWith('s-1');
    expect(archive.unarchive).toHaveBeenCalledWith('s-1');
  });

  it('sweeps on demand and reports what it did', async () => {
    expect(await invoke(IPC_CHANNELS.SESSIONS_SWEEP)).toEqual({
      ok: true,
      archived: 2,
      removed: 1,
    });
    sweeper.sweep.mockRejectedValueOnce(new Error('disk'));
    expect(await invoke(IPC_CHANNELS.SESSIONS_SWEEP)).toEqual({ ok: false, error: 'disk' });
  });

  it('re-reads the session branches when a window gets the focus (the user may have checked out outside)', () => {
    const onFocus = mocks.appListeners.get('browser-window-focus');
    expect(onFocus).toBeTypeOf('function');
    onFocus?.({}, {});
    expect(host.refreshBranches).toHaveBeenCalledTimes(1);
  });

  it('forwards an approval mode switch with only the session id and the mode', async () => {
    for (const mode of ['supervised', 'auto-edits', 'full']) {
      await invoke(IPC_CHANNELS.SESSIONS_SET_APPROVAL_MODE, { sessionId: 's-1', mode });
    }
    expect(host.setApprovalMode.mock.calls).toEqual([
      [{ sessionId: 's-1', mode: 'supervised' }],
      [{ sessionId: 's-1', mode: 'auto-edits' }],
      [{ sessionId: 's-1', mode: 'full' }],
    ]);
  });

  it('refuses a session profile in the create input: only Main assigns it', async () => {
    for (const profile of ['restricted', 'triage', undefined]) {
      const result = await invoke(IPC_CHANNELS.SESSIONS_CREATE, {
        workspaceId: 'ws-1',
        roleId: 'worker',
        profile,
      });
      expect(result).toMatchObject({ ok: false });
    }
    expect(host.create).not.toHaveBeenCalled();
  });

  it('forwards narrowed inputs to the agent host', async () => {
    expect(await invoke(IPC_CHANNELS.SESSIONS_LIST, 'ws-1')).toEqual({ ok: true, sessions: [] });
    expect(host.list).toHaveBeenCalledWith('ws-1');

    await invoke(IPC_CHANNELS.SESSIONS_CREATE, {
      workspaceId: 'ws-1',
      roleId: 'tester',
      model: { providerId: 'anthropic', modelId: 'claude-opus-5-5' },
    });
    expect(host.create).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      roleId: 'tester',
      model: { providerId: 'anthropic', modelId: 'claude-opus-5-5' },
    });

    await invoke(IPC_CHANNELS.SESSIONS_PROMPT, { sessionId: 's-1', text: '  keep spacing  ' });
    expect(host.prompt).toHaveBeenLastCalledWith('s-1', '  keep spacing  ', undefined);
    expect(memoryUserPrompt).toHaveBeenCalledWith('s-1', '  keep spacing  ');
    await invoke(IPC_CHANNELS.SESSIONS_PROMPT, {
      sessionId: 's-1',
      text: 'What is wrong here?',
      images: [screenshot],
    });
    expect(host.prompt).toHaveBeenLastCalledWith('s-1', 'What is wrong here?', [screenshot]);
    await invoke(IPC_CHANNELS.SESSIONS_PROMPT, {
      sessionId: 's-1',
      text: '',
      images: [screenshot],
    });
    expect(host.prompt).toHaveBeenLastCalledWith('s-1', '', [screenshot]);
    await invoke(IPC_CHANNELS.SESSIONS_STEER, { sessionId: 's-1', text: 'also check docs' });
    expect(host.steer).toHaveBeenLastCalledWith('s-1', 'also check docs', undefined);
    await invoke(IPC_CHANNELS.SESSIONS_STEER, { sessionId: 's-1', text: '', images: [screenshot] });
    expect(host.steer).toHaveBeenLastCalledWith('s-1', '', [screenshot]);
    expect(
      await invoke(IPC_CHANNELS.SESSIONS_STEER, { sessionId: 's-1', text: '  ', cwd: '/' })
    ).toMatchObject({ ok: false });
    expect(host.steer).toHaveBeenCalledTimes(2);
    expect(memoryUserPrompt).toHaveBeenCalledWith('s-1', 'also check docs');
    await invoke(IPC_CHANNELS.SESSIONS_RETRY_COMPACTION, 's-1');
    expect(host.retryCompaction).toHaveBeenCalledWith('s-1');
    await invoke(IPC_CHANNELS.SESSIONS_COMPACT, 's-1');
    expect(host.compact).toHaveBeenCalledWith('s-1');
    await invoke(IPC_CHANNELS.SESSIONS_TAKE_BACK_QUEUED, 's-1');
    expect(host.takeBackQueued).toHaveBeenCalledWith('s-1');
    await invoke(IPC_CHANNELS.SESSIONS_ABORT, 's-1');
    expect(host.abort).toHaveBeenCalledWith('s-1');
    const coldHistory = {
      ok: true,
      messages: [],
      contextRecovery: { recoveryRequired: true },
      contextRuntimeSeq: 0,
    };
    host.history.mockResolvedValueOnce(coldHistory);
    expect(await invoke(IPC_CHANNELS.SESSIONS_HISTORY, 's-1')).toEqual(coldHistory);
    expect(host.history).toHaveBeenCalledWith('s-1');
    await invoke(IPC_CHANNELS.SESSIONS_REMOVE, 's-1');
    expect(host.remove).toHaveBeenLastCalledWith('s-1', false);
    await invoke(IPC_CHANNELS.SESSIONS_REMOVE, { sessionId: 's-1', force: true });
    expect(host.remove).toHaveBeenLastCalledWith('s-1', true);
    for (const bad of [{ sessionId: 's-1', force: 'yes' }, { sessionId: 's-1', path: '/' }, 42]) {
      expect(await invoke(IPC_CHANNELS.SESSIONS_REMOVE, bad)).toMatchObject({ ok: false });
    }
    expect(host.remove).toHaveBeenCalledTimes(2);
    expect(await invoke(IPC_CHANNELS.SESSIONS_WORKTREE_BLOCKED, 's-1')).toMatchObject({
      ok: false,
    });
    await invoke(IPC_CHANNELS.SESSIONS_RESPOND_APPROVAL, {
      sessionId: 's-1',
      requestId: 'req-1',
      decision: 'deny',
    });
    expect(host.respondApproval).toHaveBeenCalledWith({
      sessionId: 's-1',
      requestId: 'req-1',
      decision: 'deny',
    });
  });

  it('refuses prompt and steer for a worker whose task failed, pointing to reject_work', async () => {
    mocks.retryRequired.mockImplementation((sessionId) =>
      sessionId === 'worker-1' ? { taskId: 'task_1', title: 'Add toggle' } : undefined
    );
    try {
      for (const channel of [IPC_CHANNELS.SESSIONS_PROMPT, IPC_CHANNELS.SESSIONS_STEER]) {
        const result = await invoke(channel, { sessionId: 'worker-1', text: '继续' });
        expect(result).toMatchObject({ ok: false });
        expect((result as { error: string }).error).toContain('Add toggle');
        expect((result as { error: string }).error).toContain('reject_work');
      }
      expect(host.prompt).not.toHaveBeenCalled();
      expect(host.steer).not.toHaveBeenCalled();
      expect(memoryUserPrompt).not.toHaveBeenCalled();
      await invoke(IPC_CHANNELS.SESSIONS_PROMPT, { sessionId: 's-1', text: 'hi' });
      await invoke(IPC_CHANNELS.SESSIONS_STEER, { sessionId: 's-1', text: 'hi' });
      expect(host.prompt).toHaveBeenCalledWith('s-1', 'hi', undefined);
      expect(host.steer).toHaveBeenCalledWith('s-1', 'hi', undefined);
    } finally {
      mocks.retryRequired.mockReset();
      mocks.retryRequired.mockReturnValue(undefined);
    }
  });

  it('Bot 群会话平时放行桌面 prompt 与 steer；群轮次进行中拒绝并提示；Bot 桌面会话不受影响', async () => {
    host.get.mockImplementation((sessionId: string) =>
      sessionId === 'group-1'
        ? summary(sessionId, { bot: { id: 'assistant', chat: { pluginId: 'p', chatId: 'g' } } })
        : summary(sessionId, { bot: { id: 'assistant' } })
    );
    const isChatRoundActive = vi.fn(() => false);
    setBotService({ isChatRoundActive } as unknown as BotService);
    try {
      // 1. 平时（没有群轮次在进行）放行 prompt 与 steer
      expect(
        await invoke(IPC_CHANNELS.SESSIONS_PROMPT, { sessionId: 'group-1', text: 'hi' })
      ).toEqual({ ok: true });
      expect(
        await invoke(IPC_CHANNELS.SESSIONS_STEER, { sessionId: 'group-1', text: 'hey' })
      ).toEqual({
        ok: true,
      });
      expect(host.prompt).toHaveBeenCalledWith('group-1', 'hi', undefined);
      expect(host.steer).toHaveBeenCalledWith('group-1', 'hey', undefined);

      host.prompt.mockClear();
      host.steer.mockClear();
      memoryUserPrompt.mockClear();

      // 2. 群轮次进行中拒绝 prompt 与 steer；Bot 桌面会话照常放行
      isChatRoundActive.mockImplementation((sessionId?: string) => sessionId === 'group-1');
      for (const channel of [IPC_CHANNELS.SESSIONS_PROMPT, IPC_CHANNELS.SESSIONS_STEER]) {
        expect(await invoke(channel, { sessionId: 'group-1', text: 'hi' })).toEqual({
          ok: false,
          error: translate('bots.chatRoundActive'),
        });
      }
      expect(host.prompt).not.toHaveBeenCalled();
      expect(host.steer).not.toHaveBeenCalled();
      expect(memoryUserPrompt).not.toHaveBeenCalled();

      await invoke(IPC_CHANNELS.SESSIONS_PROMPT, { sessionId: 'desk-1', text: 'hi' });
      expect(host.prompt).toHaveBeenCalledWith('desk-1', 'hi', undefined);
    } finally {
      setBotService(undefined);
      host.get.mockImplementation((sessionId: string) =>
        sessionId === 's-1' ? summary(sessionId) : undefined
      );
    }
  });

  it('群会话 set-model 成功后写入 modelPinned，普通会话与桌面 Bot 会话不写', async () => {
    const model = { providerId: 'openai', modelId: 'gpt-5.5' };
    const groupSummary = summary('group-1', {
      bot: { id: 'assistant', chat: { pluginId: 'p', chatId: 'g' } },
      model,
    });
    const deskSummary = summary('desk-1', { bot: { id: 'assistant' }, model });
    const plainSummary = summary('s-1', { model });

    host.setModel.mockResolvedValueOnce({ ok: true, session: groupSummary } as never);
    expect(await invoke(IPC_CHANNELS.SESSIONS_SET_MODEL, { sessionId: 'group-1', model })).toEqual({
      ok: true,
      session: groupSummary,
    });
    expect(sessionStore.update).toHaveBeenCalledTimes(1);
    expect(sessionStore.update).toHaveBeenCalledWith('group-1', { modelPinned: true });

    sessionStore.update.mockClear();
    host.setModel.mockResolvedValueOnce({ ok: true, session: deskSummary } as never);
    await invoke(IPC_CHANNELS.SESSIONS_SET_MODEL, { sessionId: 'desk-1', model });
    host.setModel.mockResolvedValueOnce({ ok: true, session: plainSummary } as never);
    await invoke(IPC_CHANNELS.SESSIONS_SET_MODEL, { sessionId: 's-1', model });
    host.setModel.mockResolvedValueOnce({ ok: false, error: 'busy' } as never);
    await invoke(IPC_CHANNELS.SESSIONS_SET_MODEL, { sessionId: 'group-1', model });
    expect(sessionStore.update).not.toHaveBeenCalled();
  });

  it('forwards model choices: create with a thinking level, set-model and model-options', async () => {
    const model = { providerId: 'openai', modelId: 'gpt-5.5', thinking: 'xhigh' };
    await invoke(IPC_CHANNELS.SESSIONS_CREATE, { workspaceId: 'ws-1', roleId: 'worker', model });
    expect(host.create).toHaveBeenCalledWith({ workspaceId: 'ws-1', roleId: 'worker', model });

    await invoke(IPC_CHANNELS.SESSIONS_SET_MODEL, { sessionId: 's-1', model });
    const extra = { ...model, providerId: 'relay', thinking: 'effort:max++' };
    await invoke(IPC_CHANNELS.SESSIONS_SET_MODEL, { sessionId: 's-1', model: extra });
    await invoke(IPC_CHANNELS.SESSIONS_SET_MODEL, {
      sessionId: 's-1',
      model: { providerId: 'local', modelId: 'qwen3:32b' },
    });
    expect(host.setModel.mock.calls).toEqual([
      [{ sessionId: 's-1', model }],
      [{ sessionId: 's-1', model: extra }],
      [{ sessionId: 's-1', model: { providerId: 'local', modelId: 'qwen3:32b' } }],
    ]);

    expect(await invoke(IPC_CHANNELS.SESSIONS_MODEL_OPTIONS, { workspaceId: 'ws-1' })).toEqual({
      ok: true,
      providers: [],
    });
    await invoke(IPC_CHANNELS.SESSIONS_MODEL_OPTIONS, {});
    await invoke(IPC_CHANNELS.SESSIONS_MODEL_OPTIONS);
    expect(host.modelOptions.mock.calls).toEqual([[{ workspaceId: 'ws-1' }], [{}], [{}]]);
  });

  it.each([
    [IPC_CHANNELS.SESSIONS_LIST, '../ws'],
    [IPC_CHANNELS.SESSIONS_LIST, { id: 'ws-1' }],
    [IPC_CHANNELS.SESSIONS_CREATE, null],
    [IPC_CHANNELS.SESSIONS_CREATE, { workspaceId: 'ws-1', roleId: 'Bad Role' }],
    [IPC_CHANNELS.SESSIONS_CREATE, { workspaceId: 'ws-1', roleId: 'worker', cwd: 'C:\\' }],
    // bot 归属与固定标题只由 Main 内部写入
    [
      IPC_CHANNELS.SESSIONS_CREATE,
      { workspaceId: 'ws-1', roleId: 'worker', bot: { id: 'assistant' } },
    ],
    [IPC_CHANNELS.SESSIONS_CREATE, { workspaceId: 'ws-1', roleId: 'worker', title: 'x' }],
    [
      IPC_CHANNELS.SESSIONS_CREATE,
      { workspaceId: 'ws-1', roleId: 'worker', model: { providerId: 'a' } },
    ],
    [
      IPC_CHANNELS.SESSIONS_CREATE,
      {
        workspaceId: 'ws-1',
        roleId: 'worker',
        model: { providerId: 'a', modelId: 'b', apiKey: 'k' },
      },
    ],
    [IPC_CHANNELS.SESSIONS_PROMPT, { sessionId: 's-1', text: '   ' }],
    [IPC_CHANNELS.SESSIONS_PROMPT, { sessionId: 's-1', text: 'x'.repeat(1_000_001) }],
    [IPC_CHANNELS.SESSIONS_PROMPT, { sessionId: '../s', text: 'hi' }],
    [IPC_CHANNELS.SESSIONS_PROMPT, { sessionId: 's-1', text: 'hi', cwd: '/' }],
    [IPC_CHANNELS.SESSIONS_PROMPT, { sessionId: 's-1', text: '', images: [] }],
    [
      IPC_CHANNELS.SESSIONS_PROMPT,
      { sessionId: 's-1', text: 'hi', images: [{ ...screenshot, mimeType: 'image/bmp' }] },
    ],
    [IPC_CHANNELS.SESSIONS_RETRY_COMPACTION, { sessionId: 's-1', path: '/secret' }],
    [IPC_CHANNELS.SESSIONS_RETRY_COMPACTION, '../s'],
    [IPC_CHANNELS.SESSIONS_COMPACT, 42],
    [IPC_CHANNELS.SESSIONS_COMPACT, '../s'],
    [IPC_CHANNELS.SESSIONS_TAKE_BACK_QUEUED, 42],
    [IPC_CHANNELS.SESSIONS_TAKE_BACK_QUEUED, '../s'],
    [IPC_CHANNELS.SESSIONS_ABORT, 42],
    [IPC_CHANNELS.SESSIONS_HISTORY, 'C:\\data\\agent\\sessions\\x.jsonl'],
    [IPC_CHANNELS.SESSIONS_REMOVE, ''],
    [
      IPC_CHANNELS.SESSIONS_RESPOND_APPROVAL,
      { sessionId: 's-1', requestId: 'r', decision: 'always' },
    ],
    [IPC_CHANNELS.SESSIONS_RESPOND_APPROVAL, { sessionId: 's-1', decision: 'allow' }],
    [
      IPC_CHANNELS.SESSIONS_CREATE,
      {
        workspaceId: 'ws-1',
        roleId: 'worker',
        model: { providerId: 'a', modelId: 'b', thinking: 'ultra' },
      },
    ],
    [IPC_CHANNELS.SESSIONS_SET_MODEL, null],
    [IPC_CHANNELS.SESSIONS_SET_MODEL, { sessionId: 's-1' }],
    [
      IPC_CHANNELS.SESSIONS_SET_MODEL,
      { sessionId: '../s', model: { providerId: 'a', modelId: 'b' } },
    ],
    [IPC_CHANNELS.SESSIONS_SET_MODEL, { sessionId: 's-1', model: 'openai/gpt-5.5' }],
    [
      IPC_CHANNELS.SESSIONS_SET_MODEL,
      { sessionId: 's-1', model: { providerId: 'a', modelId: '' } },
    ],
    [
      IPC_CHANNELS.SESSIONS_SET_MODEL,
      { sessionId: 's-1', model: { providerId: 'a', modelId: 'b', thinking: 'turbo' } },
    ],
    [
      IPC_CHANNELS.SESSIONS_SET_MODEL,
      { sessionId: 's-1', model: { providerId: 'a', modelId: 'b', thinking: 'effort:sk-secret' } },
    ],
    [
      IPC_CHANNELS.SESSIONS_SET_MODEL,
      { sessionId: 's-1', model: { providerId: 'a', modelId: 'b', reasoningEfforts: ['max++'] } },
    ],
    [
      IPC_CHANNELS.SESSIONS_SET_MODEL,
      { sessionId: 's-1', model: { providerId: 'a', modelId: 'b', baseUrl: 'http://evil' } },
    ],
    [
      IPC_CHANNELS.SESSIONS_SET_MODEL,
      { sessionId: 's-1', model: { providerId: 'a', modelId: 'b' }, apiKey: 'k' },
    ],
    [IPC_CHANNELS.SESSIONS_MODEL_OPTIONS, 'ws-1'],
    [IPC_CHANNELS.SESSIONS_MODEL_OPTIONS, { workspaceId: '../ws' }],
    [IPC_CHANNELS.SESSIONS_MODEL_OPTIONS, { workspaceId: 'ws-1', withKeys: true }],
    [IPC_CHANNELS.SESSIONS_SET_APPROVAL_MODE, null],
    [IPC_CHANNELS.SESSIONS_SET_APPROVAL_MODE, 'full'],
    [IPC_CHANNELS.SESSIONS_SET_APPROVAL_MODE, { sessionId: 's-1' }],
    [IPC_CHANNELS.SESSIONS_SET_APPROVAL_MODE, { mode: 'full' }],
    [IPC_CHANNELS.SESSIONS_SET_APPROVAL_MODE, { sessionId: '../s', mode: 'full' }],
    [IPC_CHANNELS.SESSIONS_SET_APPROVAL_MODE, { sessionId: 's-1', mode: 'yolo' }],
    [IPC_CHANNELS.SESSIONS_SET_APPROVAL_MODE, { sessionId: 's-1', mode: 'FULL' }],
    [IPC_CHANNELS.SESSIONS_SET_APPROVAL_MODE, { sessionId: 's-1', mode: 'full', roleId: 'x' }],
    [IPC_CHANNELS.SESSIONS_LIST, { workspaceId: 'ws-1', includeArchived: 'yes' }],
    [IPC_CHANNELS.SESSIONS_LIST, { workspaceId: 'ws-1', includeArchived: true, cwd: '/' }],
    [IPC_CHANNELS.SESSIONS_LIST, { includeArchived: true }],
    [IPC_CHANNELS.SESSIONS_ARCHIVE, '../s'],
    [IPC_CHANNELS.SESSIONS_ARCHIVE, { sessionId: 's-1' }],
    [IPC_CHANNELS.SESSIONS_UNARCHIVE, 42],
    [IPC_CHANNELS.SESSIONS_SWEEP, { archiveIdleDays: 7 }],
    [IPC_CHANNELS.SESSIONS_SWEEP, 'ws-1'],
  ])('%s rejects %j without calling the host', async (channel, raw) => {
    expect(await invoke(channel, raw)).toMatchObject({ ok: false });
    for (const fn of [...Object.values(host), ...Object.values(archive), sweeper.sweep]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });

  it('turns a throwing host into an error result', async () => {
    host.prompt.mockRejectedValueOnce(new Error('worker gone'));
    expect(await invoke(IPC_CHANNELS.SESSIONS_PROMPT, { sessionId: 's-1', text: 'hi' })).toEqual({
      ok: false,
      error: 'worker gone',
    });
    host.list.mockImplementationOnce(() => {
      throw new Error('disk');
    });
    expect(await invoke(IPC_CHANNELS.SESSIONS_LIST, 'ws-1')).toEqual({ ok: false, error: 'disk' });
  });
});
