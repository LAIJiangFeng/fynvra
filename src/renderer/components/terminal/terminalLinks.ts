import { BROWSER_URL_MAX_CHARS, normalizeBrowserInputUrl } from '@shared/types/browser';
import type {
  IBuffer,
  IBufferRange,
  IDisposable,
  ILink,
  ILinkHandler,
  Terminal,
} from '@xterm/xterm';

/** 单次检测沿软换行向上/向下回溯的最大行数，防止超长输出阻塞渲染线程 */
const MAX_WRAPPED_LINES = 16;

/** 常见不属 URL 自身的末尾包裹或句末标点（含常见中文句末/包裹标点） */
const TRAILING_PUNCTUATION_RE =
  /[.,;:!?'"}<>\u3002\uff0c\uff1b\uff1a\uff01\uff1f\u3001\u201d\u2019\u300b\u3011]+$/;

/** 全网卡通配监听地址，点击时自动改写为 localhost 以便内置浏览器直接访问 */
const WILDCARD_LISTEN_HOSTS = new Set(['0.0.0.0', '::', '[::]']);

/**
 * 构造匹配 HTTP(S) 候选 URL 的正则表达式，排除空白、引号、尖括号与控制字符。
 */
function createTerminalUrlRegex(): RegExp {
  return /https?:\/\/[^\s<>"'`\p{Cc}]+/giu;
}

/** 逻辑行中单个 UTF-16 码元对应的 1-based 终端缓冲区单元格坐标 */
interface BufferCellMapEntry {
  x: number;
  y: number;
  width: number;
}

/** 终端缓冲区中检测到的可点击 HTTP(S) 链接 */
export interface DetectedTerminalLink {
  text: string;
  range: IBufferRange;
}

/** 绑定终端链接交互与打开行为的配置项 */
export interface TerminalLinkOptions {
  isMac: boolean;
  isAlive(): boolean;
  onOpenUrl(url: string): void;
}

/** 终端链接点击判定所需的鼠标事件子集 */
export type TerminalLinkMouseEvent = Pick<MouseEvent, 'ctrlKey' | 'metaKey'> & {
  button?: number;
};

type TerminalBufferLike = Pick<IBuffer, 'length' | 'getLine'> &
  Partial<Pick<IBuffer, 'getNullCell'>>;

type LinkAttachTerminal = Pick<Terminal, 'buffer' | 'registerLinkProvider'>;

function countChar(text: string, target: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === target) count += 1;
  }
  return count;
}

function stripTrailingTerminalPunctuation(raw: string): string {
  let result = raw;
  while (result.length > 0) {
    const trimmed = result.replace(TRAILING_PUNCTUATION_RE, '');
    if (trimmed !== result) {
      result = trimmed;
      continue;
    }
    const last = result[result.length - 1];
    // 仅在右括号/右中括号多于对应左括号时才剥离，保留如 /page_(1) 或 [::1] 的成对括号
    if (last === ')' && countChar(result, '(') < countChar(result, ')')) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === ']' && countChar(result, '[') < countChar(result, ']')) {
      result = result.slice(0, -1);
      continue;
    }
    break;
  }
  return result;
}

