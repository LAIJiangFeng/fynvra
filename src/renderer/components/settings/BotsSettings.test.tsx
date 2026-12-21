import type { Bot } from '@fynvra/core';
import type { BotsView } from '@shared/types/bots';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';

const data = vi.hoisted(() => ({
  view: null as BotsView | null,
  error: null as string | null,
  workspaces: [] as Array<{ id: string; name: string; displayPath?: string; hidden?: true }>,
  roles: [{ id: 'general', name: '通用' }],
  memoryScopeIds: [] as Array<string | undefined>,
  scheduleBotIds: [] as string[],
  onSelectDefault: null as ((value: string | null) => void) | null,
  setDefaultCalls: [] as Array<string | null>,
  openInCalls: [] as Array<{ workspaceId: string; appId: string }>,
  buttonClicks: new Map<string, (() => void) | undefined>(),
  refresh: vi.fn(async () => {}),
}));

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
vi.mock('@/hooks/useNow', () => ({ useNow: () => 10_000 }));
vi.mock('@/components/ui/button', async () => {
  const { createElement } = await import('react');
  return {
    Button: ({
      children,
      onClick,
      disabled,
    }: {
      children?: ReactNode;
      onClick?: () => void;
      disabled?: boolean;
    }) => {
      const label = (Array.isArray(children) ? children : [children])
        .filter((item) => typeof item === 'string')
        .join('');
      if (label) data.buttonClicks.set(label, onClick);
      return createElement('button', { type: 'button', disabled }, children);
    },
  };
});
vi.mock('@/components/ui/select', async () => {
  const { createElement } = await import('react');
  return {
    Select: ({
      items,
      value,
      onValueChange,
      children,
    }: {
      items?: Array<{ value: string; label: string }>;
      value?: string;
      onValueChange?: (value: string | null) => void;
      children?: ReactNode;
    }) => {
      data.onSelectDefault = onValueChange ?? null;
      return createElement(
        'div',
        { 'data-select-value': value ?? '' },
        items?.map((item) =>
          createElement('span', { key: item.value, 'data-select-option': item.value }, item.label)
        ),
        children
      );
    },
    SelectContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    SelectItem: () => null,
    SelectTrigger: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    SelectValue: () => null,
  };
});
vi.mock('@/stores/bots', () => {
  const state = () => ({ view: data.view, error: data.error, refresh: data.refresh });
  const useBotsStore = (select: (value: ReturnType<typeof state>) => unknown) => select(state());
  useBotsStore.getState = state;
  const setDefault = vi.fn(async (id: string | null) => {
    data.setDefaultCalls.push(id);
    return { ok: true as const };
  });
  return {
    useBotsStore,
    callBots: vi.fn(async (fn: (api: { setDefault: typeof setDefault }) => Promise<unknown>) =>
      fn({ setDefault })
    ),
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
  const openIn = async (workspaceId: string, appId: string) => {
    data.openInCalls.push({ workspaceId, appId });
  };
  const state = () => ({ workspaces: data.workspaces, openIn });
  return {
    useWorkspacesStore: (select: (value: ReturnType<typeof state>) => unknown) => select(state()),
  };
});
vi.mock('@/components/bots/BotAvatar', () => ({
  BotAvatar: ({ bot }: { bot?: Pick<Bot, 'id'> }) => <span data-bot-avatar={bot?.id ?? ''} />,
}));
vi.mock('@/components/bots/BotDialog', () => ({ BotDialog: () => null }));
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
    { id: 'ws-1', name: 'Fynvra', displayPath: '/projects/fynvra' },
    { id: 'ws-priv', name: 'private', displayPath: '/userData/bots/b1', hidden: true },
  ];
  data.memoryScopeIds = [];
  data.scheduleBotIds = [];
  data.onSelectDefault = null;
  data.setDefaultCalls = [];
  data.openInCalls = [];
  data.buttonClicks.clear();
  data.refresh.mockClear();
});

