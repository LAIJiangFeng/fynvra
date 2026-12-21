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
    Select: pass,
    SelectContent: pass,
    SelectItem: pass,
    SelectSeparator: () => null,
    SelectTrigger: pass,
    SelectValue: pass,
  };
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

    const assistant: Bot = { id: 'assistant', name: '小助理', roleId: 'assistant' };
    const assistantHtml = renderToStaticMarkup(<BotDialog bot={assistant} onClose={() => {}} />);
    expect(assistantHtml).toContain('Bot 专属文件夹');
    expect(assistantHtml).toContain('Repo A');
    expect(assistantHtml).toContain('添加项目…');
    expect(assistantHtml).not.toContain('PrivateDir');
  });

  it('所有 Bot 都显示「允许在群聊里使用」开关，不显示说明文字', () => {
    const custom: Bot = { id: 'b1', name: 'Docs', roleId: 'worker', groups: true };
    const createHtml = renderToStaticMarkup(<BotDialog bot={null} onClose={() => {}} />);
    expect(createHtml).toContain('允许在群聊里使用');
    expect(createHtml).not.toContain('专用工作区');

    const editHtml = renderToStaticMarkup(<BotDialog bot={custom} onClose={() => {}} />);
    expect(editHtml).toContain('允许在群聊里使用');
    expect(editHtml).toContain('aria-checked="true"');

    const assistant: Bot = { id: 'assistant', name: '小助理', roleId: 'assistant' };
    const assistantHtml = renderToStaticMarkup(<BotDialog bot={assistant} onClose={() => {}} />);
    expect(assistantHtml).toContain('允许在群聊里使用');
  });
});
