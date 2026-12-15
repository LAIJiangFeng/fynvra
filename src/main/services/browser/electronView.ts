import {
  chordFromEvent,
  type KeybindingOverrides,
  keyPlatformOf,
  resolveKeybindings,
} from '@shared/keybindings';
import { isLoopbackBrowserUrl, normalizeBrowserInputUrl } from '@shared/types/browser';
import {
  BrowserWindow,
  type NativeImage,
  type Session,
  session,
  shell,
  type WebContents,
  WebContentsView,
} from 'electron';
import { defaultZoomAlias, zoomLevelFor } from '../../windows/zoomShortcuts';
import {
  type BrowserHostWindow,
  type BrowserImageHandle,
  type BrowserProxyConfig,
  type BrowserViewEvents,
  type BrowserViewHandle,
  isAllowedBrowserProtocol,
} from './browserService';

const hardenedSessions = new WeakSet<Session>();

function hardenSession(partSession: Session): void {
  if (hardenedSessions.has(partSession)) return;
  hardenedSessions.add(partSession);
  partSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  partSession.setPermissionCheckHandler(() => false);
  partSession.on('will-download', (event) => event.preventDefault());
}

function wrapImage(image: NativeImage): BrowserImageHandle {
  return {
    isEmpty: () => image.isEmpty(),
    getSize: () => image.getSize(),
    resize: (options) => wrapImage(image.resize(options)),
    toPNG: () => image.toPNG(),
    toJPEG: (quality) => image.toJPEG(quality),
  };
}

export function wrapElectronWindow(win: BrowserWindow): BrowserHostWindow {
  return {
    raw: win,
    isDestroyed: () => win.isDestroyed(),
    getZoomFactor: () =>
      win.isDestroyed() || win.webContents.isDestroyed() ? 1 : win.webContents.getZoomFactor(),
    getContentSize: () => {
      if (win.isDestroyed() || typeof win.getContentBounds !== 'function') return undefined;
      const { width, height } = win.getContentBounds();
      return width > 0 && height > 0 ? { width, height } : undefined;
    },
    addChildView: (viewRaw) => {
      if (!win.isDestroyed()) win.contentView.addChildView(viewRaw as WebContentsView);
    },
    removeChildView: (viewRaw) => {
      if (!win.isDestroyed()) win.contentView.removeChildView(viewRaw as WebContentsView);
    },
  };
}

/** 将内置浏览器子视图重置为 100% 缩放并锁定双指捏合，避免分区残留或手势缩放导致坐标系错位 */
export function resetBrowserViewZoom(wc: WebContents): void {
  if (wc.isDestroyed()) return;
  if (wc.getZoomLevel() !== 0) {
    wc.setZoomLevel(0);
  }
  void Promise.resolve(wc.setVisualZoomLevelLimits(1, 1)).catch(() => undefined);
}

export function openExternalHttpUrl(url: string): Promise<void> {
  if (!isAllowedBrowserProtocol(url)) return Promise.resolve();
  return shell.openExternal(url);
}

/** 根据子视图反查其所属宿主窗口（`fromWebContents` 取不到时遍历子视图树） */
function findHostWindowForView(wc: WebContents, view: WebContentsView): BrowserWindow | null {
  const direct = BrowserWindow.fromWebContents(wc);
  if (direct && !direct.isDestroyed()) return direct;
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && win.contentView.children.includes(view)) return win;
  }
  return null;
}

