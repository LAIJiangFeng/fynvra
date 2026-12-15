import type { BrowserInspectConsoleItem, BrowserInspectOutput } from '@fynvra/agent-runtime';
import { asRecord, errorMessage } from '@shared/guards';
import type { KeybindingOverrides } from '@shared/keybindings';
import type { NetworkProxy } from '@shared/networkProxy';
import type { HostCallResult } from '@shared/types/agent';
import {
  BROWSER_LOG_MESSAGE_MAX_CHARS,
  BROWSER_MAX_DOM_ELEMENTS,
  BROWSER_MAX_LOGS,
  type BrowserAction,
  type BrowserBounds,
  type BrowserConsoleEntry,
  type BrowserDomElement,
  type BrowserDomSnapshot,
  type BrowserStateView,
  type BrowserViewportSize,
  normalizeBrowserInputUrl,
} from '@shared/types/browser';
// 直接引用地址策略模块：经包入口导入会把 pi SDK 与工具定义一起打进 Main
import { checkUrl as checkWebUrl } from '../../../../packages/agent-runtime/src/tools/web/addressPolicy';
import { translate } from '../../i18n';

const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const LOAD_WAIT_TIMEOUT_MS = 15_000;
const JS_EVAL_TIMEOUT_MS = 3_000;
const INSPECT_WAIT_MAX_MS = 5_000;
const DEFAULT_POST_NAV_WAIT_MS = 500;
const UI_SCREENSHOT_MAX_WIDTH = 4096;
const UI_SCREENSHOT_PNG_MAX_BYTES = 12 * 1024 * 1024;
const UI_SCREENSHOT_JPEG_MAX_BYTES = 18 * 1024 * 1024;
const AI_SCREENSHOT_MAX_WIDTH = 1280;
const AI_SCREENSHOT_PNG_MAX_BYTES = 2 * 1024 * 1024;
const AI_SCREENSHOT_JPEG_MAX_BYTES = 5 * 1024 * 1024;
const ERR_ABORTED = -3;

const EXTRACT_TEXT_SCRIPT =
  '(() => { const t = document.body?.innerText ?? document.documentElement?.innerText ?? ""; return typeof t === "string" ? t.slice(0, 20000) : ""; })()';