describe('BotsSettings 设置页', () => {
  it('顶部展示全局「群聊」设置（默认 Bot 下拉、连接器、候选群、允许的群），所有 Bot 一视同仁展示', () => {
    data.view = {
      bots: [custom, assistant],
      defaultBotId: 'b1',
      chats: [{ pluginId: 'p1', chatId: 'c1', type: 'group', title: '研发群', active: true }],
      candidates: [
        { pluginId: 'p1', chatId: 'c2', type: 'group', title: '产品群', lastSeenAt: 9_000 },
      ],
      connectors: [{ pluginId: 'p1', name: 'Feishu', connected: true }],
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
    // 全局「群聊」小节排在最前面
    expect(html.indexOf('默认 Bot')).toBeLessThan(html.indexOf('基本信息'));
    expect(html).not.toContain('内置');
    // 列表保持原顺序（不再把小助理置顶），默认选中列表第一项 Reviewer
    expect(html.indexOf('Reviewer')).toBeLessThan(html.indexOf('小助理'));
    expect(data.scheduleBotIds).toEqual(['b1']);
    expect(data.memoryScopeIds).toEqual(['bot:b1']);
    expect(html).toContain('data-embedded="true"');

    // 默认 Bot 下拉选项：只有「不设置」与开了群聊的 Reviewer，不含未开群聊的小助理
    expect(html).toContain('data-select-option=":none">不设置');
    expect(html).toContain('data-select-option="b1">Reviewer');
    expect(html).not.toContain('data-select-option="assistant"');
    expect(html).toContain('data-select-value="b1"');

    // 全局群管理内容（连接器、候选群、已允许的群）直接嵌入在「群聊」小节中
    expect(html).toContain('Feishu');
    expect(html).toContain('已连接');
    expect(html).toContain('产品群');
    expect(html).toContain('研发群');

    // 所有 Bot 都有「允许在群聊里使用」行与删除按钮
    expect(html).toContain('允许在群聊里使用');
    expect(html).toContain('已开启');
    expect(html).toContain('删除');
    // 专属文件夹在列表副标题显示「专属文件夹」，基本信息显示「Bot 专属文件夹」、路径及「打开」按钮
    expect(html).toContain('通用 · 专属文件夹');
    expect(html).toContain('工作文件夹');
    expect(html).toContain('Bot 专属文件夹');
    expect(html).toContain('title="/userData/bots/b1"');
    expect(html).toContain('/userData/bots/b1');
    expect(html).not.toContain('通用 · 独立');
    data.buttonClicks.get('打开')?.();
    expect(data.openInCalls).toEqual([{ workspaceId: 'ws-priv', appId: 'explorer' }]);
    expect(html).toContain('/projects/docs');
    expect(html).toContain('自定义');
    expect(html).toContain('资料文件夹不存在');
    expect(html).toContain('恢复默认');
    expect(html).toContain('Bot 每次对话会看到文件清单，需要时读取；群聊里只读');
    expect(html).toContain('群里的对话不读写记忆');
  });

  it('关联项目的 Bot 在基本信息显示项目名与路径并可打开；找不到工作区时不显示路径行与打开按钮', () => {
    data.view = {
      bots: [assistant],
      chats: [],
      candidates: [],
      connectors: [],
    };

    const projectHtml = renderToStaticMarkup(<BotsSettings />);
    expect(projectHtml).toContain('通用 · Fynvra');
    expect(projectHtml).toContain('工作文件夹');
    expect(projectHtml).toContain('title="/projects/fynvra"');
    expect(projectHtml).toContain('/projects/fynvra');
    data.buttonClicks.get('打开')?.();
    expect(data.openInCalls).toEqual([{ workspaceId: 'ws-1', appId: 'explorer' }]);

    data.buttonClicks.clear();
    data.view = {
      bots: [{ id: 'b-missing', name: 'Missing', roleId: 'general', workspaceId: 'ws-gone' }],
      chats: [],
      candidates: [],
      connectors: [],
    };
    const missingHtml = renderToStaticMarkup(<BotsSettings />);
    expect(missingHtml).toContain('ws-gone（已删除）');
    expect(data.buttonClicks.has('打开')).toBe(false);

    data.buttonClicks.clear();
    data.view = {
      bots: [{ id: 'b-none', name: 'Legacy', roleId: 'general' }],
      chats: [],
      candidates: [],
      connectors: [],
    };
    const legacyHtml = renderToStaticMarkup(<BotsSettings />);
    expect(legacyHtml).toContain('通用 · 专属文件夹');
    expect(legacyHtml).toContain('Bot 专属文件夹');
    expect(data.buttonClicks.has('打开')).toBe(false);
  });

  it('未设默认 Bot 时显示「不设置」，切换下拉项可设置与清除默认 Bot', async () => {
    data.view = {
      bots: [custom],
      chats: [],
      candidates: [],
      connectors: [],
      knowledgeDirs: {
        b1: {
          path: '/userData/bots/b1/knowledge',
          custom: false,
          exists: true,
        },
      },
    };

    const html = renderToStaticMarkup(<BotsSettings />);
    expect(html).toContain('data-select-value=":none"');
    expect(html).toContain('默认位置');
    expect(html).not.toContain('恢复默认');
    expect(html).toContain('title="/userData/bots/b1/knowledge"');

    data.onSelectDefault?.('b1');
    await Promise.resolve();
    expect(data.setDefaultCalls).toEqual(['b1']);

    // 切为带 defaultBotId 后点选「不设置」传 null
    data.view = { ...data.view, defaultBotId: 'b1' };
    renderToStaticMarkup(<BotsSettings />);
    data.onSelectDefault?.(':none');
    await Promise.resolve();
    expect(data.setDefaultCalls).toEqual(['b1', null]);
  });

  it('没有任何 Bot 时顶部仍展示全局群聊小节，下方显示空状态与新建按钮', () => {
    data.view = { bots: [], chats: [], candidates: [], connectors: [] };

    const html = renderToStaticMarkup(<BotsSettings />);
    expect(html).toContain('默认 Bot');
    expect(html).toContain('还没有允许的群');
    expect(html).toContain('还没有 Bot');
    expect(html).toContain('新建 Bot');
  });
});
