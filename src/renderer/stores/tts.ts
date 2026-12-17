import { errorMessage } from '@shared/guards';
import type { IpcResult } from '@shared/types/ipc';
import type { TtsAudioPayload, TtsSettingsView, TtsUpdateInput } from '@shared/types/tts';
import { create } from 'zustand';
import type { TtsApi } from '../../preload/domains/tts';
import { translate } from '../i18n';

/** 音频播放元素的最小接口，便于在 Node 环境单测中注入假实现 */
interface AudioElementLike {
  src: string;
  onended: (() => void) | null;
  onerror: (() => void) | null;
  pause(): void;
  play(): Promise<void> | void;
}

/** Web Audio 播放源节点的最小接口，便于在 Node 环境单测中注入假实现 */
interface AudioBufferSourceLike {
  buffer: unknown;
  onended: (() => void) | null;
  connect(destination: unknown): unknown;
  start(when?: number): void;
  stop(when?: number): void;
  disconnect(): void;
}

/** Web Audio 上下文的最小接口，便于复用单例并在生命周期卸载时关闭 */
interface AudioContextLike {
  readonly state: string;
  readonly destination: unknown;
  decodeAudioData(audioData: ArrayBuffer): Promise<unknown>;
  resume(): Promise<void>;
  close(): Promise<void>;
  createBufferSource(): AudioBufferSourceLike;
}

type AudioContextCtor = new () => AudioContextLike;

export interface TtsStoreState {
  /** 从 Main 读取的脱敏设置；未加载时为 null */
  settings: TtsSettingsView | null;
  /** 是否正在播放语音 */
  playing: boolean;
  /** 是否正在请求试听合成 */
  testing: boolean;
  /** 最近一次请求或播放错误 */
  error: string | null;
  refresh(): Promise<void>;
  update(input: TtsUpdateInput): Promise<IpcResult<{ settings: TtsSettingsView }>>;
  test(): Promise<IpcResult>;
  stop(): Promise<void>;
  clearError(): void;
}

function ttsApi(): TtsApi | undefined {
  return typeof window === 'undefined' ? undefined : window.fynvra?.tts;
}

let audioContext: AudioContextLike | null = null;
let activeSource: AudioBufferSourceLike | null = null;
let audioElement: AudioElementLike | null = null;
let currentObjectUrl: string | null = null;
let playbackToken = 0;
let refreshSeq = 0;
let updateSeq = 0;
let testSeq = 0;

/** 获取当前运行时可用的 Web Audio 构造函数（兼容 webkitAudioContext） */
function getAudioContextCtor(): AudioContextCtor | undefined {
  const scope = globalThis as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return scope.AudioContext ?? scope.webkitAudioContext;
}

/** 判断当前运行时是否具备 HTMLAudioElement + Blob URL 回退能力 */
function canUseHtmlAudio(): boolean {
  const AudioCtor = (globalThis as { Audio?: new () => AudioElementLike }).Audio;
  return Boolean(AudioCtor && typeof Blob !== 'undefined' && typeof URL !== 'undefined');
}

/** 释放当前挂起的 Blob ObjectURL，避免内存泄漏 */
function revokeObjectUrl(): void {
  if (currentObjectUrl !== null) {
    URL.revokeObjectURL(currentObjectUrl);
    currentObjectUrl = null;
  }
}

/** 停止并断开当前正在播放的 Web Audio 源节点 */
function stopWebAudioSource(): void {
  if (!activeSource) return;
  const source = activeSource;
  activeSource = null;
  source.onended = null;
  try {
    source.stop();
  } catch {
    // 节点可能尚未启动或已自然结束，忽略已停止异常
  }
  try {
    source.disconnect();
  } catch {
    // 忽略重复断开异常
  }
}

/** 关闭并清空单例 AudioContext（生命周期卸载时调用） */
function closeAudioContext(): void {
  if (!audioContext) return;
  const ctx = audioContext;
  audioContext = null;
  void Promise.resolve(ctx.close()).catch(() => undefined);
}