export const SNAPSHOT_DOM_SCRIPT = `(() => {
  const MAX = ${BROWSER_MAX_DOM_ELEMENTS};
  // 优先对齐 visualViewport（偏移与可见宽高），确保与 capturePage() 截图坐标系严格一致
  const vv = window.visualViewport;
  const hasVisualViewport =
    vv &&
    typeof vv.width === 'number' &&
    Number.isFinite(vv.width) &&
    vv.width > 0 &&
    typeof vv.height === 'number' &&
    Number.isFinite(vv.height) &&
    vv.height > 0;
  const vw = Math.max(
    1,
    Math.round(
      hasVisualViewport ? vv.width : window.innerWidth || document.documentElement?.clientWidth || 1
    )
  );
  const vh = Math.max(
    1,
    Math.round(
      hasVisualViewport ? vv.height : window.innerHeight || document.documentElement?.clientHeight || 1
    )
  );
  const offsetX =
    hasVisualViewport && typeof vv.offsetLeft === 'number' && Number.isFinite(vv.offsetLeft)
      ? vv.offsetLeft
      : 0;
  const offsetY =
    hasVisualViewport && typeof vv.offsetTop === 'number' && Number.isFinite(vv.offsetTop)
      ? vv.offsetTop
      : 0;
  const root = document.body;
  if (!root) return { viewportWidth: vw, viewportHeight: vh, elements: [] };
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'BR', 'WBR']);
  const IDENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;
  const maskClone = (node) => {
    const clone = node.cloneNode(true);
    if (clone instanceof Element) {
      for (const s of clone.querySelectorAll('script')) s.remove();
      const pwInputs = clone.tagName === 'INPUT' ? [clone, ...clone.querySelectorAll('input')] : [...clone.querySelectorAll('input')];
      for (const inp of pwInputs) {
        if ((inp.getAttribute('type') || '').toLowerCase() === 'password' && inp.hasAttribute('value')) {
          inp.setAttribute('value', '***');
        }
      }
    }
    return clone;
  };
  const buildSelector = (el) => {
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 4 && cur !== document.documentElement; depth += 1) {
      const tag = cur.tagName.toLowerCase();
      if (cur.id && IDENT.test(cur.id)) {
        parts.unshift('#' + cur.id);
        break;
      }
      const testId = cur.getAttribute('data-testid');
      let seg = tag;
      if (testId && testId.length <= 60 && !testId.includes('"')) {
        seg += '[data-testid="' + testId + '"]';
      } else {
        const cls = typeof cur.className === 'string'
          ? cur.className.trim().split(/\\s+/).filter((c) => IDENT.test(c) && c.length <= 40).slice(0, 2)
          : [];
        if (cls.length) seg += '.' + cls.join('.');
        else if (cur.parentElement) {
          let nth = 1;
          let sib = cur.previousElementSibling;
          while (sib) {
            if (sib.tagName === cur.tagName) nth += 1;
            sib = sib.previousElementSibling;
          }
          if (nth > 1 || cur.nextElementSibling) seg += ':nth-of-type(' + nth + ')';
        }
      }
      parts.unshift(seg);
      cur = cur.parentElement;
    }
    return parts.join(' > ').slice(0, 240);
  };
  const buildStyles = (style) => {
    const picked = [];
    if (style.display && style.display !== 'inline') picked.push('display:' + style.display);
    if (style.fontSize) picked.push('font-size:' + style.fontSize);
    if (style.color) picked.push('color:' + style.color);
    if (style.backgroundColor && style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent') {
      picked.push('background:' + style.backgroundColor);
    }
    if (style.padding && style.padding !== '0px') picked.push('padding:' + style.padding);
    if (style.margin && style.margin !== '0px') picked.push('margin:' + style.margin);
    if (style.borderRadius && style.borderRadius !== '0px') picked.push('radius:' + style.borderRadius);
    return picked.join('; ').slice(0, 220);
  };
  const buildHtml = (el, tag, text) => {
    const shallow = maskClone(el.cloneNode(false));
    const openHtml = shallow instanceof Element ? shallow.outerHTML : '<' + tag + '></' + tag + '>';
    if (el.children.length === 0 && text && openHtml.length <= 480) {
      const deep = maskClone(el);
      const full = deep instanceof Element ? deep.outerHTML : openHtml;
      return full.length > 480 ? full.slice(0, 480) + '…' : full;
    }
    if (el.children.length <= 12) {
      const rawLen = el.outerHTML ? el.outerHTML.length : 0;
      if (rawLen > 0 && rawLen <= 1200) {
        const deep = maskClone(el);
        const full = deep instanceof Element ? deep.outerHTML : openHtml;
        return full.length > 480 ? full.slice(0, 480) + '…' : full;
      }
    }
    return openHtml.length > 480 ? openHtml.slice(0, 480) + '…' : openHtml;
  };
  const elements = [];
  const stack = [{ el: root, parentIndex: -1 }];
  while (stack.length > 0 && elements.length < MAX) {
    const current = stack.pop();
    const el = current.el;
    if (!el || SKIP.has(el.tagName)) continue;
    const style = window.getComputedStyle(el);
    if (style.display === 'none') continue;
    const rect = el.getBoundingClientRect();
    const left = rect.left - offsetX;
    const top = rect.top - offsetY;
    const right = left + rect.width;
    const bottom = top + rect.height;
    let nextParentIndex = current.parentIndex;
    const hiddenVisual = style.visibility === 'hidden' || Number.parseFloat(style.opacity || '1') === 0;
    const inViewport = right > 0 && left < vw && bottom > 0 && top < vh;
    if (!hiddenVisual && inViewport && rect.width >= 2 && rect.height >= 2) {
      const tag = el.tagName.toLowerCase();
      const rawText = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.textContent || '';
      const text = rawText.replace(/\\s+/g, ' ').trim().slice(0, 120);
      const classes = typeof el.className === 'string' ? el.className.trim().replace(/\\s+/g, ' ').slice(0, 120) : '';
      const idx = elements.length;
      elements.push({
        index: idx,
        parentIndex: current.parentIndex,
        tag,
        id: el.id ? String(el.id).slice(0, 80) : undefined,
        classes: classes || undefined,
        selector: buildSelector(el) || tag,
        text: text || undefined,
        html: buildHtml(el, tag, text),
        styles: buildStyles(style) || undefined,
        rect: {
          x: Math.round(left),
          y: Math.round(top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      });
      nextParentIndex = idx;
    }
    if (el.tagName.toLowerCase() !== 'svg' && el.children) {
      for (let i = el.children.length - 1; i >= 0; i -= 1) {
        stack.push({ el: el.children[i], parentIndex: nextParentIndex });
      }
    }
  }
  return { viewportWidth: vw, viewportHeight: vh, elements };
})()`;

export interface BrowserProxyConfig {
  mode: 'system' | 'direct' | 'fixed_servers';
  proxyRules?: string;
  proxyBypassRules?: string;
}

export interface BrowserImageHandle {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width: number }): BrowserImageHandle;
  toPNG(): Buffer;
  toJPEG(quality: number): Buffer;
}

export interface BrowserHostWindow {
  readonly raw: unknown;
  isDestroyed(): boolean;
  getZoomFactor(): number;
  /** 返回宿主窗口内容区 DIP 宽高，供按真实视口比例校准并钳制子视图边界 */
  getContentSize?(): { width: number; height: number } | undefined;
  addChildView(viewRaw: unknown): void;
  removeChildView(viewRaw: unknown): void;
}

