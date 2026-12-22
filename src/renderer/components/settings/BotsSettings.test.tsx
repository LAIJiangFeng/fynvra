import type { Bot } from '@fynvra/core';
import type { AgyStatusView } from '@shared/agy/types';
import type { PiUltraStatusView } from '@shared/piUltra/types';
import type { BotModelInfo, BotsView } from '@shared/types/bots';
import type { ModelProviderOption, SessionModelRef } from '@shared/types/chat';
import type { IpcResult } from '@shared/types/ipc';
import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';
import { useSettingsViewStore } from './settingsViewStore';

const data = vi.hoisted(() => ({
  view: null as BotsView | null,
  error: null as string | null,
  workspaces: [] as Array<{ id: string; name: string; displayPath?: string; hidden?: true }>,
  roles: [{ id: 'general', name: '通用' }] as Array<{
    id: string;
    name: string;
    model?: SessionModelRef;
  }>,
  modelOptions: null as { options: ModelProviderOption[]; providers: [] } | null,
  agy: null as AgyStatusView | null,
  piUltra: null as PiUltraStatusView | null,
  memoryScopeIds: [] as Array<string | undefined>,
  scheduleBotIds: [] as string[],
  setDefaultCalls: [] as Array<string | null>,
  updateCalls: [] as unknown[],
  updateResult: { ok: true } as { ok: true } | { ok: false; error: string },
  notifyCalls: [] as Array<{ tone: string; title: string; detail?: string }>,
  allowCandidateCalls: [] as unknown[],
  ignoreCandidateCalls: [] as unknown[],
  setChatBotCalls: [] as unknown[],
  removeChatCalls: [] as unknown[],
  chooseWorkDirCalls: [] as string[],
  resetWorkDirCalls: [] as string[],
  openInCalls: [] as Array<{ workspaceId: string; appId: string }>,
  modelInfoCalls: [] as string[],
  modelInfoByBot: new Map<string, IpcResult<BotModelInfo>>(),
  buttonClicks: new Map<string, (() => void) | undefined>(),
  buttons: [] as Array<{ label: string; onClick?: () => void }>,
  menuItems: [] as Array<{ label: string; disabled?: boolean; onClick?: () => void }>,
  refresh: vi.fn(async () => {}),
}));

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
vi.mock('@/hooks/useNow', () => ({ useNow: () => 10_000 }));
vi.mock('@/components/ui/tabs', async () => {
  const { createContext, createElement, useContext } = await import('react');
  const TabsContext = createContext<{
    value?: string;
    onValueChange?: (next: string) => void;
  }>({});
  return {
    Tabs: ({
      value,
      onValueChange,
      children,
    }: {
      value?: string;
      onValueChange?: (next: string) => void;
      children?: ReactNode;
    }) =>
      createElement(
        TabsContext.Provider,
        { value: { value, onValueChange } },
        createElement('div', { 'data-tabs-value': value ?? '' }, children)
      ),
    TabsList: ({ children }: { children?: ReactNode }) =>
      createElement('div', { role: 'tablist' }, children),
    TabsTrigger: ({ value, children }: { value: string; children?: ReactNode }) => {
      const ctx = useContext(TabsContext);
      const active = ctx.value === value;
      return createElement(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': active,
          'data-tab': value,
          onClick: () => ctx.onValueChange?.(value),
        },
        children
      );
    },
    TabsContent: ({ value, children }: { value: string; children?: ReactNode }) => {
      const ctx = useContext(TabsContext);
      if (ctx.value !== value) return null;
      return createElement('div', { role: 'tabpanel', 'data-tabpanel': value }, children);
    },
  };
});
vi.mock('@/components/ui/switch', async () => {
  const { createElement } = await import('react');
  return {
    Switch: ({
      id,
      checked,
      disabled,
      onCheckedChange,
    }: {
      id?: string;
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (checked: boolean) => void;
    }) =>
      createElement('button', {
        type: 'button',
        id,
        role: 'switch',
        'aria-checked': String(Boolean(checked)),
        disabled,
        onClick: () => onCheckedChange?.(!checked),
      }),
  };
});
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
      return createElement('button', { type: 'button', disabled, onClick }, children);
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
vi.mock('@/components/ui/tooltip', async () => {
  const { createElement } = await import('react');
  return {
    Tooltip: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
    TooltipTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) =>
      createElement('span', null, render, children),
    TooltipContent: ({ children }: { children?: ReactNode }) =>
      createElement('span', null, children),
  };
});
vi.mock('@/components/ui/select', async () => {
  const { createContext, createElement, useContext } = await import('react');
  const SelectContext = createContext<{
    value?: string | null;
    items?: Array<{ value: string; label: string }>;
    disabled?: boolean;
    onValueChange?: (next: string) => void;
  }>({});
  return {
    Select: ({
      value,
      items,
      disabled,
      onValueChange,
      children,
    }: {
      value?: string | null;
      items?: Array<{ value: string; label: string }>;
      disabled?: boolean;
      onValueChange?: (next: string) => void;
      children?: ReactNode;
    }) =>
      createElement(
        SelectContext.Provider,
        { value: { value, items, disabled, onValueChange } },
        createElement('div', { 'data-select-value': value ?? '' }, children)
      ),
    SelectTrigger: ({ id, children }: { id?: string; children?: ReactNode }) =>
      createElement('div', { 'data-select-trigger': id ?? '' }, children),
    SelectValue: ({ placeholder }: { placeholder?: string }) => {
      const ctx = useContext(SelectContext);
      const label = ctx.items?.find((item) => item.value === ctx.value)?.label ?? placeholder ?? '';
      return createElement('span', { 'data-select-display': '' }, label);
    },
    SelectContent: ({ children }: { children?: ReactNode }) =>
      createElement('div', { role: 'listbox' }, children),
    SelectGroup: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    SelectGroupLabel: ({ children }: { children?: ReactNode }) =>
      createElement('div', { 'data-group-label': '' }, children),
    SelectItem: ({ value, children }: { value: string; children?: ReactNode }) => {
      const ctx = useContext(SelectContext);
      return createElement(
        'button',
        {
          type: 'button',
          role: 'option',
          'aria-selected': String(ctx.value === value),
          'data-value': value,
          disabled: ctx.disabled,
          onClick: () => ctx.onValueChange?.(value),
        },
        children
      );
    },
  };
});
vi.mock('@base-ui/react/slider', async () => {
  const { createElement } = await import('react');
  return {
    Slider: {
      Root: ({
        max,
        value,
        disabled,
        onValueCommitted,
        children,
      }: {
        max?: number;
        value?: number;
        disabled?: boolean;
        onValueCommitted?: (next: number, details: { reason: string }) => void;
        children?: ReactNode;
      }) =>
        createElement(
          'div',
          { 'data-thinking-slider': String(value ?? 0) },
          createElement(
            'button',
            {
              type: 'button',
              'data-thinking-commit': String(max ?? 0),
              disabled,
              onClick: () => onValueCommitted?.(max ?? 0, { reason: 'pointer' }),
            },
            'set-max-thinking'
          ),
          children
        ),
      Control: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
      Track: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
      Thumb: () => createElement('span', null),
    },
  };
});
vi.mock('@/components/bots/notify', () => ({
  notifyBot: (tone: string, title: string, detail?: string) => {
    data.notifyCalls.push({ tone, title, detail });
  },
}));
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
      return data.updateResult;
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
    chooseWorkDir: vi.fn(async (id: string) => {
      data.chooseWorkDirCalls.push(id);
      return { ok: true as const, path: '/projects/custom-work' };
    }),
    resetWorkDir: vi.fn(async (id: string) => {
      data.resetWorkDirCalls.push(id);
      return { ok: true as const };
    }),
    modelInfo: vi.fn(async (id: string): Promise<IpcResult<BotModelInfo>> => {
      data.modelInfoCalls.push(id);
      return (
        data.modelInfoByBot.get(id) ?? {
          ok: true,
          model: {
            providerId: 'openai',
            modelId: 'gpt-5.5',
            modelName: 'GPT-5.5',
          },
          source: 'default',
        }
      );
    }),
  };
  return {
    useBotsStore,
    callBots: vi.fn(async (fn: (api: typeof mockApi) => Promise<unknown>) => fn(mockApi)),
    confirmRemoveBot: vi.fn(async () => true),
  };
});
vi.mock('@/stores/providers', () => {
  const loadModelOptions = vi.fn(async () => {});
  const state = () => ({
    modelOptions: data.modelOptions,
    agy: data.agy,
    piUltra: data.piUltra,
    loadModelOptions,
  });
  return {
    useProvidersStore: (select: (value: ReturnType<typeof state>) => unknown) => select(state()),
  };
});
vi.mock('@/stores/sessions', () => ({}));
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
  BotAvatar: ({ bot, className }: { bot?: Pick<Bot, 'id'>; className?: string }) => (
    <span data-bot-avatar={bot?.id ?? ''} className={className} />
  ),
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

