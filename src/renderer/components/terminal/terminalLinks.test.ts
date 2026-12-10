import type { IBufferCell, IBufferLine } from '@xterm/xterm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachTerminalLinks,
  createTerminalLinkHandler,
  detectTerminalBufferLinks,
  isTerminalLinkActivation,
  resolveTerminalBrowserUrl,
} from './terminalLinks';

interface TestCell {
  chars: string;
  width: number;
}

function isWideCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe10 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    codePoint >= 0x1f300
  );
}

/**
 * 将字符串拆分为与 xterm 一致的单元格序列，双宽字符后追加 width=0 的占位格。
 */
function toCells(text: string): TestCell[] {
  const cells: TestCell[] = [];
  for (const ch of text) {
    const codePoint = ch.codePointAt(0) ?? 0;
    const width = isWideCodePoint(codePoint) ? 2 : 1;
    cells.push({ chars: ch, width });
    if (width === 2) {
      cells.push({ chars: '', width: 0 });
    }
  }
  return cells;
}

/**
 * 构造轻量模拟缓冲区，支持全角字符宽度、空单元格及 isWrapped 软换行属性。
 */
function buildBuffer(rows: Array<{ text: string; isWrapped?: boolean; padEmptyToCols?: number }>) {
  const lines: IBufferLine[] = rows.map(({ text, isWrapped = false, padEmptyToCols }) => {
    const cells = toCells(text);
    while (padEmptyToCols !== undefined && cells.length < padEmptyToCols) {
      // 模拟 xterm 未写入区域或行尾空格单元格（getChars 返回空串且 width 为 1）
      cells.push({ chars: '', width: 1 });
    }
    return {
      isWrapped,
      length: cells.length,
      getCell(x: number, cell?: IBufferCell) {
        const entry = cells[x];
        if (!entry) return undefined;
        if (cell) {
          Object.assign(cell, {
            getWidth: () => entry.width,
            getChars: () => entry.chars,
          });
          return cell;
        }
        return {
          getWidth: () => entry.width,
          getChars: () => entry.chars,
        } as unknown as IBufferCell;
      },
      translateToString: () => text,
    } as unknown as IBufferLine;
  });

  const reusable = {
    getWidth: () => 1,
    getChars: () => '',
  } as unknown as IBufferCell;

  return {
    length: lines.length,
    getLine: (y: number) => lines[y],
    getNullCell: () => reusable,
  };
}

function mouseEvent(
  overrides: Partial<{ button: number; ctrlKey: boolean; metaKey: boolean }> = {}
): MouseEvent {
  return {
    button: 0,
    ctrlKey: false,
    metaKey: false,
    ...overrides,
  } as unknown as MouseEvent;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolveTerminalBrowserUrl', () => {
  it('提取并规范化常规 localhost、127.0.0.1 与外网 HTTPS 链接', () => {
    expect(resolveTerminalBrowserUrl('http://localhost:5173')).toBe('http://localhost:5173/');
    expect(resolveTerminalBrowserUrl('http://127.0.0.1:15182/')).toBe('http://127.0.0.1:15182/');
    expect(resolveTerminalBrowserUrl('https://doc.vben.pro/guide/quick-start.html#install')).toBe(
      'https://doc.vben.pro/guide/quick-start.html#install'
    );
  });

  it('剥离末尾非 URL 标点及不配对括号，同时保留合法成对括号', () => {
    expect(resolveTerminalBrowserUrl('https://doc.vben.pro/guide/).')).toBe(
      'https://doc.vben.pro/guide/'
    );
    expect(resolveTerminalBrowserUrl('http://127.0.0.1:15182/a_(1))')).toBe(
      'http://127.0.0.1:15182/a_(1)'
    );
    expect(resolveTerminalBrowserUrl('https://example.com/page_(1)')).toBe(
      'https://example.com/page_(1)'
    );
    expect(resolveTerminalBrowserUrl('http://127.0.0.1:18080],;!?')).toBe(
      'http://127.0.0.1:18080/'
    );
    expect(resolveTerminalBrowserUrl('http://[::1]:3000/api')).toBe('http://[::1]:3000/api');
    expect(resolveTerminalBrowserUrl('http://[::1]')).toBe('http://[::1]/');
    expect(resolveTerminalBrowserUrl('http://127.0.0.1:15182/docs。')).toBe(
      'http://127.0.0.1:15182/docs'
    );
  });

  it('将 0.0.0.0 与 :: / [::] 通配监听地址自动改写为 localhost', () => {
    expect(resolveTerminalBrowserUrl('http://0.0.0.0:5173/path?a=1#h')).toBe(
      'http://localhost:5173/path?a=1#h'
    );
    expect(resolveTerminalBrowserUrl('http://[::]:3000/')).toBe('http://localhost:3000/');
    expect(resolveTerminalBrowserUrl('https://0.0.0.0:8443/app')).toBe(
      'https://localhost:8443/app'
    );
  });

  it('拒绝非 HTTP(S) 协议、账密 URL 及无协议前缀文本', () => {
    expect(resolveTerminalBrowserUrl('javascript:alert(1)')).toBeNull();
    expect(resolveTerminalBrowserUrl('file:///C:/index.html')).toBeNull();
    expect(resolveTerminalBrowserUrl('ftp://example.com/a')).toBeNull();
    expect(resolveTerminalBrowserUrl('http://user:pass@localhost:3000/')).toBeNull();
    expect(resolveTerminalBrowserUrl('example.com/docs')).toBeNull();
    expect(resolveTerminalBrowserUrl(':5173')).toBeNull();
  });
});

