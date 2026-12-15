import type { Input } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserViewEvents } from './browserService';

const mocks = vi.hoisted(() => {
  const wcHandlers = new Map<string, (...args: unknown[]) => void>();
  let viewZoomLevel = 1.5;
  let hostZoomLevel = 0;
  let viewDestroyed = false;
  let hostDestroyed = false;
  let contentBounds = { x: 0, y: 0, width: 1280, height: 800 };

  const fakeImage = {
    isEmpty: () => false,
    getSize: () => ({ width: 800, height: 600 }),
    resize: () => fakeImage,
    toPNG: () => Buffer.from('png'),
    toJPEG: () => Buffer.from('jpg'),
  };

  const viewWc = {
    isDestroyed: () => viewDestroyed,
    getZoomLevel: vi.fn(() => viewZoomLevel),
    setZoomLevel: vi.fn((next: number) => {
      viewZoomLevel = next;
    }),
    setVisualZoomLevelLimits: vi.fn(async () => undefined),
    setIgnoreMenuShortcuts: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      wcHandlers.set(event, listener);
    }),
    capturePage: vi.fn(async () => fakeImage),
    loadURL: vi.fn(async () => undefined),
    reload: vi.fn(),
    stop: vi.fn(),
    navigationHistory: {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: vi.fn(),
      goForward: vi.fn(),
    },
    getURL: () => 'http://localhost:5173/',
    openDevTools: vi.fn(),
    closeDevTools: vi.fn(),
    isDevToolsOpened: () => false,
    executeJavaScript: vi.fn(async () => null),
    close: vi.fn(),
  };

  const viewInstance = {
    webContents: viewWc,
    setBounds: vi.fn(),
    setVisible: vi.fn(),
  };

  const hostWc = {
    isDestroyed: () => hostDestroyed,
    getZoomLevel: vi.fn(() => hostZoomLevel),
    setZoomLevel: vi.fn((next: number) => {
      hostZoomLevel = next;
    }),
    focus: vi.fn(),
  };

  const hostWin = {
    isDestroyed: () => hostDestroyed,
    webContents: hostWc,
    getContentBounds: vi.fn(() => contentBounds),
    contentView: {
      children: [viewInstance],
      addChildView: vi.fn(),
      removeChildView: vi.fn(),
    },
  };

  const partSession = {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    on: vi.fn(),
    setProxy: vi.fn(async () => undefined),
  };

  return {
    wcHandlers,
    viewWc,
    viewInstance,
    hostWc,
    hostWin,
    partSession,
    getViewZoomLevel: () => viewZoomLevel,
    setViewZoomLevel: (z: number) => {
      viewZoomLevel = z;
    },
    getHostZoomLevel: () => hostZoomLevel,
    setHostZoomLevel: (z: number) => {
      hostZoomLevel = z;
    },
    setViewDestroyed: (v: boolean) => {
      viewDestroyed = v;
    },
    setHostDestroyed: (v: boolean) => {
      hostDestroyed = v;
    },
    setContentBounds: (next: typeof contentBounds) => {
      contentBounds = next;
    },
  };
});

vi.mock('electron', () => ({
  BrowserWindow: {
    fromWebContents: vi.fn(() => mocks.hostWin),
    getAllWindows: vi.fn(() => [mocks.hostWin]),
  },
  WebContentsView: vi.fn(function WebContentsViewMock() {
    return mocks.viewInstance;
  }),
  session: {
    fromPartition: vi.fn(() => mocks.partSession),
  },
  shell: {
    openExternal: vi.fn(async () => undefined),
  },
}));

import {
  createElectronBrowserView,
  resetBrowserViewZoom,
  wrapElectronWindow,
} from './electronView';

function makeEvents(): BrowserViewEvents {
  return {
    onConsoleMessage: vi.fn(),
    onStartLoading: vi.fn(),
    onStopLoading: vi.fn(),
    onStartNavigation: vi.fn(),
    onNavigate: vi.fn(),
    onTitleUpdated: vi.fn(),
    onFailLoad: vi.fn(),
    onRenderProcessGone: vi.fn(),
    onDevToolsChanged: vi.fn(),
    onOpenExternalUrl: vi.fn(),
    onLoopbackOpenUrl: vi.fn(),
    onCaptureShortcut: vi.fn(),
  };
}

function makeInput(key: string, mods: Partial<Input> = {}): Input {
  const codeMap: Record<string, string> = {
    '=': 'Equal',
    '+': 'Equal',
    '-': 'Minus',
    '0': 'Digit0',
  };
  return {
    type: 'keyDown',
    key,
    code: codeMap[key] ?? `Key${key.toUpperCase()}`,
    meta: false,
    control: false,
    alt: false,
    shift: false,
    isComposing: false,
    isAutoRepeat: false,
    ...mods,
  } as Input;
}

