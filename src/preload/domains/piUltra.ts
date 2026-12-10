import type { PiUltraStatusView } from '@shared/piUltra/types';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';

/** 查询 Google AI Ultra (Pi CLI) 状态的 IPC 返回值 */
export type PiUltraStatusResult = IpcResult<{ status: PiUltraStatusView }>;

/** 选择或重置 `pi` 可执行文件路径的 IPC 返回值 */
export type PiUltraPickBinaryResult =
  | { ok: true; status: PiUltraStatusView }
  | { ok: false; code?: 'canceled' | 'invalid'; error: string };

/** 暴露给 Renderer (`window.fynvra.piUltra`) 的强类型接口 */
export interface PiUltraApi {
  status(options?: { refresh?: boolean; autoLogin?: boolean }): Promise<PiUltraStatusResult>;
  pickBinary(options?: { reset?: boolean }): Promise<PiUltraPickBinaryResult>;
  login(): Promise<PiUltraStatusResult>;
  cancelLogin(): Promise<PiUltraStatusResult>;
  onChanged(callback: () => void): () => void;
}

type Invoker = { invoke<T>(channel: string, ...args: unknown[]): Promise<T> };
type Subscribe = (channel: string, listener: (...args: unknown[]) => void) => () => void;

/**
 * 由 `preload/index.ts` 传入 `ipcRenderer` 与订阅函数；本文件不直接 import electron，供 `preload/types` 安全引用。
 */
export function createPiUltraApi(ipc: Invoker, subscribe: Subscribe): PiUltraApi {
  return {
    status: (options) =>
      options
        ? ipc.invoke(IPC_CHANNELS.PI_ULTRA_STATUS, {
            ...(options.refresh !== undefined ? { refresh: options.refresh } : {}),
            ...(options.autoLogin !== undefined ? { autoLogin: options.autoLogin } : {}),
          })
        : ipc.invoke(IPC_CHANNELS.PI_ULTRA_STATUS),
    pickBinary: (options) =>
      options
        ? ipc.invoke(IPC_CHANNELS.PI_ULTRA_PICK_BINARY, options)
        : ipc.invoke(IPC_CHANNELS.PI_ULTRA_PICK_BINARY),
    login: () => ipc.invoke(IPC_CHANNELS.PI_ULTRA_LOGIN),
    cancelLogin: () => ipc.invoke(IPC_CHANNELS.PI_ULTRA_CANCEL_LOGIN),
    onChanged: (callback) => subscribe(IPC_CHANNELS.PI_ULTRA_CHANGED, () => callback()),
  };
}
