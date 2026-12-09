import type { AgyStatusView } from '@shared/agy/types';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';

export type AgyStatusResult = IpcResult<{ status: AgyStatusView }>;
export type AgyPickBinaryResult =
  | { ok: true; status: AgyStatusView }
  | { ok: false; code?: 'canceled' | 'invalid'; error: string };

export interface AgyApi {
  status(options?: { refresh?: boolean }): Promise<AgyStatusResult>;
  pickBinary(options?: { reset?: boolean }): Promise<AgyPickBinaryResult>;
  onChanged(callback: () => void): () => void;
}

type Invoker = { invoke<T>(channel: string, ...args: unknown[]): Promise<T> };
type Subscribe = (channel: string, listener: (...args: unknown[]) => void) => () => void;

/**
 * preload/index.ts 传入 ipcRenderer 与订阅函数；本文件不 import electron，供 preload/types 安全引用。
 */
export function createAgyApi(ipc: Invoker, subscribe: Subscribe): AgyApi {
  return {
    status: (options) =>
      options ? ipc.invoke(IPC_CHANNELS.AGY_STATUS, options) : ipc.invoke(IPC_CHANNELS.AGY_STATUS),
    pickBinary: (options) =>
      options
        ? ipc.invoke(IPC_CHANNELS.AGY_PICK_BINARY, options)
        : ipc.invoke(IPC_CHANNELS.AGY_PICK_BINARY),
    onChanged: (callback) => subscribe(IPC_CHANNELS.AGY_CHANGED, () => callback()),
  };
}
