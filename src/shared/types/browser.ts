import { asRecord } from '../guards';
import { parseWorkspaceId } from './workspace';

export const BROWSER_URL_MAX_CHARS = 2048;
export const BROWSER_MAX_LOGS = 80;
export const BROWSER_LOG_MESSAGE_MAX_CHARS = 1000;
export const BROWSER_MAX_DOM_ELEMENTS = 450;
const MAX_BOUND_PX = 32_768;

export interface BrowserDomRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserDomElement {
  index: number;
  parentIndex: number;
  tag: string;
  id?: string;
  classes?: string;
  selector: string;
  text?: string;
  html: string;
  styles?: string;
  rect: BrowserDomRect;
}

export interface BrowserDomSnapshot {
  viewportWidth: number;
  viewportHeight: number;
  elements: BrowserDomElement[];
}

export type BrowserConsoleLevel = 'error' | 'warning';

export interface BrowserConsoleEntry {
  id: number;
  level: BrowserConsoleLevel;
  message: string;
  sourceId?: string;
  lineNumber?: number;
  timestamp: number;
}

export interface BrowserStateView {
  workspaceId: string;
  open: boolean;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  loadError?: string;
  devtoolsOpen: boolean;
  logs: BrowserConsoleEntry[];
}

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserViewportSize {
  width: number;
  height: number;
}

export type BrowserAction =
  | 'back'
  | 'forward'
  | 'reload'
  | 'stop'
  | 'toggle-devtools'
  | 'clear-logs'
  | 'open-external';

const BROWSER_ACTIONS: ReadonlySet<unknown> = new Set<BrowserAction>([
  'back',
  'forward',
  'reload',
  'stop',
  'toggle-devtools',
  'clear-logs',
  'open-external',
]);

const PORT_ONLY_RE = /^:\d+(?:[/?#].*)?$/;
const LOOPBACK_BARE_RE =
  /^(?:localhost|(?:[a-z0-9-]+\.)+localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#].*)?$/i;
const HAS_SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const NON_HTTP_INLINE_SCHEME_RE =
  /^(?:javascript|data|file|about|chrome|devtools|blob|mailto|ftp):/i;

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function onlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function isBoundNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_BOUND_PX;
}

function isPositiveBoundNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_BOUND_PX;
}

/**
 * 规范化地址栏或工具传入的 URL：
 * - `:5173` / `:5173/path` → `http://localhost:5173...`
 * - 无协议头的 `localhost` / `*.localhost` / `127.x.x.x` / `[::1]` → `http://...`
 * - 其他含点的域名（如 `example.com`）→ `https://...`
 * - 仅允许 `http:` / `https:`，拒绝账密、控制字符与超长输入。
 */
export function normalizeBrowserInputUrl(
  raw: string
): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== 'string' || hasControlChars(raw)) {
    return { ok: false, error: 'URL is invalid or too long' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: 'URL cannot be empty' };
  if (trimmed.length > BROWSER_URL_MAX_CHARS) {
    return { ok: false, error: 'URL is invalid or too long' };
  }

  let candidate = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    candidate = trimmed;
  } else if (PORT_ONLY_RE.test(trimmed)) {
    candidate = `http://localhost${trimmed}`;
  } else if (LOOPBACK_BARE_RE.test(trimmed)) {
    candidate = `http://${trimmed}`;
  } else if (HAS_SCHEME_PREFIX_RE.test(trimmed) || NON_HTTP_INLINE_SCHEME_RE.test(trimmed)) {
    candidate = trimmed;
  } else {
    const authority = trimmed.split(/[/?#]/, 1)[0] ?? '';
    if (!authority.includes('.')) {
      return { ok: false, error: 'URL is not valid' };
    }
    candidate = `https://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: 'URL is not valid' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `Only http and https URLs are supported` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URLs with credentials are not allowed' };
  }
  if (!parsed.hostname || parsed.port === '0') {
    return { ok: false, error: 'URL has no valid host' };
  }
  if (parsed.href.length > BROWSER_URL_MAX_CHARS) {
    return { ok: false, error: 'URL is too long' };
  }
  return { ok: true, url: parsed.href };
}

export function isLoopbackBrowserUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '::1' ||
      /^127(?:\.\d{1,3}){3}$/.test(host)
    );
  } catch {
    return false;
  }
}

export function parseBrowserWorkspaceInput(raw: unknown): { workspaceId: string } | null {
  const record = asRecord(raw);
  if (!record || !onlyKeys(record, ['workspaceId'])) return null;
  const workspaceId = parseWorkspaceId(record.workspaceId);
  return workspaceId ? { workspaceId } : null;
}

export function parseBrowserSetOpenInput(
  raw: unknown
): { workspaceId: string; open: boolean } | null {
  const record = asRecord(raw);
  if (!record || !onlyKeys(record, ['workspaceId', 'open'])) return null;
  const workspaceId = parseWorkspaceId(record.workspaceId);
  if (!workspaceId || typeof record.open !== 'boolean') return null;
  return { workspaceId, open: record.open };
}

export function parseBrowserNavigateInput(
  raw: unknown
): { workspaceId: string; url: string } | null {
  const record = asRecord(raw);
  if (!record || !onlyKeys(record, ['workspaceId', 'url'])) return null;
  const workspaceId = parseWorkspaceId(record.workspaceId);
  if (!workspaceId || typeof record.url !== 'string') return null;
  return { workspaceId, url: record.url };
}

export function parseBrowserActionInput(
  raw: unknown
): { workspaceId: string; action: BrowserAction } | null {
  const record = asRecord(raw);
  if (!record || !onlyKeys(record, ['workspaceId', 'action'])) return null;
  const workspaceId = parseWorkspaceId(record.workspaceId);
  if (!workspaceId || !BROWSER_ACTIONS.has(record.action)) return null;
  return { workspaceId, action: record.action as BrowserAction };
}

export function parseBrowserBoundsInput(raw: unknown): {
  workspaceId: string;
  visible: boolean;
  bounds?: BrowserBounds;
  viewport?: BrowserViewportSize;
} | null {
  const record = asRecord(raw);
  if (!record || !onlyKeys(record, ['workspaceId', 'visible', 'bounds', 'viewport'])) return null;
  const workspaceId = parseWorkspaceId(record.workspaceId);
  if (!workspaceId || typeof record.visible !== 'boolean') return null;

  let bounds: BrowserBounds | undefined;
  if (record.bounds !== undefined) {
    const boundsRecord = asRecord(record.bounds);
    if (!boundsRecord || !onlyKeys(boundsRecord, ['x', 'y', 'width', 'height'])) return null;
    const { x, y, width, height } = boundsRecord;
    if (!isBoundNumber(x) || !isBoundNumber(y) || !isBoundNumber(width) || !isBoundNumber(height)) {
      return null;
    }
    bounds = { x, y, width, height };
  }

  let viewport: BrowserViewportSize | undefined;
  if (record.viewport !== undefined) {
    const viewportRecord = asRecord(record.viewport);
    if (!viewportRecord || !onlyKeys(viewportRecord, ['width', 'height'])) return null;
    const { width, height } = viewportRecord;
    if (!isPositiveBoundNumber(width) || !isPositiveBoundNumber(height)) {
      return null;
    }
    viewport = { width, height };
  }

  return {
    workspaceId,
    visible: record.visible,
    ...(bounds ? { bounds } : {}),
    ...(viewport ? { viewport } : {}),
  };
}
