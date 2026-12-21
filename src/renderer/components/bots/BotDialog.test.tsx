import type { Bot } from '@fynvra/core';
import type { WorkspaceSummary } from '@shared/types/workspace';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';
import { BotDialog } from './BotDialog';

const data = vi.hoisted(() => ({
  workspaces: [
    { id: 'ws-1', name: 'Repo A', displayPath: '/repo-a', vcs: 'git' },
    { id: 'ws-hidden', name: 'PrivateDir', displayPath: '/bots/b1', vcs: 'none', hidden: true },
  ] as WorkspaceSummary[],
}));

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
vi.mock('./BotAvatar', () => ({ BotAvatar: () => null }));
vi.mock('./BotRoleDialog', () => ({ BotRoleDialog: () => null }));
vi.mock('./avatarImage', () => ({ readBotAvatarFile: vi.fn() }));
vi.mock('@/stores/bots', () => ({
  callBots: vi.fn(),
  useBotsStore: { getState: () => ({ refresh: vi.fn(async () => {}) }) },
}));
vi.mock('@/stores/roles', () => {
  const state = { roles: [{ id: 'worker', name: 'Worker' }] };
  return {
    useRolesStore: (select: (value: typeof state) => unknown) => select(state),
  };
});
vi.mock('@/stores/workspaces', () => {
  const state = {
    workspaces: data.workspaces,
    adding: false,
    add: vi.fn(async () => null),
  };
  const useWorkspacesStore = (select: (value: typeof state) => unknown) => select(state);
  useWorkspacesStore.getState = () => state;
  return { useWorkspacesStore };
});
vi.mock('@/components/settings/common', async () => {
  const { createElement } = await import('react');
  return {
    Field: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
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
    Select: pass,
    SelectContent: pass,
    SelectItem: pass,
    SelectSeparator: () => null,
    SelectTrigger: pass,
    SelectValue: pass,
  };
});

describe('BotDialog 关联项目选择器', () => {
  it('自建 Bot 只有「无（独立）」、可见真实项目与「添加项目…」，不含隐藏工作区或「不选工作区」', () => {
    const html = renderToStaticMarkup(<BotDialog bot={null} onClose={() => {}} />);
    expect(html).toContain('无（独立）');
    expect(html).toContain('Repo A');
    expect(html).toContain('添加项目…');
    expect(html).not.toContain('PrivateDir');
    expect(html).not.toContain('不选工作区');
  });

  it('内置小助理不包含「无（独立）」或任何空选项，只展示可见真实项目与「添加项目…」', () => {
    const assistant: Bot = { id: 'assistant', name: '小助理', roleId: 'assistant', builtin: true };
    const html = renderToStaticMarkup(<BotDialog bot={assistant} onClose={() => {}} />);
    expect(html).not.toContain('无（独立）');
    expect(html).not.toContain('不选工作区');
    expect(html).toContain('选择项目');
    expect(html).toContain('Repo A');
    expect(html).toContain('添加项目…');
    expect(html).not.toContain('PrivateDir');
  });

  it('自建 Bot 显示「允许在飞书 / Telegram 群里点名使用」开关与提示；内置小助理不显示', () => {
    const custom: Bot = { id: 'b1', name: 'Docs', roleId: 'worker', groups: true };
    const createHtml = renderToStaticMarkup(<BotDialog bot={null} onClose={() => {}} />);
    expect(createHtml).toContain('允许在飞书 / Telegram 群里点名使用');
    expect(createHtml).toContain('群里 @机器人 后先写 Bot 名字');

    const editHtml = renderToStaticMarkup(<BotDialog bot={custom} onClose={() => {}} />);
    expect(editHtml).toContain('允许在飞书 / Telegram 群里点名使用');
    expect(editHtml).toContain('aria-checked="true"');

    const assistant: Bot = { id: 'assistant', name: '小助理', roleId: 'assistant', builtin: true };
    const assistantHtml = renderToStaticMarkup(<BotDialog bot={assistant} onClose={() => {}} />);
    expect(assistantHtml).not.toContain('允许在飞书 / Telegram 群里点名使用');
    expect(assistantHtml).not.toContain('群里 @机器人 后先写 Bot 名字');
  });
});