export function createElectronBrowserView(
  workspaceId: string,
  proxyConfig: BrowserProxyConfig,
  events: BrowserViewEvents,
  options?: { getKeybindingOverrides?: () => KeybindingOverrides | undefined }
): BrowserViewHandle {
  const partSession = session.fromPartition(`fynvra-browser:${workspaceId}`, { cache: true });
  hardenSession(partSession);
  void partSession.setProxy(proxyConfig).catch(() => undefined);

  const view = new WebContentsView({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
      session: partSession,
    },
  });

  const wc = view.webContents;
  resetBrowserViewZoom(wc);

  // 焦点位于内置浏览器网页内部时：
  // 1. 屏蔽默认隐藏菜单对子视图的缩放加速键，并将全局缩放快捷键转发到宿主主窗口；
  // 2. 捕获全局截图快捷键并把键盘焦点切回主界面。
  wc.on('before-input-event', (event, input) => {
    wc.setIgnoreMenuShortcuts(defaultZoomAlias(input, process.platform) !== null);
    const overrides = options?.getKeybindingOverrides?.();
    const hostWin = findHostWindowForView(wc, view);
    if (hostWin && !hostWin.webContents.isDestroyed()) {
      const nextZoom = zoomLevelFor(input, hostWin.webContents.getZoomLevel(), overrides);
      if (nextZoom !== null) {
        event.preventDefault();
        hostWin.webContents.setZoomLevel(nextZoom);
        resetBrowserViewZoom(wc);
        return;
      }
    }
    if (input.type !== 'keyDown' || input.isAutoRepeat === true) return;
    const chord = chordFromEvent({
      key: input.key,
      code: input.code,
      ctrlKey: input.control,
      altKey: input.alt,
      shiftKey: input.shift,
      metaKey: input.meta,
      isComposing: input.isComposing,
    });
    if (chord === null) return;
    const bindings = resolveKeybindings(overrides, keyPlatformOf(process.platform));
    if (chord !== bindings['browser-capture']) return;
    event.preventDefault();
    if (hostWin && !hostWin.webContents.isDestroyed()) {
      hostWin.webContents.focus();
    }
    events.onCaptureShortcut?.();
  });

  wc.on('dom-ready', () => resetBrowserViewZoom(wc));
  wc.on('zoom-changed', (event) => {
    event.preventDefault();
    resetBrowserViewZoom(wc);
  });

  wc.on('will-navigate', (details) => {
    if (!isAllowedBrowserProtocol(details.url)) details.preventDefault();
  });
  wc.on('will-redirect', (details) => {
    if (!isAllowedBrowserProtocol(details.url)) details.preventDefault();
  });
  wc.setWindowOpenHandler(({ url }) => {
    const norm = normalizeBrowserInputUrl(url);
    if (norm.ok) {
      if (isLoopbackBrowserUrl(norm.url)) events.onLoopbackOpenUrl(norm.url);
      else events.onOpenExternalUrl(norm.url);
    }
    return { action: 'deny' };
  });

  wc.on('console-message', (details) => {
    events.onConsoleMessage({
      level: details.level,
      message: details.message,
      sourceId: details.sourceId,
      lineNumber: details.lineNumber,
    });
  });
  wc.on('did-start-loading', () => events.onStartLoading());
  wc.on('did-stop-loading', () => events.onStopLoading());
  wc.on('did-start-navigation', (details) => {
    events.onStartNavigation({
      url: details.url,
      isSameDocument: details.isSameDocument,
      isMainFrame: details.isMainFrame,
    });
  });
  wc.on('did-navigate', (_event, url) => {
    resetBrowserViewZoom(wc);
    events.onNavigate(url);
  });
  wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame) {
      resetBrowserViewZoom(wc);
      events.onNavigate(url);
    }
  });
  wc.on('page-title-updated', (_event, title) => events.onTitleUpdated(title));
  wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    events.onFailLoad({ errorCode, errorDescription, validatedURL, isMainFrame });
  });
  wc.on('render-process-gone', (_event, details) => events.onRenderProcessGone(details.reason));
  wc.on('devtools-opened', () => events.onDevToolsChanged(true));
  wc.on('devtools-closed', () => events.onDevToolsChanged(false));

  return {
    raw: view,
    setBounds: (bounds) => view.setBounds(bounds),
    setVisible: (visible) => view.setVisible(visible),
    loadURL: (url) => (wc.isDestroyed() ? Promise.resolve() : wc.loadURL(url)),
    reload: () => {
      if (!wc.isDestroyed()) wc.reload();
    },
    stop: () => {
      if (!wc.isDestroyed()) wc.stop();
    },
    goBack: () => {
      if (!wc.isDestroyed() && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    },
    goForward: () => {
      if (!wc.isDestroyed() && wc.navigationHistory.canGoForward())
        wc.navigationHistory.goForward();
    },
    canGoBack: () => (!wc.isDestroyed() ? wc.navigationHistory.canGoBack() : false),
    canGoForward: () => (!wc.isDestroyed() ? wc.navigationHistory.canGoForward() : false),
    getURL: () => (!wc.isDestroyed() ? wc.getURL() : ''),
    openDevTools: () => {
      if (!wc.isDestroyed()) wc.openDevTools({ mode: 'detach' });
    },
    closeDevTools: () => {
      if (!wc.isDestroyed()) wc.closeDevTools();
    },
    isDevToolsOpened: () => (!wc.isDestroyed() ? wc.isDevToolsOpened() : false),
    capturePage: async (opts) => {
      resetBrowserViewZoom(wc);
      return wrapImage(
        opts === undefined ? await wc.capturePage() : await wc.capturePage(undefined, opts)
      );
    },
    executeJavaScript: (code) =>
      wc.isDestroyed() ? Promise.resolve('') : wc.executeJavaScript(code, true),
    setProxy: (proxy) => partSession.setProxy(proxy),
    destroy: () => {
      if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false });
    },
  };
}