function mountSettings() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  (globalThis as { window?: unknown }).window = window;
  (globalThis as { document?: unknown }).document = window.document;
  const container = window.document.getElementById('root');
  if (!container) throw new Error('missing test root container');
  const root = createRoot(container);
  act(() => {
    root.render(<BotsSettings />);
  });
  return {
    container,
    rerender() {
      act(() => {
        root.render(<BotsSettings />);
      });
    },
    clickTab(tab: 'basic' | 'groups' | 'schedules' | 'memory') {
      const btn = container.querySelector<HTMLButtonElement>(`button[data-tab="${tab}"]`);
      if (!btn) throw new Error(`missing tab ${tab}`);
      act(() => {
        btn.click();
      });
    },
    unmount() {
      act(() => {
        root.unmount();
      });
      (globalThis as { window?: unknown }).window = previousWindow;
      (globalThis as { document?: unknown }).document = previousDocument;
    },
  };
}

beforeEach(() => {
  data.view = null;
  data.error = null;
  data.workspaces = [
    { id: 'ws-1', name: 'Fynvra', displayPath: '/projects/fynvra' },
    { id: 'ws-priv', name: 'private', displayPath: '/userData/bots/b1', hidden: true },
  ];
  data.roles = [{ id: 'general', name: '通用' }];
  data.modelOptions = {
    options: [
      {
        providerId: 'anthropic',
        name: 'Anthropic',
        api: 'anthropic-messages',
        models: [
          {
            id: 'claude-sonnet-5-5',
            name: 'Claude Sonnet 5.5',
            thinkingLevels: ['low', 'medium', 'high'],
            defaultThinking: 'medium',
            source: 'catalog',
          },
        ],
      },
      {
        providerId: 'openai',
        name: 'OpenAI',
        api: 'openai-completions',
        models: [
          {
            id: 'gpt-5.5',
            name: 'GPT-5.5',
            thinkingLevels: ['low', 'high'],
            defaultThinking: 'low',
            source: 'catalog',
          },
        ],
      },
    ],
    providers: [],
  };
  data.agy = {
    installed: true,
    enabled: true,
    binaryPath: 'agy',
    cachedModels: [],
    auth: {
      status: 'signed-in',
      account: 'a@b.c',
      models: [
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          thinkingLevels: ['low', 'high'],
          defaultThinking: 'low',
        },
      ],
    },
  };
  data.piUltra = null;
  data.memoryScopeIds = [];
  data.scheduleBotIds = [];
  data.setDefaultCalls = [];
  data.updateCalls = [];
  data.updateResult = { ok: true };
  data.notifyCalls = [];
  data.allowCandidateCalls = [];
  data.ignoreCandidateCalls = [];
  data.setChatBotCalls = [];
  data.removeChatCalls = [];
  data.chooseWorkDirCalls = [];
  data.resetWorkDirCalls = [];
  data.openInCalls = [];
  data.modelInfoCalls = [];
  data.modelInfoByBot.clear();
  data.buttonClicks.clear();
  data.buttons = [];
  data.menuItems = [];
  data.refresh.mockClear();
  useSettingsViewStore.setState({
    open: true,
    section: 'bots',
    pendingPluginTarget: null,
  });
});

