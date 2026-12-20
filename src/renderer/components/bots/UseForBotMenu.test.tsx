import type { Bot } from '@fynvra/core';
import type { BotsView } from '@shared/types/bots';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';
import { UseForBotMenu } from './UseForBotMenu';

const data = vi.hoisted(() => ({ view: null as BotsView | null }));
vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
// 真实的 store 模块加载时会碰 window.fynvra：只给组件读到的字段
vi.mock('@/stores/bots', () => {
  const useBotsStore = (select: (state: { view: BotsView | null }) => unknown) =>
    select({ view: data.view });
  useBotsStore.getState = () => ({ refresh: async () => {} });
  return { useBotsStore, callBots: vi.fn() };
});
vi.mock('@/stores/roles', () => {
  const useRolesStore = () => undefined;
  useRolesStore.getState = () => ({ roles: [] });
  return { useRolesStore };
});
// 菜单默认收起、服务端渲染不出弹层：换成直接渲染的列表，只看有哪些菜单项、哪些置灰
vi.mock('@/components/ui/dropdown-menu', async () => {
  const { createElement } = await import('react');
  type Props = { children?: ReactNode; disabled?: boolean };
  return {
    DropdownMenu: ({ children }: Props) => createElement('div', null, children),
    DropdownMenuTrigger: ({ children }: Props) =>
      createElement('button', { type: 'button' }, children),
    DropdownMenuContent: ({ children }: Props) => createElement('ul', null, children),
    DropdownMenuItem: ({ children, disabled }: Props) =>
      createElement('li', { 'data-disabled': disabled ? 'true' : 'false' }, children),
  };
});

const assistant: Bot = { id: 'assistant', name: '小助理', roleId: 'general', builtin: true };
const custom: Bot = { id: 'b1', name: 'Reviewer', roleId: 'reviewer', workspaceId: 'ws' };

/** 渲染「用于 Bot」菜单，返回每个菜单项的文字与是否置灰 */
function menuItems(view: BotsView | null, roleId = 'reviewer') {
  data.view = view;
  const html = renderToStaticMarkup(<UseForBotMenu roleId={roleId} />);
  return [...html.matchAll(/<li data-disabled="(true|false)">(.*?)<\/li>/g)].map(
    ([, disabled, inner]) => ({
      text: (inner ?? '').replace(/<[^>]+>/g, ''),
      disabled: disabled === 'true',
    })
  );
}

const withBots = (bots: Bot[]): BotsView => ({ bots, chats: [], candidates: [], connectors: [] });

describe('「用于 Bot」菜单', () => {
  it('没有 Bot 时没有可选的项，只有一条置灰的「还没有 Bot」', () => {
    expect(menuItems(withBots([]))).toEqual([{ text: '还没有 Bot', disabled: true }]);
  });

  it('Bot 列表还没读到时同样不可选', () => {
    expect(menuItems(null)).toEqual([{ text: '读取中…', disabled: true }]);
  });

  it('列出小助理和自建 Bot；已在用这个角色的置灰并标「当前」，其余可选', () => {
    expect(menuItems(withBots([assistant, custom]))).toEqual([
      { text: '小助理内置', disabled: false },
      { text: 'Reviewer当前', disabled: true },
    ]);
  });
});
