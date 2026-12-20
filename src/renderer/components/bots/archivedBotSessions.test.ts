import type { Bot } from '@fynvra/core';
import type { SessionSummary } from '@shared/types/chat';
import { describe, expect, it, vi } from 'vitest';
import type { SessionsApi } from '../../lib/api/sessions';
import { createSessionsStore, type SessionsState } from '../../stores/sessions/createSessionsStore';
import { knownBotIds, sessionsOfBot, workspaceSessions } from './botView';

const WS = 'ws';
const assistant: Bot = {
  id: 'assistant',
  name: '小助理',
  roleId: 'general',
  workspaceId: WS,
  builtin: true,
};
const custom: Bot = { id: 'b1', name: 'Reviewer', roleId: 'reviewer', workspaceId: WS };
const bots = [assistant, custom];
const botIds = knownBotIds(bots);

function session(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    workspaceId: WS,
    roleId: 'reviewer',
    title: id,
    cwd: '/repo',
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    approvalMode: 'auto-edits',
    ...extra,
  };
}

/** 只实现用到的 list / archive，行为同 Main：归档后带 archivedAt */
function setup(initial: SessionSummary[]) {
  let sessions = initial;
  const api = {
    list: vi.fn(async (workspaceId: string) => ({
      ok: true as const,
      sessions: sessions.filter((item) => item.workspaceId === workspaceId),
    })),
    archive: vi.fn(async (sessionId: string) => {
      const current = sessions.find((item) => item.id === sessionId);
      if (!current) return { ok: false as const, error: '会话不存在' };
      const archived = { ...current, archivedAt: 50 };
      sessions = sessions.map((item) => (item.id === sessionId ? archived : item));
      return { ok: true as const, session: archived };
    }),
  };
  const store = createSessionsStore(api as unknown as SessionsApi, {
    schedule: (flush: () => void) => flush(),
    now: () => 100,
  });
  return { api, store };
}

/**
 * 侧栏里能不能找到这个会话：Bot 分区（BotsSection 用 sessionsOfBot 收集），
 * 或工作区会话列表 / 它的「已归档」分组（SessionList 用 workspaceSessions 过滤）。
 * 修复时如果把已归档的 Bot 会话放到了别的地方，这里同步换成那里用的函数
 */
function findable(state: SessionsState, sessionId: string): boolean {
  const inBotSection = bots.some((bot) =>
    sessionsOfBot(state.sessionsByWorkspace, bot.id).some((item) => item.id === sessionId)
  );
  const inWorkspace = [state.sessionsByWorkspace[WS], state.archivedByWorkspace[WS]].some((list) =>
    workspaceSessions(list ?? [], botIds).some((item) => item.id === sessionId)
  );
  return inBotSection || inWorkspace;
}

describe('归档后的 Bot 会话仍能在侧栏找到', () => {
  it('在工作区会话列表点「归档闲置会话」后，Bot 的会话（含小助理的群会话）不会从侧栏消失', async () => {
    const { store } = setup([
      session('plain'),
      session('mine', { bot: { id: custom.id } }),
      session('group', { bot: { id: assistant.id, chat: { pluginId: 'p', chatId: 'c' } } }),
    ]);
    await store.getState().loadSessions(WS);
    expect(findable(store.getState(), 'mine')).toBe(true);
    expect(findable(store.getState(), 'group')).toBe(true);

    // SessionList 标题行的「归档闲置会话」按钮调的就是它
    await store.getState().archiveIdleSessions(WS);

    expect(findable(store.getState(), 'mine')).toBe(true);
    expect(findable(store.getState(), 'group')).toBe(true);
  });

  it('已归档的 Bot 会话（如被「通用 → 会话」的自动归档归档）仍能在侧栏找到', async () => {
    const { store } = setup([session('mine', { bot: { id: custom.id }, archivedAt: 30 })]);
    await store.getState().loadSessions(WS);

    expect(findable(store.getState(), 'mine')).toBe(true);
  });
});
