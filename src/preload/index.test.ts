import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { FynvraApi } from './types';

const mocks = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(async () => ({ ok: true })),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: mocks.exposeInMainWorld },
  ipcRenderer: { invoke: mocks.invoke, on: mocks.on, removeListener: mocks.removeListener },
}));

let api: FynvraApi;

beforeAll(async () => {
  await import('./index');
  api = mocks.exposeInMainWorld.mock.calls[0]?.[1];
});

describe('preload bridge', () => {
  it('只以 window.fynvra 按领域暴露 API，不提供通用 invoke', () => {
    expect(mocks.exposeInMainWorld).toHaveBeenCalledTimes(1);
    expect(mocks.exposeInMainWorld.mock.calls[0]?.[0]).toBe('fynvra');
    expect(Object.keys(api).sort()).toEqual([
      'agy',
      'appDialog',
      'appPlugins',
      'browser',
      'files',
      'git',
      'instructions',
      'mcp',
      'memory',
      'notifications',
      'orchestration',
      'piUltra',
      'plugins',
      'providers',
      'roles',
      'sessions',
      'settings',
      'skills',
      'terminals',
      'tts',
      'updates',
      'usage',
      'window',
      'workflows',
      'workspaceUi',
      'workspaces',
    ]);
    const members = Object.values(api).flatMap(Object.keys);
    expect(members).not.toContain('invoke');
    expect(members).not.toContain('send');
  });

  it('workspace UI exposes typed persistence and strips Electron flush events', async () => {
    expect(Object.keys(api.workspaceUi).sort()).toEqual([
      'flushed',
      'load',
      'onFlush',
      'save',
      'selection',
    ]);
    await api.workspaceUi.selection('ws-1');
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.WORKSPACE_UI_SELECTION, 'ws-1');
    await api.workspaceUi.load('ws-1');
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.WORKSPACE_UI_LOAD, 'ws-1');
    const callback = vi.fn();
    const unsubscribe = api.workspaceUi.onFlush(callback);
    const [channel, listener] = mocks.on.mock.calls.at(-1) ?? [];
    expect(channel).toBe(IPC_CHANNELS.WORKSPACE_UI_FLUSH);
    const request = { requestId: 'flush-1', mode: 'check' };
    listener({ sender: {} }, request);
    expect(callback).toHaveBeenCalledExactlyOnceWith(request);
    unsubscribe();
    expect(mocks.removeListener).toHaveBeenLastCalledWith(channel, listener);
    const reply = { requestId: request.requestId, ok: false, dirty: true };
    await api.workspaceUi.flushed(reply);
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.WORKSPACE_UI_FLUSHED, reply);
  });

  it('network diagnostics expose only a draft and parameterless cancellation', async () => {
    const draft = { mode: 'manual' as const, url: 'http://127.0.0.1:7890', gitCompatibility: true };
    await api.settings.testNetwork(draft);
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.SETTINGS_TEST_NETWORK, draft);
    await api.settings.cancelNetworkTest();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.SETTINGS_CANCEL_NETWORK_TEST);
    await api.settings.systemProxy();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.SETTINGS_SYSTEM_PROXY);
  });

  it('用量出口只传范围并映射到 summary 通道', async () => {
    await api.usage.summary({ range: '7d' });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.USAGE_SUMMARY, { range: '7d' });
  });

  it('方法映射到对应通道；挂入工作区、选 worktree 根目录都不传路径，移除只传 id', async () => {
    await api.settings.update({ theme: 'dark' });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.SETTINGS_UPDATE, { theme: 'dark' });
    await api.settings.pickWorktreesRoot();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.SETTINGS_PICK_WORKTREES_ROOT);
    await api.settings.pickWorktreesRoot({ reset: true });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.SETTINGS_PICK_WORKTREES_ROOT, {
      reset: true,
    });
    await api.settings.worktreesRootInfo();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.SETTINGS_WORKTREES_ROOT_INFO);
    await api.settings.worktreesRootInfo({ usage: false });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.SETTINGS_WORKTREES_ROOT_INFO, {
      usage: false,
    });
    await api.workspaces.add();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.WORKSPACES_ADD);
    await api.workspaces.remove('ws-1');
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.WORKSPACES_REMOVE, 'ws-1');
  });

  it('workspace actions expose only ids/values and a parameterless native app picker', async () => {
    await api.workspaces.openWithApps();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.WORKSPACES_OPEN_WITH_APPS);
    await api.workspaces.openWithApps({ refresh: true });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.WORKSPACES_OPEN_WITH_APPS, {
      refresh: true,
    });
    const target = { workspaceId: 'ws-1', appId: 'explorer', path: '/ignored' };
    await api.workspaces.openIn(target);
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.WORKSPACES_OPEN_IN, {
      workspaceId: 'ws-1',
      appId: 'explorer',
    });
    await api.workspaces.copy({ workspaceId: 'ws-1', what: 'branch' });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.WORKSPACES_COPY, {
      workspaceId: 'ws-1',
      what: 'branch',
    });
    await api.workspaces.pickApp();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.WORKSPACES_PICK_APP);
    await api.workspaces.initGit({ workspaceId: 'ws-1', path: '/ignored' } as never);
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.WORKSPACES_INIT_GIT, {
      workspaceId: 'ws-1',
    });
  });

  it('shell settings use a no-input list and target-only file picker', async () => {
    await api.settings.availableShells();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.SETTINGS_AVAILABLE_SHELLS);
    await api.settings.pickShell('agentShell');
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.SETTINGS_PICK_SHELL, 'agentShell');
    await api.settings.update({ terminalShell: undefined });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.SETTINGS_UPDATE, {
      terminalShell: undefined,
    });
  });

  it('exposes instruction operations with IDs and user values, and strips push events', async () => {
    await api.instructions.list();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.INSTRUCTIONS_LIST);
    await api.instructions.scan();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.INSTRUCTIONS_SCAN);
    await api.instructions.pick();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.INSTRUCTIONS_PICK);
    await api.instructions.import({ candidateIds: ['claude'] });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.INSTRUCTIONS_IMPORT, {
      candidateIds: ['claude'],
    });
    await api.instructions.save({ name: 'Mine', content: 'text' });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.INSTRUCTIONS_SAVE, {
      name: 'Mine',
      content: 'text',
    });
    await api.instructions.read('file-id');
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.INSTRUCTIONS_READ, 'file-id');
    await api.instructions.remove('file-id');
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.INSTRUCTIONS_REMOVE, 'file-id');
    await api.instructions.toggle({ id: 'file-id', enabled: true });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.INSTRUCTIONS_TOGGLE, {
      id: 'file-id',
      enabled: true,
    });
    const callback = vi.fn();
    const unsubscribe = api.instructions.onChanged(callback);
    const [channel, listener] = mocks.on.mock.calls.at(-1) ?? [];
    expect(channel).toBe(IPC_CHANNELS.INSTRUCTIONS_CHANGED);
    listener({ sender: {} });
    expect(callback).toHaveBeenCalledWith();
    unsubscribe();
    expect(mocks.removeListener).toHaveBeenLastCalledWith(channel, listener);
  });

  it('文件浏览出口完整接入，目录和预览只传工作区与条目 id', async () => {
    expect(Object.keys(api.files).sort()).toEqual([
      'copy',
      'create',
      'duplicate',
      'gitStatus',
      'list',
      'openHtml',
      'openOutside',
      'read',
      'remove',
      'rename',
      'resolve',
      'reveal',
      'write',
    ]);
    await api.files.gitStatus({ workspaceId: 'ws-1' });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.FILES_GIT_STATUS, {
      workspaceId: 'ws-1',
    });
    await api.files.list({ workspaceId: 'ws-1' });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.FILES_LIST, {
      workspaceId: 'ws-1',
    });
    await api.files.read({ workspaceId: 'ws-1', fileId: 'file-1' });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.FILES_READ, {
      workspaceId: 'ws-1',
      fileId: 'file-1',
    });
    const html = { workspaceId: 'ws-1', entryId: 'html-1', url: 'file:///outside.html' };
    await api.files.openHtml(html);
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.FILES_OPEN_HTML, {
      workspaceId: 'ws-1',
      entryId: 'html-1',
    });
  });

  it('关闭确认只回传操作，推送不泄露 Electron 事件且能解绑', async () => {
    await api.window.respondClose('tray');
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.WINDOW_RESPOND_CLOSE, 'tray');
    const callback = vi.fn();
    const unsubscribe = api.window.onCloseRequested(callback);
    const [channel, listener] = mocks.on.mock.calls.at(-1) ?? [];
    expect(channel).toBe(IPC_CHANNELS.WINDOW_CLOSE_REQUESTED);
    listener({ sender: { send: vi.fn() } });
    expect(callback).toHaveBeenCalledWith();
    unsubscribe();
    expect(mocks.removeListener).toHaveBeenCalledWith(channel, listener);
  });

  it('订阅回调拿不到 IpcRendererEvent，取消订阅移除同一个 listener', () => {
    const callback = vi.fn();
    const unsubscribe = api.window.onMaximizedChange(callback);
    const [channel, listener] = mocks.on.mock.calls.at(-1) ?? [];
    expect(channel).toBe(IPC_CHANNELS.WINDOW_MAXIMIZED_CHANGED);

    listener({ sender: { send: vi.fn() } }, true);
    expect(callback).toHaveBeenCalledWith(true);
    expect(callback.mock.calls[0]).toHaveLength(1);

    unsubscribe();
    expect(mocks.removeListener).toHaveBeenCalledWith(
      IPC_CHANNELS.WINDOW_MAXIMIZED_CHANGED,
      listener
    );
  });

  it('内置浏览器截图快捷键订阅只透传含字符串 workspaceId 的载荷且能解绑', () => {
    const callback = vi.fn();
    const unsubscribe = api.browser.onCaptureShortcut(callback);
    const [channel, listener] = mocks.on.mock.calls.at(-1) ?? [];
    expect(channel).toBe(IPC_CHANNELS.BROWSER_CAPTURE_SHORTCUT);

    listener({ sender: { send: vi.fn() } }, null);
    listener({ sender: { send: vi.fn() } }, { workspaceId: 123 });
    expect(callback).not.toHaveBeenCalled();

    listener({ sender: { send: vi.fn() } }, { workspaceId: 'ws-1', extra: 'ignored' });
    expect(callback).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'ws-1' });

    unsubscribe();
    expect(mocks.removeListener).toHaveBeenCalledWith(
      IPC_CHANNELS.BROWSER_CAPTURE_SHORTCUT,
      listener
    );
  });

  it('Google AI Ultra (Pi CLI) 出口封装 IPC 并隔离 IpcRendererEvent', async () => {
    expect(Object.keys(api.piUltra).sort()).toEqual([
      'cancelLogin',
      'login',
      'onChanged',
      'pickBinary',
      'status',
    ]);

    await api.piUltra.status();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.PI_ULTRA_STATUS);
    await api.piUltra.status({ refresh: true });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.PI_ULTRA_STATUS, { refresh: true });
    await api.piUltra.status({ refresh: true, autoLogin: true, extra: 'ignored' } as never);
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.PI_ULTRA_STATUS, {
      refresh: true,
      autoLogin: true,
    });

    await api.piUltra.pickBinary();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.PI_ULTRA_PICK_BINARY);
    await api.piUltra.pickBinary({ reset: true });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.PI_ULTRA_PICK_BINARY, {
      reset: true,
    });

    await api.piUltra.login();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.PI_ULTRA_LOGIN);
    await api.piUltra.cancelLogin();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.PI_ULTRA_CANCEL_LOGIN);

    const callback = vi.fn();
    const unsubscribe = api.piUltra.onChanged(callback);
    const [channel, listener] = mocks.on.mock.calls.at(-1) ?? [];
    expect(channel).toBe(IPC_CHANNELS.PI_ULTRA_CHANGED);
    listener({ sender: { send: vi.fn() } }, { extra: 1 });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith();
    unsubscribe();
    expect(mocks.removeListener).toHaveBeenCalledWith(IPC_CHANNELS.PI_ULTRA_CHANGED, listener);
  });

  it('语音播报出口映射到对应通道并安全透传音频与控制推送', async () => {
    expect(Object.keys(api.tts).sort()).toEqual([
      'get',
      'onAudio',
      'onChanged',
      'onError',
      'onStopped',
      'stop',
      'test',
      'update',
    ]);

    await api.tts.get();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.TTS_GET);
    await api.tts.update({ enabled: true, model: 's3-pro-free' });
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.TTS_UPDATE, {
      enabled: true,
      model: 's3-pro-free',
    });
    await api.tts.test();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.TTS_TEST);
    await api.tts.stop();
    expect(mocks.invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.TTS_STOP);

    const onAudio = vi.fn();
    const unsubAudio = api.tts.onAudio(onAudio);
    const [audioChannel, audioListener] = mocks.on.mock.calls.at(-1) ?? [];
    expect(audioChannel).toBe(IPC_CHANNELS.TTS_AUDIO);
    audioListener({ sender: {} }, { id: '', audio: new Uint8Array([1]), mimeType: 'audio/mpeg' });
    audioListener({ sender: {} }, { id: 'a-1', audio: 'bad', mimeType: 'audio/mpeg' });
    expect(onAudio).not.toHaveBeenCalled();

    const audioBytes = new Uint8Array([1, 2, 3]);
    audioListener(
      { sender: { send: vi.fn() } },
      { id: 'a-1', sessionId: 's-1', audio: audioBytes, mimeType: 'audio/mpeg', extra: 'ignored' }
    );
    expect(onAudio).toHaveBeenCalledExactlyOnceWith({
      id: 'a-1',
      sessionId: 's-1',
      audio: audioBytes,
      mimeType: 'audio/mpeg',
    });
    unsubAudio();
    expect(mocks.removeListener).toHaveBeenLastCalledWith(audioChannel, audioListener);

    const onError = vi.fn();
    const unsubError = api.tts.onError(onError);
    const [errorChannel, errorListener] = mocks.on.mock.calls.at(-1) ?? [];
    expect(errorChannel).toBe(IPC_CHANNELS.TTS_ERROR);
    errorListener({ sender: {} }, null);
    errorListener({ sender: {} }, 123);
    errorListener({ sender: {} }, '');
    expect(onError).not.toHaveBeenCalled();

    errorListener({ sender: { send: vi.fn() } }, 'Fish Audio 请求超时（30 秒）');
    expect(onError).toHaveBeenCalledExactlyOnceWith('Fish Audio 请求超时（30 秒）');
    unsubError();
    expect(mocks.removeListener).toHaveBeenLastCalledWith(errorChannel, errorListener);

    const onStopped = vi.fn();
    const unsubStopped = api.tts.onStopped(onStopped);
    const [stoppedChannel, stoppedListener] = mocks.on.mock.calls.at(-1) ?? [];
    expect(stoppedChannel).toBe(IPC_CHANNELS.TTS_STOPPED);
    stoppedListener({ sender: {} }, { extra: 1 });
    expect(onStopped).toHaveBeenCalledExactlyOnceWith();
    unsubStopped();
    expect(mocks.removeListener).toHaveBeenLastCalledWith(stoppedChannel, stoppedListener);

    const onChanged = vi.fn();
    const unsubChanged = api.tts.onChanged(onChanged);
    const [changedChannel, changedListener] = mocks.on.mock.calls.at(-1) ?? [];
    expect(changedChannel).toBe(IPC_CHANNELS.TTS_CHANGED);
    changedListener({ sender: {} }, { extra: 1 });
    expect(onChanged).toHaveBeenCalledExactlyOnceWith();
    unsubChanged();
    expect(mocks.removeListener).toHaveBeenLastCalledWith(changedChannel, changedListener);
  });
});
