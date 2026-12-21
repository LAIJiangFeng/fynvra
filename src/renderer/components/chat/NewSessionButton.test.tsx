import type { Bot } from '@fynvra/core';
import type { SessionSummary } from '@shared/types/chat';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';
import { NewSessionButton } from './NewSessionButton';

const data = vi.hoisted(() => ({
  selectedWorkspaceId: 'ws-1' as string | null,
  activeSessionId: null as string | null,
  sessionsByWorkspace: {} as Record<string, SessionSummary[]>,
  bots: [] as Bot[],
  startBotSession: vi.fn(async () => true),
  dialogOpen: false,
  triggerChild: null as (() => void) | null,
}));

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
vi.mock('@/lib/keybindings', () => ({ useActionHandler: vi.fn() }));
vi.mock('./ModelPicker', () => ({
  ModelSelect: () => null,
  ThinkingLevelPicker: () => null,
  ThinkingSourceBadge: () => null,
}));
vi.mock('@/stores/roles', () => {
  const state = {
    roles: [{ id: 'orchestrator', name: 'Orchestrator' }],
    error: null,
    refresh: async () => {},
  };
  return {
    useRolesStore: (select: (value: typeof state) => unknown) => select(state),
  };
});
vi.mock('./roles', () => ({
  isOrchestratorRole: () => false,
  roleDescription: () => undefined,
  useRoles: () => [{ id: 'orchestrator', name: 'Orchestrator' }],
}));
vi.mock('@/stores/workspaces', () => {
  const state = () => ({ selectedId: data.selectedWorkspaceId });
  return {
    useWorkspacesStore: (select: (value: ReturnType<typeof state>) => unknown) => select(state()),
  };
});
vi.mock('@/stores/bots', () => {
  const state = () => ({ view: { bots: data.bots, chats: [], candidates: [], connectors: [] } });
  return {
    useBotsStore: (select: (value: ReturnType<typeof state>) => unknown) => select(state()),
    startBotSession: data.startBotSession,
  };
});
vi.mock('@/stores/sessions', async () => {
  const selectors = await import('@/stores/sessions/selectors');
  const state = () => ({
    activeSessionId: data.activeSessionId,
    sessionsByWorkspace: data.sessionsByWorkspace,
    archivedByWorkspace: {},
    modelProviders: [],
    modelOptionsError: null,
    lastModelByWorkspace: {},
    createSession: vi.fn(async () => ({ ok: true })),
    loadModelOptions: vi.fn(async () => {}),
  });
  return {
    ...selectors,
    useSessionsStore: (select: (value: ReturnType<typeof state>) => unknown) => select(state()),
  };
});
vi.mock('@/components/ui/dialog', async () => {
  const { createElement } = await import('react');
  type Props = { children?: ReactNode; open?: boolean; onOpenChange?: (open: boolean) => void };
  const pass = ({ children }: Props) => createElement('div', null, children);
  return {
    Dialog: ({ open, children }: Props) => {
      data.dialogOpen = open === true;
      return createElement('div', null, children);
    },
    DialogClose: pass,
    DialogContent: pass,
    DialogFooter: pass,
    DialogHeader: pass,
    DialogTitle: pass,
    DialogTrigger: pass,
  };
});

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
  data.selectedWorkspaceId = 'ws-1';
  data.activeSessionId = null;
  data.bots = [{ id: 'b1', name: 'Reviewer', roleId: 'worker', workspaceId: 'ws-1' }];
  data.sessionsByWorkspace = {
    'ws-1': [session('s-normal'), session('s-bot', { id: 'b1' })],
  };
  data.startBotSession.mockClear();
  data.dialogOpen = false;
  data.triggerChild = null;
});

describe('NewSessionButton', () => {
  it('当前是 Bot 会话且为聊天区入口时，触发 bots.newSession 而不打开普通会话弹窗', () => {
    data.activeSessionId = 's-bot';
    renderToStaticMarkup(
      <NewSessionButton>
        {(openChat) => {
          data.triggerChild = openChat;
          return null;
        }}
      </NewSessionButton>
    );
    data.triggerChild?.();
    expect(data.startBotSession).toHaveBeenCalledWith('b1', { fresh: true });
    expect(data.dialogOpen).toBe(false);
  });

  it('侧栏工作区分组内的新建按钮（传入 workspaceId）即使当前看着 Bot 会话也不走 Bot 新建', () => {
    data.activeSessionId = 's-bot';
    renderToStaticMarkup(
      <NewSessionButton workspaceId="ws-1">
        {(openChat) => {
          data.triggerChild = openChat;
          return null;
        }}
      </NewSessionButton>
    );
    data.triggerChild?.();
    expect(data.startBotSession).not.toHaveBeenCalled();
  });
});
