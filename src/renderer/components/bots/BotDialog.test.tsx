import { type Bot, defaultBotConfig, type Role } from '@fynvra/core';
import type { WorkspaceSummary } from '@shared/types/workspace';
import { parseHTML } from 'linkedom';
import { act, type ChangeEvent, type ReactElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';
import { BotDialog } from './BotDialog';

type RoleSummary = Pick<Role, 'id' | 'name'>;

const data = vi.hoisted(() => ({
  workspaces: [
    { id: 'ws-1', name: 'Repo A', displayPath: '/repo-a', vcs: 'git' },
    { id: 'ws-hidden', name: 'PrivateDir', displayPath: '/bots/b1', vcs: 'none', hidden: true },
  ] as WorkspaceSummary[],
  roles: [
    { id: 'worker', name: 'Worker' },
    { id: 'reviewer', name: '代码审查员' },
  ] as RoleSummary[],
  onRoleChange: null as ((value: string | null) => void) | null,
  onNameChange: null as ((value: string) => void) | null,
  showBotConfig: vi.fn(),
  nameValue: '',
}));

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
vi.mock('./BotAvatar', () => ({ BotAvatar: () => null }));
vi.mock('@/components/settings/settingsViewStore', () => ({
  useSettingsViewStore: { getState: () => ({ showBotConfig: data.showBotConfig }) },
}));
vi.mock('./avatarImage', () => ({ readBotAvatarFile: vi.fn() }));
vi.mock('@/stores/bots', () => ({
  callBots: vi.fn(),
  useBotsStore: { getState: () => ({ refresh: vi.fn(async () => {}) }) },
}));
vi.mock('@/stores/roles', () => {
  const state = () => ({ roles: data.roles });
  return {
    useRolesStore: (select: (value: ReturnType<typeof state>) => unknown) => select(state()),
  };
});
vi.mock('@/stores/workspaces', () => {
  const state = {
    workspaces: data.workspaces,
    adding: false,
    add: vi.fn(async () => null),
    refresh: vi.fn(async () => {}),
  };
  const useWorkspacesStore = (select: (value: typeof state) => unknown) => select(state);
  useWorkspacesStore.getState = () => state;
  return { useWorkspacesStore };
});
vi.mock('@/components/settings/common', async () => {
  const { createElement } = await import('react');
  return {
    Field: ({ label, children }: { label?: ReactNode; children?: ReactNode }) =>
      createElement('div', null, label, children),
    InlineMessage: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
  };
});
vi.mock('@/components/ui/dialog', async () => {
  const { createElement } = await import('react');
  const pass = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    Dialog: pass,
    DialogClose: pass,
    DialogContent: pass,
    DialogFooter: pass,
    DialogHeader: pass,
    DialogTitle: pass,
  };
});
vi.mock('@/components/ui/popover', async () => {
  const { createElement } = await import('react');
  const pass = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    Popover: pass,
    PopoverContent: pass,
    PopoverTrigger: ({ children, render }: { children?: ReactNode; render?: ReactElement }) =>
      createElement('div', null, render ?? children, children),
  };
});
vi.mock('@/components/ui/select', async () => {
  const { createElement } = await import('react');
  const pass = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    Select: ({
      children,
      onValueChange,
    }: {
      children?: ReactNode;
      onValueChange?: (value: string | null) => void;
    }) => {
      data.onRoleChange = onValueChange ?? null;
      return createElement('div', null, children);
    },
    SelectContent: pass,
    SelectItem: pass,
    SelectSeparator: () => null,
    SelectTrigger: pass,
    SelectValue: pass,
  };
});
vi.mock('@/components/ui/input', async () => {
  const { createElement } = await import('react');
  return {
    Input: ({
      id,
      value,
      maxLength,
      disabled,
      onChange,
    }: {
      id?: string;
      value?: string;
      maxLength?: number;
      disabled?: boolean;
      onChange?: (event: ChangeEvent<HTMLInputElement>) => void;
    }) => {
      data.nameValue = value ?? '';
      data.onNameChange = onChange
        ? (next) => onChange({ target: { value: next } } as ChangeEvent<HTMLInputElement>)
        : null;
      return createElement('input', { id, value, maxLength, disabled, readOnly: true });
    },
  };
});
vi.mock('@/components/ui/switch', async () => {
  const { createElement } = await import('react');
  return {
    Switch: ({ id, checked, disabled }: { id?: string; checked?: boolean; disabled?: boolean }) =>
      createElement('button', {
        type: 'button',
        id,
        role: 'switch',
        'aria-checked': String(Boolean(checked)),
        disabled,
      }),
  };
});

/** 挂载 BotDialog 以测试表单状态联动（Node 环境通过 linkedom 提供最小 DOM） */
function mountDialog(bot: Bot | null) {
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
    root.render(<BotDialog bot={bot} onClose={() => {}} />);
  });
  return {
    container,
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
  data.roles = [
    { id: 'worker', name: 'Worker' },
    { id: 'reviewer', name: '代码审查员' },
  ];
  data.onRoleChange = null;
  data.onNameChange = null;
  data.showBotConfig.mockClear();
  data.nameValue = '';
});

