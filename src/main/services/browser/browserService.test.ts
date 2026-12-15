import vm from 'node:vm';
import type { BrowserBounds, BrowserStateView } from '@shared/types/browser';
import { describe, expect, it, vi } from 'vitest';
import {
  type BrowserHostWindow,
  type BrowserImageHandle,
  type BrowserProxyConfig,
  type BrowserViewEvents,
  type BrowserViewHandle,
  createBrowserService,
  proxyConfigFor,
  SNAPSHOT_DOM_SCRIPT,
  sanitizeDomSnapshot,
} from './browserService';

function fakeImage(
  opts: { empty?: boolean; width?: number; pngBytes?: number; jpegBytes?: number } = {}
): BrowserImageHandle {
  const width = opts.width ?? 800;
  const pngSize = opts.pngBytes ?? 128;
  const jpegSize = opts.jpegBytes ?? 64;
  return {
    isEmpty: () => opts.empty === true,
    getSize: () => ({ width, height: 600 }),
    resize: ({ width: nextW }) => fakeImage({ ...opts, width: nextW }),
    toPNG: () => Buffer.alloc(pngSize, 1),
    toJPEG: () => Buffer.alloc(jpegSize, 2),
  };
}

function setup() {
  const changes: Array<{ workspaceId: string; state: BrowserStateView }> = [];
  const openExternal = vi.fn(async () => {});
  const views = new Map<
    string,
    {
      proxy: BrowserProxyConfig;
      events: BrowserViewEvents;
      handle: BrowserViewHandle;
      currentUrl: string;
      visible: boolean;
      bounds: BrowserBounds;
      devTools: boolean;
      canBack: boolean;
      canForward: boolean;
      evalText: string;
      image: BrowserImageHandle;
      autoFinishLoad: boolean;
    }
  >();

  const attachedViews: unknown[] = [];
  let winDestroyed = false;
  let zoomFactor = 1;
  const hostWindow: BrowserHostWindow = {
    raw: { id: 'win-1' },
    isDestroyed: () => winDestroyed,
    getZoomFactor: () => zoomFactor,
    addChildView: vi.fn((viewRaw) => {
      if (!attachedViews.includes(viewRaw)) attachedViews.push(viewRaw);
    }),
    removeChildView: vi.fn((viewRaw) => {
      const idx = attachedViews.indexOf(viewRaw);
      if (idx >= 0) attachedViews.splice(idx, 1);
    }),
  };

  let proxyConfig: Parameters<typeof proxyConfigFor>[0] = {
    mode: 'system',
    gitCompatibility: false,
  };

  const service = createBrowserService({
    getProxyConfig: () => proxyConfig,
    onStateChanged: (workspaceId, state) => changes.push({ workspaceId, state }),
    openExternal,
    getActiveWindow: () => hostWindow,
    now: () => 1_700_000_000_000,
    createView: (workspaceId, proxy, events) => {
      const state = {
        proxy,
        events,
        currentUrl: '',
        visible: false,
        bounds: { x: 0, y: 0, width: 0, height: 0 },
        devTools: false,
        canBack: false,
        canForward: false,
        evalText: 'Rendered App Text',
        image: fakeImage(),
        autoFinishLoad: true,
        handle: null as unknown as BrowserViewHandle,
      };
      const handle: BrowserViewHandle = {
        raw: { id: `view-${workspaceId}` },
        setBounds: vi.fn((b) => {
          state.bounds = b;
        }),
        setVisible: vi.fn((v) => {
          state.visible = v;
        }),
        loadURL: vi.fn(async (url) => {
          state.currentUrl = url;
          events.onStartLoading();
          events.onStartNavigation({ url, isSameDocument: false, isMainFrame: true });
          events.onNavigate(url);
          events.onTitleUpdated(`Title for ${url}`);
          if (state.autoFinishLoad) events.onStopLoading();
        }),
        reload: vi.fn(() => {
          events.onStartLoading();
          if (state.autoFinishLoad) events.onStopLoading();
        }),
        stop: vi.fn(),
        goBack: vi.fn(),
        goForward: vi.fn(),
        canGoBack: () => state.canBack,
        canGoForward: () => state.canForward,
        getURL: () => state.currentUrl,
        openDevTools: vi.fn(() => {
          state.devTools = true;
          events.onDevToolsChanged(true);
        }),
        closeDevTools: vi.fn(() => {
          state.devTools = false;
          events.onDevToolsChanged(false);
        }),
        isDevToolsOpened: () => state.devTools,
        capturePage: vi.fn(async () => state.image),
        executeJavaScript: vi.fn(async () => state.evalText),
        setProxy: vi.fn(async (next) => {
          state.proxy = next;
        }),
        destroy: vi.fn(),
      };
      state.handle = handle;
      views.set(workspaceId, state);
      return handle;
    },
  });

  return {
    service,
    changes,
    openExternal,
    views,
    attachedViews,
    hostWindow,
    setZoomFactor: (z: number) => {
      zoomFactor = z;
    },
    setWinDestroyed: (d: boolean) => {
      winDestroyed = d;
    },
    setProxyConfig: (next: typeof proxyConfig) => {
      proxyConfig = next;
    },
  };
}

