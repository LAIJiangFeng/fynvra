import type { BrowserLayoutMode } from '@shared/types/settings';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  browserLayoutMode: 'split' as BrowserLayoutMode,
  markWorkspaceInteraction: vi.fn(),
  selectWorkspaceTab: vi.fn(),
}));

vi.mock('../stores/settings', () => ({
  useSettingsStore: {
    getState: () => ({ browserLayoutMode: mocks.browserLayoutMode }),
  },
}));

vi.mock('../stores/workspaceTabs', () => ({
  markWorkspaceInteraction: mocks.markWorkspaceInteraction,
  selectWorkspaceTab: mocks.selectWorkspaceTab,
}));

import { useBrowserStore } from '../stores/browser';
import { openUrlInWorkspaceBrowser } from './openHtmlPreview';

describe('openUrlInWorkspaceBrowser', () => {
  beforeEach(() => {
    mocks.browserLayoutMode = 'split';
    mocks.markWorkspaceInteraction.mockReset();
    mocks.selectWorkspaceTab.mockReset();
    useBrowserStore.setState({
      byWorkspace: {},
      errorByWorkspace: {},
      selectedByWorkspace: {},
      previewByWorkspace: {},
    });
  });

  it('在默认分屏模式下打开内置浏览器但不切走当前终端标签页', async () => {
    const ensureLoaded = vi.fn(async () => {});
    const setOpen = vi.fn(async (workspaceId: string, open: boolean) => {
      useBrowserStore.setState({
        byWorkspace: {
          [workspaceId]: {
            workspaceId,
            open,
            url: '',
            title: '',
            loading: false,
            canGoBack: false,
            canGoForward: false,
            devtoolsOpen: false,
            logs: [],
          },
        },
      });
    });
    const navigate = vi.fn(async () => true);

    useBrowserStore.setState({ ensureLoaded, setOpen, navigate });

    const ok = await openUrlInWorkspaceBrowser('ws-1', 'http://127.0.0.1:15182/');
    expect(ok).toBe(true);
    expect(ensureLoaded).toHaveBeenCalledExactlyOnceWith('ws-1');
    expect(setOpen).toHaveBeenCalledExactlyOnceWith('ws-1', true);
    expect(mocks.markWorkspaceInteraction).not.toHaveBeenCalled();
    expect(mocks.selectWorkspaceTab).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledExactlyOnceWith('ws-1', 'http://127.0.0.1:15182/');
  });

  it('在标签页模式下展开浏览器并切换到 browser 标签页，已打开时不重复调用 setOpen', async () => {
    mocks.browserLayoutMode = 'tab';
    const ensureLoaded = vi.fn(async () => {});
    const setOpen = vi.fn(async () => {});
    const navigate = vi.fn(async () => true);

    useBrowserStore.setState({
      byWorkspace: {
        'ws-2': {
          workspaceId: 'ws-2',
          open: true,
          url: 'http://localhost:3000/',
          title: 'Old',
          loading: false,
          canGoBack: false,
          canGoForward: false,
          devtoolsOpen: false,
          logs: [],
        },
      },
      ensureLoaded,
      setOpen,
      navigate,
    });

    const ok = await openUrlInWorkspaceBrowser('ws-2', 'https://doc.vben.pro/');
    expect(ok).toBe(true);
    expect(ensureLoaded).toHaveBeenCalledExactlyOnceWith('ws-2');
    expect(setOpen).not.toHaveBeenCalled();
    expect(mocks.markWorkspaceInteraction).toHaveBeenCalledExactlyOnceWith('ws-2');
    expect(mocks.selectWorkspaceTab).toHaveBeenCalledExactlyOnceWith('ws-2', 'browser');
    expect(navigate).toHaveBeenCalledExactlyOnceWith('ws-2', 'https://doc.vben.pro/');
  });
});
