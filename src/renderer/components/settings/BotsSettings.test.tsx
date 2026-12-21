import type { Bot } from '@fynvra/core';
import type { BotsView } from '@shared/types/bots';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';
import { useSettingsViewStore } from './settingsViewStore';

const data = vi.hoisted(() => ({
  view: null as BotsView | null,
  error: null as string | null,
  workspaces: [] as Array<{ id: string; name: string; displayPath?: string; hidden?: true }>,
  roles: [{ id: 'general', name: '通用' }],
  memoryScopeIds: [] as Array<string | undefined>,
  scheduleBotIds: [] as string[],
  setDefaultCalls: [] as Array<string | null>,
  updateCalls: [] as unknown[],
  allowCandidateCalls: [] as unknown[],
  ignoreCandidateCalls: [] as unknown[],
  setChatBotCalls: [] as unknown[],
  removeChatCalls: [] as unknown[],
  openInCalls: [] as Array<{ workspaceId: string; appId: string }>,
  buttonClicks: new Map<string, (() => void) | undefined>(),
  buttons: [] as Array<{ label: string; onClick?: () => void }>,
  menuItems: [] as Array<{ label: string; disabled?: boolean; onClick?: () => void }>,
  refresh: vi.fn(async () => {}),
}));

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
vi.mock('@/hooks/useNow', () => ({ useNow: () => 10_000 }));
vi.mock('@/components/ui/button', async () => {
  const { createElement } = await import('react');
  const extractText = (node: ReactNode): string => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(extractText).join('');
    if (node && typeof node === 'object' && 'props' in node) {
      return extractText((node as { props?: { children?: ReactNode } }).props?.children);
    }
    return '';
  };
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
      const label = extractText(children);
      if (label) {
        data.buttonClicks.set(label, onClick);
        data.buttons.push({ label, onClick });
      }
      return createElement('button', { type: 'button', disabled }, children);
    },
  };
});
vi.mock('@/components/ui/dropdown-menu', async () => {
  const { createElement } = await import('react');
  const extractText = (node: ReactNode): string => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(extractText).join('');
    return '';
  };
  return {
    DropdownMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DropdownMenuTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) =>
      createElement('div', null, render, children),
    DropdownMenuContent: ({ children }: { children?: ReactNode }) =>
      createElement('ul', null, children),
    DropdownMenuItem: ({
      children,
      disabled,
      onClick,
    }: {
      children?: ReactNode;
      disabled?: boolean;
      onClick?: () => void;
    }) => {
      data.menuItems.push({ label: extractText(children), disabled, onClick });
      return createElement('li', { role: 'menuitem', 'aria-disabled': disabled }, children);
    },
  };
});
vi.mock('@/components/ui/popover', async () => {
  const { createElement } = await import('react');
  return {
    Popover: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    PopoverTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) =>
      createElement('div', null, render, children),
    PopoverContent: ({ children }: { children?: ReactNode }) =>
      createElement('div', null, children),
  };
});
vi.mock('@/stores/bots', () => {
  const state = () => ({ view: data.view, error: data.error, refresh: data.refresh });
  const useBotsStore = (select: (value: ReturnType<typeof state>) => unknown) => select(state());
  useBotsStore.getState = state;
  const mockApi = {
    setDefault: vi.fn(async (id: string | null) => {
      data.setDefaultCalls.push(id);
      return { ok: true as const };
    }),
    update: vi.fn(async (input: unknown) => {
      data.updateCalls.push(input);
      return { ok: true as const };
    }),
    allowCandidate: vi.fn(async (input: unknown) => {
      data.allowCandidateCalls.push(input);
      return { ok: true as const };
    }),
    ignoreCandidate: vi.fn(async (input: unknown) => {
      data.ignoreCandidateCalls.push(input);
      return { ok: true as const };
    }),
    setChatBot: vi.fn(async (input: unknown) => {
      data.setChatBotCalls.push(input);
      return { ok: true as const };
    }),
    removeChat: vi.fn(async (input: unknown) => {
      data.removeChatCalls.push(input);
      return { ok: true as const };
    }),
  };
  return {
    useBotsStore,
    callBots: vi.fn(async (fn: (api: typeof mockApi) => Promise<unknown>) => fn(mockApi)),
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
  data.setDefaultCalls = [];
  data.updateCalls = [];
  data.allowCandidateCalls = [];
  data.ignoreCandidateCalls = [];
  data.setChatBotCalls = [];
  data.removeChatCalls = [];
  data.openInCalls = [];
  data.buttonClicks.clear();
  data.buttons = [];
  data.menuItems = [];
  data.refresh.mockClear();
  useSettingsViewStore.setState({ open: true, section: 'bots', pendingPluginTarget: null });
});

describe('BotsSettings 设置页', () => {
  it('去掉顶部全局群聊区；左侧列表显示「默认」标记与「…」设默认菜单，右侧按基本信息→群聊→定时任务→资料→记忆排布', async () => {
    data.view = {
      bots: [custom, assistant],
      defaultBotId: 'b1',
      chats: [
        { pluginId: 'p1', chatId: 'c1', type: 'group', title: '研发群', botIds: ['b1'] },
        { pluginId: 'p1', chatId: 'c3', type: 'group', title: '产品群', botIds: ['assistant'] },
        { pluginId: 'p1', chatId: 'c4', type: 'p2p', title: '空私聊', botIds: [] },
      ],
      candidates: [
        { pluginId: 'p1', chatId: 'c2', type: 'group', title: '新群', lastSeenAt: 9_000 },
      ],
      connectors: [{ pluginId: 'p1', name: 'Connector A', connected: true }],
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
    // 顶部不再有全局群聊区和默认 Bot 下拉
    expect(html).not.toContain('默认 Bot');
    // 顺序：基本信息 → 群聊 → 定时任务 → 资料文件夹 → 记忆
    expect(html.indexOf('aria-label="基本信息"')).toBeLessThan(html.indexOf('aria-label="群聊"'));
    expect(html.indexOf('aria-label="群聊"')).toBeLessThan(html.indexOf('aria-label="定时任务"'));
    expect(html.indexOf('aria-label="定时任务"')).toBeLessThan(
      html.indexOf('aria-label="资料文件夹"')
    );
    expect(html.indexOf('aria-label="资料文件夹"')).toBeLessThan(html.indexOf('aria-label="记忆"'));
    expect(html).not.toContain('内置');

    // 列表保持原顺序，默认 Bot 名旁有「默认」标记
    expect(html.indexOf('Reviewer')).toBeLessThan(html.indexOf('小助理'));
    expect(html).toContain('>默认<');
    expect(data.scheduleBotIds).toEqual(['b1']);
    expect(data.memoryScopeIds).toEqual(['bot:b1']);
    expect(html).toContain('data-embedded="true"');

    // 左侧「…」菜单：Reviewer 已是默认 → 菜单项为「取消默认」且可用；小助理未开 groups → 菜单项置灰并提示
    expect(data.menuItems[0]).toMatchObject({ label: '取消默认', disabled: false });
    expect(data.menuItems[1]).toMatchObject({ label: '设为默认', disabled: true });
    expect(html).toContain('先开启允许在群聊里使用');

    data.menuItems[0]?.onClick?.();
    await Promise.resolve();
    expect(data.setDefaultCalls).toEqual([null]);

    // 右侧群聊：已加入「研发群」（有移除），可加入「新群」（加入+忽略）、「产品群」（仅加入）、「空私聊」（加入+忽略）
    expect(html).toContain('已加入的群');
    expect(html).toContain('研发群');
    expect(html).toContain('可加入的群');
    expect(html).toContain('新群');
    expect(html).toContain('产品群');
    expect(html).toContain('空私聊');
    expect(html).toContain('已连接');

    // 测试移除 / 加入 / 忽略按钮回调
    data.buttonClicks.get('移除')?.();
    const joinButtons = data.buttons.filter((item) => item.label === '加入');
    const ignoreButtons = data.buttons.filter((item) => item.label === '忽略');
    expect(joinButtons).toHaveLength(3);
    // 只有候选「新群」和没有任何 Bot 的「空私聊」有「忽略」，「产品群」没有
    expect(ignoreButtons).toHaveLength(2);
    joinButtons[0]?.onClick?.();
    joinButtons[1]?.onClick?.();
    ignoreButtons[0]?.onClick?.();
    ignoreButtons[1]?.onClick?.();
    await Promise.resolve();
    expect(data.setChatBotCalls).toEqual([
      { pluginId: 'p1', chatId: 'c1', botId: 'b1', joined: false },
      { pluginId: 'p1', chatId: 'c3', botId: 'b1', joined: true },
    ]);
    expect(data.allowCandidateCalls).toEqual([{ pluginId: 'p1', chatId: 'c2', botId: 'b1' }]);
    expect(data.ignoreCandidateCalls).toEqual([{ pluginId: 'p1', chatId: 'c2' }]);
    expect(data.removeChatCalls).toEqual([{ pluginId: 'p1', chatId: 'c4' }]);

    // 保留工作文件夹展示和「打开」按钮
    expect(html).toContain('工作文件夹');
    expect(html).toContain('Bot 专属文件夹');
    expect(html).toContain('title="/userData/bots/b1"');
    data.buttonClicks.get('打开')?.();
    expect(data.openInCalls).toEqual([{ workspaceId: 'ws-priv', appId: 'explorer' }]);
  });

  it('未开启群聊的 Bot 显示「开启后才会在群里回复」和「开启」按钮；可加入为空时提示 @机器人 指南', async () => {
    data.view = {
      bots: [assistant],
      chats: [],
      candidates: [],
      connectors: [],
    };

    const html = renderToStaticMarkup(<BotsSettings />);
    expect(html).toContain('开启后才会在群里回复');
    expect(html).toContain('在群里 @机器人 发一条消息，群就会出现在这里');
    expect(html).toContain('未安装连接器');
    expect(html).toContain('连接器插件把聊天应用接进 Fynvra');
    expect(html).toContain('去插件市场');

    data.buttonClicks.get('开启')?.();
    await Promise.resolve();
    expect(data.updateCalls).toEqual([{ id: 'assistant', groups: true }]);

    // 点击「去插件市场」跳转到设置 → 插件并定位市场页签
    data.buttonClicks.get('去插件市场')?.();
    expect(useSettingsViewStore.getState()).toMatchObject({
      section: 'plugins',
      pendingPluginTarget: { kind: 'market' },
    });
  });

  it('有连接器未连接时显示警示数量、插件上报的 error 和「去配置」跳转按钮', () => {
    data.view = {
      bots: [custom],
      chats: [],
      candidates: [],
      connectors: [
        {
          pluginId: 'p-bad',
          name: 'Connector X',
          connected: false,
          error: '未配置 App ID 和 App Secret',
        },
        { pluginId: 'p-ok', name: 'Connector Y', connected: true },
      ],
    };

    const html = renderToStaticMarkup(<BotsSettings />);
    expect(html).toContain('1 个连接器未连接');
    expect(html).toContain('未配置 App ID 和 App Secret');
    expect(html).toContain('去配置');

    data.buttonClicks.get('去配置')?.();
    expect(useSettingsViewStore.getState()).toMatchObject({
      section: 'plugins',
      pendingPluginTarget: { kind: 'app', pluginId: 'p-bad', settings: true },
    });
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
  });

  it('列表「…」菜单「设为默认」传 bot.id；没有任何 Bot 时只展示空状态与新建按钮', async () => {
    data.view = { bots: [custom], chats: [], candidates: [], connectors: [] };
    renderToStaticMarkup(<BotsSettings />);
    expect(data.menuItems[0]).toMatchObject({ label: '设为默认', disabled: false });
    data.menuItems[0]?.onClick?.();
    await Promise.resolve();
    expect(data.setDefaultCalls).toEqual(['b1']);

    data.view = { bots: [], chats: [], candidates: [], connectors: [] };
    const emptyHtml = renderToStaticMarkup(<BotsSettings />);
    expect(emptyHtml).not.toContain('群聊');
    expect(emptyHtml).toContain('还没有 Bot');
    expect(emptyHtml).toContain('新建 Bot');
  });
});