/** 停止本地 Web Audio 源节点与单例 HTMLAudioElement，并释放 ObjectURL */
function stopLocalPlayback(): void {
  playbackToken += 1;
  stopWebAudioSource();
  if (audioElement) {
    audioElement.onended = null;
    audioElement.onerror = null;
    audioElement.pause();
    audioElement.src = '';
  }
  revokeObjectUrl();
  useTtsStore.setState({ playing: false });
}

/** 回退方案：使用单例 HTMLAudioElement + Blob URL 播放 MP3 音频 */
function playWithHtmlAudio(payload: TtsAudioPayload, token: number): void {
  const AudioCtor = (globalThis as { Audio?: new () => AudioElementLike }).Audio;
  if (!AudioCtor || typeof Blob === 'undefined' || typeof URL === 'undefined') {
    if (playbackToken === token) {
      useTtsStore.setState({ playing: false, error: translate('tts.playbackFailed') });
    }
    return;
  }
  if (playbackToken !== token) return;

  const bytes = new Uint8Array(payload.audio);
  const blob = new Blob([bytes], { type: payload.mimeType });
  const objectUrl = URL.createObjectURL(blob);
  currentObjectUrl = objectUrl;

  audioElement ??= new AudioCtor();
  const player = audioElement;
  player.onended = () => {
    if (playbackToken !== token) return;
    revokeObjectUrl();
    useTtsStore.setState({ playing: false });
  };
  player.onerror = () => {
    if (playbackToken !== token) return;
    revokeObjectUrl();
    useTtsStore.setState({ playing: false, error: translate('tts.playbackFailed') });
  };

  player.src = objectUrl;
  useTtsStore.setState({ playing: true, error: null });

  try {
    const playResult = player.play();
    if (playResult && typeof playResult.catch === 'function') {
      void playResult.catch((err: unknown) => {
        if (playbackToken !== token) return;
        revokeObjectUrl();
        useTtsStore.setState({ playing: false, error: errorMessage(err) });
      });
    }
  } catch (err) {
    if (playbackToken === token) {
      revokeObjectUrl();
      useTtsStore.setState({ playing: false, error: errorMessage(err) });
    }
  }
}

/** 判断 Web Audio 上下文是否已关闭（避免在 await 后的类型收窄冲突） */
function isClosedContext(ctx: AudioContextLike): boolean {
  return ctx.state === 'closed';
}

/** 优先使用 Web Audio API 直接解码内存字节播放，失败时回退到 HTMLAudioElement */
async function playWithWebAudio(
  payload: TtsAudioPayload,
  token: number,
  AudioContextCtor: AudioContextCtor
): Promise<void> {
  try {
    if (!audioContext || isClosedContext(audioContext)) {
      audioContext = new AudioContextCtor();
    }
    const ctx = audioContext;

    const bytes = payload.audio;
    // 复制独立 ArrayBuffer，避免 decodeAudioData detach 原始字节缓冲区
    const audioData =
      bytes.buffer instanceof ArrayBuffer
        ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        : new Uint8Array(bytes).buffer;

    const decoded = await ctx.decodeAudioData(audioData);
    if (playbackToken !== token) return;
    if (isClosedContext(ctx)) {
      if (audioContext === ctx) audioContext = null;
      throw new Error('AudioContext closed');
    }

    if (ctx.state === 'suspended') {
      await Promise.resolve(ctx.resume());
      if (playbackToken !== token) return;
      if (isClosedContext(ctx)) {
        if (audioContext === ctx) audioContext = null;
        throw new Error('AudioContext closed');
      }
    }

    const source = ctx.createBufferSource();
    source.buffer = decoded;
    source.onended = () => {
      if (activeSource === source) activeSource = null;
      try {
        source.disconnect();
      } catch {
        // 忽略重复断开异常
      }
      if (playbackToken !== token) return;
      useTtsStore.setState({ playing: false });
    };
    activeSource = source;
    source.connect(ctx.destination);
    source.start(0);
  } catch {
    if (playbackToken !== token) return;
    stopWebAudioSource();
    playWithHtmlAudio(payload, token);
  }
}

