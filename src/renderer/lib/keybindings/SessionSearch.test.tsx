import type { SessionSummary } from '@shared/types/chat';
import { describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
vi.mock('./useKeybindings', () => ({ useChordLabel: () => 'Ctrl+K' }));
vi.mock('./handlers', () => ({ runAction: vi.fn(), useActionHandler: vi.fn() }));
vi.mock('@/stores/bots', () => ({ useBotsStore: { getState: () => ({ view: null }) } }));
vi.mock('@/stores/sessions', () => ({ useSessionsStore: { getState: () => ({}) } }));
vi.mock('@/stores/workspaces', () => ({ useWorkspacesStore: {} }));

const { firstMatchedWorkspaceSession } = await import('./SessionSearch');

function session(id: string, title: string, bot?: { id: string }): SessionSummary {
  return {
    id,
    workspaceId: 'ws-1',
    roleId: 'worker',
    title,
    cwd: '/repo',
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    approvalMode: 'auto-edits',
    ...(bot ? { bot } : {}),
  };
}

describe('firstMatchedWorkspaceSession', () => {
  it('按标题匹配第一条工作区可见会话，排除仍存在 Bot 的会话（Bot 已删的保留）', () => {
    const botMatch = session('s-bot', 'Review report', { id: 'b1' });
    const orphanMatch = session('s-orphan', 'Review legacy', { id: 'gone' });
    const normalMatch = session('s-normal', 'Review PR');
    const list = [botMatch, normalMatch, orphanMatch];

    expect(
      firstMatchedWorkspaceSession(list, 'review', { view: { bots: [{ id: 'b1' }] } })?.id
    ).toBe('s-normal');
    expect(
      firstMatchedWorkspaceSession([botMatch, orphanMatch], 'review', {
        view: { bots: [{ id: 'b1' }] },
      })?.id
    ).toBe('s-orphan');
  });

  it('Bot 列表尚未加载时先排除带 bot 的会话；加载失败时回到工作区列表', () => {
    const botMatch = session('s-bot', 'Review report', { id: 'b1' });
    const normalMatch = session('s-normal', 'Review PR');

    expect(
      firstMatchedWorkspaceSession([botMatch, normalMatch], 'review', { view: null })?.id
    ).toBe('s-normal');
    expect(
      firstMatchedWorkspaceSession([botMatch, normalMatch], 'review', {
        view: null,
        error: 'failed',
      })?.id
    ).toBe('s-bot');
  });
});
