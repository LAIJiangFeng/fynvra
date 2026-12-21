import type { Bot } from '@fynvra/core';
import type { BotsView } from '@shared/types/bots';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';

const data = vi.hoisted(() => {
  const memoryApi = {
    list: vi.fn(async () => ({ ok: true as const, memories: [], sharedWithWorkspaceIds: [] })),
    create: vi.fn(async () => ({ ok: true as const })),
    update: vi.fn(async () => ({ ok: true as const })),
    remove: vi.fn(async () => ({ ok: true as const })),
    clear: vi.fn(async () => ({ ok: true as const, removed: 0 })),
    onChanged: vi.fn(() => () => {}),
  };
  // MemorySettings 在模块顶层读取 window.fynvra.memory
  (globalThis as { window?: unknown }).window = { fynvra: { memory: memoryApi } };
  return {
    workspaces: [] as Array<{ id: string; name: string; hidden?: true }>,
    selectedId: null as string | null,
    view: null as BotsView | null,
    selectProps: null as {
      value: string | null;
      items: Array<{ value: string; label: string }>;
      onValueChange?: (next: string) => void;
    } | null,
  };
});

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
vi.mock('@/lib/appDialog', () => ({ confirmDialog: vi.fn(async () => false) }));
vi.mock('@/stores/settings', () => {
  const state = {
    memory: { enabled: true, injectIndex: true, autoExtract: false },
    error: null,
    update: vi.fn(async () => true),
  };
  const useGeneralPreferencesStore = (select: (value: typeof state) => unknown) => select(state);
  useGeneralPreferencesStore.getState = () => state;
  return { useGeneralPreferencesStore };
});
vi.mock('@/stores/workspaces', () => {
  const state = () => ({ workspaces: data.workspaces, selectedId: data.selectedId });
  const useWorkspacesStore = (select: (value: ReturnType<typeof state>) => unknown) =>
    select(state());
  useWorkspacesStore.getState = state;
  return { useWorkspacesStore };
});
vi.mock('@/stores/bots', () => {
  const state = () => ({ view: data.view });
  const useBotsStore = (select: (value: ReturnType<typeof state>) => unknown) => select(state());
  useBotsStore.getState = state;
  return { useBotsStore };
});
vi.mock('@/components/ui/select', async () => {
  const { createElement } = await import('react');
  type Props = {
    children?: ReactNode;
    items?: Array<{ value: string; label: string }>;
    value?: string | null;
    onValueChange?: (next: string) => void;
  };
  return {
    Select: ({ children, items = [], value = null, onValueChange }: Props) => {
      data.selectProps = { items, value, onValueChange };
      return createElement('div', { 'data-select-value': value ?? '' }, children);
    },
    SelectTrigger: ({
      children,
      'aria-label': ariaLabel,
    }: {
      children?: ReactNode;
      'aria-label'?: string;
    }) => createElement('div', { 'data-aria-label': ariaLabel }, children),
    SelectValue: ({ placeholder }: { placeholder?: string }) =>
      createElement('span', null, placeholder),
    SelectContent: ({ children }: { children?: ReactNode }) => createElement('ul', null, children),
    SelectItem: ({ children, value }: { children?: ReactNode; value: string }) =>
      createElement('li', { 'data-scope': value }, children),
  };
});

const { MemorySettings } = await import('./MemorySettings');

const assistant: Bot = { id: 'assistant', name: '小助理', roleId: 'general', builtin: true };
const custom: Bot = { id: 'b1', name: 'Reviewer', roleId: 'general' };

beforeEach(() => {
  data.workspaces = [];
  data.selectedId = null;
  data.view = null;
  data.selectProps = null;
});

describe('MemorySettings：Bot 专属记忆作用域', () => {
  it('范围列表展示可见工作区与各个「Bot：<名字>」，仍过滤 hidden 工作区', () => {
    data.workspaces = [
      { id: 'ws-1', name: 'repo' },
      { id: 'ws-priv', name: 'secret-private-ws', hidden: true },
    ];
    data.selectedId = 'ws-1';
    data.view = { bots: [assistant, custom], chats: [], candidates: [], connectors: [] };

    const html = renderToStaticMarkup(<MemorySettings />);
    expect(data.selectProps?.value).toBe('ws-1');
    expect(data.selectProps?.items).toEqual([
      { value: 'ws-1', label: 'repo' },
      { value: 'bot:assistant', label: 'Bot：小助理' },
      { value: 'bot:b1', label: 'Bot：Reviewer' },
    ]);
    expect(html).not.toContain('secret-private-ws');
    expect(html).toContain('data-scope="bot:assistant"');
    expect(html).toContain('Bot：Reviewer');
  });

  it('没有可见工作区（或当前选中了隐藏工作区）时，默认选中第一个 Bot，无作用域时才显示空提示', () => {
    data.workspaces = [{ id: 'ws-priv', name: 'secret-private-ws', hidden: true }];
    data.selectedId = 'ws-priv';
    data.view = { bots: [assistant, custom], chats: [], candidates: [], connectors: [] };

    const html = renderToStaticMarkup(<MemorySettings />);
    expect(data.selectProps?.value).toBe('bot:assistant');
    expect(html).not.toContain('data-scope="ws-priv"');

    // 既没有可见工作区也没有 Bot 时才选中 null
    data.view = { bots: [], chats: [], candidates: [], connectors: [] };
    renderToStaticMarkup(<MemorySettings />);
    expect(data.selectProps?.value).toBeNull();
  });

  it('传入固定范围时，只显示该范围的记忆列表，不显示范围选择与全局设置', () => {
    data.workspaces = [{ id: 'ws-1', name: 'repo' }];
    data.selectedId = 'ws-1';
    data.view = { bots: [assistant, custom], chats: [], candidates: [], connectors: [] };

    const html = renderToStaticMarkup(<MemorySettings scopeId="bot:b1" />);
    expect(data.selectProps).toBeNull();
    expect(html).not.toContain('data-scope=');
    expect(html).not.toContain('多少天没用就过期');
    expect(html).toContain('记忆列表');
    expect(html).toContain('添加');
    expect(html).toContain('清空');
  });
});