/** 播放收到的 MP3 音频：优先走 Web Audio API，不可用或失败时回退 HTMLAudioElement */
function playPayload(payload: TtsAudioPayload): void {
  const AudioContextCtor = getAudioContextCtor();
  const hasHtmlAudio = canUseHtmlAudio();
  if (!AudioContextCtor && !hasHtmlAudio) return;

  stopLocalPlayback();
  const token = playbackToken;
  useTtsStore.setState({ playing: true, error: null });

  if (AudioContextCtor) {
    void playWithWebAudio(payload, token, AudioContextCtor);
    return;
  }
  playWithHtmlAudio(payload, token);
}

/** 语音播报全局状态（懒读取 window.fynvra.tts，避免测试导入时触碰全局 window） */
export const useTtsStore = create<TtsStoreState>()((set) => ({
  settings: null,
  playing: false,
  testing: false,
  error: null,

  async refresh() {
    const api = ttsApi();
    if (!api) return;
    const seq = ++refreshSeq;
    try {
      const result = await api.get();
      if (seq !== refreshSeq) return;
      set(result.ok ? { settings: result.settings, error: null } : { error: result.error });
    } catch (err) {
      if (seq === refreshSeq) set({ error: errorMessage(err) });
    }
  },

  async update(input) {
    const api = ttsApi();
    if (!api) return { ok: false, error: translate('tts.unavailable') };
    const seq = ++updateSeq;
    refreshSeq += 1;
    set({ error: null });
    try {
      const result = await api.update(input);
      if (seq === updateSeq) {
        set(result.ok ? { settings: result.settings, error: null } : { error: result.error });
      }
      return result;
    } catch (err) {
      const message = errorMessage(err);
      if (seq === updateSeq) set({ error: message });
      return { ok: false, error: message };
    }
  },

  async test() {
    const api = ttsApi();
    if (!api) return { ok: false, error: translate('tts.unavailable') };
    const seq = ++testSeq;
    set({ testing: true, error: null });
    try {
      const result = await api.test();
      if (seq !== testSeq) return { ok: false, error: translate('tts.unavailable') };
      set({ testing: false });
      if (!result.ok) {
        set({ error: result.error });
        return result;
      }
      playPayload(result.audio);
      return { ok: true };
    } catch (err) {
      const message = errorMessage(err);
      if (seq === testSeq) set({ testing: false, error: message });
      return { ok: false, error: message };
    }
  },

  async stop() {
    testSeq += 1;
    stopLocalPlayback();
    set({ testing: false });
    const api = ttsApi();
    if (!api) return;
    try {
      const result = await api.stop();
      if (!result.ok) set({ error: result.error });
    } catch (err) {
      set({ error: errorMessage(err) });
    }
  },

  clearError() {
    set({ error: null });
  },
}));

/** 在根组件挂载语音播报生命周期：拉取设置并订阅音频、错误、停止与配置变更推送 */
export function bindTtsAudioLifecycle(): () => void {
  const api = ttsApi();
  if (!api) return () => {};
  void useTtsStore.getState().refresh();
  const unsubAudio = api.onAudio((payload) => {
    playPayload(payload);
  });
  const unsubError = api.onError((message) => {
    useTtsStore.setState({ playing: false, error: message });
  });
  const unsubStopped = api.onStopped(() => {
    stopLocalPlayback();
  });
  const unsubChanged = api.onChanged(() => {
    void useTtsStore.getState().refresh();
  });

  return () => {
    testSeq += 1;
    unsubAudio();
    unsubError();
    unsubStopped();
    unsubChanged();
    stopLocalPlayback();
    audioElement = null;
    closeAudioContext();
  };
}
