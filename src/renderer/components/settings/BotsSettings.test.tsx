import type { Bot } from '@fynvra/core';
import type { BotsView } from '@shared/types/bots';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';

const data = vi.hoisted(() => ({
  view: null as BotsView | null,
  error: null as string | null,
  workspaces: [] as Array<{ id: string; name: string; hidden?: true }>,
  roles: [{ id: 'general', name: '通用' }],
  memoryScopeIds: [] as Array<string | undefined>,
  scheduleBotIds: [] as string[],
}));

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
vi.mock('@/stores/bots', () => {
  const state = () => ({ view: data.view, error: data.error });
  const useBotsStore = (select: (value: ReturnType<typeof state>) => unknown) => select(state());
  useBotsStore.getState = state;
  return {
    useBotsStore,
    callBots: vi.fn(async () => ({ ok: true as const })),
    confirmRemoveBot: vi.fn(async () => true),
  };
});
vi.mock('@/stores/roles', () => {
  const state = () => ({ roles: data.roles, loaded: true });
  return {
    useRolesStore: (select: (value: ReturnType<typeof state>) => unknown) => select(state()),
  };
});
vi.mock('@/stores/workspaces', () => {
  const state = () => ({ workspaces: data.workspaces });
  return {
    useWorkspacesStore: (select: (value: ReturnType<typeof state>) => unknown) => select(state()),
  };
});
vi.mock('@/components/bots/BotAvatar', () => ({
  BotAvatar: ({ bot }: { bot?: Pick<Bot, 'id'> }) => <span data-bot-avatar={bot?.id ?? ''} />,
}));
vi.mock('@/components/bots/BotDialog', () => ({ BotDialog: () => null }));
vi.mock('@/components/bots/BotGroupsDialog', () => ({ BotGroupsDialog: () => null }));
vi.mock('@/components/bots/BotSchedulesPanel', () => ({
  BotSchedulesPanel: ({ bot, embedded }: { bot: Bot; embedded?: boolean }) => {
    data.scheduleBotIds.push(bot.id);
    return <div data-schedules={bot.id} data-embedded={String(Boolean(embedded))} />;
  },
}));
vi.mock('./MemorySettings', () => ({
  MemorySettings: ({ scopeId }: { scopeId?: string }) => {
    data.memoryScopeIds.push(scopeId);
    return <div data-memory-scope={scopeId ?? ''} />;
  },
}));

const { BotsSettings } = await import('./BotsSettings');

const assistant: Bot = {
  id: 'assistant',
  name: '小助理',
  roleId: 'general',
  workspaceId: 'ws-1',
  builtin: true,
};
const custom: Bot = {
  id: 'b1',
  name: 'Reviewer',
  roleId: 'general',
  workspaceId: 'ws-priv',
  groups: true,
};

beforeEach(() => {
  data.view = null;
  data.error = null;
  data.workspaces = [
    { id: 'ws-1', name: 'Fynvra' },
    { id: 'ws-priv', name: 'private', hidden: true },
  ];
  data.memoryScopeIds = [];
  data.scheduleBotIds = [];
});

describe('BotsSettings 设置页', () => {
  it('内置小助理排首位并默认选中，展示群聊、内嵌定时任务、资料文件夹与专属记忆', () => {
    data.view = {
      bots: [custom, assistant],
      chats: [],
      candidates: [],
      connectors: [],
      knowledgeDirs: {
        assistant: {
          path: '/userData/bots/assistant/knowledge',
          custom: false,
          exists: true,
        },
        b1: {
          path: '/projects/docs',
          custom: true,
          exists: false,
        },
      },
    };

    const html = renderToStaticMarkup(<BotsSettings />);
    expect(html.indexOf('小助理')).toBeLessThan(html.indexOf('Reviewer'));
    expect(html).toContain('内置');
    expect(html).toContain('通用 · 独立');
    expect(html).toContain('通用 · Fynvra');
    expect(html).toContain('管理群');
    expect(html).toContain('打开文件夹');
    expect(html).toContain('更改位置…');
    expect(html).not.toContain('恢复默认');
    expect(html).toContain('/userData/bots/assistant/knowledge');
    expect(html).toContain('默认位置');
    expect(html).not.toContain('资料文件夹不存在');
    expect(html).toContain('font-mono');
    expect(html).toContain('truncate');
    expect(html).toContain('title="/userData/bots/assistant/knowledge"');
    expect(html).toContain('Bot 每次对话会看到文件清单，需要时读取；群聊里只读');
    expect(html).toContain('群里的对话不读写记忆');
    expect(data.scheduleBotIds).toEqual(['assistant']);
    expect(data.memoryScopeIds).toEqual(['bot:assistant']);
    expect(html).toContain('data-embedded="true"');
  });

  it('非内置 Bot 展示群聊点名状态与删除按钮，不展示群聊区块；自定义且不存在的资料文件夹显示警告与恢复默认', () => {
    data.view = {
      bots: [custom],
      chats: [],
      candidates: [],
      connectors: [],
      knowledgeDirs: {
        b1: {
          path: '/projects/custom-knowledge',
          custom: true,
          exists: false,
        },
      },
    };

    const html = renderToStaticMarkup(<BotsSettings />);
    expect(html).toContain('群聊点名');
    expect(html).toContain('已开启');
    expect(html).toContain('删除');
    expect(html).not.toContain('管理群');
    expect(html).toContain('/projects/custom-knowledge');
    expect(html).toContain('自定义');
    expect(html).toContain('资料文件夹不存在');
    expect(html).toContain('恢复默认');
    expect(data.memoryScopeIds).toEqual(['bot:b1']);
  });

  it('没有任何 Bot 时显示空状态与新建按钮', () => {
    data.view = { bots: [], chats: [], candidates: [], connectors: [] };

    const html = renderToStaticMarkup(<BotsSettings />);
    expect(html).toContain('还没有 Bot');
    expect(html).toContain('新建 Bot');
  });
});