describe('detectTerminalBufferLinks', () => {
  it('在存在中文宽字符与空格前缀时精确计算 1-based IBufferRange 列坐标', () => {
    const buffer = buildBuffer([{ text: '  ➜  RuoYi网关: http://127.0.0.1:18080' }]);
    const links = detectTerminalBufferLinks(buffer, 1);
    expect(links).toEqual([
      {
        text: 'http://127.0.0.1:18080/',
        // '  ➜  RuoYi'(10列) + '网关'(4列) + ': '(2列) = 16 列，因此 URL 从第 17 列开始，长 22 字符到第 38 列
        range: {
          start: { x: 17, y: 1 },
          end: { x: 38, y: 1 },
        },
      },
    ]);
  });

  it('在存在 UTF-16 代理对 Emoji 前缀时映射列坐标不发生偏移', () => {
    const buffer = buildBuffer([{ text: '🚀 http://127.0.0.1:15182/' }]);
    const links = detectTerminalBufferLinks(buffer, 1);
    expect(links).toEqual([
      {
        text: 'http://127.0.0.1:15182/',
        // '🚀' 占 2 列、空格占 1 列，URL 从第 4 列到第 26 列
        range: {
          start: { x: 4, y: 1 },
          end: { x: 26, y: 1 },
        },
      },
    ]);
  });

  it('对 0.0.0.0 地址改写 text 为 localhost，同时保持原缓冲区的实际列范围', () => {
    const buffer = buildBuffer([{ text: '  ➜  Network: http://0.0.0.0:15182/' }]);
    const links = detectTerminalBufferLinks(buffer, 1);
    expect(links).toEqual([
      {
        text: 'http://localhost:15182/',
        // '  ➜  Network: '(14列)，'http://0.0.0.0:15182/'(21列) -> 15..35
        range: {
          start: { x: 15, y: 1 },
          end: { x: 35, y: 1 },
        },
      },
    ]);
  });

  it('支持跨软换行（isWrapped: true）的长 URL 并正确剥离行尾标点', () => {
    const buffer = buildBuffer([
      { text: '文档地址: https://doc.vben.pro/guide/' },
      { text: 'essentials/introduction.html?tab=1).', isWrapped: true },
      { text: '  后续普通输出不包含链接', isWrapped: true },
    ]);

    const expectedRange = {
      // '文档地址'(8列) + ': '(2列) = 10 列，URL 从第 11 列开始
      start: { x: 11, y: 1 },
      // 'essentials/introduction.html?tab=1' 共 34 字符，剥离末尾 ').'
      end: { x: 34, y: 2 },
    };

    expect(detectTerminalBufferLinks(buffer, 1)).toEqual([
      {
        text: 'https://doc.vben.pro/guide/essentials/introduction.html?tab=1',
        range: expectedRange,
      },
    ]);
    expect(detectTerminalBufferLinks(buffer, 2)).toEqual([
      {
        text: 'https://doc.vben.pro/guide/essentials/introduction.html?tab=1',
        range: expectedRange,
      },
    ]);
    // 第 3 行未被该链接覆盖，不应返回
    expect(detectTerminalBufferLinks(buffer, 3)).toEqual([]);
  });

  it('越界行号返回空数组', () => {
    const buffer = buildBuffer([{ text: 'http://localhost:3000/' }]);
    expect(detectTerminalBufferLinks(buffer, 0)).toEqual([]);
    expect(detectTerminalBufferLinks(buffer, -1)).toEqual([]);
    expect(detectTerminalBufferLinks(buffer, 2)).toEqual([]);
  });
});

