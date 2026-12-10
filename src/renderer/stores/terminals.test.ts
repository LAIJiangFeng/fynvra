import type { IBufferCell, IBufferLine, ILink, ILinkHandler, ILinkProvider } from '@xterm/xterm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const openUrlInWorkspaceBrowser = vi.fn(async () => true);
  const terminalOptionsList: Array<{ linkHandler?: ILinkHandler | null }> = [];
  const registeredProviders: ILinkProvider[] = [];
  const instances: Array<{
    options: Record<string, unknown>;
    dispose: ReturnType<typeof vi.fn>;
  }> = [];
  let activeLineText = '  ➜  RuoYi网关: http://0.0.0.0:18080';

  const setActiveLineText = (text: string) => {
    activeLineText = text;
  };

  class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    buffer = {
      active: {
        length: 1,
        getNullCell: () =>
          ({
            getWidth: () => 1,
            getChars: () => '',
          }) as unknown as IBufferCell,
        getLine: (y: number) => {
          if (y !== 0) return undefined;
          const cells: Array<{ chars: string; width: number }> = [];
          for (const ch of activeLineText) {
            const cp = ch.codePointAt(0) ?? 0;
            const wide = cp >= 0x4e00 && cp <= 0x9fff;
            cells.push({ chars: ch, width: wide ? 2 : 1 });
            if (wide) cells.push({ chars: '', width: 0 });
          }
          return {
            isWrapped: false,
            length: cells.length,
            getCell: (x: number) => {
              const cell = cells[x];
              if (!cell) return undefined;
              return {
                getWidth: () => cell.width,
                getChars: () => cell.chars,
              } as unknown as IBufferCell;
            },
            translateToString: () => activeLineText,
          } as unknown as IBufferLine;
        },
      },
    };
    dispose = vi.fn();
    loadAddon = vi.fn();
    attachCustomKeyEventHandler = vi.fn();
    hasSelection = vi.fn(() => false);
    getSelection = vi.fn(() => '');
    clearSelection = vi.fn();
    paste = vi.fn();
    onData = vi.fn();
    onResize = vi.fn();
    writeln = vi.fn();
    write = vi.fn();
    registerLinkProvider = vi.fn((provider: ILinkProvider) => {
      registeredProviders.push(provider);
      return { dispose: vi.fn() };
    });

    constructor(opts: { linkHandler?: ILinkHandler | null }) {
      terminalOptionsList.push(opts);
      instances.push({ options: this.options, dispose: this.dispose });
    }
  }

  class MockFitAddon {}

  return {
    openUrlInWorkspaceBrowser,
    terminalOptionsList,
    registeredProviders,
    instances,
    setActiveLineText,
    MockTerminal,
    MockFitAddon,
  };
});

vi.mock('@xterm/xterm', () => ({ Terminal: mocks.MockTerminal }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: mocks.MockFitAddon }));
vi.mock('../lib/openHtmlPreview', () => ({
  openUrlInWorkspaceBrowser: mocks.openUrlInWorkspaceBrowser,
}));

import { forgetWorkspaceTerminals, terminalResources, useTerminalsStore } from './terminals';

function stubBrowserGlobals(platform: 'win32' | 'darwin' = 'win32') {
  vi.stubGlobal('document', {
    createElement: () => ({ style: {} }),
  });
  vi.stubGlobal('window', {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    fynvra: {
      window: { platform },
      terminals: {
        create: vi.fn(async () => ({ ok: true })),
        close: vi.fn(async () => ({ ok: true })),
        resize: vi.fn(async () => ({ ok: true })),
        write: vi.fn(async () => ({ ok: true })),
        onEvent: vi.fn(() => () => {}),
      },
    },
  });
}

