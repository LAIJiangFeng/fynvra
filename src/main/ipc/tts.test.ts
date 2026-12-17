import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionEventEnvelope, SessionSummary } from '@shared/types/chat';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureMainLocale } from '../i18n';
import type { SessionObserver } from '../services/agentHost/agentHost';
import type { FishFetch } from '../services/tts/fishTtsClient';
import { createTtsStore, type TtsStore } from '../services/tts/ttsStore';

const mocks = vi.hoisted(() => {
  const makeWindow = (id: number, destroyed = false) => ({
    isDestroyed: () => destroyed,
    webContents: { id, isDestroyed: () => destroyed, send: vi.fn() },
  });
  return {
    makeWindow,
    windows: [] as ReturnType<typeof makeWindow>[],
    focused: null as ReturnType<typeof makeWindow> | null,
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    appListeners: new Map<string, () => void>(),
  };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/fynvra-test/userData',
    on: (event: string, listener: () => void) => mocks.appListeners.set(event, listener),
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(channel, handler),
  },
  BrowserWindow: {
    getAllWindows: () => mocks.windows,
    getFocusedWindow: () => mocks.focused,
    fromWebContents: () => null,
  },
  net: {
    fetch: vi.fn(),
  },
}));

vi.mock('./sessions', () => ({ getAgentHost: vi.fn() }));

let tempDir: string;
let store: TtsStore;
let observer: SessionObserver;
let fetchMock: ReturnType<typeof vi.fn<FishFetch>>;

const DIRECT: SessionSummary = {
  id: 'session-direct',
  workspaceId: 'ws-1',
  roleId: 'orchestrator',
  title: '直接对话',
  cwd: '/tmp/ws',
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  approvalMode: 'supervised',
};

const invoke = (channel: string, ...args: unknown[]) =>
  mocks.handlers.get(channel)?.({ sender: { id: 1 } }, ...args);

let registerTtsHandlers: typeof import('./tts').registerTtsHandlers;

beforeAll(async () => {
  ({ registerTtsHandlers } = await import('./tts'));
});

async function setup(customFetch?: FishFetch) {
  store = createTtsStore({ filePath: join(tempDir, 'tts.json') });
  fetchMock = vi.fn<FishFetch>(
    customFetch ??
      (async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => new Uint8Array([11, 22, 33]).buffer,
        text: async () => '',
      }))
  );
  registerTtsHandlers({
    store: () => store,
    host: () => ({
      get: (id) => (id === DIRECT.id ? DIRECT : undefined),
      observe: (next) => {
        observer = next;
        return () => {};
      },
    }),
    fetch: fetchMock,
  });
}

let seq = 0;
function finishDirectTurn(text: string) {
  const send = (event: SessionEventEnvelope['event']) =>
    observer.event?.({ sessionId: DIRECT.id, event });
  send({ type: 'message_end', role: 'user', text: '问题', seq: ++seq });
  send({ type: 'message_end', role: 'assistant', text, seq: ++seq });
  send({ type: 'agent_settled', aborted: false, seq: ++seq });
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'fynvra-tts-ipc-'));
  const w1 = mocks.makeWindow(1);
  const w2 = mocks.makeWindow(2);
  mocks.windows = [w1, w2];
  mocks.focused = w2;
  mocks.handlers.clear();
  mocks.appListeners.clear();
  configureMainLocale(null);
  vi.clearAllMocks();
});

afterEach(() => {
  store?.dispose();
  configureMainLocale(null);
  rmSync(tempDir, { recursive: true, force: true });
});

