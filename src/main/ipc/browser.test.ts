import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserService } from '../services/browser/browserService';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  knownWorkspaces: new Set(['ws-1']),
  fakeWindow: {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, getZoomFactor: () => 1, send: vi.fn() },
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  },
  proxyListener: undefined as (() => void) | undefined,
}));

vi.mock('electron', () => ({
  app: { getPath: () => 'C:\\tmp' },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(channel, handler),
  },
  BrowserWindow: {
    fromWebContents: () => mocks.fakeWindow,
    getFocusedWindow: () => mocks.fakeWindow,
    getAllWindows: () => [mocks.fakeWindow],
  },
  session: { fromPartition: vi.fn() },
  shell: { openExternal: vi.fn() },
  WebContentsView: vi.fn(),
}));

vi.mock('./workspaces', () => ({
  getWorkspaceService: () => ({
    get: (id: string) =>
      mocks.knownWorkspaces.has(id)
        ? { id, name: 'Demo', repoPath: 'C:\\repo', vcs: 'git' }
        : undefined,
  }),
}));

vi.mock('./settings', () => ({
  getSettingsFile: () => ({ read: () => ({ preferences: {} }) }),
  onNetworkProxyChanged: (fn: () => void) => {
    mocks.proxyListener = fn;
  },
}));

const invoke = (channel: string, ...args: unknown[]) =>
  mocks.handlers.get(channel)?.({ sender: { id: 1 } }, ...args);

describe('browser IPC handlers', () => {
  const fakeService: BrowserService = {
    getState: vi.fn((workspaceId) => ({
      workspaceId,
      open: false,
      url: '',
      title: '',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      devtoolsOpen: false,
      logs: [],
    })),
    setOpen: vi.fn((workspaceId, open) => ({
      workspaceId,
      open,
      url: '',
      title: '',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      devtoolsOpen: false,
      logs: [],
    })),
    navigate: vi.fn(async (workspaceId, url) => ({
      ok: true as const,
      state: {
        workspaceId,
        open: true,
        url,
        title: 'App',
        loading: false,
        canGoBack: false,
        canGoForward: false,
        devtoolsOpen: false,
        logs: [],
      },
    })),
    action: vi.fn(async (workspaceId) => ({
      ok: true as const,
      state: {
        workspaceId,
        open: true,
        url: 'http://localhost:5173/',
        title: 'App',
        loading: false,
        canGoBack: false,
        canGoForward: false,
        devtoolsOpen: false,
        logs: [],
      },
    })),
    setBounds: vi.fn(),
    capture: vi.fn(async () => ({
      ok: true as const,
      image: { data: 'abc', mimeType: 'image/png' as const },
    })),
    snapshotDom: vi.fn(async () => ({
      ok: true as const,
      snapshot: { viewportWidth: 800, viewportHeight: 600, elements: [] },
    })),
    inspect: vi.fn(async () => ({
      ok: true as const,
      hasPage: false,
      url: '',
      title: '',
      loading: false,
    })),
    refreshProxy: vi.fn(),
    closeWorkspace: vi.fn(),
    disposeAll: vi.fn(),
  };

  beforeAll(async () => {
    const { registerBrowserHandlers } = await import('./browser');
    registerBrowserHandlers(() => fakeService);
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('validates inputs, rejects unknown workspaces, and forwards valid calls', async () => {
    expect(
      await invoke(IPC_CHANNELS.BROWSER_STATE, { workspaceId: 'ws-1', extra: 1 })
    ).toMatchObject({
      ok: false,
    });
    expect(await invoke(IPC_CHANNELS.BROWSER_STATE, { workspaceId: 'missing' })).toMatchObject({
      ok: false,
    });

    expect(await invoke(IPC_CHANNELS.BROWSER_STATE, { workspaceId: 'ws-1' })).toMatchObject({
      ok: true,
      state: { workspaceId: 'ws-1', open: false },
    });
    expect(
      await invoke(IPC_CHANNELS.BROWSER_SET_OPEN, { workspaceId: 'ws-1', open: true })
    ).toMatchObject({ ok: true, state: { open: true } });
    expect(
      await invoke(IPC_CHANNELS.BROWSER_NAVIGATE, {
        workspaceId: 'ws-1',
        url: 'http://localhost:5173',
      })
    ).toMatchObject({ ok: true });
    expect(
      await invoke(IPC_CHANNELS.BROWSER_ACTION, { workspaceId: 'ws-1', action: 'reload' })
    ).toMatchObject({ ok: true });
    expect(
      await invoke(IPC_CHANNELS.BROWSER_SET_BOUNDS, {
        workspaceId: 'ws-1',
        visible: true,
        bounds: { x: 10, y: 20, width: 300, height: 400 },
        viewport: { width: 1280, height: 800 },
      })
    ).toEqual({ ok: true });
    expect(fakeService.setBounds).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws-1',
        visible: true,
        bounds: { x: 10, y: 20, width: 300, height: 400 },
        viewport: { width: 1280, height: 800 },
      })
    );
    expect(
      await invoke(IPC_CHANNELS.BROWSER_SET_BOUNDS, {
        workspaceId: 'ws-1',
        visible: true,
        bounds: { x: 10, y: 20, width: 300, height: 400 },
        viewport: { width: 0, height: 800 },
      })
    ).toMatchObject({ ok: false });
    expect(await invoke(IPC_CHANNELS.BROWSER_CAPTURE, { workspaceId: 'ws-1' })).toEqual({
      ok: true,
      image: { data: 'abc', mimeType: 'image/png' },
    });
    expect(await invoke(IPC_CHANNELS.BROWSER_SNAPSHOT_DOM, { workspaceId: 'ws-1' })).toEqual({
      ok: true,
      snapshot: { viewportWidth: 800, viewportHeight: 600, elements: [] },
    });
  });
});