function extractTerminalBrowserLink(
  rawText: string
): { rawUrl: string; resolvedUrl: string } | null {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  // 终端仅识别显式带 http:// 或 https:// 协议的链接，避免把普通 host/相对路径误判为网址
  if (!/^https?:\/\//i.test(trimmed)) return null;

  const rawUrl = stripTrailingTerminalPunctuation(trimmed);
  if (!rawUrl) return null;

  const normalized = normalizeBrowserInputUrl(rawUrl);
  if (!normalized.ok) return null;

  let resolvedUrl = normalized.url;
  try {
    const parsed = new URL(normalized.url);
    if (WILDCARD_LISTEN_HOSTS.has(parsed.hostname)) {
      parsed.hostname = 'localhost';
      if (parsed.href.length > BROWSER_URL_MAX_CHARS) return null;
      const rechecked = normalizeBrowserInputUrl(parsed.href);
      if (!rechecked.ok) return null;
      resolvedUrl = rechecked.url;
    }
  } catch {
    return null;
  }

  return { rawUrl, resolvedUrl };
}

/**
 * 提取、清洗终端链接文本并校验是否为合法 HTTP(S) URL；
 * 若监听主机为全网卡通配地址（0.0.0.0 / :: / [::]），自动改写为 localhost。
 */
export function resolveTerminalBrowserUrl(rawText: string): string | null {
  return extractTerminalBrowserLink(rawText)?.resolvedUrl ?? null;
}

/**
 * 判定鼠标事件是否满足终端链接跳转条件：左键且按下平台对应修饰键（macOS 为 Cmd，其他平台为 Ctrl）。
 */
export function isTerminalLinkActivation(event: TerminalLinkMouseEvent, isMac: boolean): boolean {
  if (event.button !== undefined && event.button !== 0) return false;
  return isMac ? Boolean(event.metaKey) : Boolean(event.ctrlKey);
}

/**
 * 从终端缓冲区指定 1-based 行号检测覆盖该行的 HTTP(S) 链接。
 * 通过逐格建立 UTF-16 码元到 1-based 单元格坐标的映射，精确处理 CJK 双宽字符与软换行。
 */
export function detectTerminalBufferLinks(
  buffer: TerminalBufferLike,
  bufferLineNumber: number
): DetectedTerminalLink[] {
  if (!Number.isInteger(bufferLineNumber) || bufferLineNumber < 1) return [];
  const targetIndex = bufferLineNumber - 1;
  if (targetIndex >= buffer.length || !buffer.getLine(targetIndex)) return [];

  // 沿软换行向上回溯到逻辑行起始行
  let startIndex = targetIndex;
  while (
    startIndex > 0 &&
    targetIndex - startIndex < MAX_WRAPPED_LINES &&
    buffer.getLine(startIndex)?.isWrapped
  ) {
    startIndex -= 1;
  }

  // 向下拼接连续软换行续行，确保完整提取跨行 URL
  let endIndex = targetIndex;
  while (
    endIndex + 1 < buffer.length &&
    endIndex - targetIndex < MAX_WRAPPED_LINES &&
    buffer.getLine(endIndex + 1)?.isWrapped
  ) {
    endIndex += 1;
  }

  const reusableCell = typeof buffer.getNullCell === 'function' ? buffer.getNullCell() : undefined;
  const textChunks: string[] = [];
  const cellPositions: BufferCellMapEntry[] = [];

  for (let lineIndex = startIndex; lineIndex <= endIndex; lineIndex += 1) {
    const line = buffer.getLine(lineIndex);
    if (!line) break;
    for (let col = 0; col < line.length; col += 1) {
      const cell = line.getCell(col, reusableCell);
      if (!cell) continue;
      const width = cell.getWidth();
      // 跳过宽字符右侧的占位单元格，防止字符下标与终端列号错位
      if (width === 0) continue;
      const chars = cell.getChars() || ' ';
      textChunks.push(chars);
      for (let unit = 0; unit < chars.length; unit += 1) {
        cellPositions.push({ x: col + 1, y: lineIndex + 1, width });
      }
    }
  }

  const logicalText = textChunks.join('');
  if (!logicalText) return [];

  const links: DetectedTerminalLink[] = [];
  for (const match of logicalText.matchAll(createTerminalUrlRegex())) {
    const matchIndex = match.index;
    if (matchIndex === undefined) continue;
    const extracted = extractTerminalBrowserLink(match[0]);
    if (!extracted) continue;

    // 必须使用未改写前的原始清洗前缀长度定位结束单元格，避免 0.0.0.0 -> localhost 导致范围偏移
    const endCharIndex = matchIndex + extracted.rawUrl.length - 1;
    const startCell = cellPositions[matchIndex];
    const endCell = cellPositions[endCharIndex];
    if (!startCell || !endCell) continue;

    const range: IBufferRange = {
      start: { x: startCell.x, y: startCell.y },
      end: { x: endCell.x + Math.max(0, endCell.width - 1), y: endCell.y },
    };
    if (bufferLineNumber < range.start.y || bufferLineNumber > range.end.y) continue;
    links.push({ text: extracted.resolvedUrl, range });
  }

  return links;
}

/**
 * 为终端注册自定义链接提供器，支持悬停下划线、按住修饰键实时切换小手光标及 Ctrl/Cmd+左键打开。
 */
export function attachTerminalLinks(
  terminal: LinkAttachTerminal,
  { isMac, isAlive, onOpenUrl }: TerminalLinkOptions
): IDisposable {
  if (typeof terminal.registerLinkProvider !== 'function') {
    return { dispose() {} };
  }

  const activeHoverCleanups = new Set<() => void>();
  const isModifierDown = (event: { ctrlKey: boolean; metaKey: boolean }) =>
    isMac ? event.metaKey : event.ctrlKey;

  const providerDisposable = terminal.registerLinkProvider({
    provideLinks(bufferLineNumber, callback) {
      if (!isAlive()) {
        callback(undefined);
        return;
      }
      const detected = detectTerminalBufferLinks(terminal.buffer.active, bufferLineNumber);
      if (detected.length === 0) {
        callback(undefined);
        return;
      }

      const links: ILink[] = detected.map(({ text, range }) => {
        let hovered = false;
        let latestModPressed = false;
        let removeWindowListeners: (() => void) | undefined;

        const syncDecorations = (pointerCursor: boolean) => {
          // 仅修改属性而不覆盖 decorations 对象本身，保留 xterm 挂载的 getter/setter
          if (link.decorations) {
            link.decorations.underline = true;
            link.decorations.pointerCursor = pointerCursor;
          } else {
            link.decorations = { underline: true, pointerCursor };
          }
        };

        const cleanupHover = () => {
          hovered = false;
          latestModPressed = false;
          if (removeWindowListeners) {
            removeWindowListeners();
            removeWindowListeners = undefined;
          }
          activeHoverCleanups.delete(cleanupHover);
        };

        const link: ILink = {
          range,
          text,
          decorations: { underline: true, pointerCursor: false },
          activate(event, linkText) {
            if (!isAlive() || !isTerminalLinkActivation(event, isMac)) return;
            const resolvedUrl = resolveTerminalBrowserUrl(linkText);
            if (resolvedUrl) onOpenUrl(resolvedUrl);
          },
          hover(event) {
            cleanupHover();
            if (!isAlive()) return;
            hovered = true;
            latestModPressed = isModifierDown(event);
            syncDecorations(latestModPressed);

            // xterm 在 hover 回调返回后才重定义 decorations 属性监听；微任务中再同步一次确保初始状态生效
            queueMicrotask(() => {
              if (hovered && isAlive()) {
                syncDecorations(latestModPressed);
              }
            });

            const win = typeof window !== 'undefined' ? window : undefined;
            if (!win || typeof win.addEventListener !== 'function') return;

            const onKeyChange = (keyEvent: KeyboardEvent) => {
              if (!hovered || !isAlive()) {
                cleanupHover();
                return;
              }
              const pressed = isModifierDown(keyEvent);
              if (pressed !== latestModPressed) {
                latestModPressed = pressed;
                syncDecorations(pressed);
              }
            };
            const onWindowBlur = () => {
              if (!hovered || !isAlive()) {
                cleanupHover();
                return;
              }
              if (latestModPressed) {
                latestModPressed = false;
                syncDecorations(false);
              }
            };

            win.addEventListener('keydown', onKeyChange, true);
            win.addEventListener('keyup', onKeyChange, true);
            win.addEventListener('blur', onWindowBlur);
            removeWindowListeners = () => {
              win.removeEventListener('keydown', onKeyChange, true);
              win.removeEventListener('keyup', onKeyChange, true);
              win.removeEventListener('blur', onWindowBlur);
            };
            activeHoverCleanups.add(cleanupHover);
          },
          leave() {
            cleanupHover();
            syncDecorations(false);
          },
          dispose() {
            cleanupHover();
          },
        };

        return link;
      });

      callback(links);
    },
  });

  return {
    dispose() {
      providerDisposable.dispose();
      for (const cleanup of [...activeHoverCleanups]) {
        cleanup();
      }
      activeHoverCleanups.clear();
    },
  };
}

/**
 * 构造传给 xterm Terminal 的 OSC 8 超链接处理器，统一在按住修饰键左键点击时打开内置浏览器。
 */
export function createTerminalLinkHandler({
  isMac,
  isAlive,
  onOpenUrl,
}: TerminalLinkOptions): ILinkHandler {
  return {
    allowNonHttpProtocols: false,
    activate(event, text) {
      if (!isAlive() || !isTerminalLinkActivation(event, isMac)) return;
      const resolvedUrl = resolveTerminalBrowserUrl(text);
      if (resolvedUrl) onOpenUrl(resolvedUrl);
    },
  };
}
