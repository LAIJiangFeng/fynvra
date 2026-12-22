import { type Bot, defaultBotConfig } from '@fynvra/core';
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
  bots: [] as Bot[] | null,
  startBotSession: vi.fn(async () => true),
  dialogOpen: false,
  onDialogOpenChange: null as ((open: boolean) => void) | null,
  actionHandlers: [] as Array<{ action: string; handler: () => void; enabled: boolean }>,
  triggerChild: null as (() => void) | null,
}));

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
vi.mock('@/lib/keybindings', () => ({
  useActionHandler: (action: string, handler: () => void, enabled = true) => {
    data.actionHandlers.push({ action, handler, enabled });
  },
}));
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
  const state = () => ({
    view: data.bots ? { bots: data.bots, chats: [], candidates: [], connectors: [] } : null,
  });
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
    Dialog: ({ open, onOpenChange, children }: Props) => {
      data.dialogOpen = open === true;
      data.onDialogOpenChange = onOpenChange ?? null;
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
  data.bots = [{ id: 'b1', name: 'Reviewer', config: defaultBotConfig(), workspaceId: 'ws-1' }];
  data.sessionsByWorkspace = {
    'ws-1': [session('s-normal'), session('s-bot', { id: 'b1' })],
  };
  data.startBotSession.mockClear();
  data.dialogOpen = false;
  data.onDialogOpenChange = null;
  data.actionHandlers = [];
  data.triggerChild = null;
});

describe('NewSessionButton', () => {
  it('当前是 Bot 会话且为聊天区入口时，触发 bots.newSession 而不打开角色选择弹窗（Bot 列表尚未加载也生效）', () => {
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

    // 直接渲染无 children 的按钮（如占位区入口）同样走 Bot 新建而不弹角色选择框，即使 bots.view 尚未加载
    data.startBotSession.mockClear();
    data.bots = null;
    renderToStaticMarkup(<NewSessionButton />);
    data.onDialogOpenChange?.(true);
    expect(data.startBotSession).toHaveBeenCalledWith('b1', { fresh: true });
    expect(data.dialogOpen).toBe(false);
  });

  it('侧栏工作区分组内的新建按钮（传入 workspaceId）即使当前看着 Bot 会话也仍建普通会话，但不抢占快捷键', () => {
    data.activeSessionId = 's-bot';
    renderToStaticMarkup(
      <NewSessionButton workspaceId="ws-1" compact>
        {(openChat) => {
          data.triggerChild = openChat;
          return null;
        }}
      </NewSessionButton>
    );
    expect(data.actionHandlers.find((entry) => entry.action === 'new-session')?.enabled).toBe(
      false
    );
    data.triggerChild?.();
    expect(data.startBotSession).not.toHaveBeenCalled();
  });
});
