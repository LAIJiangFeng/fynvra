import type { Role } from '@fynvra/core';
import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';
import { useSettingsViewStore } from './settingsViewStore';

const data = vi.hoisted(() => ({
  roles: [] as Role[],
  loaded: true,
  editedRoleId: null as string | null,
}));

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
vi.mock('@/stores/roles', () => {
  const state = () => ({
    roles: data.roles,
    loaded: data.loaded,
    error: null,
    save: vi.fn(async () => ({ ok: true as const })),
  });
  return {
    useRolesStore: (select: (value: ReturnType<typeof state>) => unknown) => select(state()),
  };
});
vi.mock('@/components/ui/tabs', async () => {
  const { createElement } = await import('react');
  return {
    Tabs: ({ value, children }: { value?: string; children?: ReactNode }) =>
      createElement('div', { 'data-tabs-value': value ?? '' }, children),
    TabsList: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    TabsTrigger: ({ value, children }: { value: string; children?: ReactNode }) =>
      createElement('button', { type: 'button', 'data-tab': value }, children),
    TabsContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  };
});
vi.mock('./RoleEditor', () => ({
  RoleEditor: ({ initial }: { initial: Role }) => {
    data.editedRoleId = initial.id;
    return <div data-editing-role={initial.id} />;
  },
}));
vi.mock('./RoleMarket', () => ({ RoleMarketTab: () => null }));
vi.mock('./RolePublishDialog', () => ({ RolePublishDialog: () => null }));

const { RolesSettings } = await import('./RolesSettings');

function makeRole(id: string, name: string): Role {
  return {
    id,
    name,
    description: name,
    skillIds: [],
    mcpServerIds: [],
    tools: 'all',
    approvalMode: 'supervised',
    systemPrompt: '',
  };
}

beforeEach(() => {
  data.roles = [makeRole('general', '通用'), makeRole('coder', '开发')];
  data.loaded = true;
  data.editedRoleId = null;
  useSettingsViewStore.setState({ open: true, section: 'roles', pendingRoleId: null });
});

describe('RolesSettings', () => {
  it('消费 pendingRoleId 并选中对应角色后清空', async () => {
    useSettingsViewStore.getState().showRole('coder');
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    (globalThis as { window?: unknown }).window = window;
    (globalThis as { document?: unknown }).document = window.document;
    const container = window.document.getElementById('root');
    if (!container) throw new Error('missing root');
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<RolesSettings />);
        await Promise.resolve();
      });
      expect(data.editedRoleId).toBe('coder');
      expect(container.innerHTML).toContain('data-editing-role="coder"');
      expect(useSettingsViewStore.getState().pendingRoleId).toBeNull();
    } finally {
      act(() => {
        root.unmount();
      });
      (globalThis as { window?: unknown }).window = previousWindow;
      (globalThis as { document?: unknown }).document = previousDocument;
    }
  });
});
