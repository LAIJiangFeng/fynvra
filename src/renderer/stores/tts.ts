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

let audioElement: AudioElementLike | null = null;
let currentObjectUrl: string | null = null;
let playbackToken = 0;
let refreshSeq = 0;
let updateSeq = 0;
let testSeq = 0;

/** 释放当前挂起的 Blob ObjectURL，避免内存泄漏 */
function revokeObjectUrl(): void {
  if (currentObjectUrl !== null) {
    URL.revokeObjectURL(currentObjectUrl);
    currentObjectUrl = null;
  }
}

/** 停止本地单例播放器并释放已分配的 ObjectURL */
function stopLocalPlayback(): void {
  playbackToken += 1;
  if (audioElement) {
    audioElement.onended = null;
    audioElement.onerror = null;
    audioElement.pause();
    audioElement.src = '';
  }
  revokeObjectUrl();
  useTtsStore.setState({ playing: false });
}

/** 使用单例 HTMLAudioElement + Blob URL 播放 MP3 音频 */
function playPayload(payload: TtsAudioPayload): void {
  const AudioCtor = (globalThis as { Audio?: new () => AudioElementLike }).Audio;
  if (!AudioCtor || typeof Blob === 'undefined' || typeof URL === 'undefined') {
    return;
  }
  stopLocalPlayback();
  const token = playbackToken;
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

/** 在根组件挂载语音播报生命周期：拉取设置并订阅音频、停止与配置变更推送 */
export function bindTtsAudioLifecycle(): () => void {
  const api = ttsApi();
  if (!api) return () => {};
  void useTtsStore.getState().refresh();
  const unsubAudio = api.onAudio((payload) => {
    playPayload(payload);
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
    unsubStopped();
    unsubChanged();
    stopLocalPlayback();
    audioElement = null;
  };
}