describe('tts IPC', () => {
  it('拒绝无参通道的多余参数，并严格校验 tts:update 入参', async () => {
    await setup();

    for (const channel of [IPC_CHANNELS.TTS_GET, IPC_CHANNELS.TTS_TEST, IPC_CHANNELS.TTS_STOP]) {
      expect(await invoke(channel, { extra: true })).toEqual({
        ok: false,
        error: '无效的参数',
      });
    }

    expect(await invoke(IPC_CHANNELS.TTS_UPDATE, { extra: 1 })).toEqual({
      ok: false,
      error: '无效的参数',
    });
    expect(await invoke(IPC_CHANNELS.TTS_UPDATE, 'bad')).toEqual({
      ok: false,
      error: '无效的参数',
    });
  });

  it('tts:get 与 tts:update 返回脱敏视图，关闭开关或清空密钥会停止播报', async () => {
    await setup();

    expect(await invoke(IPC_CHANNELS.TTS_GET)).toEqual({
      ok: true,
      settings: { enabled: false, model: 's3-pro-free', hasApiKey: false },
    });

    const updated = await invoke(IPC_CHANNELS.TTS_UPDATE, {
      enabled: true,
      model: 's3-pro',
      referenceId: 'voice-abc',
      apiKey: 'fish_secret_key_1234',
    });
    expect(updated).toEqual({
      ok: true,
      settings: {
        enabled: true,
        model: 's3-pro',
        referenceId: 'voice-abc',
        hasApiKey: true,
        apiKeyHint: 'fis…34',
      },
    });
    expect(JSON.stringify(updated)).not.toContain('fish_secret_key_1234');

    // 向所有窗口广播变更
    for (const win of mocks.windows) {
      expect(win.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.TTS_CHANGED);
    }

    // 关闭开关时广播停止
    vi.clearAllMocks();
    await invoke(IPC_CHANNELS.TTS_UPDATE, { enabled: false });
    for (const win of mocks.windows) {
      expect(win.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.TTS_CHANGED);
      expect(win.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.TTS_STOPPED);
    }

    // 清空密钥时广播停止
    vi.clearAllMocks();
    await invoke(IPC_CHANNELS.TTS_UPDATE, { apiKey: null });
    for (const win of mocks.windows) {
      expect(win.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.TTS_STOPPED);
    }
  });

  it('tts:test 在未配置密钥时提示错误；已配置时先取消在途自动播报并合成试听音频', async () => {
    const signals: AbortSignal[] = [];
    let resolveAuto!: (val: {
      ok: boolean;
      status: number;
      arrayBuffer: () => Promise<ArrayBuffer>;
      text: () => Promise<string>;
    }) => void;
    let callCount = 0;

    await setup(async (_url, init) => {
      signals.push(init.signal);
      callCount += 1;
      if (callCount === 1) {
        return new Promise((resolve) => {
          resolveAuto = resolve;
        });
      }
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new Uint8Array([7, 8, 9]).buffer,
        text: async () => '',
      };
    });

    expect(await invoke(IPC_CHANNELS.TTS_TEST)).toEqual({
      ok: false,
      error: '请先在「设置 → 对话 → 语音播报」填写 Fish Audio API Key',
    });

    await invoke(IPC_CHANNELS.TTS_UPDATE, { enabled: true, apiKey: 'fish_key_12345678' });
    finishDirectTurn('自动播报在途');
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    configureMainLocale({ language: () => 'en', systemLanguages: () => ['en'] });
    const testResult = await invoke(IPC_CHANNELS.TTS_TEST);

    expect(signals[0]?.aborted).toBe(true);
    for (const win of mocks.windows) {
      expect(win.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.TTS_STOPPED);
    }
    expect(testResult).toMatchObject({
      ok: true,
      audio: { mimeType: 'audio/mpeg', audio: new Uint8Array([7, 8, 9]) },
    });
    expect(JSON.parse((fetchMock.mock.calls[1]?.[1]?.body as string) ?? '{}').text).toBe(
      'Hello, this is a Fish Audio voice playback preview'
    );

    // 迟到的旧自动播报结果不发送
    resolveAuto({
      ok: true,
      status: 200,
      arrayBuffer: async () => new Uint8Array([1]).buffer,
      text: async () => '',
    });
    await Promise.resolve();
    expect(mocks.windows[1]?.webContents.send).not.toHaveBeenCalledWith(
      IPC_CHANNELS.TTS_AUDIO,
      expect.anything()
    );
  });

  it('自动播报仅向单个存活窗口发送 TTS_AUDIO，并在 tts:stop / 退出时清理在途请求', async () => {
    const signals: AbortSignal[] = [];
    await setup(async (_url, init) => {
      signals.push(init.signal);
      if (signals.length === 1) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new Uint8Array([5, 6]).buffer,
          text: async () => '',
        };
      }
      return new Promise(() => undefined);
    });

    await invoke(IPC_CHANNELS.TTS_UPDATE, { enabled: true, apiKey: 'fish_key_12345678' });
    vi.clearAllMocks();

    finishDirectTurn('播报给聚焦窗口');
    await vi.waitFor(() =>
      expect(mocks.windows[1]?.webContents.send).toHaveBeenCalledWith(
        IPC_CHANNELS.TTS_AUDIO,
        expect.objectContaining({
          sessionId: DIRECT.id,
          mimeType: 'audio/mpeg',
          audio: new Uint8Array([5, 6]),
        })
      )
    );
    // 另一个窗口不得收到 TTS_AUDIO，避免多窗口重音
    expect(mocks.windows[0]?.webContents.send).not.toHaveBeenCalledWith(
      IPC_CHANNELS.TTS_AUDIO,
      expect.anything()
    );

    // 无聚焦窗口时回退到第一个未销毁窗口
    mocks.focused = null;
    mocks.windows = [mocks.makeWindow(10, true), mocks.makeWindow(11, false)];
    finishDirectTurn('测试停止');
    expect(signals[1]?.aborted).toBe(false);
    expect(await invoke(IPC_CHANNELS.TTS_STOP)).toEqual({ ok: true });
    expect(signals[1]?.aborted).toBe(true);
    expect(mocks.windows[1]?.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.TTS_STOPPED);

    // 退出前清理
    finishDirectTurn('退出前触发');
    expect(signals[2]?.aborted).toBe(false);
    mocks.appListeners.get('before-quit')?.();
    expect(signals[2]?.aborted).toBe(true);
  });

  it('自动播报非取消类失败时仅向单个存活窗口发送脱敏 TTS_ERROR，取消时不发送', async () => {
    const apiKey = 'fish_key_12345678';
    let callIndex = 0;
    await setup(async (_url, init) => {
      callIndex += 1;
      if (callIndex === 1) {
        return {
          ok: false,
          status: 401,
          arrayBuffer: async () => new ArrayBuffer(0),
          text: async () => JSON.stringify({ message: `invalid token ${apiKey}` }),
        };
      }
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });

    await invoke(IPC_CHANNELS.TTS_UPDATE, { enabled: true, apiKey });
    vi.clearAllMocks();

    finishDirectTurn('触发合成失败');
    await vi.waitFor(() =>
      expect(mocks.windows[1]?.webContents.send).toHaveBeenCalledWith(
        IPC_CHANNELS.TTS_ERROR,
        expect.stringContaining('401')
      )
    );
    const errorArg = mocks.windows[1]?.webContents.send.mock.calls.find(
      ([channel]) => channel === IPC_CHANNELS.TTS_ERROR
    )?.[1] as string;
    expect(errorArg).not.toContain(apiKey);
    expect(errorArg).toContain('***');
    expect(mocks.windows[0]?.webContents.send).not.toHaveBeenCalledWith(
      IPC_CHANNELS.TTS_ERROR,
      expect.anything()
    );

    // 被 tts:stop 中止的自动播报不得推送 TTS_ERROR
    vi.clearAllMocks();
    finishDirectTurn('将被中止');
    await invoke(IPC_CHANNELS.TTS_STOP);
    await Promise.resolve();
    expect(mocks.windows[1]?.webContents.send).not.toHaveBeenCalledWith(
      IPC_CHANNELS.TTS_ERROR,
      expect.anything()
    );
  });
});
