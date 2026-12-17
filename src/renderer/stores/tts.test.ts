import type { TtsAudioPayload, TtsSettingsView } from '@shared/types/tts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindTtsAudioLifecycle, useTtsStore } from './tts';

interface FakeAudio {
  src: string;
  onended: (() => void) | null;
  onerror: (() => void) | null;
  pause: ReturnType<typeof vi.fn>;
  play: ReturnType<typeof vi.fn>;
}

interface FakeAudioSource {
  buffer: unknown;
  onended: (() => void) | null;
  connect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

interface FakeAudioContext {
  state: string;
  destination: { kind: string };
  decodeAudioData: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  createBufferSource: ReturnType<typeof vi.fn>;
}

const DEFAULT_SETTINGS: TtsSettingsView = {
  enabled: false,
  model: 's3-pro-free',
  hasApiKey: false,
};

let cleanup: (() => void) | undefined;
let audioInstances: FakeAudio[];
let urlSeq: number;
let createdUrls: string[];
let revokedUrls: string[];
let onAudioHandler: ((payload: TtsAudioPayload) => void) | undefined;
let onErrorHandler: ((message: string) => void) | undefined;
let onStoppedHandler: (() => void) | undefined;
let onChangedHandler: (() => void) | undefined;

function installGlobals(overrides?: {
  get?: ReturnType<typeof vi.fn>;
  update?: ReturnType<typeof vi.fn>;
  test?: ReturnType<typeof vi.fn>;
  stop?: ReturnType<typeof vi.fn>;
}) {
  audioInstances = [];
  urlSeq = 0;
  createdUrls = [];
  revokedUrls = [];

  const AudioMock = vi.fn(function createFakeAudio() {
    const instance: FakeAudio = {
      src: '',
      onended: null,
      onerror: null,
      pause: vi.fn(),
      play: vi.fn(async () => undefined),
    };
    audioInstances.push(instance);
    return instance;
  });

  const api = {
    get: overrides?.get ?? vi.fn(async () => ({ ok: true as const, settings: DEFAULT_SETTINGS })),
    update:
      overrides?.update ??
      vi.fn(async () => ({ ok: true as const, settings: { ...DEFAULT_SETTINGS, enabled: true } })),
    test:
      overrides?.test ??
      vi.fn(async () => ({
        ok: true as const,
        audio: { id: 'test-1', audio: new Uint8Array([1, 2]), mimeType: 'audio/mpeg' as const },
      })),
    stop: overrides?.stop ?? vi.fn(async () => ({ ok: true as const })),
    onAudio: vi.fn((cb: (payload: TtsAudioPayload) => void) => {
      onAudioHandler = cb;
      return () => {
        onAudioHandler = undefined;
      };
    }),
    onError: vi.fn((cb: (message: string) => void) => {
      onErrorHandler = cb;
      return () => {
        onErrorHandler = undefined;
      };
    }),
    onStopped: vi.fn((cb: () => void) => {
      onStoppedHandler = cb;
      return () => {
        onStoppedHandler = undefined;
      };
    }),
    onChanged: vi.fn((cb: () => void) => {
      onChangedHandler = cb;
      return () => {
        onChangedHandler = undefined;
      };
    }),
  };

  vi.stubGlobal('window', { fynvra: { tts: api } });
  vi.stubGlobal('Audio', AudioMock);
  vi.stubGlobal('URL', {
    createObjectURL: vi.fn(() => {
      const url = `blob:tts-${++urlSeq}`;
      createdUrls.push(url);
      return url;
    }),
    revokeObjectURL: vi.fn((url: string) => {
      revokedUrls.push(url);
    }),
  });

  return api;
}

beforeEach(() => {
  useTtsStore.setState({ settings: null, playing: false, testing: false, error: null });
});

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  vi.unstubAllGlobals();
});