describe('isTerminalLinkActivation', () => {
  it('在 Windows/Linux 下仅 Ctrl + 左键触发', () => {
    expect(isTerminalLinkActivation(mouseEvent({ ctrlKey: true, button: 0 }), false)).toBe(true);
    expect(isTerminalLinkActivation({ ctrlKey: true, metaKey: false }, false)).toBe(true);
    expect(isTerminalLinkActivation(mouseEvent({ ctrlKey: false }), false)).toBe(false);
    expect(isTerminalLinkActivation(mouseEvent({ metaKey: true }), false)).toBe(false);
    expect(isTerminalLinkActivation(mouseEvent({ ctrlKey: true, button: 2 }), false)).toBe(false);
    expect(isTerminalLinkActivation(mouseEvent({ ctrlKey: true, button: 1 }), false)).toBe(false);
  });

  it('在 macOS 下仅 Cmd (metaKey) + 左键触发', () => {
    expect(isTerminalLinkActivation(mouseEvent({ metaKey: true, button: 0 }), true)).toBe(true);
    expect(isTerminalLinkActivation({ ctrlKey: false, metaKey: true }, true)).toBe(true);
    expect(isTerminalLinkActivation(mouseEvent({ metaKey: false }), true)).toBe(false);
    expect(isTerminalLinkActivation(mouseEvent({ ctrlKey: true }), true)).toBe(false);
    expect(isTerminalLinkActivation(mouseEvent({ metaKey: true, button: 2 }), true)).toBe(false);
  });
});

