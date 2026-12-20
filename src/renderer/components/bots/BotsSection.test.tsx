import type { Bot } from '@fynvra/core';
import type { BotsView } from '@shared/types/bots';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';
import { BotsSection } from './BotsSection';

const data = vi.hoisted(() => ({ view: null as BotsView | null }));
vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
// 真实的 store 模块加载时会碰 window.fynvra：只给分区读到的字段
vi.mock('@/stores/bots', () => {
  const state = () => ({
    view: data.view,
    error: null,
    expanded: {},
    toggle: () => {},
    refresh: async () => {},
  });
  const useBotsStore = (select: (value: ReturnType<typeof state>) => unknown) => select(state());
  useBotsStore.getState = state;
  return { useBotsStore, callBots: vi.fn() };
});
vi.mock('@/stores/roles', () => {
  const state = { roles: [{ id: 'general', name: '通用' }], loaded: true };
  const useRolesStore = (select: (value: typeof state) => unknown) => select(state);
  useRolesStore.getState = () => state;
  return { useRolesStore };
});
vi.mock('@/stores/workspaces', () => {
  const state = { workspaces: [{ id: 'ws', name: 'repo' }], selectedId: 'ws' };
  const useWorkspacesStore = (select: (value: typeof state) => unknown) => select(state);
  useWorkspacesStore.getState = () => state;
  return { useWorkspacesStore };
});
vi.mock('@/stores/sessions', () => {
  const state = {
    sessionsByWorkspace: {},
    workspaceId: 'ws',
    activeSessionId: null,
    loadSessions: async () => {},
    selectSession: async () => {},
  };
  const useSessionsStore = (select: (value: typeof state) => unknown) => select(state);
  useSessionsStore.getState = () => state;
  return { useSessionsStore, selectStatusOf: () => () => 'idle' };
});
vi.mock('@/components/chat/SessionList', () => ({
  SessionRow: () => null,
  BulkRemoveDialog: () => null,
}));
vi.mock('./useBotIds', () => ({ useBotIds: () => null }));
vi.mock('./BotDialog', () => ({ BotDialog: () => null }));
vi.mock('./BotGroupsDialog', () => ({ BotGroupsDialog: () => null }));

const HINT = translatorOf('zh-CN')('bots.noWorkspace');
const assistant: Bot = { id: 'assistant', name: '小助理', roleId: 'general', builtin: true };
const custom: Bot = { id: 'b1', name: 'Reviewer', roleId: 'general' };

function render(bots: Bot[]): string {
  data.view = { bots, chats: [], candidates: [], connectors: [] };
  return renderToStaticMarkup(<BotsSection />);
}

describe('Bot 分区：小助理没选工作区的提示', () => {
  it('小助理没有工作区时只在它的行上提示；自建 Bot 没有工作区不提示', () => {
    const html = render([assistant, custom]);
    expect(html.split(HINT)).toHaveLength(2);
    expect(html.indexOf(HINT)).toBeGreaterThan(html.indexOf('小助理'));
    expect(html.indexOf(HINT)).toBeLessThan(html.indexOf('Reviewer'));
  });

  it('小助理选了工作区后不再提示', () => {
    expect(render([{ ...assistant, workspaceId: 'ws' }, custom])).not.toContain(HINT);
  });
});
