import type { Bot } from '@fynvra/core';
import type { SessionSummary } from '@shared/types/chat';
import type { WorkspaceSummary } from '@shared/types/workspace';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { KeybindingProvider } from './KeybindingProvider';

const data = vi.hoisted(() => ({
  selectedId: 'ws-1' as string | null,
  workspaces: [
    { id: 'ws-1', name: 'Repo', displayPath: '/repo', vcs: 'git' },
  ] as WorkspaceSummary[],
  expandedWorkspaces: {} as Record<string, boolean>,
  sidebarOpen: false,
  activeSessionId: null as string | null,
  sessionsByWorkspace: {} as Record<string, SessionSummary[]>,
  bots: [
    {
      id: 'b1',
      name: 'Reviewer',
      config: {
        skillIds: [],
        mcpServerIds: [],
        pluginIds: [],
        tools: 'all',
        approvalMode: 'auto-edits',
      },
      workspaceId: 'ws-1',
    },
  ] as Bot[],
  openSidebar: vi.fn(),
  expandSessions: vi.fn(),
  selectSession: vi.fn(),
  startBotSession: vi.fn(async () => true),
  registered: [] as Array<{ action: string; handler: () => void; enabled: boolean }>,
}));

vi.mock('./useKeybindings', () => ({ useKeybindings: vi.fn() }));
vi.mock('./handlers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./handlers')>()),
  useActionHandler: (action: string, handler: () => void, enabled = true) => {
    data.registered.push({ action, handler, enabled });
  },
}));
vi.mock('@/stores/bots', () => {
  const state = () => ({ view: { bots: data.bots, chats: [], candidates: [], connectors: [] } });
  const useBotsStore = (select: (value: ReturnType<typeof state>) => unknown) => select(state());
  useBotsStore.getState = state;
  return {
    useBotsStore,
    startBotSession: data.startBotSession,
  };
});
vi.mock('@/stores/settings', () => {
  const state = () => ({
    loaded: true,
    settings: { sidebarOpen: data.sidebarOpen },
    openSidebar: data.openSidebar,
    toggleSidePanel: vi.fn(),
    toggleSidebar: vi.fn(),
  });
  const useSettingsStore = (select: (value: ReturnType<typeof state>) => unknown) =>
    select(state());
  useSettingsStore.getState = state;
  return { useSettingsStore };
});
vi.mock('@/stores/workspaces', () => {
  const state = () => ({
    selectedId: data.selectedId,
    workspaces: data.workspaces,
    expandedWorkspaces: data.expandedWorkspaces,
    expandSessions: data.expandSessions,
  });
  const useWorkspacesStore = (select: (value: ReturnType<typeof state>) => unknown) =>
    select(state());
  useWorkspacesStore.getState = state;
  return {
    useWorkspacesStore,
    selectSelectedWorkspace: (s: ReturnType<typeof state>) =>
      s.workspaces.find((item) => item.id === s.selectedId),
  };
});
vi.mock('@/stores/sessions', async () => {
  const selectors = await import('@/stores/sessions/selectors');
  const state = () => ({
    workspaceId: data.selectedId,
    activeSessionId: data.activeSessionId,
    sessionsByWorkspace: data.sessionsByWorkspace,
    archivedByWorkspace: {},
    selectSession: data.selectSession,
  });
  const useSessionsStore = (select: (value: ReturnType<typeof state>) => unknown) =>
    select(state());
  useSessionsStore.getState = state;
  return { ...selectors, useSessionsStore };
});
vi.mock('@/components/settings/settingsViewStore', () => ({
  useSettingsViewStore: { getState: () => ({ show: vi.fn() }) },
}));

function session(id: string, bot?: { id: string }): SessionSummary {
  return {
    id,
    workspaceId: 'ws-1',
    roleId: 'worker',
    title: id,
    cwd: '/repo',
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    approvalMode: 'auto-edits',
    ...(bot ? { bot } : {}),
  };
}

beforeEach(() => {
  data.selectedId = 'ws-1';
  data.expandedWorkspaces = {};
  data.sidebarOpen = false;
  data.activeSessionId = null;
  data.sessionsByWorkspace = {
    'ws-1': [session('s-normal'), session('s-bot', { id: 'b1' })],
  };
  data.openSidebar.mockClear();
  data.expandSessions.mockClear();
  data.selectSession.mockClear();
  data.startBotSession.mockClear();
  data.registered = [];
});

describe('KeybindingProvider new-session 快捷键', () => {
  it('Bot 会话激活时停用工作区展开兜底，直接触发 bots.newSession', () => {
    data.activeSessionId = 's-bot';
    renderToStaticMarkup(<KeybindingProvider />);
    const handlers = data.registered.filter((item) => item.action === 'new-session');
    // 兜底处理禁用了，Bot 新建处理启用并调用 startBotSession
    const enabled = handlers.filter((item) => item.enabled);
    expect(enabled).toHaveLength(1);
    enabled[0]?.handler();
    expect(data.startBotSession).toHaveBeenCalledWith('b1', { fresh: true });
    expect(data.openSidebar).not.toHaveBeenCalled();
    expect(data.expandSessions).not.toHaveBeenCalled();
  });

  it('普通会话且工作区收起时走原来的工作区展开兜底', () => {
    data.activeSessionId = 's-normal';
    renderToStaticMarkup(<KeybindingProvider />);
    const enabled = data.registered.filter((item) => item.action === 'new-session' && item.enabled);
    expect(enabled).toHaveLength(1);
    enabled[0]?.handler();
    expect(data.startBotSession).not.toHaveBeenCalled();
    expect(data.openSidebar).toHaveBeenCalledOnce();
    expect(data.expandSessions).toHaveBeenCalledOnce();
  });

  it('prev-session / next-session 只在工作区可见会话间切换，跳过 Bot 会话', () => {
    data.sessionsByWorkspace = {
      'ws-1': [session('s-1'), session('s-bot', { id: 'b1' }), session('s-2')],
    };
    data.activeSessionId = 's-1';
    renderToStaticMarkup(<KeybindingProvider />);
    const next = data.registered.find((item) => item.action === 'next-session' && item.enabled);
    next?.handler();
    expect(data.selectSession).toHaveBeenCalledWith('s-2');

    data.selectSession.mockClear();
    data.activeSessionId = 's-2';
    renderToStaticMarkup(<KeybindingProvider />);
    const prev = data.registered.find((item) => item.action === 'prev-session' && item.enabled);
    prev?.handler();
    expect(data.selectSession).toHaveBeenCalledWith('s-1');
  });
});
