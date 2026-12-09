import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useBrowserStore } from './browser';
import { useTerminalsStore } from './terminals';
import {
  ensureWorkspaceTabs,
  forgetWorkspaceTabs,
  moveWorkspaceTab,
  rememberWorkspaceSession,
  selectWorkspaceTab,
  useWorkspaceTabsStore,
} from './workspaceTabs';

vi.mock('@xterm/xterm', () => ({ Terminal: vi.fn() }));

beforeEach(() => {
  useWorkspaceTabsStore.setState({ views: {}, closing: false });
  useBrowserStore.setState({ byWorkspace: {}, errorByWorkspace: {}, selectedByWorkspace: {} });
});

describe('workspace tab view updates', () => {
  it('initializes a missing view and applies the requested session', () => {
    rememberWorkspaceSession('workspace', 'session');
    expect(useWorkspaceTabsStore.getState().views.workspace).toEqual({
      order: ['chat'],
      active: 'chat',
      ready: false,
      error: null,
      warning: null,
      sessionId: 'session',
    });
  });

  it('preserves restored state and other workspaces when updating an existing view', () => {
    const restored = {
      order: ['chat', 'file:a'],
      active: 'file:a',
      ready: true,
      error: 'save failed',
      warning: 'recovered snapshot',
      sessionId: 'previous',
    };
    useWorkspaceTabsStore.setState({ views: { workspace: restored, other: restored } });
    rememberWorkspaceSession('workspace', null);
    moveWorkspaceTab('workspace', 'file:a', 'chat', false);
    expect(useWorkspaceTabsStore.getState().views.workspace).toEqual({
      ...restored,
      order: ['file:a', 'chat'],
      sessionId: null,
    });
    expect(useWorkspaceTabsStore.getState().views.other).toBe(restored);
  });
});

const TERM = '00000000-0000-4000-8000-000000000001';

describe('terminal changes', () => {
  it('only reconcile and persist the workspace that owns the terminal', async () => {
    vi.useFakeTimers();
    const save = vi.fn(async (_request: { workspaceId: string }) => ({ ok: true }));
    const snapshot = { version: 1, tabs: [], active: 'chat', sessionId: null };
    vi.stubGlobal('window', {
      fynvra: {
        files: {},
        workspaceUi: { load: async () => ({ ok: true, token: 't', snapshot }), save },
      },
    });
    try {
      await Promise.all([ensureWorkspaceTabs('a'), ensureWorkspaceTabs('b')]);
      await vi.advanceTimersByTimeAsync(2000);
      save.mockClear();
      const viewB = useWorkspaceTabsStore.getState().views.b;

      useTerminalsStore.setState((state) => ({
        tabs: [...state.tabs, { id: TERM, workspaceId: 'a', number: 1, exited: false }],
      }));
      expect(useWorkspaceTabsStore.getState().views.a.order).toEqual(['chat', `terminal:${TERM}`]);
      expect(useWorkspaceTabsStore.getState().views.b).toBe(viewB);
      await vi.advanceTimersByTimeAsync(2000);
      expect(useWorkspaceTabsStore.getState().views.a.error).toBeNull();
      expect(save.mock.calls.map(([request]) => request.workspaceId)).toEqual(['a']);
    } finally {
      useTerminalsStore.setState({ tabs: [], selected: {} });
      useBrowserStore.setState({ byWorkspace: {}, errorByWorkspace: {}, selectedByWorkspace: {} });
      forgetWorkspaceTabs('a');
      forgetWorkspaceTabs('b');
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe('browser virtual tab coordination', () => {
  it('places browser right after chat, supports reordering, clears selection on terminal select, and excludes browser from saved snapshot', async () => {
    vi.useFakeTimers();
    const savedSnapshots: Array<{ tabs: unknown[]; active: string }> = [];
    const save = vi.fn(async (request: { snapshot: { tabs: unknown[]; active: string } }) => {
      savedSnapshots.push(request.snapshot);
      return { ok: true };
    });
    const snapshot = { version: 1, tabs: [], active: 'chat', sessionId: null };
    vi.stubGlobal('window', {
      fynvra: {
        files: {},
        workspaceUi: { load: async () => ({ ok: true, token: 't', snapshot }), save },
      },
    });
    try {
      await ensureWorkspaceTabs('a');
      useTerminalsStore.setState((state) => ({
        tabs: [...state.tabs, { id: TERM, workspaceId: 'a', number: 1, exited: false }],
      }));
      expect(useWorkspaceTabsStore.getState().views.a.order).toEqual(['chat', `terminal:${TERM}`]);

      useBrowserStore.setState({
        byWorkspace: {
          a: {
            workspaceId: 'a',
            open: true,
            url: 'http://localhost:5173',
            title: 'App',
            loading: false,
            canGoBack: false,
            canGoForward: false,
            devtoolsOpen: false,
            logs: [],
          },
        },
      });
      expect(useWorkspaceTabsStore.getState().views.a.order).toEqual([
        'chat',
        'browser',
        `terminal:${TERM}`,
      ]);

      moveWorkspaceTab('a', 'browser', `terminal:${TERM}`, true);
      expect(useWorkspaceTabsStore.getState().views.a.order).toEqual([
        'chat',
        `terminal:${TERM}`,
        'browser',
      ]);

      selectWorkspaceTab('a', 'browser');
      expect(useBrowserStore.getState().selectedByWorkspace.a).toBe(true);

      selectWorkspaceTab('a', `terminal:${TERM}`);
      expect(useBrowserStore.getState().selectedByWorkspace.a).toBe(false);

      await vi.advanceTimersByTimeAsync(2000);
      expect(savedSnapshots.length).toBeGreaterThan(0);
      const lastSnapshot = savedSnapshots.at(-1);
      expect(lastSnapshot?.tabs.some((tab) => (tab as { kind: string }).kind === 'browser')).toBe(
        false
      );
      expect(lastSnapshot?.active).toBe(`terminal:${TERM}`);
    } finally {
      useTerminalsStore.setState({ tabs: [], selected: {} });
      useBrowserStore.setState({ byWorkspace: {}, errorByWorkspace: {}, selectedByWorkspace: {} });
      forgetWorkspaceTabs('a');
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
