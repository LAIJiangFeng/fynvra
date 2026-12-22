import { type Bot, defaultBotConfig, type Role } from '@fynvra/core';
import type { AgyStatusView } from '@shared/agy/types';
import type { PiUltraStatusView } from '@shared/piUltra/types';
import type { BotModelInfo, BotsView } from '@shared/types/bots';
import type { ModelProviderOption } from '@shared/types/chat';
import type { IpcResult } from '@shared/types/ipc';
import type { ModelProviderView } from '@shared/types/llm';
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
  roles: [
    {
      id: 'general',
      name: '通用',
      systemPrompt: '',
      skillIds: [],
      mcpServerIds: [],
      pluginIds: [],
      tools: 'all',
      approvalMode: 'auto-edits',
    },
  ] as Role[],
  modelOptions: null as {
    options: ModelProviderOption[];
    providers: ModelProviderView[];
  } | null,
  providers: [] as ModelProviderView[],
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
  menuItems: [] as Array<{
    label: string;
    variant?: string;
    disabled?: boolean;
    onClick?: () => void;
  }>,
  dialogCalls: [] as Array<{ bot: Bot | null }>,
  removeCalls: [] as Array<Pick<Bot, 'id' | 'name' | 'workspaceId'>>,
  removeResult: true,
  refresh: vi.fn(async () => {}),
  confirmResult: true,
  confirmCalls: [] as unknown[],
  onPromptChange: null as ((value: string) => void) | null,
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
      type = 'button',
    }: {
      children?: ReactNode;
      onClick?: () => void;
      disabled?: boolean;
      type?: 'button' | 'submit' | 'reset';
    }) => {
      const label = extractText(children);
      if (label) {
        data.buttonClicks.set(label, onClick);
        data.buttons.push({ label, onClick });
      }
      return createElement('button', { type, disabled, onClick }, children);
    },
  };
});
vi.mock('@/components/ui/badge', async () => {
  const { createElement } = await import('react');
  return {
    Badge: ({ children }: { children?: ReactNode }) =>
      createElement('span', { 'data-slot': 'badge' }, children),
  };
});
vi.mock('@/components/ui/textarea', async () => {
  const { createElement } = await import('react');
  return {
    Textarea: ({
      id,
      value,
      disabled,
      onChange,
    }: {
      id?: string;
      value?: string;
      disabled?: boolean;
      onChange?: (event: { target: { value: string } }) => void;
    }) => {
      data.onPromptChange = onChange ? (next) => onChange({ target: { value: next } }) : null;
      return createElement('textarea', { id, value, disabled, onChange });
    },
  };
});
vi.mock('@/components/chat/ModelPicker', () => ({
  ThinkingSourceBadge: () => null,
}));
vi.mock('@/lib/appDialog', () => ({
  confirmDialog: vi.fn(async (options: unknown) => {
    data.confirmCalls.push(options);
    return data.confirmResult;
  }),
}));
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
      variant = 'default',
      disabled,
      onClick,
    }: {
      children?: ReactNode;
      variant?: 'default' | 'destructive';
      disabled?: boolean;
      onClick?: () => void;
    }) => {
      const label = extractText(children);
      data.menuItems.push({ label, variant, disabled, onClick });
      return createElement(
        'li',
        { role: 'menuitem', 'data-variant': variant ?? 'default', 'aria-disabled': disabled },
        createElement('button', { type: 'button', disabled, onClick }, children)
      );
    },
    DropdownMenuSeparator: () => createElement('li', { role: 'separator' }),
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
    update: vi.fn(async (input: { id: string; config?: Bot['config'] }) => {
      data.updateCalls.push(input);
      if (!data.updateResult.ok) return data.updateResult;
      const existing = data.view?.bots.find((item) => item.id === input.id) ?? custom;
      return {
        ok: true as const,
        bot: {
          ...existing,
          ...(input.config ? { config: input.config } : {}),
        },
      };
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
    confirmRemoveBot: vi.fn(async (bot: Pick<Bot, 'id' | 'name' | 'workspaceId'>) => {
      data.removeCalls.push(bot);
      return data.removeResult;
    }),
  };
});
vi.mock('@/stores/providers', () => {
  const loadModelOptions = vi.fn(async () => {});
  const state = () => ({
    modelOptions: data.modelOptions,
    providers: data.providers,
    agy: data.agy,
    piUltra: data.piUltra,
    modelOptionsError: null,
    loadModelOptions,
  });
  return {
    useProvidersStore: (select: (value: ReturnType<typeof state>) => unknown) => select(state()),
  };
});
vi.mock('@/stores/instructions', () => {
  const refresh = vi.fn(async () => {});
  const state = () => ({ entries: [], refresh, error: null });
  return {
    useInstructionsStore: (select: (value: ReturnType<typeof state>) => unknown) => select(state()),
  };
});
vi.mock('@/stores/skills', () => {
  const state = () => ({ skills: [] });
  return {
    useSkillsStore: (select: (value: ReturnType<typeof state>) => unknown) => select(state()),
  };
});
vi.mock('@/stores/mcp', () => {
  const state = () => ({ servers: [] });
  return {
    useMcpStore: (select: (value: ReturnType<typeof state>) => unknown) => select(state()),
  };
});
vi.mock('@/stores/plugins', () => {
  const state = () => ({ plugins: [] });
  return {
    usePluginsStore: (select: (value: ReturnType<typeof state>) => unknown) => select(state()),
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
vi.mock('@/components/bots/BotDialog', () => ({
  BotDialog: ({ bot, onClose }: { bot: Bot | null; onClose: () => void }) => {
    data.dialogCalls.push({ bot });
    return (
      <div data-bot-dialog={bot?.id ?? 'new'}>
        <button type="button" onClick={onClose}>
          close-bot-dialog
        </button>
      </div>
    );
  },
}));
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
  config: defaultBotConfig(),
  workspaceId: 'ws-1',
};
const custom: Bot = {
  id: 'b1',
  name: 'Reviewer',
  config: defaultBotConfig(),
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
    clickTab(tab: 'basic' | 'config' | 'groups' | 'schedules' | 'memory') {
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
  data.roles = [
    {
      id: 'general',
      name: '通用',
      systemPrompt: '',
      skillIds: [],
      mcpServerIds: [],
      pluginIds: [],
      tools: 'all',
      approvalMode: 'auto-edits',
    },
    {
      id: 'reviewer',
      name: '代码审查员',
      systemPrompt: '专注发现 Bug 和安全隐患',
      model: { providerId: 'openai', modelId: 'gpt-5.5', thinking: 'low' },
      skillIds: ['skill-1'],
      mcpServerIds: [],
      pluginIds: [],
      tools: 'readonly',
      approvalMode: 'supervised',
    },
  ];
  data.providers = [
    {
      id: 'anthropic',
      name: 'Anthropic',
      api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      hasApiKey: true,
      apiKeyMask: 'sk-***',
      enabled: true,
      models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
    },
    {
      id: 'openai',
      name: 'OpenAI',
      api: 'openai-completions',
      baseUrl: 'https://api.openai.com',
      hasApiKey: true,
      apiKeyMask: 'sk-***',
      enabled: true,
      models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }],
    },
  ];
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
  data.dialogCalls = [];
  data.removeCalls = [];
  data.removeResult = true;
  data.refresh.mockClear();
  data.confirmResult = true;
  data.confirmCalls = [];
  data.onPromptChange = null;
  useSettingsViewStore.setState({
    open: true,
    section: 'bots',
    pendingPluginTarget: null,
    pendingBotTarget: null,
  });
});

