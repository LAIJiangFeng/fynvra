import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { selectBrowserOf, useBrowserStore } from './browser';

function Probe({ workspaceId }: { workspaceId: string }) {
  const state = useBrowserStore(selectBrowserOf(workspaceId));
  return createElement('span', null, `${state.workspaceId}:${state.open ? 'open' : 'closed'}`);
}

afterEach(() => {
  useBrowserStore.setState({
    byWorkspace: {},
    errorByWorkspace: {},
    selectedByWorkspace: {},
    previewByWorkspace: {},
  });
});

describe('selectBrowserOf', () => {
  it('returns a stable cached reference before workspace browser state loads', () => {
    const selector = selectBrowserOf('ws-1');
    const storeState = useBrowserStore.getState();

    const first = selector(storeState);
    const second = selector(storeState);

    expect(first).toBe(second);
    expect(selectBrowserOf('ws-1')(useBrowserStore.getState())).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.logs)).toBe(true);
    expect(renderToStaticMarkup(createElement(Probe, { workspaceId: 'ws-1' }))).toBe(
      '<span>ws-1:closed</span>'
    );
  });

  it('returns the stored browser state once loaded and stays referentially stable', () => {
    const loaded = {
      workspaceId: 'ws-1',
      open: true,
      url: 'http://localhost:5173',
      title: 'App',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      devtoolsOpen: false,
      logs: [],
    };
    useBrowserStore.setState({ byWorkspace: { 'ws-1': loaded } });

    const selector = selectBrowserOf('ws-1');
    const first = selector(useBrowserStore.getState());
    const second = selectBrowserOf('ws-1')(useBrowserStore.getState());
    expect(first).toBe(loaded);
    expect(second).toBe(first);
  });
});

describe('selectTab & forgetWorkspace', () => {
  it('tracks tab selection per workspace and avoids redundant state updates', () => {
    const store = useBrowserStore.getState();
    store.selectTab('ws-1', false);
    expect(useBrowserStore.getState().selectedByWorkspace).toEqual({});

    store.selectTab('ws-1', true);
    expect(useBrowserStore.getState().selectedByWorkspace['ws-1']).toBe(true);

    store.selectTab('ws-1', false);
    expect(useBrowserStore.getState().selectedByWorkspace['ws-1']).toBe(false);
  });

  it('clears tab selection when closing browser and forgets workspace state', async () => {
    useBrowserStore.setState({
      byWorkspace: {
        'ws-1': {
          workspaceId: 'ws-1',
          open: true,
          url: 'http://localhost:5173',
          title: 'App',
          loading: false,
          canGoBack: false,
          canGoForward: false,
          devtoolsOpen: false,
          logs: [],
        },
      },
      errorByWorkspace: { 'ws-1': 'err' },
      selectedByWorkspace: { 'ws-1': true },
    });

    await useBrowserStore.getState().setOpen('ws-1', false);
    expect(useBrowserStore.getState().byWorkspace['ws-1']?.open).toBe(false);
    expect(useBrowserStore.getState().selectedByWorkspace['ws-1']).toBe(false);

    useBrowserStore.getState().forgetWorkspace('ws-1');
    expect(useBrowserStore.getState().byWorkspace['ws-1']).toBeUndefined();
    expect(useBrowserStore.getState().errorByWorkspace['ws-1']).toBeUndefined();
    expect(useBrowserStore.getState().selectedByWorkspace['ws-1']).toBeUndefined();
    expect(useBrowserStore.getState().previewByWorkspace['ws-1']).toBeUndefined();
  });

  it('caches preview snapshots from capture, coalesces refreshPreview calls, and cleans up on forgetWorkspace', async () => {
    let resolveCapture:
      | ((res: { ok: true; image: { data: string; mimeType: 'image/png' } }) => void)
      | undefined;
    const capture = vi.fn(
      () =>
        new Promise<{ ok: true; image: { data: string; mimeType: 'image/png' } }>((resolve) => {
          resolveCapture = resolve;
        })
    );
    vi.stubGlobal('window', { fynvra: { browser: { capture } } });
    try {
      useBrowserStore.setState({
        byWorkspace: {
          'ws-1': {
            workspaceId: 'ws-1',
            open: true,
            url: 'http://localhost:5173',
            title: 'App',
            loading: false,
            canGoBack: false,
            canGoForward: false,
            devtoolsOpen: false,
            logs: [],
          },
        },
      });

      const first = useBrowserStore.getState().refreshPreview('ws-1');
      const second = useBrowserStore.getState().refreshPreview('ws-1');
      expect(capture).toHaveBeenCalledTimes(1);

      resolveCapture?.({ ok: true, image: { data: 'QUJD', mimeType: 'image/png' } });
      await Promise.all([first, second]);

      expect(useBrowserStore.getState().previewByWorkspace['ws-1']).toEqual({
        url: 'http://localhost:5173',
        dataUrl: 'data:image/png;base64,QUJD',
      });

      useBrowserStore.getState().forgetWorkspace('ws-1');
      expect(useBrowserStore.getState().previewByWorkspace['ws-1']).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('delegates snapshotDom cleanly to window.fynvra.browser.snapshotDom', async () => {
    const snapshot = { viewportWidth: 800, viewportHeight: 600, elements: [] };
    const snapshotDom = vi.fn(async () => ({ ok: true as const, snapshot }));
    vi.stubGlobal('window', { fynvra: { browser: { snapshotDom } } });
    try {
      const res = await useBrowserStore.getState().snapshotDom('ws-1');
      expect(snapshotDom).toHaveBeenCalledWith('ws-1');
      expect(res).toEqual({ ok: true, snapshot });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('setBounds 透传可选的 viewport 视口尺寸给 preload API', () => {
    const setBounds = vi.fn(async () => ({ ok: true as const }));
    vi.stubGlobal('window', { fynvra: { browser: { setBounds } } });
    try {
      const payload = {
        workspaceId: 'ws-1',
        visible: true,
        bounds: { x: 12.5, y: 40, width: 640.25, height: 480 },
        viewport: { width: 1280, height: 800 },
      };
      useBrowserStore.getState().setBounds(payload);
      expect(setBounds).toHaveBeenCalledWith(payload);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