describe('useTerminalsStore terminal link integration', () => {
  beforeEach(() => {
    mocks.openUrlInWorkspaceBrowser.mockClear();
    mocks.terminalOptionsList.length = 0;
    mocks.registeredProviders.length = 0;
    mocks.instances.length = 0;
    mocks.setActiveLineText('  ➜  RuoYi网关: http://0.0.0.0:18080');
    useTerminalsStore.setState({ tabs: [], selected: {} });
  });

  afterEach(() => {
    forgetWorkspaceTerminals('ws-1');
    vi.unstubAllGlobals();
  });

  it('在 Windows 下按住 Ctrl+左键点击普通链接或 OSC 8 链接时在工作区内置浏览器打开', async () => {
    stubBrowserGlobals('win32');
    await useTerminalsStore.getState().create('ws-1');

    expect(mocks.terminalOptionsList).toHaveLength(1);
    const linkHandler = mocks.terminalOptionsList[0]?.linkHandler;
    expect(linkHandler?.allowNonHttpProtocols).toBe(false);

    const provider = mocks.registeredProviders[0];
    expect(provider).toBeDefined();

    let links: ILink[] | undefined;
    provider?.provideLinks(1, (res) => {
      links = res;
    });
    expect(links).toHaveLength(1);
    const link = links?.[0];
    expect(link?.text).toBe('http://localhost:18080/');
    // '  ➜  RuoYi网关: '(16列) + 'http://0.0.0.0:18080'(20列) -> 17..36，不因改写为 localhost 而偏移
    expect(link?.range).toEqual({ start: { x: 17, y: 1 }, end: { x: 36, y: 1 } });

    // 普通左键单击不应打开浏览器
    link?.activate({ button: 0, ctrlKey: false, metaKey: false } as MouseEvent, link.text);
    expect(mocks.openUrlInWorkspaceBrowser).not.toHaveBeenCalled();

    // Ctrl+左键打开常规链接
    link?.activate({ button: 0, ctrlKey: true, metaKey: false } as MouseEvent, link.text);
    expect(mocks.openUrlInWorkspaceBrowser).toHaveBeenCalledWith('ws-1', 'http://localhost:18080/');

    // Ctrl+左键点击 OSC 8 超链接也走内置浏览器打开
    linkHandler?.activate(
      { button: 0, ctrlKey: true, metaKey: false } as MouseEvent,
      'https://doc.vben.pro/guide/',
      { start: { x: 1, y: 1 }, end: { x: 10, y: 1 } }
    );
    expect(mocks.openUrlInWorkspaceBrowser).toHaveBeenCalledWith(
      'ws-1',
      'https://doc.vben.pro/guide/'
    );
  });

  it('在 macOS 下使用 Cmd+左键触发，关闭终端后不再响应链接点击', async () => {
    stubBrowserGlobals('darwin');
    await useTerminalsStore.getState().create('ws-1');

    const tabId = useTerminalsStore.getState().tabs[0]?.id;
    expect(tabId).toBeTruthy();
    if (!tabId) return;

    const linkHandler = mocks.terminalOptionsList[0]?.linkHandler;
    // macOS 下单纯按 Ctrl+左键不触发
    linkHandler?.activate(
      { button: 0, ctrlKey: true, metaKey: false } as MouseEvent,
      'http://127.0.0.1:15182/',
      { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } }
    );
    expect(mocks.openUrlInWorkspaceBrowser).not.toHaveBeenCalled();

    // Cmd+左键触发
    linkHandler?.activate(
      { button: 0, ctrlKey: false, metaKey: true } as MouseEvent,
      'http://127.0.0.1:15182/',
      { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } }
    );
    expect(mocks.openUrlInWorkspaceBrowser).toHaveBeenCalledExactlyOnceWith(
      'ws-1',
      'http://127.0.0.1:15182/'
    );

    // 关闭终端释放资源后，链接激活不应再触发打开浏览器
    await useTerminalsStore.getState().close(tabId);
    expect(terminalResources.has(tabId)).toBe(false);
    linkHandler?.activate(
      { button: 0, ctrlKey: false, metaKey: true } as MouseEvent,
      'http://127.0.0.1:15182/',
      { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } }
    );
    expect(mocks.openUrlInWorkspaceBrowser).toHaveBeenCalledOnce();
  });
});
