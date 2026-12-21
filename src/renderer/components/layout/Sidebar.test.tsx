import type { SessionSummary } from '@shared/types/chat';
import type { WorkspaceSummary } from '@shared/types/workspace';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';
import { Sidebar } from './Sidebar';

const data = vi.hoisted(() => ({
  workspaces: [] as WorkspaceSummary[],
  selectedId: null as string | null,
  expandedWorkspaces: {} as Record<string, boolean>,
  sessionsByWorkspace: {} as Record<string, SessionSummary[]>,
  activeSessionId: null as string | null,
}));

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
vi.mock('@/components/bots/BotsSection', () => ({ BotsSection: () => null }));
vi.mock('@/components/chat/SessionList', () => ({ SessionList: () => null }));
vi.mock('./CustomAppDialog', () => ({ CustomAppDialog: () => null }));
vi.mock('@/components/settings/settingsViewStore', () => ({
  useSettingsViewStore: { getState: () => ({ showGitInstall: () => {} }) },
}));
vi.mock('@/lib/gitInit', () => ({ initGitWorkspace: vi.fn() }));
vi.mock('@/components/ui/scroll-area', async () => {
  const { createElement } = await import('react');
  return {
    ScrollArea: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});
vi.mock('@/components/ui/tooltip', async () => {
  const { createElement } = await import('react');
  return {
    Tooltip: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    TooltipTrigger: ({ render }: { render?: ReactNode }) => render ?? null,
    TooltipContent: () => null,
  };
});
vi.mock('@/components/ui/dropdown-menu', async () => {
  const { createElement } = await import('react');
  return {
    DropdownMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DropdownMenuTrigger: ({ render }: { render?: ReactNode }) => render ?? null,
    DropdownMenuContent: () => null,
    DropdownMenuItem: () => null,
    DropdownMenuSeparator: () => null,
    DropdownMenuSub: () => null,
    DropdownMenuSubContent: () => null,
    DropdownMenuSubTrigger: () => null,
  };
});
vi.mock('@/stores/workspaces', () => {
  const state = () => ({
    workspaces: data.workspaces,
    selectedId: data.selectedId,
    expandedWorkspaces: data.expandedWorkspaces,
    adding: false,
    openWithTargets: [],
    add: async () => null,
    select: () => {},
    toggleSessions: () => {},
    remove: async () => {},
    loadOpenWithApps: async () => {},
    openIn: async () => {},
    copy: async () => {},
  });
  const useWorkspacesStore = (select: (value: ReturnType<typeof state>) => unknown) =>
    select(state());
  useWorkspacesStore.getState = state;
  useWorkspacesStore.setState = () => {};
  return { useWorkspacesStore };
});
vi.mock('@/stores/sessions', async () => {
  const selectors = await import('@/stores/sessions/selectors');
  const state = () => ({
    sessionsByWorkspace: data.sessionsByWorkspace,
    archivedByWorkspace: {},
    activeSessionId: data.activeSessionId,
  });
  const useSessionsStore = (select: (value: ReturnType<typeof state>) => unknown) =>
    select(state());
  useSessionsStore.getState = state;
  return { ...selectors, useSessionsStore };
});

function session(id: string, workspaceId: string, bot?: { id: string }): SessionSummary {
  return {
    id,
    workspaceId,
    roleId: 'worker',
    title: id,
    cwd: `/${workspaceId}`,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    approvalMode: 'auto-edits',
    ...(bot ? { bot } : {}),
  };
}

beforeEach(() => {
  data.workspaces = [
    { id: 'ws-1', name: 'ProjectOne', displayPath: '/code/p1', vcs: 'git' },
    {
      id: 'ws-hidden',
      name: 'SoloPrivate',
      displayPath: '/userData/bots/b1',
      vcs: 'none',
      hidden: true,
    },
  ];
  data.selectedId = 'ws-1';
  data.expandedWorkspaces = {};
  data.sessionsByWorkspace = {
    'ws-1': [session('s-normal', 'ws-1'), session('s-bot', 'ws-1', { id: 'b1' })],
  };
  data.activeSessionId = null;
});

describe('Sidebar', () => {
  it('过滤掉 hidden 工作区，不在侧栏工作区列表渲染', () => {
    const html = renderToStaticMarkup(<Sidebar />);
    expect(html).toContain('ProjectOne');
    expect(html).not.toContain('SoloPrivate');
  });

  it('当前会话是 Bot 会话时工作区条目不显示选中高亮；普通会话时正常高亮', () => {
    data.activeSessionId = 's-bot';
    const withBot = renderToStaticMarkup(<Sidebar />);
    expect(withBot).not.toContain('aria-current="true"');
    expect(withBot).not.toContain('bg-sidebar-accent text-sidebar-accent-foreground');

    data.activeSessionId = 's-normal';
    const withNormal = renderToStaticMarkup(<Sidebar />);
    expect(withNormal).toContain('aria-current="true"');
    expect(withNormal).toContain('bg-sidebar-accent text-sidebar-accent-foreground');
  });
});