export interface BrowserViewEvents {
  onConsoleMessage(entry: {
    level: string;
    message: string;
    sourceId: string;
    lineNumber: number;
  }): void;
  onStartLoading(): void;
  onStopLoading(): void;
  onStartNavigation(details: { url: string; isSameDocument: boolean; isMainFrame: boolean }): void;
  onNavigate(url: string): void;
  onTitleUpdated(title: string): void;
  onFailLoad(details: {
    errorCode: number;
    errorDescription: string;
    validatedURL: string;
    isMainFrame: boolean;
  }): void;
  onRenderProcessGone(reason: string): void;
  onDevToolsChanged(opened: boolean): void;
  onOpenExternalUrl(url: string): void;
  onLoopbackOpenUrl(url: string): void;
  /** 在内置浏览器视图内按下截图抓取快捷键时触发 */
  onCaptureShortcut?(): void;
}

export interface BrowserViewHandle {
  readonly raw: unknown;
  setBounds(bounds: BrowserBounds): void;
  setVisible(visible: boolean): void;
  loadURL(url: string): Promise<void>;
  reload(): void;
  stop(): void;
  goBack(): void;
  goForward(): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
  getURL(): string;
  openDevTools(): void;
  closeDevTools(): void;
  isDevToolsOpened(): boolean;
  capturePage(opts?: { stayHidden?: boolean }): Promise<BrowserImageHandle>;
  executeJavaScript(code: string): Promise<unknown>;
  setProxy(proxy: BrowserProxyConfig): Promise<void>;
  destroy(): void;
}

