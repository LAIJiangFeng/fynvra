import { isLoopbackBrowserUrl, normalizeBrowserInputUrl } from '@shared/types/browser';
import {
  type BrowserWindow,
  type NativeImage,
  type Session,
  session,
  shell,
  WebContentsView,
} from 'electron';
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
    addChildView: (viewRaw) => {
      if (!win.isDestroyed()) win.contentView.addChildView(viewRaw as WebContentsView);
    },
    removeChildView: (viewRaw) => {
      if (!win.isDestroyed()) win.contentView.removeChildView(viewRaw as WebContentsView);
    },
  };
}

export function openExternalHttpUrl(url: string): Promise<void> {
  if (!isAllowedBrowserProtocol(url)) return Promise.resolve();
  return shell.openExternal(url);
}

export function createElectronBrowserView(
  workspaceId: string,
  proxyConfig: BrowserProxyConfig,
  events: BrowserViewEvents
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
  wc.on('did-navigate', (_event, url) => events.onNavigate(url));
  wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame) events.onNavigate(url);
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
    capturePage: async (opts) => wrapImage(await wc.capturePage(undefined, opts)),
    executeJavaScript: (code) =>
      wc.isDestroyed() ? Promise.resolve('') : wc.executeJavaScript(code, true),
    setProxy: (proxy) => partSession.setProxy(proxy),
    destroy: () => {
      if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false });
    },
  };
}
