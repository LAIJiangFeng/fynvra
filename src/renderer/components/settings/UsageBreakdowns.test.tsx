import { defaultBotConfig } from '@fynvra/core';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';

vi.hoisted(() => {
  (globalThis as { window?: unknown }).window = {
    fynvra: { bots: { onChanged: () => () => {} } },
  };
});

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
vi.mock('@/stores/sessions', () => ({}));
vi.mock('@/stores/workspaces', () => ({}));

const { useBotsStore } = await import('@/stores/bots');
const { UsageRoles } = await import('./UsageBreakdowns');

beforeEach(() => {
  useBotsStore.setState({ view: null });
});

describe('UsageRoles', () => {
  it('bots store 的 view 为 null 时正常渲染且直接显示原 id，存在 Bot 时显示 Bot 名', () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    (globalThis as { window?: unknown }).window = window;
    (globalThis as { document?: unknown }).document = window.document;
    const container = window.document.getElementById('root');
    if (!container) throw new Error('missing test root container');
    const root = createRoot(container);
    const roles = [{ roleId: 'bot-abc', totalTokens: 1200, cost: 0.1, sessions: 2 }];
    try {
      act(() => {
        root.render(<UsageRoles roles={roles} />);
      });
      expect(container.textContent).toContain('bot-abc');

      act(() => {
        useBotsStore.setState({
          view: {
            bots: [{ id: 'bot-abc', name: '代码助理', config: defaultBotConfig() }],
            chats: [],
            candidates: [],
            connectors: [],
          },
        });
      });
      expect(container.textContent).toContain('代码助理');
      expect(container.textContent).not.toContain('bot-abc');
    } finally {
      act(() => {
        root.unmount();
      });
      (globalThis as { window?: unknown }).window = previousWindow;
      (globalThis as { document?: unknown }).document = previousDocument;
    }
  });
});