describe('attachTerminalLinks & createTerminalLinkHandler', () => {
  it('悬停期间监听键盘修饰键实时更新 pointerCursor 并在 leave/dispose 时清理监听', async () => {
    const listeners = new Map<string, Set<EventListener>>();
    const addEventListener = vi.fn((type: string, fn: EventListener) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    });
    const removeEventListener = vi.fn((type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    });
    vi.stubGlobal('window', { addEventListener, removeEventListener });

    const buffer = buildBuffer([{ text: '  ➜  Local: http://0.0.0.0:15182/' }]);
    const registerLinkProvider = vi.fn<
      Parameters<typeof attachTerminalLinks>[0]['registerLinkProvider']
    >(() => ({ dispose: vi.fn() }));
    const terminal = {
      buffer: { active: buffer },
      registerLinkProvider,
    };

    const onOpenUrl = vi.fn();
    const disposable = attachTerminalLinks(terminal as never, {
      isMac: false,
      isAlive: () => true,
      onOpenUrl,
    });

    const registeredProvider = registerLinkProvider.mock.calls[0]?.[0];
    expect(registeredProvider).toBeDefined();

    let providedLinks:
      | Array<{
          text: string;
          range: { start: { x: number; y: number }; end: { x: number; y: number } };
          decorations?: { underline: boolean; pointerCursor: boolean };
          activate(event: MouseEvent, text: string): void;
          hover?(event: MouseEvent, text: string): void;
          leave?(event: MouseEvent, text: string): void;
        }>
      | undefined;
    registeredProvider?.provideLinks(1, (links) => {
      providedLinks = links;
    });

    expect(providedLinks).toHaveLength(1);
    const link = providedLinks?.[0];
    expect(link).toBeDefined();
    if (!link) return;

    // 模拟 xterm Linkifier 在 hover 后使用 getter/setter 代理 link.decorations
    let trackedPointer = false;
    let trackedUnderline = true;
    const setterSpy = vi.fn((v: boolean) => {
      trackedPointer = v;
    });

    link.hover?.(mouseEvent({ ctrlKey: false }), link.text);
    link.decorations = {} as { underline: boolean; pointerCursor: boolean };
    Object.defineProperties(link.decorations, {
      pointerCursor: {
        get: () => trackedPointer,
        set: setterSpy,
      },
      underline: {
        get: () => trackedUnderline,
        set: (v: boolean) => {
          trackedUnderline = v;
        },
      },
    });
    await Promise.resolve();
    expect(trackedPointer).toBe(false);
    expect(listeners.get('keydown')?.size).toBe(1);
    expect(listeners.get('keyup')?.size).toBe(1);

    // 悬停期间按下 Ctrl 立即切换为小手光标
    for (const fn of listeners.get('keydown') ?? []) {
      fn({ ctrlKey: true, metaKey: false } as unknown as Event);
    }
    expect(setterSpy).toHaveBeenCalledWith(true);
    expect(trackedPointer).toBe(true);

    // 松开 Ctrl 立即恢复
    for (const fn of listeners.get('keyup') ?? []) {
      fn({ ctrlKey: false, metaKey: false } as unknown as Event);
    }
    expect(trackedPointer).toBe(false);

    // 普通左键不打开链接，Ctrl+左键打开改写后的 localhost 地址
    link.activate(mouseEvent({ ctrlKey: false }), link.text);
    expect(onOpenUrl).not.toHaveBeenCalled();

    link.activate(mouseEvent({ ctrlKey: true }), link.text);
    expect(onOpenUrl).toHaveBeenCalledExactlyOnceWith('http://localhost:15182/');

    // 离开链接后移除所有全局事件监听
    link.leave?.(mouseEvent(), link.text);
    expect(listeners.get('keydown')?.size).toBe(0);
    expect(listeners.get('keyup')?.size).toBe(0);
    expect(listeners.get('blur')?.size).toBe(0);

    // 再次悬停后直接 dispose 也应清理残留监听
    link.hover?.(mouseEvent({ ctrlKey: true }), link.text);
    expect(listeners.get('keydown')?.size).toBe(1);
    disposable.dispose();
    expect(listeners.get('keydown')?.size).toBe(0);
    expect(listeners.get('keyup')?.size).toBe(0);
  });

  it('OSC 8 linkHandler 禁用非 HTTP 协议并按平台修饰键激活跳转', () => {
    const onOpenUrl = vi.fn();
    let alive = true;
    const handler = createTerminalLinkHandler({
      isMac: true,
      isAlive: () => alive,
      onOpenUrl,
    });

    expect(handler.allowNonHttpProtocols).toBe(false);

    const dummyRange = { start: { x: 1, y: 1 }, end: { x: 10, y: 1 } };
    // 未按 Cmd 或使用 Ctrl 不应触发
    handler.activate(
      mouseEvent({ ctrlKey: true, metaKey: false }),
      'http://0.0.0.0:15182/',
      dummyRange
    );
    expect(onOpenUrl).not.toHaveBeenCalled();

    // 非法协议不触发
    handler.activate(mouseEvent({ metaKey: true }), 'javascript:alert(1)', dummyRange);
    expect(onOpenUrl).not.toHaveBeenCalled();

    // macOS Cmd+左键触发且自动改写 0.0.0.0
    handler.activate(mouseEvent({ metaKey: true }), 'http://0.0.0.0:15182/', dummyRange);
    expect(onOpenUrl).toHaveBeenCalledExactlyOnceWith('http://localhost:15182/');

    // 终端销毁后不再响应
    alive = false;
    handler.activate(mouseEvent({ metaKey: true }), 'https://doc.vben.pro/', dummyRange);
    expect(onOpenUrl).toHaveBeenCalledOnce();
  });
});