export interface BrowserServiceDeps {
  getProxyConfig(): NetworkProxy | undefined;
  /** 读取当前快捷键覆盖配置，供子视图识别自定义抓取快捷键 */
  getKeybindingOverrides?(): KeybindingOverrides | undefined;
  onStateChanged(workspaceId: string, state: BrowserStateView): void;
  /** 内置浏览器视图内触发截图抓取快捷键时回调 */
  onCaptureShortcut?(workspaceId: string): void;
  openExternal(url: string): Promise<void>;
  getActiveWindow(): BrowserHostWindow | null;
  createView(
    workspaceId: string,
    proxyConfig: BrowserProxyConfig,
    events: BrowserViewEvents,
    options?: { getKeybindingOverrides?: () => KeybindingOverrides | undefined }
  ): BrowserViewHandle;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

interface WorkspaceBrowserEntry {
  workspaceId: string;
  open: boolean;
  url: string;
  title: string;
  loading: boolean;
  loadError?: string;
  devtoolsOpen: boolean;
  logs: BrowserConsoleEntry[];
  nextLogId: number;
  view: BrowserViewHandle | null;
  attachedWindow: BrowserHostWindow | null;
  visible: boolean;
  lastSize: { width: number; height: number };
  lastBounds: BrowserBounds | null;
  loadWaiters: Set<() => void>;
}

export interface BrowserScreenshotImage {
  data: string;
  mimeType: 'image/png' | 'image/jpeg';
}

export type BrowserCaptureResult =
  | { ok: true; image: BrowserScreenshotImage }
  | { ok: false; error: string };

export type BrowserDomSnapshotResult =
  | { ok: true; snapshot: BrowserDomSnapshot }
  | { ok: false; error: string };

export interface BrowserService {
  getState(workspaceId: string): BrowserStateView;
  setOpen(workspaceId: string, open: boolean): BrowserStateView;
  navigate(
    workspaceId: string,
    rawUrl: string
  ): Promise<{ ok: true; state: BrowserStateView } | { ok: false; error: string }>;
  action(
    workspaceId: string,
    action: BrowserAction
  ): Promise<{ ok: true; state: BrowserStateView } | { ok: false; error: string }>;
  setBounds(input: {
    workspaceId: string;
    ownerWindow: BrowserHostWindow | null;
    visible: boolean;
    bounds?: BrowserBounds;
    viewport?: BrowserViewportSize;
  }): void;
  capture(workspaceId: string): Promise<BrowserCaptureResult>;
  snapshotDom(workspaceId: string): Promise<BrowserDomSnapshotResult>;
  inspect(workspaceId: string, rawInput: unknown, signal?: AbortSignal): Promise<HostCallResult>;
  refreshProxy(): void;
  closeWorkspace(workspaceId: string): void;
  disposeAll(): void;
}

export function isAllowedBrowserProtocol(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function proxyConfigFor(
  proxy: NetworkProxy | undefined,
  env: NodeJS.ProcessEnv = process.env
): BrowserProxyConfig {
  const mode = proxy?.mode ?? 'system';
  if (mode === 'system') return { mode: 'system' };
  if (mode === 'manual' && proxy?.mode === 'manual') {
    return {
      mode: 'fixed_servers',
      proxyRules: proxy.url,
      proxyBypassRules: '<local>',
    };
  }
  const rawEnvProxy =
    env.HTTPS_PROXY ||
    env.https_proxy ||
    env.HTTP_PROXY ||
    env.http_proxy ||
    env.ALL_PROXY ||
    env.all_proxy;
  if (typeof rawEnvProxy === 'string' && rawEnvProxy.trim()) {
    const parsed = normalizeBrowserInputUrl(rawEnvProxy);
    if (parsed.ok) {
      return {
        mode: 'fixed_servers',
        proxyRules: parsed.url,
        proxyBypassRules: '<local>',
      };
    }
  }
  return { mode: 'direct' };
}

export function createBrowserService(deps: BrowserServiceDeps): BrowserService {
  const entries = new Map<string, WorkspaceBrowserEntry>();
  const now = deps.now ?? Date.now;

  const getOrCreate = (workspaceId: string): WorkspaceBrowserEntry => {
    let entry = entries.get(workspaceId);
    if (!entry) {
      entry = {
        workspaceId,
        open: false,
        url: '',
        title: '',
        loading: false,
        devtoolsOpen: false,
        logs: [],
        nextLogId: 1,
        view: null,
        attachedWindow: null,
        visible: false,
        lastSize: { ...DEFAULT_VIEWPORT },
        lastBounds: null,
        loadWaiters: new Set(),
      };
      entries.set(workspaceId, entry);
    }
    return entry;
  };

  const snapshotOf = (entry: WorkspaceBrowserEntry): BrowserStateView => ({
    workspaceId: entry.workspaceId,
    open: entry.open,
    url: entry.url,
    title: entry.title,
    loading: entry.loading,
    canGoBack: entry.view?.canGoBack() ?? false,
    canGoForward: entry.view?.canGoForward() ?? false,
    ...(entry.loadError ? { loadError: entry.loadError } : {}),
    devtoolsOpen: entry.devtoolsOpen,
    logs: [...entry.logs],
  });

  const notify = (entry: WorkspaceBrowserEntry) => {
    deps.onStateChanged(entry.workspaceId, snapshotOf(entry));
  };

  const resolveLoadWaiters = (entry: WorkspaceBrowserEntry) => {
    for (const done of [...entry.loadWaiters]) {
      entry.loadWaiters.delete(done);
      done();
    }
  };

  const pushLog = (
    entry: WorkspaceBrowserEntry,
    level: 'error' | 'warning',
    message: string,
    sourceId?: string,
    lineNumber?: number
  ) => {
    const clipped =
      message.length > BROWSER_LOG_MESSAGE_MAX_CHARS
        ? `${message.slice(0, BROWSER_LOG_MESSAGE_MAX_CHARS - 1)}…`
        : message;
    entry.logs.push({
      id: entry.nextLogId++,
      level,
      message: clipped,
      ...(sourceId ? { sourceId } : {}),
      ...(lineNumber && lineNumber > 0 ? { lineNumber } : {}),
      timestamp: now(),
    });
    if (entry.logs.length > BROWSER_MAX_LOGS) {
      entry.logs.splice(0, entry.logs.length - BROWSER_MAX_LOGS);
    }
  };

  const detachEntry = (entry: WorkspaceBrowserEntry) => {
    if (!entry.view) return;
    if (entry.attachedWindow) {
      try {
        entry.view.setVisible(false);
        if (!entry.attachedWindow.isDestroyed()) {
          entry.attachedWindow.removeChildView(entry.view.raw);
        }
      } catch {
        // Ignore errors if window is already tearing down
      }
      entry.attachedWindow = null;
    }
    entry.visible = false;
  };

  const startNavigation = (entry: WorkspaceBrowserEntry, targetUrl: string): void => {
    const view = ensureView(entry);
    entry.url = targetUrl;
    entry.loadError = undefined;
    entry.loading = true;
    notify(entry);
    void view.loadURL(targetUrl).catch((error: unknown) => {
      const code = (error as { errno?: number; code?: string } | null)?.errno;
      const strCode = (error as { code?: string } | null)?.code;
      if (code === ERR_ABORTED || strCode === 'ERR_ABORTED') return;
      if (!entry.loadError) {
        entry.loadError = errorMessage(error);
        entry.loading = false;
        resolveLoadWaiters(entry);
        notify(entry);
      }
    });
  };

  const ensureView = (entry: WorkspaceBrowserEntry): BrowserViewHandle => {
    if (entry.view) return entry.view;
    const proxy = proxyConfigFor(deps.getProxyConfig(), deps.env);
    const view = deps.createView(
      entry.workspaceId,
      proxy,
      {
        onConsoleMessage: (details) => {
          if (details.level !== 'error' && details.level !== 'warning') return;
          pushLog(entry, details.level, details.message, details.sourceId, details.lineNumber);
          notify(entry);
        },
        onStartLoading: () => {
          if (!entry.loading) {
            entry.loading = true;
            notify(entry);
          }
        },
        onStopLoading: () => {
          entry.loading = false;
          resolveLoadWaiters(entry);
          notify(entry);
        },
        onStartNavigation: (details) => {
          if (!details.isMainFrame || details.isSameDocument) return;
          if (!isAllowedBrowserProtocol(details.url)) return;
          entry.url = details.url;
          entry.loadError = undefined;
          entry.logs = [];
          notify(entry);
        },
        onNavigate: (url) => {
          if (!isAllowedBrowserProtocol(url)) return;
          entry.url = url;
          entry.loadError = undefined;
          notify(entry);
        },
        onTitleUpdated: (title) => {
          entry.title = title;
          notify(entry);
        },
        onFailLoad: (details) => {
          if (!details.isMainFrame || details.errorCode === ERR_ABORTED) return;
          const msg = `${details.errorDescription || 'Failed to load'} (${details.errorCode})`;
          entry.loadError = msg;
          entry.loading = false;
          pushLog(entry, 'error', `${msg}: ${details.validatedURL || entry.url}`);
          resolveLoadWaiters(entry);
          notify(entry);
        },
        onRenderProcessGone: (reason) => {
          entry.loading = false;
          entry.loadError = `Renderer process exited (${reason})`;
          pushLog(entry, 'error', entry.loadError);
          resolveLoadWaiters(entry);
          notify(entry);
        },
        onDevToolsChanged: (opened) => {
          entry.devtoolsOpen = opened;
          notify(entry);
        },
        onOpenExternalUrl: (url) => {
          void deps.openExternal(url).catch(() => undefined);
        },
        onLoopbackOpenUrl: (url) => {
          entry.open = true;
          startNavigation(entry, url);
        },
        onCaptureShortcut: () => {
          deps.onCaptureShortcut?.(entry.workspaceId);
        },
      },
      deps.getKeybindingOverrides
        ? { getKeybindingOverrides: deps.getKeybindingOverrides }
        : undefined
    );
    entry.view = view;
    return view;
  };

  const captureEntryImage = async (
    entry: WorkspaceBrowserEntry,
    options?: { forAiInspect?: boolean }
  ): Promise<BrowserCaptureResult> => {
    if (!entry.view || !entry.url) {
      return { ok: false, error: translate('browser.noPage') };
    }
    let image: BrowserImageHandle;
    try {
      if (entry.attachedWindow && !entry.attachedWindow.isDestroyed() && entry.visible) {
        image = await entry.view.capturePage();
      } else {
        const win = deps.getActiveWindow();
        if (!win || win.isDestroyed()) {
          return { ok: false, error: translate('browser.captureUnavailable') };
        }
        // 后台或被遮挡时沿用宿主窗口内最近位置临时挂回取帧（不移到窗口外以防多屏/高分屏 DPI 跳变），用完即拆回
        const tempBounds: BrowserBounds = entry.lastBounds
          ? { ...entry.lastBounds }
          : {
              x: 0,
              y: 0,
              width: entry.lastSize.width,
              height: entry.lastSize.height,
            };
        win.addChildView(entry.view.raw);
        entry.view.setBounds(tempBounds);
        entry.view.setVisible(true);
        try {
          image = await entry.view.capturePage({ stayHidden: true });
        } finally {
          if (!entry.visible) {
            entry.view.setVisible(false);
            if (!win.isDestroyed()) win.removeChildView(entry.view.raw);
            entry.view.setBounds(tempBounds);
          }
        }
      }
    } catch {
      return { ok: false, error: translate('browser.captureUnavailable') };
    }

    if (image.isEmpty()) {
      return { ok: false, error: translate('browser.captureUnavailable') };
    }
    const forAi = options?.forAiInspect === true;
    const maxWidth = forAi ? AI_SCREENSHOT_MAX_WIDTH : UI_SCREENSHOT_MAX_WIDTH;
    const maxPngBytes = forAi ? AI_SCREENSHOT_PNG_MAX_BYTES : UI_SCREENSHOT_PNG_MAX_BYTES;
    const maxJpegBytes = forAi ? AI_SCREENSHOT_JPEG_MAX_BYTES : UI_SCREENSHOT_JPEG_MAX_BYTES;
    const jpegQuality = forAi ? 85 : 92;

    const size = image.getSize();
    const scaled = size.width > maxWidth ? image.resize({ width: maxWidth }) : image;
    const png = scaled.toPNG();
    if (png.length <= maxPngBytes) {
      return { ok: true, image: { data: png.toString('base64'), mimeType: 'image/png' } };
    }
    const jpeg = scaled.toJPEG(jpegQuality);
    if (jpeg.length <= maxJpegBytes) {
      return { ok: true, image: { data: jpeg.toString('base64'), mimeType: 'image/jpeg' } };
    }
    return { ok: false, error: translate('browser.captureUnavailable') };
  };

  const waitForLoadFinish = (
    entry: WorkspaceBrowserEntry,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<void> => {
    if (!entry.loading || signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        entry.loadWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      entry.loadWaiters.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  };

  return {
    getState(workspaceId) {
      return snapshotOf(getOrCreate(workspaceId));
    },

    setOpen(workspaceId, open) {
      const entry = getOrCreate(workspaceId);
      if (entry.open === open) return snapshotOf(entry);
      entry.open = open;
      if (!open) detachEntry(entry);
      const view = snapshotOf(entry);
      notify(entry);
      return view;
    },

    async navigate(workspaceId, rawUrl) {
      const norm = normalizeBrowserInputUrl(rawUrl);
      if (!norm.ok) {
        return { ok: false, error: translate('browser.invalidUrl', { error: norm.error }) };
      }
      const entry = getOrCreate(workspaceId);
      entry.open = true;
      startNavigation(entry, norm.url);
      return { ok: true, state: snapshotOf(entry) };
    },

    async action(workspaceId, action) {
      const entry = getOrCreate(workspaceId);
      const view = entry.view;
      switch (action) {
        case 'back':
          if (view?.canGoBack()) view.goBack();
          break;
        case 'forward':
          if (view?.canGoForward()) view.goForward();
          break;
        case 'reload':
          if (view && entry.url) {
            const currentUrl = view.getURL();
            if (!isAllowedBrowserProtocol(currentUrl) || entry.loadError) {
              startNavigation(entry, entry.url);
            } else {
              entry.loadError = undefined;
              entry.loading = true;
              notify(entry);
              view.reload();
            }
          }
          break;
        case 'stop':
          if (view) {
            view.stop();
            entry.loading = false;
            resolveLoadWaiters(entry);
            notify(entry);
          }
          break;
        case 'toggle-devtools':
          if (view) {
            if (view.isDevToolsOpened()) view.closeDevTools();
            else view.openDevTools();
          }
          break;
        case 'clear-logs':
          entry.logs = [];
          entry.loadError = undefined;
          notify(entry);
          break;
        case 'open-external':
          if (entry.url && isAllowedBrowserProtocol(entry.url)) {
            await deps.openExternal(entry.url);
          }
          break;
      }
      return { ok: true, state: snapshotOf(entry) };
    },

    setBounds({ workspaceId, ownerWindow, visible, bounds, viewport }) {
      const entry = getOrCreate(workspaceId);
      if (
        !entry.open ||
        !entry.view ||
        !entry.url ||
        !ownerWindow ||
        !bounds ||
        ownerWindow.isDestroyed()
      ) {
        detachEntry(entry);
        return;
      }
      const dipBounds = computeDipBounds(ownerWindow, bounds, viewport);
      if (dipBounds.width <= 0 || dipBounds.height <= 0) {
        detachEntry(entry);
        return;
      }
      entry.lastSize = { width: dipBounds.width, height: dipBounds.height };
      entry.lastBounds = { ...dipBounds };
      if (!visible) {
        entry.view.setBounds(dipBounds);
        detachEntry(entry);
        return;
      }
      for (const other of entries.values()) {
        if (other !== entry && other.attachedWindow?.raw === ownerWindow.raw) {
          detachEntry(other);
        }
      }
      ownerWindow.addChildView(entry.view.raw);
      entry.view.setBounds(dipBounds);
      entry.view.setVisible(true);
      entry.attachedWindow = ownerWindow;
      entry.visible = true;
    },

    capture(workspaceId) {
      const entry = entries.get(workspaceId);
      if (!entry) return Promise.resolve({ ok: false, error: translate('browser.noPage') });
      return captureEntryImage(entry);
    },

    async snapshotDom(workspaceId) {
      const entry = entries.get(workspaceId);
      if (!entry?.view || !entry.url) {
        return { ok: false, error: translate('browser.noPage') };
      }
      const raw = await evalWithTimeout(entry.view, SNAPSHOT_DOM_SCRIPT, null);
      return { ok: true, snapshot: sanitizeDomSnapshot(raw, entry.lastSize) };
    },

    async inspect(workspaceId, rawInput, signal) {
      if (signal?.aborted) return { ok: false, error: 'browser_inspect was aborted' };
      const record = asRecord(rawInput) ?? {};
      const rawUrl = typeof record.url === 'string' ? record.url.trim() : undefined;
      const reload = record.reload === true;
      const screenshot = record.screenshot !== false;
      const includeText = record.includeText !== false;
      const includeConsole = record.includeConsole !== false;
      const rawWait = record.waitMs;

      const entry = getOrCreate(workspaceId);
      let navigated = false;

      if (rawUrl !== undefined) {
        if (!rawUrl) return { ok: false, error: 'url must not be empty' };
        const norm = normalizeBrowserInputUrl(rawUrl);
        if (!norm.ok) return { ok: false, error: norm.error };
        const checked = checkWebUrl(norm.url, { allowLoopback: true });
        if (!checked.ok) return { ok: false, error: checked.error };
        entry.open = true;
        startNavigation(entry, checked.url.href);
        navigated = true;
        await waitForLoadFinish(entry, LOAD_WAIT_TIMEOUT_MS, signal);
      } else if (!entry.view || !entry.url) {
        const result: BrowserInspectOutput = {
          hasPage: false,
          url: '',
          title: '',
          loading: false,
        };
        return { ok: true, ...result };
      } else if (reload) {
        const current = entry.view.getURL();
        if (!isAllowedBrowserProtocol(current) || entry.loadError) {
          startNavigation(entry, entry.url);
        } else {
          entry.loadError = undefined;
          entry.loading = true;
          notify(entry);
          entry.view.reload();
        }
        navigated = true;
        await waitForLoadFinish(entry, LOAD_WAIT_TIMEOUT_MS, signal);
      } else if (entry.loading) {
        await waitForLoadFinish(entry, LOAD_WAIT_TIMEOUT_MS, signal);
      }

      if (signal?.aborted) return { ok: false, error: 'browser_inspect was aborted' };
      const view = entry.view;
      if (!view) return { ok: false, error: translate('browser.noPage') };

      const liveUrl = view.getURL();
      const effectiveUrl = isAllowedBrowserProtocol(liveUrl) ? liveUrl : entry.url;
      const finalCheck = checkWebUrl(effectiveUrl, { allowLoopback: true });
      if (!finalCheck.ok) {
        return { ok: false, error: `Blocked redirected URL: ${finalCheck.error}` };
      }

      const waitMs =
        typeof rawWait === 'number' && Number.isFinite(rawWait)
          ? Math.min(INSPECT_WAIT_MAX_MS, Math.max(0, Math.round(rawWait)))
          : navigated
            ? DEFAULT_POST_NAV_WAIT_MS
            : 0;
      if (waitMs > 0) {
        await sleepAbortable(waitMs, signal);
      }
      if (signal?.aborted) return { ok: false, error: 'browser_inspect was aborted' };

      let text: string | undefined;
      if (includeText) {
        text = await evalPageText(view);
      }

      const consoleLogs: BrowserInspectConsoleItem[] | undefined = includeConsole
        ? entry.logs.map((item) => ({
            level: item.level,
            message: item.message,
            ...(item.sourceId ? { sourceId: item.sourceId } : {}),
            ...(item.lineNumber ? { lineNumber: item.lineNumber } : {}),
          }))
        : undefined;

      let capturedImage: BrowserInspectOutput['screenshot'];
      let screenshotNote: string | undefined;
      if (screenshot) {
        const captured = await captureEntryImage(entry, { forAiInspect: true });
        if (captured.ok) {
          capturedImage = captured.image;
        } else {
          screenshotNote = captured.error;
        }
      }

      const output: BrowserInspectOutput = {
        hasPage: true,
        url: effectiveUrl,
        title: entry.title,
        loading: entry.loading,
        ...(entry.loadError ? { loadError: entry.loadError } : {}),
        viewport: { ...entry.lastSize },
        ...(text !== undefined ? { text } : {}),
        ...(consoleLogs !== undefined ? { consoleLogs } : {}),
        ...(capturedImage ? { screenshot: capturedImage } : {}),
        ...(screenshotNote ? { screenshotNote } : {}),
      };
      return { ok: true, ...output };
    },

    refreshProxy() {
      const nextProxy = proxyConfigFor(deps.getProxyConfig(), deps.env);
      for (const entry of entries.values()) {
        if (entry.view) {
          void entry.view.setProxy(nextProxy).catch(() => undefined);
        }
      }
    },

    closeWorkspace(workspaceId) {
      const entry = entries.get(workspaceId);
      if (!entry) return;
      entries.delete(workspaceId);
      resolveLoadWaiters(entry);
      detachEntry(entry);
      try {
        entry.view?.destroy();
      } catch {
        // Ignore teardown errors
      }
      entry.view = null;
    },

    disposeAll() {
      for (const workspaceId of [...entries.keys()]) {
        this.closeWorkspace(workspaceId);
      }
    },
  };
}

function computeDipBounds(
  ownerWindow: BrowserHostWindow,
  bounds: BrowserBounds,
  viewport?: BrowserViewportSize
): BrowserBounds {
  const contentSize = ownerWindow.getContentSize?.();
  if (
    viewport &&
    Number.isFinite(viewport.width) &&
    Number.isFinite(viewport.height) &&
    viewport.width > 0 &&
    viewport.height > 0 &&
    contentSize &&
    Number.isFinite(contentSize.width) &&
    Number.isFinite(contentSize.height) &&
    contentSize.width > 0 &&
    contentSize.height > 0
  ) {
    const cw = contentSize.width;
    const ch = contentSize.height;
    const scaleX = cw / viewport.width;
    const scaleY = ch / viewport.height;
    const x = Math.min(cw, Math.max(0, Math.round(bounds.x * scaleX)));
    const y = Math.min(ch, Math.max(0, Math.round(bounds.y * scaleY)));
    const right = Math.min(cw, Math.max(x, Math.round((bounds.x + bounds.width) * scaleX)));
    const bottom = Math.min(ch, Math.max(y, Math.round((bounds.y + bounds.height) * scaleY)));
    return {
      x,
      y,
      width: right - x,
      height: bottom - y,
    };
  }
  const zoomRaw = ownerWindow.getZoomFactor();
  const zoom = Number.isFinite(zoomRaw) && zoomRaw > 0 ? zoomRaw : 1;
  return {
    x: Math.round(bounds.x * zoom),
    y: Math.round(bounds.y * zoom),
    width: Math.round(bounds.width * zoom),
    height: Math.round(bounds.height * zoom),
  };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

async function evalWithTimeout<T>(
  view: BrowserViewHandle,
  script: string,
  fallback: T
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      view.executeJavaScript(script) as Promise<T>,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), JS_EVAL_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function evalPageText(view: BrowserViewHandle): Promise<string> {
  const raw = await evalWithTimeout<unknown>(view, EXTRACT_TEXT_SCRIPT, '');
  return typeof raw === 'string' ? raw : '';
}

function stripDomControlChars(text: string, keepLineBreaks: boolean): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (keepLineBreaks && (code === 9 || code === 10)) {
      out += text[i];
      continue;
    }
    if ((code >= 0 && code < 32) || (code >= 127 && code <= 159)) {
      out += ' ';
      continue;
    }
    out += text[i];
  }
  return out.trim();
}

function capDomField(value: unknown, maxLen: number, keepLineBreaks = false): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = stripDomControlChars(value, keepLineBreaks);
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function clampDim(value: unknown, fallback: number): number {
  const safeFallback =
    typeof fallback === 'number' && Number.isFinite(fallback)
      ? Math.min(32_768, Math.max(1, Math.round(fallback)))
      : DEFAULT_VIEWPORT.width;
  if (typeof value !== 'number' || !Number.isFinite(value)) return safeFallback;
  return Math.min(32_768, Math.max(1, Math.round(value)));
}

export function sanitizeDomSnapshot(
  raw: unknown,
  fallbackSize: { width: number; height: number }
): BrowserDomSnapshot {
  const record = asRecord(raw);
  const viewportWidth = clampDim(record?.viewportWidth, fallbackSize.width);
  const viewportHeight = clampDim(record?.viewportHeight, fallbackSize.height);
  const rawList = Array.isArray(record?.elements) ? record.elements : [];

  const elements: BrowserDomElement[] = [];
  const rawToNew = new Map<number, number>();

  for (const item of rawList) {
    if (elements.length >= BROWSER_MAX_DOM_ELEMENTS) break;
    const entry = asRecord(item);
    const rectRecord = asRecord(entry?.rect);
    if (!entry || !rectRecord) continue;

    const { x, y, width, height } = rectRecord;
    if (
      typeof x !== 'number' ||
      !Number.isFinite(x) ||
      typeof y !== 'number' ||
      !Number.isFinite(y) ||
      typeof width !== 'number' ||
      !Number.isFinite(width) ||
      width < 1 ||
      typeof height !== 'number' ||
      !Number.isFinite(height) ||
      height < 1
    ) {
      continue;
    }

    const tag = capDomField(entry.tag, 32)?.toLowerCase();
    const selector = capDomField(entry.selector, 240);
    if (!tag || !selector) continue;

    const newIndex = elements.length;
    if (typeof entry.index === 'number' && Number.isSafeInteger(entry.index)) {
      rawToNew.set(entry.index, newIndex);
    }

    const rawParent = entry.parentIndex;
    const mappedParent =
      typeof rawParent === 'number' && Number.isSafeInteger(rawParent)
        ? rawToNew.get(rawParent)
        : undefined;
    const parentIndex =
      mappedParent !== undefined && mappedParent >= 0 && mappedParent < newIndex
        ? mappedParent
        : -1;

    const id = capDomField(entry.id, 80);
    const classes = capDomField(entry.classes, 120);
    const text = capDomField(entry.text, 120);
    const html = capDomField(entry.html, 500, true) ?? `<${tag}></${tag}>`;
    const styles = capDomField(entry.styles, 240);

    elements.push({
      index: newIndex,
      parentIndex,
      tag,
      ...(id ? { id } : {}),
      ...(classes ? { classes } : {}),
      selector,
      ...(text ? { text } : {}),
      html,
      ...(styles ? { styles } : {}),
      rect: {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.min(32_768, Math.max(1, Math.round(width))),
        height: Math.min(32_768, Math.max(1, Math.round(height))),
      },
    });
  }

  return { viewportWidth, viewportHeight, elements };
}