describe('BotDialog 工作文件夹选择器与群聊开关', () => {
  it('所有 Bot 都包含「Bot 专属文件夹」、可见真实项目与「添加项目…」，不含隐藏工作区', () => {
    const html = renderToStaticMarkup(<BotDialog bot={null} onClose={() => {}} />);
    expect(html).toContain('工作文件夹');
    expect(html).toContain('Bot 专属文件夹');
    expect(html).toContain('Repo A');
    expect(html).toContain('添加项目…');
    expect(html).not.toContain('PrivateDir');
    expect(html).not.toContain('不选工作区');

    const assistant: Bot = { id: 'assistant', name: '小助理', config: defaultBotConfig() };
    const assistantHtml = renderToStaticMarkup(<BotDialog bot={assistant} onClose={() => {}} />);
    expect(assistantHtml).toContain('Bot 专属文件夹');
    expect(assistantHtml).toContain('Repo A');
    expect(assistantHtml).toContain('添加项目…');
    expect(assistantHtml).not.toContain('PrivateDir');
  });

  it('所有 Bot 都显示「允许在群聊里使用」开关，不显示说明文字', () => {
    const custom: Bot = {
      id: 'b1',
      name: 'Docs',
      config: defaultBotConfig(),
      groups: true,
    };
    const createHtml = renderToStaticMarkup(<BotDialog bot={null} onClose={() => {}} />);
    expect(createHtml).toContain('允许在群聊里使用');
    expect(createHtml).not.toContain('专用工作区');

    const editHtml = renderToStaticMarkup(<BotDialog bot={custom} onClose={() => {}} />);
    expect(editHtml).toContain('允许在群聊里使用');
    expect(editHtml).toContain('aria-checked="true"');

    const assistant: Bot = { id: 'assistant', name: '小助理', config: defaultBotConfig() };
    const assistantHtml = renderToStaticMarkup(<BotDialog bot={assistant} onClose={() => {}} />);
    expect(assistantHtml).toContain('允许在群聊里使用');
  });

  it('使用改过位置的私有文件夹时：不改任何东西直接保存不传 workspaceId；切到项目再切回专属文件夹保持原私有工作区', async () => {
    const { callBots } = await import('@/stores/bots');
    const mockApi = {
      create: vi.fn(async () => ({ ok: true })),
      update: vi.fn(async () => ({ ok: true })),
    };
    vi.mocked(callBots).mockImplementation(async (fn) => fn(mockApi as never));

    data.workspaces = [
      { id: 'ws-1', name: 'Repo A', displayPath: '/repo-a', vcs: 'git' },
      {
        id: 'ws-hidden',
        name: 'PrivateDir',
        displayPath: '/custom/relocated-bot-dir',
        vcs: 'none',
        hidden: true,
      },
    ];
    const relocatedBot: Bot = {
      id: 'b-reloc',
      name: 'RelocBot',
      config: defaultBotConfig(),
      workspaceId: 'ws-hidden',
    };
    const onClose = vi.fn();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    (globalThis as { window?: unknown }).window = window;
    (globalThis as { document?: unknown }).document = window.document;
    const container = window.document.getElementById('root');
    if (!container) throw new Error('missing test root container');
    const root = createRoot(container);
    try {
      act(() => {
        root.render(<BotDialog bot={relocatedBot} onClose={onClose} />);
      });
      const form = container.querySelector('form');
      expect(form).not.toBeNull();

      // 1. 不改动任何字段直接提交：不调用 update（也不会发送 workspaceId），直接关闭
      await act(async () => {
        form?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
      expect(mockApi.update).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(1);

      // 2. 切到可见项目「Repo A」再切回「Bot 专属文件夹」，然后仅修改名称并保存：update 入参不带 workspaceId
      onClose.mockClear();
      const buttons = [...container.querySelectorAll('button')];
      const repoButton = buttons.find((btn) => btn.textContent?.includes('Repo A'));
      const ownButton = buttons.find((btn) => btn.textContent?.includes('Bot 专属文件夹'));
      expect(repoButton).toBeDefined();
      expect(ownButton).toBeDefined();
      act(() => {
        repoButton?.click();
      });
      act(() => {
        ownButton?.click();
      });
      act(() => {
        data.onNameChange?.('RelocBot Renamed');
      });
      await act(async () => {
        form?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
      expect(mockApi.update).toHaveBeenCalledTimes(1);
      expect(mockApi.update).toHaveBeenCalledWith({
        id: 'b-reloc',
        name: 'RelocBot Renamed',
      });
      expect(mockApi.update.mock.calls[0]?.[0]).not.toHaveProperty('workspaceId');
    } finally {
      act(() => {
        root.unmount();
      });
      (globalThis as { window?: unknown }).window = previousWindow;
      (globalThis as { document?: unknown }).document = previousDocument;
    }
  });
});

describe('BotDialog 从角色复制与新建行为', () => {
  it('新建默认选中「空白（自己配置）」且默认名称为空，编辑时不显示「从角色复制」；不含「＋ 新建角色…」', () => {
    const createHtml = renderToStaticMarkup(<BotDialog bot={null} onClose={() => {}} />);
    expect(data.nameValue).toBe('');
    expect(createHtml).toContain('从角色复制');
    expect(createHtml).toContain('空白（自己配置）');
    expect(createHtml).toContain('只复制一次，之后改角色不影响这个 Bot');
    expect(createHtml).not.toContain('＋ 新建角色…');

    const editBot: Bot = { id: 'b1', name: '现有Bot', config: defaultBotConfig() };
    const editHtml = renderToStaticMarkup(<BotDialog bot={editBot} onClose={() => {}} />);
    expect(editHtml).not.toContain('从角色复制');
    expect(editHtml).not.toContain('空白（自己配置）');
  });

  it('新建切换复制来源角色时名称按规则跟随，手动改名后不覆盖，切回空白后保留名称', () => {
    data.roles = [
      { id: 'worker', name: 'Worker' },
      { id: 'reviewer', name: '代码审查员' },
      { id: 'long', name: '长'.repeat(45) },
    ] as Role[];
    const mounted = mountDialog(null);
    try {
      expect(data.nameValue).toBe('');

      // 选「worker」：名称为空时跟随角色名
      act(() => {
        data.onRoleChange?.('worker');
      });
      expect(data.nameValue).toBe('Worker');

      // 切换到「代码审查员」，名称跟随变化
      act(() => {
        data.onRoleChange?.('reviewer');
      });
      expect(data.nameValue).toBe('代码审查员');

      // 切换到超长角色名，自动截断到 40 字
      act(() => {
        data.onRoleChange?.('long');
      });
      expect(data.nameValue).toBe('长'.repeat(40));

      // 名称被清空（仅空白）后再切换角色，重新跟随新角色名
      act(() => {
        data.onNameChange?.('   ');
      });
      act(() => {
        data.onRoleChange?.('worker');
      });
      expect(data.nameValue).toBe('Worker');

      // 手动改过名称后再切换角色，名称不变
      act(() => {
        data.onNameChange?.('我的专属助手');
      });
      act(() => {
        data.onRoleChange?.('reviewer');
      });
      expect(data.nameValue).toBe('我的专属助手');

      // 切回空白选项也不丢失已填名称
      act(() => {
        data.onRoleChange?.(':blank');
      });
      expect(data.nameValue).toBe('我的专属助手');
    } finally {
      mounted.unmount();
    }
  });

  it('选空白创建成功后跳转到「设置 → Bots → 配置」页签；从角色复制创建时不跳转', async () => {
    const { callBots } = await import('@/stores/bots');
    const createdBlank: Bot = { id: 'bot-blank', name: '空白Bot', config: defaultBotConfig() };
    const createdCopy: Bot = { id: 'bot-copy', name: '复制Bot', config: defaultBotConfig() };
    const createFn = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, bot: createdBlank })
      .mockResolvedValueOnce({ ok: true, bot: createdCopy });
    vi.mocked(callBots).mockImplementation(async (fn) =>
      fn({ create: createFn, update: vi.fn() } as never)
    );

    const onClose = vi.fn();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    (globalThis as { window?: unknown }).window = window;
    (globalThis as { document?: unknown }).document = window.document;
    const container = window.document.getElementById('root');
    if (!container) throw new Error('missing test root container');
    const root = createRoot(container);
    try {
      act(() => {
        root.render(<BotDialog bot={null} onClose={onClose} />);
      });
      const form = container.querySelector('form');
      act(() => {
        data.onNameChange?.('空白Bot');
      });
      await act(async () => {
        form?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(createFn).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ name: '空白Bot', workspaceId: null })
      );
      expect(createFn.mock.calls[0]?.[0]).not.toHaveProperty('copyFromRoleId');
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(data.showBotConfig).toHaveBeenCalledWith('bot-blank');

      // 选角色复制创建
      data.showBotConfig.mockClear();
      onClose.mockClear();
      act(() => {
        data.onNameChange?.('');
        data.onRoleChange?.('reviewer');
      });
      await act(async () => {
        form?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(createFn).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          name: '代码审查员',
          copyFromRoleId: 'reviewer',
          workspaceId: null,
        })
      );
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(data.showBotConfig).not.toHaveBeenCalled();
    } finally {
      act(() => {
        root.unmount();
      });
      (globalThis as { window?: unknown }).window = previousWindow;
      (globalThis as { document?: unknown }).document = previousDocument;
    }
  });
});