describe('proxyConfigFor', () => {
  it('maps system, manual, and environment proxy configurations with <local> bypass', () => {
    expect(proxyConfigFor(undefined)).toEqual({ mode: 'system' });
    expect(
      proxyConfigFor({ mode: 'manual', url: 'http://127.0.0.1:7890', gitCompatibility: false })
    ).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'http://127.0.0.1:7890',
      proxyBypassRules: '<local>',
    });
    expect(
      proxyConfigFor(
        { mode: 'environment', gitCompatibility: false },
        { HTTPS_PROXY: 'http://127.0.0.1:8888' }
      )
    ).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'http://127.0.0.1:8888/',
      proxyBypassRules: '<local>',
    });
    expect(proxyConfigFor({ mode: 'environment', gitCompatibility: false }, {})).toEqual({
      mode: 'direct',
    });
  });
});

describe('createBrowserService', () => {
  it('lazily creates views on navigate, tracks console errors/warnings, and keeps URL on failed load', async () => {
    const { service, views } = setup();
    expect(service.getState('ws1')).toMatchObject({ open: false, url: '', logs: [] });
    expect(views.size).toBe(0);

    const bad = await service.navigate('ws1', 'file:///etc/passwd');
    expect(bad.ok).toBe(false);
    expect(views.size).toBe(0);

    const ok = await service.navigate('ws1', ':5173/app');
    expect(ok.ok).toBe(true);
    const v = views.get('ws1');
    expect(v).toBeDefined();
    expect(service.getState('ws1')).toMatchObject({
      open: true,
      url: 'http://localhost:5173/app',
      title: 'Title for http://localhost:5173/app',
      loading: false,
    });

    // Only error and warning console levels are recorded; ring buffer caps at 80
    v?.events.onConsoleMessage({
      level: 'info',
      message: 'ignored',
      sourceId: 'a.js',
      lineNumber: 1,
    });
    for (let i = 0; i < 85; i += 1) {
      v?.events.onConsoleMessage({
        level: i % 2 === 0 ? 'error' : 'warning',
        message: `msg-${i}`,
        sourceId: 'app.tsx',
        lineNumber: i + 1,
      });
    }
    const logs = service.getState('ws1').logs;
    expect(logs).toHaveLength(80);
    expect(logs[0]?.message).toBe('msg-5');

    // Failed load keeps original http URL even if Chromium navigated internally to chrome-error
    if (v) v.currentUrl = 'chrome-error://chromewebdata/';
    v?.events.onNavigate('chrome-error://chromewebdata/');
    v?.events.onFailLoad({
      errorCode: -102,
      errorDescription: 'ERR_CONNECTION_REFUSED',
      validatedURL: 'http://localhost:5173/app',
      isMainFrame: true,
    });
    expect(service.getState('ws1').url).toBe('http://localhost:5173/app');
    expect(service.getState('ws1').loadError).toContain('ERR_CONNECTION_REFUSED');

    // Reload when on chrome-error re-invokes loadURL with original URL
    await service.action('ws1', 'reload');
    expect(v?.handle.loadURL).toHaveBeenLastCalledWith('http://localhost:5173/app');
  });

  it('scales bounds by window zoomFactor, detaches inactive views, and captures when hidden', async () => {
    const { service, views, attachedViews, hostWindow, setZoomFactor } = setup();
    setZoomFactor(1.5);
    await service.navigate('ws1', 'localhost:5173');
    await service.navigate('ws2', 'localhost:3000');

    service.setBounds({
      workspaceId: 'ws1',
      ownerWindow: hostWindow,
      visible: true,
      bounds: { x: 100, y: 50, width: 600, height: 400 },
    });
    expect(views.get('ws1')?.bounds).toEqual({ x: 150, y: 75, width: 900, height: 600 });
    expect(attachedViews).toEqual([views.get('ws1')?.handle.raw]);

    // Activating ws2 detaches ws1
    service.setBounds({
      workspaceId: 'ws2',
      ownerWindow: hostWindow,
      visible: true,
      bounds: { x: 100, y: 50, width: 600, height: 400 },
    });
    expect(attachedViews).toEqual([views.get('ws2')?.handle.raw]);
    expect(views.get('ws1')?.visible).toBe(false);

    // 后台抓取隐藏中的 ws1 时应在宿主窗口边界内以 stayHidden: true 挂载取帧，并在结束后恢复拆回
    const cap = await service.capture('ws1');
    expect(cap.ok).toBe(true);
    expect(views.get('ws1')?.handle.capturePage).toHaveBeenCalledWith({ stayHidden: true });
    expect(views.get('ws1')?.bounds).toEqual({ x: 150, y: 75, width: 900, height: 600 });
    expect(attachedViews).toEqual([views.get('ws2')?.handle.raw]);
    expect(views.get('ws1')?.visible).toBe(false);
  });

  it('优先使用宿主窗口内容区 DIP 尺寸与视口比例换算并钳制子视图边界，后台抓帧复用最近窗口内位置', async () => {
    const { service, views, attachedViews } = setup();
    let contentSize: { width: number; height: number } | undefined = { width: 1200, height: 800 };
    const sizedWindow: BrowserHostWindow = {
      raw: { id: 'win-sized' },
      isDestroyed: () => false,
      getZoomFactor: () => 2,
      getContentSize: () => contentSize,
      addChildView: vi.fn((viewRaw) => {
        if (!attachedViews.includes(viewRaw)) attachedViews.push(viewRaw);
      }),
      removeChildView: vi.fn((viewRaw) => {
        const idx = attachedViews.indexOf(viewRaw);
        if (idx >= 0) attachedViews.splice(idx, 1);
      }),
    };

    await service.navigate('ws1', 'localhost:5173');
    // 宿主窗口 DIP 为 1200x800、Renderer 视口为 1000x800（真实比例 1.2x1.0），越界右侧/底部应安全钳制到 [0, 1200] x [0, 800]
    service.setBounds({
      workspaceId: 'ws1',
      ownerWindow: sizedWindow,
      visible: true,
      bounds: { x: 400, y: 100, width: 700, height: 750 },
      viewport: { width: 1000, height: 800 },
    });
    expect(views.get('ws1')?.bounds).toEqual({ x: 480, y: 100, width: 720, height: 700 });

    // 临时隐藏后再后台抓帧，复用最近一次窗口内 lastBounds，不再移到 (-20000, -20000)
    service.setBounds({ workspaceId: 'ws1', ownerWindow: sizedWindow, visible: false });
    await service.capture('ws1');
    const setBoundsCalls = vi.mocked(views.get('ws1')?.handle.setBounds as ReturnType<typeof vi.fn>)
      .mock.calls;
    for (const [calledBounds] of setBoundsCalls) {
      expect((calledBounds as BrowserBounds).x).toBeGreaterThanOrEqual(0);
      expect((calledBounds as BrowserBounds).y).toBeGreaterThanOrEqual(0);
    }
    expect(views.get('ws1')?.bounds).toEqual({ x: 480, y: 100, width: 720, height: 700 });

    // 当视口外完全不可见时应自动拆下子视图
    contentSize = { width: 800, height: 600 };
    service.setBounds({
      workspaceId: 'ws1',
      ownerWindow: sizedWindow,
      visible: true,
      bounds: { x: 900, y: 0, width: 200, height: 200 },
      viewport: { width: 800, height: 600 },
    });
    expect(views.get('ws1')?.visible).toBe(false);
    expect(attachedViews).toEqual([]);
  });

  it('keeps HiDPI PNG resolution for UI captures, uses tighter JPEG fallback for AI inspect, and rejects empty captures', async () => {
    const { service, views } = setup();
    await service.navigate('ws1', 'localhost:5173');
    const v = views.get('ws1');
    expect(v).toBeDefined();
    if (!v) return;

    v.image = fakeImage({ width: 2400, pngBytes: 3 * 1024 * 1024, jpegBytes: 100_000 });
    const uiPngRes = await service.capture('ws1');
    expect(uiPngRes).toMatchObject({ ok: true, image: { mimeType: 'image/png' } });

    const aiInspectRes = await service.inspect('ws1', { waitMs: 0 });
    expect(aiInspectRes).toMatchObject({ ok: true, screenshot: { mimeType: 'image/jpeg' } });

    v.image = fakeImage({ width: 2400, pngBytes: 13 * 1024 * 1024, jpegBytes: 200_000 });
    const uiJpegRes = await service.capture('ws1');
    expect(uiJpegRes).toMatchObject({ ok: true, image: { mimeType: 'image/jpeg' } });

    v.image = fakeImage({ empty: true });
    const emptyRes = await service.capture('ws1');
    expect(emptyRes.ok).toBe(false);
  });

  it('handles AI inspect: empty state, localhost open, SSRF redirect blocking, and abort', async () => {
    const { service, views } = setup();
    const emptyInspect = await service.inspect('ws1', {});
    expect(emptyInspect).toEqual({ ok: true, hasPage: false, url: '', title: '', loading: false });

    const localInspect = await service.inspect('ws1', { url: 'localhost:5173', waitMs: 0 });
    expect(localInspect).toMatchObject({
      ok: true,
      hasPage: true,
      url: 'http://localhost:5173/',
      text: 'Rendered App Text',
      screenshot: { mimeType: 'image/png' },
    });

    // Rejects private/metadata input directly
    const ssrfInput = await service.inspect('ws1', { url: 'http://169.254.169.254/latest' });
    expect(ssrfInput.ok).toBe(false);

    // Blocks redirected URL if page ended up on private IP
    const viewEntry = views.get('ws1');
    if (viewEntry) viewEntry.currentUrl = 'http://192.168.1.1/router';
    const redirected = await service.inspect('ws1', { waitMs: 0 });
    expect(redirected).toMatchObject({ ok: false });
    expect((redirected as { error: string }).error).toContain('Blocked redirected URL');

    // Supports abort signal
    const controller = new AbortController();
    controller.abort();
    const aborted = await service.inspect('ws1', { url: 'localhost:5173' }, controller.signal);
    expect(aborted.ok).toBe(false);
  });

  it('refreshes proxy on active views and disposes views cleanly', async () => {
    const { service, views, setProxyConfig } = setup();
    await service.navigate('ws1', 'localhost:5173');
    setProxyConfig({ mode: 'manual', url: 'http://127.0.0.1:7890', gitCompatibility: false });
    service.refreshProxy();
    expect(views.get('ws1')?.handle.setProxy).toHaveBeenCalledWith({
      mode: 'fixed_servers',
      proxyRules: 'http://127.0.0.1:7890',
      proxyBypassRules: '<local>',
    });

    const handle = views.get('ws1')?.handle;
    service.closeWorkspace('ws1');
    expect(handle?.destroy).toHaveBeenCalledTimes(1);
    expect(service.getState('ws1')).toMatchObject({ open: false, url: '' });
  });

  it('keeps view attached and visible when setBounds re-shows it during an offscreen capture', async () => {
    const { service, views, attachedViews, hostWindow } = setup();
    await service.navigate('ws1', 'localhost:5173');
    const v = views.get('ws1');
    expect(v).toBeDefined();
    if (!v) return;

    let resolveCapture: ((image: BrowserImageHandle) => void) | undefined;
    vi.mocked(v.handle.capturePage).mockImplementationOnce(
      () =>
        new Promise<BrowserImageHandle>((resolve) => {
          resolveCapture = resolve;
        })
    );

    const capturePromise = service.capture('ws1');
    expect(resolveCapture).toBeDefined();

    // Overlay closes before offscreen capture completes, re-showing ws1 in place
    service.setBounds({
      workspaceId: 'ws1',
      ownerWindow: hostWindow,
      visible: true,
      bounds: { x: 100, y: 50, width: 600, height: 400 },
    });

    resolveCapture?.(fakeImage());
    const result = await capturePromise;

    expect(result.ok).toBe(true);
    expect(attachedViews).toEqual([v.handle.raw]);
    expect(v.visible).toBe(true);
    expect(v.bounds).toEqual({ x: 100, y: 50, width: 600, height: 400 });
  });

  it('sanitizes DOM snapshots cleanly and enforces cycle-free parentIndex invariants', async () => {
    const sanitized = sanitizeDomSnapshot(
      {
        viewportWidth: 1280,
        viewportHeight: 800,
        elements: [
          {
            index: 10,
            parentIndex: 10, // self cycle must be stripped to -1
            tag: 'DIV',
            id: 'app\x00root',
            classes: 'flex\n col',
            selector: '#app-root',
            text: 'a'.repeat(200),
            html: '<div id="app-root">hi</div>',
            styles: 'display:flex',
            rect: { x: 0, y: 0, width: 1000, height: 600 },
          },
          {
            index: 15,
            parentIndex: 99, // forward / invalid parent must become -1
            tag: 'span',
            selector: 'span',
            rect: { x: 0, y: 0, width: 0, height: 10 }, // invalid width -> filtered out
          },
          {
            index: 20,
            parentIndex: 10, // maps cleanly to new index 0
            tag: 'BUTTON',
            selector: '#app-root > button',
            html: '<button>Go</button>',
            rect: { x: 12, y: 24, width: 80, height: 32 },
          },
        ],
      },
      { width: 800, height: 600 }
    );

    expect(sanitized.viewportWidth).toBe(1280);
    expect(sanitized.elements).toHaveLength(2);
    expect(sanitized.elements[0]).toMatchObject({
      index: 0,
      parentIndex: -1,
      tag: 'div',
      id: 'app root',
      classes: 'flex  col',
    });
    expect(sanitized.elements[0]?.text).toHaveLength(120);
    expect(sanitized.elements[1]).toMatchObject({
      index: 1,
      parentIndex: 0,
      tag: 'button',
      selector: '#app-root > button',
    });

    const { service, views } = setup();
    expect(await service.snapshotDom('ws1')).toMatchObject({ ok: false });
    await service.navigate('ws1', 'localhost:5173');
    const v = views.get('ws1');
    if (v) {
      vi.mocked(v.handle.executeJavaScript).mockResolvedValueOnce({
        viewportWidth: 900,
        viewportHeight: 700,
        elements: [
          {
            index: 0,
            parentIndex: -1,
            tag: 'button',
            id: 'save',
            selector: '#save',
            text: 'Save',
            html: '<button id="save">Save</button>',
            rect: { x: 10, y: 20, width: 80, height: 30 },
          },
        ],
      });
    }
    const domRes = await service.snapshotDom('ws1');
    expect(domRes).toEqual({
      ok: true,
      snapshot: {
        viewportWidth: 900,
        viewportHeight: 700,
        elements: [
          {
            index: 0,
            parentIndex: -1,
            tag: 'button',
            id: 'save',
            selector: '#save',
            text: 'Save',
            html: '<button id="save">Save</button>',
            rect: { x: 10, y: 20, width: 80, height: 30 },
          },
        ],
      },
    });
  });

  it('SNAPSHOT_DOM_SCRIPT 优先结合 visualViewport 宽高与偏移校准 DOM 坐标', () => {
    const makeClone = (outerHTML: string) => {
      const cloned = {
        outerHTML,
        querySelectorAll: () => [],
        cloneNode: () => cloned,
      };
      return cloned;
    };
    const button = {
      nodeType: 1,
      tagName: 'BUTTON',
      id: 'ok',
      className: 'btn',
      children: [],
      outerHTML: '<button id="ok">OK</button>',
      innerText: 'OK',
      parentElement: null,
      previousElementSibling: null,
      nextElementSibling: null,
      getAttribute: () => null,
      cloneNode: () => makeClone('<button id="ok">OK</button>'),
      getBoundingClientRect: () => ({
        left: 160,
        top: 120,
        right: 240,
        bottom: 152,
        width: 80,
        height: 32,
      }),
    };
    const body = {
      nodeType: 1,
      tagName: 'BODY',
      id: '',
      className: '',
      children: [button],
      outerHTML: '<body></body>',
      innerText: '',
      parentElement: null,
      previousElementSibling: null,
      nextElementSibling: null,
      getAttribute: () => null,
      cloneNode: () => makeClone('<body></body>'),
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        right: 1200,
        bottom: 800,
        width: 1200,
        height: 800,
      }),
    };
    const sandbox = {
      Element: class {},
      document: {
        documentElement: { clientWidth: 1200, clientHeight: 800 },
        body,
      },
      window: {
        innerWidth: 1200,
        innerHeight: 800,
        visualViewport: {
          width: 600,
          height: 400,
          offsetLeft: 100,
          offsetTop: 80,
        },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      },
    };
    const result = vm.runInNewContext(SNAPSHOT_DOM_SCRIPT, sandbox) as {
      viewportWidth: number;
      viewportHeight: number;
      elements: Array<{ tag: string; rect: BrowserBounds }>;
    };
    expect(result.viewportWidth).toBe(600);
    expect(result.viewportHeight).toBe(400);
    expect(result.elements[1]).toMatchObject({
      tag: 'button',
      rect: { x: 60, y: 40, width: 80, height: 32 },
    });
  });
});