describe('electronView', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.wcHandlers.clear();
    mocks.setViewZoomLevel(1.5);
    mocks.setHostZoomLevel(0);
    mocks.setViewDestroyed(false);
    mocks.setHostDestroyed(false);
    mocks.setContentBounds({ x: 0, y: 0, width: 1280, height: 800 });
  });

  it('wrapElectronWindow 通过 getContentBounds 返回有效内容区尺寸并在销毁或零宽高时返回 undefined', () => {
    const wrapped = wrapElectronWindow(mocks.hostWin as never);
    expect(wrapped.getContentSize?.()).toEqual({ width: 1280, height: 800 });

    mocks.setContentBounds({ x: 0, y: 0, width: 0, height: 800 });
    expect(wrapped.getContentSize?.()).toBeUndefined();

    mocks.setContentBounds({ x: 0, y: 0, width: 1280, height: 800 });
    mocks.setHostDestroyed(true);
    expect(wrapped.getContentSize?.()).toBeUndefined();
  });

  it('resetBrowserViewZoom 复位非零缩放、锁定捏合手势并吞掉销毁/拒绝异常', () => {
    mocks.viewWc.setVisualZoomLevelLimits.mockRejectedValueOnce(new Error('ignored'));
    resetBrowserViewZoom(mocks.viewWc as never);
    expect(mocks.viewWc.setZoomLevel).toHaveBeenCalledWith(0);
    expect(mocks.viewWc.setVisualZoomLevelLimits).toHaveBeenCalledWith(1, 1);

    vi.clearAllMocks();
    mocks.setViewDestroyed(true);
    resetBrowserViewZoom(mocks.viewWc as never);
    expect(mocks.viewWc.setZoomLevel).not.toHaveBeenCalled();
  });

  it('在创建、dom-ready、主帧导航及 zoom-changed 时强制复位子视图缩放', () => {
    const events = makeEvents();
    createElectronBrowserView('ws-1', { mode: 'direct' }, events);

    // 创建时即清理历史残留缩放
    expect(mocks.getViewZoomLevel()).toBe(0);
    expect(mocks.viewWc.setVisualZoomLevelLimits).toHaveBeenCalledWith(1, 1);

    // 模拟残留或外部改写后触发 dom-ready / did-navigate / did-navigate-in-page
    mocks.setViewZoomLevel(2);
    mocks.wcHandlers.get('dom-ready')?.();
    expect(mocks.getViewZoomLevel()).toBe(0);

    mocks.setViewZoomLevel(1.5);
    mocks.wcHandlers.get('did-navigate')?.({}, 'http://localhost:5173/a');
    expect(mocks.getViewZoomLevel()).toBe(0);
    expect(events.onNavigate).toHaveBeenCalledWith('http://localhost:5173/a');

    // 子帧 in-page 导航不触发复位与外层路由更新，主帧才触发
    mocks.setViewZoomLevel(1.5);
    mocks.wcHandlers.get('did-navigate-in-page')?.({}, 'http://localhost:5173/sub', false);
    expect(mocks.getViewZoomLevel()).toBe(1.5);

    mocks.wcHandlers.get('did-navigate-in-page')?.({}, 'http://localhost:5173/main', true);
    expect(mocks.getViewZoomLevel()).toBe(0);

    // 拦截滚轮/触控缩放事件并复位
    mocks.setViewZoomLevel(1);
    const zoomEvent = { preventDefault: vi.fn() };
    mocks.wcHandlers.get('zoom-changed')?.(zoomEvent, 'in');
    expect(zoomEvent.preventDefault).toHaveBeenCalled();
    expect(mocks.getViewZoomLevel()).toBe(0);
  });

  it('将子视图内全局缩放快捷键转发到宿主主窗口，屏蔽默认菜单缩放并保留截图快捷键', () => {
    const events = makeEvents();
    let overrides: Record<string, string> | undefined;
    createElectronBrowserView('ws-1', { mode: 'direct' }, events, {
      getKeybindingOverrides: () => overrides,
    });

    const mod = process.platform === 'darwin' ? { meta: true } : { control: true };
    const beforeInput = mocks.wcHandlers.get('before-input-event');
    expect(beforeInput).toBeDefined();

    // 默认缩放快捷键作用于宿主窗口，同时保持子视图为 0 级缩放
    mocks.setViewZoomLevel(1);
    const zoomInEvent = { preventDefault: vi.fn() };
    beforeInput?.(zoomInEvent, makeInput('=', mod));
    expect(mocks.viewWc.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);
    expect(zoomInEvent.preventDefault).toHaveBeenCalled();
    expect(mocks.hostWc.setZoomLevel).toHaveBeenCalledWith(0.5);
    expect(mocks.getViewZoomLevel()).toBe(0);

    // 改键后按旧默认缩放键仅忽略菜单加速键，不再触发宿主缩放
    overrides = { 'zoom-in': 'ctrl+alt+k' };
    const oldZoomEvent = { preventDefault: vi.fn() };
    beforeInput?.(oldZoomEvent, makeInput('=', mod));
    expect(mocks.viewWc.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true);
    expect(oldZoomEvent.preventDefault).not.toHaveBeenCalled();
    expect(mocks.hostWc.setZoomLevel).toHaveBeenCalledTimes(1);

    // 截图快捷键仍聚焦宿主窗口并触发回调
    const captureEvent = { preventDefault: vi.fn() };
    beforeInput?.(captureEvent, makeInput('s', { ...mod, shift: true }));
    expect(mocks.viewWc.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(false);
    expect(captureEvent.preventDefault).toHaveBeenCalled();
    expect(mocks.hostWc.focus).toHaveBeenCalled();
    expect(events.onCaptureShortcut).toHaveBeenCalled();
  });

  it('capturePage 抓帧前复位缩放，无 opts 时零参调用 wc.capturePage', async () => {
    const handle = createElectronBrowserView('ws-1', { mode: 'direct' }, makeEvents());
    mocks.setViewZoomLevel(2);

    await handle.capturePage();
    expect(mocks.getViewZoomLevel()).toBe(0);
    expect(mocks.viewWc.capturePage).toHaveBeenCalledWith();

    await handle.capturePage({ stayHidden: true });
    expect(mocks.viewWc.capturePage).toHaveBeenLastCalledWith(undefined, { stayHidden: true });
  });
});