describe('BotsSettings 设置页', () => {
  it('头部展示头像/名称/角色/默认标记与编辑删除按钮，渲染「基本/群聊/定时任务/记忆」四个页签；基本页签直接显示路径且不出现「Bot 专属文件夹」', async () => {
    data.view = {
      bots: [custom, assistant],
      defaultBotId: 'b1',
      chats: [],
      candidates: [],
      connectors: [{ pluginId: 'p1', name: 'Connector A', connected: true }],
      workDirs: {
        b1: { path: '/userData/bots/b1', custom: false, exists: true },
        assistant: { path: '/projects/fynvra', custom: true, exists: true },
      },
    };

    const html = renderToStaticMarkup(<BotsSettings />);
    // 四个页签按顺序渲染
    expect(html.indexOf('data-tab="basic"')).toBeLessThan(html.indexOf('data-tab="groups"'));
    expect(html.indexOf('data-tab="groups"')).toBeLessThan(html.indexOf('data-tab="schedules"'));
    expect(html.indexOf('data-tab="schedules"')).toBeLessThan(html.indexOf('data-tab="memory"'));
    expect(html).toContain('>基本<');
    expect(html).toContain('>群聊<');
    expect(html).toContain('>定时任务<');
    expect(html).toContain('>记忆<');

    // 头部有 48px 头像、默认标记、编辑/删除按钮
    expect(html).toContain('size-12 rounded-xl');
    expect(html).toContain('>默认<');
    expect(html).toContain('>编辑<');
    expect(html).toContain('>删除<');

    // 左侧列表：专属文件夹 Bot 只显示角色名，绑定项目的显示「角色 · 项目名」，不出现「专属文件夹」
    expect(html).not.toContain('Bot 专属文件夹');
    expect(html).not.toContain('专属文件夹');
    expect(html).toContain('通用 · Fynvra');

    // 去掉了长段说明文字（最多放进 title 悬停提示）
    expect(html).not.toContain('Bot 在桌面对话里自己记下的偏好和约定');

    // 基本页签：工作文件夹直接显示路径，无「恢复默认」（因为 custom: false），基本卡片只含工作文件夹这一条目录行
    expect(html).toContain('工作文件夹');
    expect(html).toContain('title="/userData/bots/b1"');
    expect(html).toContain('允许在群聊里使用');
    expect(html).toContain('role="switch"');

    // 验证「允许在群聊里使用」开关与工作文件夹按钮回调
    const mounted = mountSettings();
    try {
      const switchBtn = mounted.container.querySelector<HTMLButtonElement>('button[role="switch"]');
      expect(switchBtn?.getAttribute('aria-checked')).toBe('true');
      await act(async () => {
        switchBtn?.click();
        await Promise.resolve();
      });
      expect(data.updateCalls).toEqual([{ id: 'b1', groups: false }]);

      const openButtons = [...mounted.container.querySelectorAll('button')].filter(
        (btn) => btn.textContent === '打开'
      );
      const changeButtons = [...mounted.container.querySelectorAll('button')].filter(
        (btn) => btn.textContent === '更改…'
      );
      const resetButtons = [...mounted.container.querySelectorAll('button')].filter(
        (btn) => btn.textContent === '恢复默认'
      );
      expect(openButtons).toHaveLength(1);
      expect(changeButtons).toHaveLength(1);
      expect(resetButtons).toHaveLength(0);

      await act(async () => {
        openButtons[0]?.click();
        changeButtons[0]?.click();
        await Promise.resolve();
      });
      expect(data.openInCalls).toEqual([{ workspaceId: 'ws-priv', appId: 'explorer' }]);
      expect(data.chooseWorkDirCalls).toEqual(['b1']);
    } finally {
      mounted.unmount();
    }
  });

  it('可切换「群聊」「定时任务」「记忆」页签，且切换 Bot 时停留在当前页签', async () => {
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
      workDirs: {
        b1: { path: '/userData/bots/b1', custom: false, exists: true },
        assistant: { path: '/projects/fynvra', custom: true, exists: true },
      },
    };

    const mounted = mountSettings();
    try {
      // 1. 切到「群聊」页签：显示连接器状态按钮与群聊面板
      mounted.clickTab('groups');
      const groupHtml = mounted.container.innerHTML;
      expect(groupHtml).toContain('已连接');
      expect(groupHtml).toContain('已加入的群');
      expect(groupHtml).toContain('研发群');
      expect(groupHtml).toContain('可加入的群');
      expect(groupHtml).toContain('新群');
      expect(groupHtml).toContain('产品群');
      expect(groupHtml).toContain('空私聊');

      // 2. 切到「定时任务」页签：渲染 BotSchedulesPanel
      mounted.clickTab('schedules');
      expect(data.scheduleBotIds).toEqual(['b1']);
      expect(mounted.container.innerHTML).toContain('data-embedded="true"');

      // 4. 在「群聊」页签时切到未开群聊的「小助理」，自动隐藏「群聊」页签并退回「基本」页签
      mounted.clickTab('groups');
      expect(
        mounted.container.querySelector('button[data-tab="groups"]')?.getAttribute('aria-selected')
      ).toBe('true');
      const assistantBtn = [...mounted.container.querySelectorAll('button')].find((btn) =>
        btn.textContent?.includes('小助理')
      );
      expect(assistantBtn).toBeDefined();
      act(() => {
        assistantBtn?.click();
      });
      expect(mounted.container.querySelector('button[data-tab="groups"]')).toBeNull();
      expect(
        mounted.container.querySelector('button[data-tab="basic"]')?.getAttribute('aria-selected')
      ).toBe('true');

      // 在「记忆」页签时切到「Reviewer」，停留在「记忆」页签并切到 scopeId="bot:b1"
      mounted.clickTab('memory');
      expect(data.memoryScopeIds).toEqual(['bot:assistant']);
      const reviewerBtn = [...mounted.container.querySelectorAll('button')].find((btn) =>
        btn.textContent?.includes('Reviewer')
      );
      act(() => {
        reviewerBtn?.click();
      });
      expect(data.memoryScopeIds).toEqual(['bot:assistant', 'bot:b1']);
      expect(
        mounted.container.querySelector('button[data-tab="memory"]')?.getAttribute('aria-selected')
      ).toBe('true');

      // 停留在 Reviewer 的「群聊」页签时如果关闭它的群聊开关，自动退回「基本」页签并隐藏「群聊」页签
      mounted.clickTab('groups');
      data.view = {
        ...data.view,
        bots: [{ ...custom, groups: undefined }, assistant],
      };
      mounted.rerender();
      expect(mounted.container.querySelector('button[data-tab="groups"]')).toBeNull();
      expect(
        mounted.container.querySelector('button[data-tab="basic"]')?.getAttribute('aria-selected')
      ).toBe('true');

      // 再切到绑定项目的「小助理」看「基本」页签：工作文件夹直接显示项目路径且不写项目名，显示「恢复默认」
      act(() => {
        const nextAssistantBtn = [...mounted.container.querySelectorAll('button')].find((btn) =>
          btn.textContent?.includes('小助理')
        );
        nextAssistantBtn?.click();
      });
      const basicHtml = mounted.container.innerHTML;
      expect(basicHtml).toContain('title="/projects/fynvra"');
      expect(basicHtml).toContain('恢复默认');
      const resetBtns = [...mounted.container.querySelectorAll('button')].filter(
        (btn) => btn.textContent === '恢复默认'
      );
      expect(resetBtns).toHaveLength(1);
      await act(async () => {
        resetBtns[0]?.click();
        await Promise.resolve();
      });
      expect(data.resetWorkDirCalls).toEqual(['assistant']);
    } finally {
      mounted.unmount();
    }
  });

  it('未开群聊时不渲染「群聊」页签与开启引导卡片；开启群聊后「群聊」页签显示连接器状态并支持跳转插件页', async () => {
    data.view = {
      bots: [assistant],
      chats: [],
      candidates: [],
      connectors: [],
    };
    const noGroupsHtml = renderToStaticMarkup(<BotsSettings />);
    expect(noGroupsHtml).not.toContain('data-tab="groups"');
    expect(noGroupsHtml).not.toContain('开启后才会在群里回复');

    data.view = {
      bots: [{ ...assistant, groups: true }],
      chats: [],
      candidates: [],
      connectors: [],
    };
    const mounted = mountSettings();
    try {
      mounted.clickTab('groups');
      const html = mounted.container.innerHTML;
      expect(html).not.toContain('开启后才会在群里回复');
      expect(html).toContain('在群里 @机器人 发一条消息，群就会出现在这里');
      expect(html).toContain('未安装连接器');
      expect(html).toContain('去插件市场');

      data.buttonClicks.get('去插件市场')?.();
      expect(useSettingsViewStore.getState()).toMatchObject({
        section: 'plugins',
        pendingPluginTarget: { kind: 'market' },
      });
    } finally {
      mounted.unmount();
    }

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
    const mountedBad = mountSettings();
    try {
      mountedBad.clickTab('groups');
      const html = mountedBad.container.innerHTML;
      expect(html).toContain('1 个连接器未连接');
      expect(html).toContain('未配置 App ID 和 App Secret');
      expect(html).toContain('去配置');
      data.buttonClicks.get('去配置')?.();
      expect(useSettingsViewStore.getState()).toMatchObject({
        section: 'plugins',
        pendingPluginTarget: { kind: 'app', pluginId: 'p-bad', settings: true },
      });
    } finally {
      mountedBad.unmount();
    }
  });

  it('工作文件夹目录不存在时显示警告；找不到工作区时不显示工作文件夹打开按钮；空状态只显示新建按钮', async () => {
    data.view = {
      bots: [custom],
      chats: [],
      candidates: [],
      connectors: [],
      workDirs: {
        b1: { path: '/custom/deleted-dir', custom: true, exists: false },
      },
    };
    const missingDirHtml = renderToStaticMarkup(<BotsSettings />);
    expect(missingDirHtml).toContain('title="/custom/deleted-dir"');
    expect(missingDirHtml).toContain('工作文件夹不存在');
    expect(missingDirHtml).toContain('恢复默认');

    // 找不到工作区时显示「已删除」且无「打开」按钮（仍有「更改…」）
    data.buttons = [];
    data.view = {
      bots: [{ id: 'b-missing', name: 'Missing', roleId: 'general', workspaceId: 'ws-gone' }],
      chats: [],
      candidates: [],
      connectors: [],
    };
    const missingWsHtml = renderToStaticMarkup(<BotsSettings />);
    expect(missingWsHtml).toContain('ws-gone（已删除）');
    expect(data.buttons.filter((item) => item.label === '打开')).toHaveLength(0);
    expect(data.buttons.filter((item) => item.label === '更改…')).toHaveLength(1);

    // 设为默认菜单调用
    data.view = { bots: [custom], chats: [], candidates: [], connectors: [] };
    renderToStaticMarkup(<BotsSettings />);
    expect(data.menuItems[0]).toMatchObject({ label: '设为默认', disabled: false });
    data.menuItems[0]?.onClick?.();
    await Promise.resolve();
    expect(data.setDefaultCalls).toEqual(['b1']);

    // 空状态
    data.view = { bots: [], chats: [], candidates: [], connectors: [] };
    const emptyHtml = renderToStaticMarkup(<BotsSettings />);
    expect(emptyHtml).not.toContain('群聊');
    expect(emptyHtml).toContain('还没有 Bot');
    expect(emptyHtml).toContain('新建 Bot');
  });

  it('「基本」页签渲染模型下拉（含跟随角色与可用模型）、支持即时保存与失败回退、思考档位及警告/群回退提示', async () => {
    const customWithModel: Bot = {
      ...custom,
      model: { providerId: 'openai', modelId: 'gpt-5.5', thinking: 'low' },
    };
    data.view = {
      bots: [custom, assistant],
      chats: [],
      candidates: [],
      connectors: [],
    };
    data.modelInfoByBot.set('b1', {
      ok: true,
      model: {
        providerId: 'agy-cli',
        modelId: 'gemini-4-neon',
        modelName: 'Gemini 4 Neon',
        thinking: 'high',
      },
      source: 'role',
      groupModel: {
        providerId: 'anthropic',
        modelId: 'claude-sonnet-5-5',
        modelName: 'Claude Sonnet 5.5',
      },
      groupFallback: true,
    });
    data.modelInfoByBot.set('assistant', {
      ok: true,
      model: {
        providerId: 'anthropic',
        modelId: 'claude-sonnet-5-5',
        modelName: 'Claude Sonnet 5.5',
      },
      source: 'default',
    });

    const mounted = mountSettings();
    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(data.modelInfoCalls).toEqual(['b1']);
      let basicHtml = mounted.container.innerHTML;
      expect(basicHtml).toContain('模型');
      expect(basicHtml).toContain('跟随角色（当前：Gemini 4 Neon）');
      expect(basicHtml).toContain('群聊不能用本机 CLI 模型，群里会改用 Claude Sonnet 5.5');
      expect(basicHtml).not.toContain('>修改<');

      // 1. 选一个单独模型：立即调用 bots:update；若失败则报错并回到原值
      const gptOption = mounted.container.querySelector<HTMLButtonElement>(
        'button[role="option"][data-value="openai:gpt-5.5"]'
      );
      expect(gptOption).not.toBeNull();
      data.updateResult = { ok: false, error: '模型不存在' };
      await act(async () => {
        gptOption?.click();
        await Promise.resolve();
      });
      expect(data.updateCalls).toEqual([
        { id: 'b1', model: { providerId: 'openai', modelId: 'gpt-5.5', thinking: 'low' } },
      ]);
      expect(data.notifyCalls).toEqual([
        expect.objectContaining({ tone: 'error', detail: '模型不存在' }),
      ]);
      expect(
        mounted.container.querySelector('[data-select-value]')?.getAttribute('data-select-value')
      ).toBe('__follow_role__');

      // 2. Bot 已单独配置模型且支持思考档位：旁置档位控制并即时保存；有 warning 时展示警告小字
      data.view = {
        bots: [customWithModel, assistant],
        chats: [],
        candidates: [],
        connectors: [],
      };
      data.modelInfoByBot.set('b1', {
        ok: true,
        model: {
          providerId: 'openai',
          modelId: 'gpt-5.5',
          modelName: 'GPT-5.5',
          thinking: 'low',
        },
        source: 'bot',
        warning: 'Bot 选择的模型（old/deleted）不可用，已改用 GPT-5.5',
      });
      data.updateResult = { ok: true };
      mounted.rerender();
      await act(async () => {
        await Promise.resolve();
      });
      expect(mounted.container.innerHTML).toContain('Bot 选择的模型（old/deleted）不可用');

      const maxThinkingBtn = mounted.container.querySelector<HTMLButtonElement>(
        'button[data-thinking-commit]'
      );
      expect(maxThinkingBtn).not.toBeNull();
      await act(async () => {
        maxThinkingBtn?.click();
        await Promise.resolve();
      });
      expect(data.updateCalls.at(-1)).toEqual({
        id: 'b1',
        model: { providerId: 'openai', modelId: 'gpt-5.5', thinking: 'high' },
      });

      // 3. 选回「跟随角色」传 null 清空
      const followOption = mounted.container.querySelector<HTMLButtonElement>(
        'button[role="option"][data-value="__follow_role__"]'
      );
      await act(async () => {
        followOption?.click();
        await Promise.resolve();
      });
      expect(data.updateCalls.at(-1)).toEqual({ id: 'b1', model: null });

      // 4. 切换 Bot（无群聊、无角色模型）显示「跟随角色（默认：X）」，且不显示群回退提示
      const assistantBtn = [...mounted.container.querySelectorAll('button')].find((btn) =>
        btn.textContent?.includes('小助理')
      );
      await act(async () => {
        assistantBtn?.click();
        await Promise.resolve();
      });
      expect(data.modelInfoCalls).toEqual(['b1', 'b1', 'assistant']);
      basicHtml = mounted.container.innerHTML;
      expect(basicHtml).toContain('跟随角色（默认：Claude Sonnet 5.5）');
      expect(basicHtml).not.toContain('群聊不能用本机 CLI 模型');

      // 5. 切回「基本」页签重新查询：modelInfo 出错时在行下显示警告文字
      mounted.clickTab('schedules');
      data.modelInfoByBot.set('assistant', {
        ok: false,
        error: '模型服务「OpenAI」已停用',
      });
      await act(async () => {
        mounted.clickTab('basic');
        await Promise.resolve();
      });
      expect(mounted.container.innerHTML).toContain('模型服务「OpenAI」已停用');
    } finally {
      mounted.unmount();
    }
  });
});