describe('useTtsStore & bindTtsAudioLifecycle', () => {
  it('绑定生命周期并在收到音频、切换、播放结束与出错时复用单例 Audio 且释放 ObjectURL', async () => {
    const api = installGlobals();
    cleanup = bindTtsAudioLifecycle();
    await vi.waitFor(() => expect(useTtsStore.getState().settings).toEqual(DEFAULT_SETTINGS));

    // 第一段音频播放
    onAudioHandler?.({
      id: 'a-1',
      sessionId: 's-1',
      audio: new Uint8Array([10, 20]),
      mimeType: 'audio/mpeg',
    });
    expect(audioInstances).toHaveLength(1);
    expect(useTtsStore.getState().playing).toBe(true);
    expect(audioInstances[0]?.src).toBe('blob:tts-1');
    expect(audioInstances[0]?.play).toHaveBeenCalledTimes(1);

    // 切换到第二段音频：必须暂停并释放上一份 Blob URL，且复用同一个 Audio 实例
    onAudioHandler?.({
      id: 'a-2',
      sessionId: 's-1',
      audio: new Uint8Array([30, 40]),
      mimeType: 'audio/mpeg',
    });
    expect(audioInstances).toHaveLength(1);
    expect(audioInstances[0]?.pause).toHaveBeenCalled();
    expect(revokedUrls).toEqual(['blob:tts-1']);
    expect(audioInstances[0]?.src).toBe('blob:tts-2');

    // 播放结束释放第二份 URL
    audioInstances[0]?.onended?.();
    expect(revokedUrls).toEqual(['blob:tts-1', 'blob:tts-2']);
    expect(useTtsStore.getState().playing).toBe(false);

    // 播放出错释放 URL 并记错误
    onAudioHandler?.({
      id: 'a-3',
      audio: new Uint8Array([50]),
      mimeType: 'audio/mpeg',
    });
    expect(useTtsStore.getState().playing).toBe(true);
    audioInstances[0]?.onerror?.();
    expect(revokedUrls).toEqual(['blob:tts-1', 'blob:tts-2', 'blob:tts-3']);
    expect(useTtsStore.getState().playing).toBe(false);
    expect(useTtsStore.getState().error).toBe('音频播放失败');

    // 收到 onChanged 重新拉取设置
    api.get.mockResolvedValueOnce({
      ok: true,
      settings: { enabled: true, model: 's3-pro', hasApiKey: true, apiKeyHint: 'abc…de' },
    });
    onChangedHandler?.();
    await vi.waitFor(() => expect(useTtsStore.getState().settings?.enabled).toBe(true));
  });

  it('试听播放、onStopped 与主动 stop 均可中止播放并释放资源', async () => {
    const api = installGlobals();
    cleanup = bindTtsAudioLifecycle();

    await useTtsStore.getState().test();
    expect(useTtsStore.getState().testing).toBe(false);
    expect(useTtsStore.getState().playing).toBe(true);
    expect(createdUrls).toEqual(['blob:tts-1']);

    // Main 广播停止
    onStoppedHandler?.();
    expect(revokedUrls).toEqual(['blob:tts-1']);
    expect(useTtsStore.getState().playing).toBe(false);

    // 再次试听并调用 store.stop()
    await useTtsStore.getState().test();
    expect(useTtsStore.getState().playing).toBe(true);
    await useTtsStore.getState().stop();
    expect(api.stop).toHaveBeenCalledTimes(1);
    expect(revokedUrls).toEqual(['blob:tts-1', 'blob:tts-2']);
    expect(useTtsStore.getState().playing).toBe(false);
  });

  it('正在请求的试听若被 stop 取消则不会播放迟到音频，update 失败时记录错误', async () => {
    let resolveTest!: (res: { ok: true; audio: TtsAudioPayload }) => void;
    const api = installGlobals({
      test: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveTest = resolve;
          })
      ),
      update: vi.fn(async () => ({ ok: false as const, error: '无效的参数' })),
    });
    cleanup = bindTtsAudioLifecycle();

    const pendingTest = useTtsStore.getState().test();
    expect(useTtsStore.getState().testing).toBe(true);

    await useTtsStore.getState().stop();
    expect(useTtsStore.getState().testing).toBe(false);

    resolveTest({
      ok: true,
      audio: { id: 'late-1', audio: new Uint8Array([1]), mimeType: 'audio/mpeg' },
    });
    await pendingTest;
    expect(useTtsStore.getState().playing).toBe(false);
    expect(createdUrls).toEqual([]);

    const updateRes = await useTtsStore.getState().update({ enabled: true });
    expect(updateRes).toEqual({ ok: false, error: '无效的参数' });
    expect(useTtsStore.getState().error).toBe('无效的参数');
    expect(api.update).toHaveBeenCalledWith({ enabled: true });
  });

  it('优先复用单例 AudioContext 解码独立 ArrayBuffer，并在 suspended 时先 resume', async () => {
    installGlobals();
    const sources: FakeAudioSource[] = [];
    const contexts: FakeAudioContext[] = [];
    const decoded = { duration: 1.5 };

    const AudioContextMock = vi.fn(function createFakeContext() {
      const ctx: FakeAudioContext = {
        state: 'suspended',
        destination: { kind: 'speakers' },
        decodeAudioData: vi.fn(async () => decoded),
        resume: vi.fn(async () => {
          ctx.state = 'running';
        }),
        close: vi.fn(async () => {
          ctx.state = 'closed';
        }),
        createBufferSource: vi.fn(() => {
          const source: FakeAudioSource = {
            buffer: null,
            onended: null,
            connect: vi.fn(),
            start: vi.fn(),
            stop: vi.fn(() => {
              if (sources.length === 1) throw new Error('InvalidStateError');
            }),
            disconnect: vi.fn(),
          };
          sources.push(source);
          return source;
        }),
      };
      contexts.push(ctx);
      return ctx;
    });

    vi.stubGlobal('AudioContext', AudioContextMock);
    cleanup = bindTtsAudioLifecycle();

    // 构造带偏移的子视图，验证传递给 decodeAudioData 的是独立切片副本
    const backing = new Uint8Array([99, 10, 20, 30, 88]).buffer;
    const view = new Uint8Array(backing, 1, 3);
    onAudioHandler?.({
      id: 'wa-1',
      audio: view,
      mimeType: 'audio/mpeg',
    });

    expect(useTtsStore.getState().playing).toBe(true);
    await vi.waitFor(() => expect(sources).toHaveLength(1));

    const ctx = contexts[0];
    expect(ctx?.decodeAudioData).toHaveBeenCalledTimes(1);
    const passedBuf = ctx?.decodeAudioData.mock.calls[0]?.[0] as ArrayBuffer;
    expect(passedBuf).not.toBe(backing);
    expect(Array.from(new Uint8Array(passedBuf))).toEqual([10, 20, 30]);
    expect(ctx?.resume).toHaveBeenCalledTimes(1);
    expect(sources[0]?.buffer).toBe(decoded);
    expect(sources[0]?.connect).toHaveBeenCalledWith(ctx?.destination);
    expect(sources[0]?.start).toHaveBeenCalledWith(0);
    // 走 Web Audio 时不创建 HTMLAudioElement 与 Blob URL
    expect(audioInstances).toHaveLength(0);
    expect(createdUrls).toEqual([]);

    // 切换到第二段音频：复用单例 AudioContext 并停止上一节点（即使 stop 抛已停止异常也不中断）
    onAudioHandler?.({
      id: 'wa-2',
      audio: new Uint8Array([1, 2]),
      mimeType: 'audio/mpeg',
    });
    expect(sources[0]?.stop).toHaveBeenCalledTimes(1);
    expect(sources[0]?.disconnect).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(sources).toHaveLength(2));
    expect(AudioContextMock).toHaveBeenCalledTimes(1);

    // 播放自然结束后更新 playing 为 false
    sources[1]?.onended?.();
    expect(useTtsStore.getState().playing).toBe(false);
    expect(sources[1]?.disconnect).toHaveBeenCalledTimes(1);

    // 生命周期卸载时关闭单例 AudioContext
    cleanup();
    cleanup = undefined;
    expect(ctx?.close).toHaveBeenCalledTimes(1);
  });

  it('Web Audio 解码失败时回退到 HTMLAudioElement；无回退能力时报错且不卡在 playing', async () => {
    installGlobals();
    const WebkitContextMock = vi.fn(function createFailingWebkitContext() {
      return {
        state: 'running',
        destination: {},
        decodeAudioData: vi.fn(async () => {
          throw new Error('decode failed');
        }),
        resume: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        createBufferSource: vi.fn(),
      };
    });

    vi.stubGlobal('AudioContext', undefined);
    vi.stubGlobal('webkitAudioContext', WebkitContextMock);
    cleanup = bindTtsAudioLifecycle();

    onAudioHandler?.({
      id: 'fallback-1',
      audio: new Uint8Array([7, 8, 9]),
      mimeType: 'audio/mpeg',
    });

    await vi.waitFor(() => expect(audioInstances).toHaveLength(1));
    expect(createdUrls).toEqual(['blob:tts-1']);
    expect(audioInstances[0]?.src).toBe('blob:tts-1');
    expect(audioInstances[0]?.play).toHaveBeenCalledTimes(1);
    expect(useTtsStore.getState().playing).toBe(true);

    audioInstances[0]?.onended?.();
    expect(useTtsStore.getState().playing).toBe(false);
    expect(revokedUrls).toEqual(['blob:tts-1']);

    // 当既解码失败又没有 HTMLAudioElement 回退时，必须清理 playing 并记录播放失败错误
    vi.stubGlobal('Audio', undefined);
    onAudioHandler?.({
      id: 'fallback-none',
      audio: new Uint8Array([1]),
      mimeType: 'audio/mpeg',
    });
    await vi.waitFor(() => expect(useTtsStore.getState().playing).toBe(false));
    expect(useTtsStore.getState().error).toBe('音频播放失败');
  });

  it('解码挂起期间被停止时丢弃迟到音频；收到 onError 推送时复位 playing 并写入错误', async () => {
    installGlobals();
    let resolveDecode!: (buf: unknown) => void;
    const createBufferSource = vi.fn();

    vi.stubGlobal(
      'AudioContext',
      vi.fn(function createPendingContext() {
        return {
          state: 'running',
          destination: {},
          decodeAudioData: vi.fn(
            () =>
              new Promise((resolve) => {
                resolveDecode = resolve;
              })
          ),
          resume: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          createBufferSource,
        };
      })
    );

    cleanup = bindTtsAudioLifecycle();
    onAudioHandler?.({
      id: 'pending-1',
      audio: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/mpeg',
    });
    expect(useTtsStore.getState().playing).toBe(true);

    // 解码尚未返回前收到停止信号
    onStoppedHandler?.();
    expect(useTtsStore.getState().playing).toBe(false);

    resolveDecode({ duration: 1 });
    await Promise.resolve();
    await Promise.resolve();
    expect(createBufferSource).not.toHaveBeenCalled();
    expect(useTtsStore.getState().playing).toBe(false);

    // 收到 Main 推送的后台合成错误时，复位 playing 并记录错误供界面展示
    useTtsStore.setState({ playing: true, error: null });
    onErrorHandler?.('Fish Audio API Key 无效或已失效（HTTP 401）');
    expect(useTtsStore.getState().playing).toBe(false);
    expect(useTtsStore.getState().error).toBe('Fish Audio API Key 无效或已失效（HTTP 401）');

    cleanup();
    cleanup = undefined;
    expect(onErrorHandler).toBeUndefined();
  });
});