describe('BotsSettings 设置页', () => {
  it('右侧不渲染头部卡片、基本页签无模型行，左侧「…」菜单依次为编辑/设为默认/分隔线/删除并支持编辑与删除', async () => {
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
    // 五个页签按顺序渲染
    expect(html.indexOf('data-tab="basic"')).toBeLessThan(html.indexOf('data-tab="config"'));
    expect(html.indexOf('data-tab="config"')).toBeLessThan(html.indexOf('data-tab="groups"'));
    expect(html.indexOf('data-tab="groups"')).toBeLessThan(html.indexOf('data-tab="schedules"'));
    expect(html.indexOf('data-tab="schedules"')).toBeLessThan(html.indexOf('data-tab="memory"'));
    expect(html).toContain('>基本<');
    expect(html).toContain('>配置<');
    expect(html).toContain('>群聊<');
    expect(html).toContain('>定时任务<');
    expect(html).toContain('>记忆<');

    // 右侧不再渲染顶部大头像头部卡片，也不在「基本」页签查询 modelInfo 或渲染模型行
    expect(html).not.toContain('size-12 rounded-xl');
    expect(html).toContain('>默认<');
    expect(data.modelInfoCalls).toEqual([]);

    // 左侧菜单顺序：编辑 → 取消默认/设为默认 → 分隔线 → 删除（destructive）
    expect(data.menuItems.slice(0, 3)).toMatchObject([
      { label: '编辑', variant: 'default' },
      { label: '取消默认', variant: 'default', disabled: false },
      { label: '删除', variant: 'destructive' },
    ]);
    expect(html).toContain('role="separator"');

    // 左侧列表不再显示角色名；不出现「Bot 专属文件夹」
    expect(html).not.toContain('Bot 专属文件夹');
    expect(html).not.toContain('专属文件夹');
    expect(html).not.toContain('通用');
    expect(html).toContain('>Fynvra<');

    // 去掉了长段说明文字
    expect(html).not.toContain('Bot 在桌面对话里自己记下的偏好和约定');

    // 基本页签：只剩工作文件夹和群聊开关，无模型行
    expect(html).toContain('工作文件夹');
    expect(html).toContain('title="/userData/bots/b1"');
    expect(html).toContain('允许在群聊里使用');
    expect(html).toContain('role="switch"');

    // 验证「允许在群聊里使用」开关、工作文件夹按钮以及「…」菜单的编辑/删除
    const mounted = mountSettings();
    try {
      expect(data.modelInfoCalls).toEqual([]);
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

      // 点击「…」里的「编辑」打开 BotDialog
      const editBtn = [...mounted.container.querySelectorAll('li[role="menuitem"] button')].find(
        (btn) => btn.textContent === '编辑'
      );
      expect(editBtn).toBeDefined();
      act(() => {
        editBtn?.click();
      });
      expect(data.dialogCalls.at(-1)?.bot?.id).toBe('b1');
      expect(mounted.container.querySelector('[data-bot-dialog="b1"]')).not.toBeNull();

      // 点击第二个 Bot「…」里的「删除」走 confirmRemoveBot
      const removeBtns = [
        ...mounted.container.querySelectorAll('li[role="menuitem"] button'),
      ].filter((btn) => btn.textContent === '删除');
      expect(removeBtns).toHaveLength(2);
      await act(async () => {
        removeBtns[1]?.click();
        await Promise.resolve();
      });
      expect(data.removeCalls).toEqual([assistant]);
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
      bots: [
        {
          id: 'b-missing',
          name: 'Missing',
          config: defaultBotConfig(),
          workspaceId: 'ws-gone',
        },
      ],
      chats: [],
      candidates: [],
      connectors: [],
    };
    const missingWsHtml = renderToStaticMarkup(<BotsSettings />);
    expect(missingWsHtml).toContain('ws-gone（已删除）');
    expect(data.buttons.filter((item) => item.label === '打开')).toHaveLength(0);
    expect(data.buttons.filter((item) => item.label === '更改…')).toHaveLength(1);

    // 设为默认菜单调用（第 0 项为「编辑」，第 1 项为「设为默认」）
    data.menuItems = [];
    data.view = { bots: [custom], chats: [], candidates: [], connectors: [] };
    renderToStaticMarkup(<BotsSettings />);
    expect(data.menuItems[1]).toMatchObject({ label: '设为默认', disabled: false });
    data.menuItems[1]?.onClick?.();
    await Promise.resolve();
    expect(data.setDefaultCalls).toEqual(['b1']);

    // 空状态
    data.view = { bots: [], chats: [], candidates: [], connectors: [] };
    const emptyHtml = renderToStaticMarkup(<BotsSettings />);
    expect(emptyHtml).not.toContain('群聊');
    expect(emptyHtml).toContain('还没有 Bot');
    expect(emptyHtml).toContain('新建 Bot');
  });

  it('modelInfo 只在「配置」页签查询并用于显示「默认（X）」，「基本」页签不查询且不渲染模型行', async () => {
    data.view = {
      bots: [custom, assistant],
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
      },
      source: 'default',
    });
    data.modelInfoByBot.set('assistant', {
      ok: true,
      model: {
        providerId: 'openai',
        modelId: 'gpt-5.5',
        modelName: 'GPT-5.5',
        thinking: 'low',
      },
      source: 'bot',
    });

    const mounted = mountSettings();
    try {
      await act(async () => {
        await Promise.resolve();
      });
      // 「基本」页签不查询 modelInfo，也不渲染模型选择器或只读模型行
      expect(data.modelInfoCalls).toEqual([]);
      const basicHtml = mounted.container.innerHTML;
      expect(basicHtml).not.toContain('data-select-trigger');
      expect(basicHtml).not.toContain('GPT-5.5');

      // 切到「配置」页签才查询 modelInfo，来源为 default 时显示「默认（GPT-5.5）」
      await act(async () => {
        mounted.clickTab('config');
        await Promise.resolve();
      });
      expect(data.modelInfoCalls).toEqual(['b1']);
      expect(mounted.container.innerHTML).toContain('默认（GPT-5.5）');

      // 切到「小助理」（source: 'bot'）时显示「默认」
      const assistantBtn = [...mounted.container.querySelectorAll('button')].find((btn) =>
        btn.textContent?.includes('小助理')
      );
      await act(async () => {
        assistantBtn?.click();
        await Promise.resolve();
      });
      expect(data.modelInfoCalls).toEqual(['b1', 'assistant']);
      expect(mounted.container.innerHTML).not.toContain('默认（GPT-5.5）');
    } finally {
      mounted.unmount();
    }
  });

  it('「配置」有未保存改动时删除另一个 Bot 不影响当前编辑与切换确认；删除当前选中的 Bot 时才清掉脏状态', async () => {
    data.view = {
      bots: [custom, assistant],
      chats: [],
      candidates: [],
      connectors: [],
    };
    const mounted = mountSettings();
    try {
      mounted.clickTab('config');
      await act(async () => {
        await Promise.resolve();
      });
      act(() => {
        data.onPromptChange?.('未保存的新提示词');
      });

      // 删除未选中的第二个 Bot（assistant）：不清空选中与 configDirty，切换页签仍提示放弃
      const removeBtns = () =>
        [...mounted.container.querySelectorAll('li[role="menuitem"] button')].filter(
          (btn) => btn.textContent === '删除'
        );
      await act(async () => {
        removeBtns()[1]?.click();
        await Promise.resolve();
      });
      expect(data.removeCalls).toEqual([assistant]);

      data.view = {
        bots: [custom],
        chats: [],
        candidates: [],
        connectors: [],
      };
      mounted.rerender();

      data.confirmResult = false;
      await act(async () => {
        mounted.container.querySelector<HTMLButtonElement>('button[data-tab="basic"]')?.click();
        await Promise.resolve();
      });
      expect(data.confirmCalls).toHaveLength(1);
      expect(
        mounted.container.querySelector('button[data-tab="config"]')?.getAttribute('aria-selected')
      ).toBe('true');

      // 删除当前选中的 Bot（custom）：清掉选中状态与 configDirty
      data.view = {
        bots: [custom, assistant],
        chats: [],
        candidates: [],
        connectors: [],
      };
      mounted.rerender();
      await act(async () => {
        removeBtns()[0]?.click();
        await Promise.resolve();
      });
      data.view = {
        bots: [assistant],
        chats: [],
        candidates: [],
        connectors: [],
      };
      mounted.rerender();

      await act(async () => {
        mounted.container.querySelector<HTMLButtonElement>('button[data-tab="basic"]')?.click();
        await Promise.resolve();
      });
      // 没有再弹出放弃确认框，直接切到 basic
      expect(data.confirmCalls).toHaveLength(1);
      expect(
        mounted.container.querySelector('button[data-tab="basic"]')?.getAttribute('aria-selected')
      ).toBe('true');
    } finally {
      mounted.unmount();
    }
  });

  it('「配置」页签支持「从角色复制…」填表不自动保存、保存提交 config、失败报错，以及未保存时切换二次确认', async () => {
    data.view = {
      bots: [custom, assistant],
      chats: [],
      candidates: [],
      connectors: [],
    };
    const mounted = mountSettings();
    try {
      mounted.clickTab('config');
      await act(async () => {
        await Promise.resolve();
      });

      const submitBtn = () =>
        mounted.container.querySelector<HTMLButtonElement>('button[type="submit"]');
      // 未改动时保存按钮禁用
      expect(submitBtn()?.disabled).toBe(true);

      // 「从角色复制…」选中角色：仅填表、不自动调 bots:update
      const copyReviewer = mounted.container.querySelector<HTMLButtonElement>(
        'button[role="option"][data-value="reviewer"]'
      );
      expect(copyReviewer).not.toBeNull();
      act(() => {
        copyReviewer?.click();
      });
      expect(data.updateCalls).toEqual([]);
      expect(submitBtn()?.disabled).toBe(false);
      expect(mounted.container.innerHTML).toContain('专注发现 Bug 和安全隐患');

      // 未保存改动时切换页签：先确认，取消则保留当前页签与未保存改动
      data.confirmResult = false;
      await act(async () => {
        mounted.container.querySelector<HTMLButtonElement>('button[data-tab="basic"]')?.click();
        await Promise.resolve();
      });
      expect(data.confirmCalls).toHaveLength(1);
      expect(
        mounted.container.querySelector('button[data-tab="config"]')?.getAttribute('aria-selected')
      ).toBe('true');

      // 未保存改动时切换 Bot 并确认放弃：切过去并清掉脏状态
      data.confirmResult = true;
      const assistantBtn = [...mounted.container.querySelectorAll('button')].find((btn) =>
        btn.textContent?.includes('小助理')
      );
      await act(async () => {
        assistantBtn?.click();
        await Promise.resolve();
      });
      expect(data.confirmCalls).toHaveLength(2);
      expect(mounted.container.innerHTML).not.toContain('专注发现 Bug 和安全隐患');

      // 再次复制角色并点保存：失败先报错，成功调 bots:update({ id, config })
      act(() => {
        mounted.container
          .querySelector<HTMLButtonElement>('button[role="option"][data-value="reviewer"]')
          ?.click();
      });
      const form = mounted.container.querySelector('form');
      data.updateResult = { ok: false, error: '保存失败示例' };
      await act(async () => {
        form?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
      expect(mounted.container.innerHTML).toContain('保存失败示例');

      data.updateResult = { ok: true };
      await act(async () => {
        form?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(data.updateCalls.at(-1)).toEqual({
        id: 'assistant',
        config: {
          systemPrompt: '专注发现 Bug 和安全隐患',
          model: { providerId: 'openai', modelId: 'gpt-5.5', thinking: 'low' },
          skillIds: ['skill-1'],
          mcpServerIds: [],
          pluginIds: [],
          tools: 'readonly',
          approvalMode: 'supervised',
        },
      });
      expect(data.refresh).toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });

  it('通过 pendingBotTarget 打开设置时自动选中对应 Bot 并定位到「配置」页签；列表稍后才含该 Bot 时等待出现后再定位', async () => {
    data.view = {
      bots: [custom],
      chats: [],
      candidates: [],
      connectors: [],
    };
    useSettingsViewStore.getState().showBotConfig('bot-delayed');
    const mounted = mountSettings();
    try {
      await act(async () => {
        await Promise.resolve();
      });
      // 列表里还没有 bot-delayed 时不提前清空目标
      expect(useSettingsViewStore.getState().pendingBotTarget).toEqual({
        botId: 'bot-delayed',
        tab: 'config',
      });
      expect(
        mounted.container.querySelector('button[data-tab="config"]')?.getAttribute('aria-selected')
      ).toBe('false');

      // 列表刷新后出现 bot-delayed：立即定位过去并消费完目标
      const delayedBot: Bot = {
        id: 'bot-delayed',
        name: '新建空白Bot',
        config: defaultBotConfig(),
      };
      data.view = {
        bots: [custom, delayedBot],
        chats: [],
        candidates: [],
        connectors: [],
      };
      mounted.rerender();
      await act(async () => {
        await Promise.resolve();
      });
      expect(mounted.container.textContent).toContain('新建空白Bot');
      expect(
        mounted.container.querySelector('button[data-tab="config"]')?.getAttribute('aria-selected')
      ).toBe('true');
      expect(useSettingsViewStore.getState().pendingBotTarget).toBeNull();
    } finally {
      mounted.unmount();
    }
  });

  it('「配置」页签改动系统提示词又改回原值（字段顺序变化）时不误报未保存，切换页签不弹确认', async () => {
    const promptBot: Bot = {
      ...custom,
      config: { ...defaultBotConfig(), systemPrompt: 'V1' },
    };
    data.view = {
      bots: [promptBot],
      chats: [],
      candidates: [],
      connectors: [],
    };
    const mounted = mountSettings();
    try {
      mounted.clickTab('config');
      await act(async () => {
        await Promise.resolve();
      });

      const submitBtn = () =>
        mounted.container.querySelector<HTMLButtonElement>('button[type="submit"]');
      expect(submitBtn()?.disabled).toBe(true);

      act(() => {
        data.onPromptChange?.('V2');
      });
      expect(submitBtn()?.disabled).toBe(false);

      act(() => {
        data.onPromptChange?.('V1');
      });
      expect(submitBtn()?.disabled).toBe(true);

      mounted.clickTab('basic');
      expect(data.confirmCalls).toHaveLength(0);
      expect(
        mounted.container.querySelector('button[data-tab="basic"]')?.getAttribute('aria-selected')
      ).toBe('true');
    } finally {
      mounted.unmount();
    }
  });
});
