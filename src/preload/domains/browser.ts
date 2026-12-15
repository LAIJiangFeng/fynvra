import type {
  BrowserAction,
  BrowserBounds,
  BrowserDomSnapshot,
  BrowserStateView,
  BrowserViewportSize,
} from '@shared/types/browser';
import type { ChatImage } from '@shared/types/chat';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';

export interface BrowserApi {
  state(workspaceId: string): Promise<IpcResult<{ state: BrowserStateView }>>;
  setOpen(workspaceId: string, open: boolean): Promise<IpcResult<{ state: BrowserStateView }>>;
  navigate(workspaceId: string, url: string): Promise<IpcResult<{ state: BrowserStateView }>>;
  action(
    workspaceId: string,
    action: BrowserAction
  ): Promise<IpcResult<{ state: BrowserStateView }>>;
  setBounds(input: {
    workspaceId: string;
    visible: boolean;
    bounds?: BrowserBounds;
    viewport?: BrowserViewportSize;
  }): Promise<IpcResult>;
  capture(workspaceId: string): Promise<IpcResult<{ image: ChatImage }>>;
  snapshotDom(workspaceId: string): Promise<IpcResult<{ snapshot: BrowserDomSnapshot }>>;
  onChanged(
    callback: (payload: { workspaceId: string; state: BrowserStateView }) => void
  ): () => void;
  onCaptureShortcut(callback: (payload: { workspaceId: string }) => void): () => void;
}

type Invoker = { invoke<T>(channel: string, ...args: unknown[]): Promise<T> };
type Subscribe = (channel: string, listener: (...args: unknown[]) => void) => () => void;

/**
 * preload/index.ts 传入 ipcRenderer 与订阅函数；本文件不 import electron，供 preload/types 安全引用。
 */
export function createBrowserApi(ipc: Invoker, subscribe: Subscribe): BrowserApi {
  return {
    state: (workspaceId) => ipc.invoke(IPC_CHANNELS.BROWSER_STATE, { workspaceId }),
    setOpen: (workspaceId, open) =>
      ipc.invoke(IPC_CHANNELS.BROWSER_SET_OPEN, { workspaceId, open }),
    navigate: (workspaceId, url) => ipc.invoke(IPC_CHANNELS.BROWSER_NAVIGATE, { workspaceId, url }),
    action: (workspaceId, action) =>
      ipc.invoke(IPC_CHANNELS.BROWSER_ACTION, { workspaceId, action }),
    setBounds: (input) => ipc.invoke(IPC_CHANNELS.BROWSER_SET_BOUNDS, input),
    capture: (workspaceId) => ipc.invoke(IPC_CHANNELS.BROWSER_CAPTURE, { workspaceId }),
    snapshotDom: (workspaceId) => ipc.invoke(IPC_CHANNELS.BROWSER_SNAPSHOT_DOM, { workspaceId }),
    onChanged: (callback) =>
      subscribe(IPC_CHANNELS.BROWSER_CHANGED, (payload) => {
        if (payload && typeof payload === 'object') {
          callback(payload as { workspaceId: string; state: BrowserStateView });
        }
      }),
    onCaptureShortcut: (callback) =>
      subscribe(IPC_CHANNELS.BROWSER_CAPTURE_SHORTCUT, (payload) => {
        if (
          payload &&
          typeof payload === 'object' &&
          'workspaceId' in payload &&
          typeof (payload as { workspaceId: unknown }).workspaceId === 'string'
        ) {
          callback({ workspaceId: (payload as { workspaceId: string }).workspaceId });
        }
      }),
  };
}
