import { asRecord, isNonEmptyString } from '@shared/guards';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';
import type { TtsAudioPayload, TtsSettingsView, TtsUpdateInput } from '@shared/types/tts';
import type { Unsubscribe } from '../types';

/** preload 暴露给 Renderer 的语音播报接口 */
export interface TtsApi {
  /** 获取脱敏后的语音播报设置 */
  get(): Promise<IpcResult<{ settings: TtsSettingsView }>>;
  /** 更新语音播报设置（apiKey 明文仅在这一跳进入 Main） */
  update(input: TtsUpdateInput): Promise<IpcResult<{ settings: TtsSettingsView }>>;
  /** 使用已保存的 API Key 试听短句合成音频 */
  test(): Promise<IpcResult<{ audio: TtsAudioPayload }>>;
  /** 停止当前播报并取消在途合成 */
  stop(): Promise<IpcResult>;
  /** 订阅 Main 推送的自动播报音频 */
  onAudio(callback: (payload: TtsAudioPayload) => void): Unsubscribe;
  /** 订阅 Main 推送的自动播报错误 */
  onError(callback: (error: string) => void): Unsubscribe;
  /** 订阅 Main 广播的停止播报信号 */
  onStopped(callback: () => void): Unsubscribe;
  /** 订阅 Main 广播的设置变更通知 */
  onChanged(callback: () => void): Unsubscribe;
}

type Invoker = { invoke<T>(channel: string, ...args: unknown[]): Promise<T> };
type Subscribe = (channel: string, listener: (...args: unknown[]) => void) => Unsubscribe;

function toUint8Array(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

/**
 * preload/index.ts 传入 ipcRenderer 与订阅函数。
 * 本文件不 import electron：preload/types.ts 引用了 TtsApi，Renderer 类型程序也会加载本文件。
 */
export function createTtsApi(ipc: Invoker, subscribe: Subscribe): TtsApi {
  return {
    get: () => ipc.invoke(IPC_CHANNELS.TTS_GET),
    update: (input) => ipc.invoke(IPC_CHANNELS.TTS_UPDATE, input),
    test: () => ipc.invoke(IPC_CHANNELS.TTS_TEST),
    stop: () => ipc.invoke(IPC_CHANNELS.TTS_STOP),
    onAudio: (callback) =>
      subscribe(IPC_CHANNELS.TTS_AUDIO, (payload) => {
        const record = asRecord(payload);
        if (!record || !isNonEmptyString(record.id) || record.mimeType !== 'audio/mpeg') return;
        const audio = toUint8Array(record.audio);
        if (!audio) return;
        callback({
          id: record.id,
          ...(isNonEmptyString(record.sessionId) ? { sessionId: record.sessionId } : {}),
          audio,
          mimeType: 'audio/mpeg',
        });
      }),
    onError: (callback) =>
      subscribe(IPC_CHANNELS.TTS_ERROR, (error) => {
        if (isNonEmptyString(error)) callback(error);
      }),
    onStopped: (callback) => subscribe(IPC_CHANNELS.TTS_STOPPED, () => callback()),
    onChanged: (callback) => subscribe(IPC_CHANNELS.TTS_CHANGED, () => callback()),
  };
}
