import { type Bot, defaultBotConfig } from '@fynvra/core';
import type { SessionSummary } from '@shared/types/chat';
import { describe, expect, it, vi } from 'vitest';
import type { SessionsApi } from '../../lib/api/sessions';
import { createSessionsStore, type SessionsState } from '../../stores/sessions/createSessionsStore';
import { findSession } from '../../stores/sessions/selectors';
import { isGroupSession, knownBotIds, sessionsOfBot, workspaceSessions } from './botView';

const WS = 'ws';
const assistant: Bot = { id: 'assistant', name: '小助理', config: defaultBotConfig() };
const custom: Bot = {
  id: 'b1',
  name: 'Reviewer',
  config: defaultBotConfig(),
  workspaceId: WS,
};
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

/** 只实现用到的 list / archive / unarchive，行为同 Main：归档后带 archivedAt，恢复后去掉 */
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
    unarchive: vi.fn(async (sessionId: string) => {
      const current = sessions.find((item) => item.id === sessionId);
      if (!current) return { ok: false as const, error: '会话不存在' };
      const { archivedAt: _archivedAt, ...restored } = { ...current, updatedAt: 60 };
      sessions = sessions.map((item) => (item.id === sessionId ? restored : item));
      return { ok: true as const, session: restored };
    }),
  };
  const store = createSessionsStore(api as unknown as SessionsApi, {
    schedule: (flush: () => void) => flush(),
    now: () => 100,
  });
  return { api, store };
}

/**
 * 侧栏里能不能找到这个会话：Bot 分区（BotsSection 用 sessionsOfBot 收集未归档和已归档），
 * 或工作区会话列表 / 它的「已归档」分组（SessionList 均用 workspaceSessions 过滤，只含普通和已删 Bot 的会话）
 */
function findable(state: SessionsState, sessionId: string): boolean {
  const inBotSection = bots.some(
    (bot) =>
      sessionsOfBot(state.sessionsByWorkspace, bot.id).some((item) => item.id === sessionId) ||
      sessionsOfBot(state.archivedByWorkspace, bot.id).some((item) => item.id === sessionId)
  );
  const inWorkspace = workspaceSessions(state.sessionsByWorkspace[WS] ?? [], botIds).some(
    (item) => item.id === sessionId
  );
  const inArchived = workspaceSessions(state.archivedByWorkspace[WS] ?? [], botIds).some(
    (item) => item.id === sessionId
  );
  return inBotSection || inWorkspace || inArchived;
}

describe('归档后的 Bot 会话仍能在侧栏找到', () => {
  it('在工作区会话列表点「归档闲置会话」后，Bot 的会话（含群会话）不会从侧栏消失', async () => {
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

  it('「归档闲置会话」只归档工作区列表里看得见的会话，不连带 Bot 分区的', async () => {
    const { api, store } = setup([
      session('plain'),
      session('mine', { bot: { id: custom.id } }),
      session('group', { bot: { id: assistant.id, chat: { pluginId: 'p', chatId: 'c' } } }),
    ]);
    await store.getState().loadSessions(WS);
    // SessionList 传的是 workspaceSessions 过滤后的 id
    const visible = workspaceSessions(store.getState().sessionsByWorkspace[WS] ?? [], botIds);
    await store.getState().archiveIdleSessions(
      WS,
      visible.map((item) => item.id)
    );

    expect(api.archive.mock.calls.map(([id]) => id)).toEqual(['plain']);
    expect(sessionsOfBot(store.getState().sessionsByWorkspace, custom.id).map((s) => s.id)).toEqual(
      ['mine']
    );
  });

  it('归档后的 Bot 会话在 Bot 分区找得到，工作区的「已归档」里没有；Bot 已删的归档会话在工作区的「已归档」里', async () => {
    const { store } = setup([
      session('mine', { bot: { id: custom.id }, archivedAt: 30 }),
      session('orphanArchived', { bot: { id: 'gone' }, archivedAt: 20 }),
    ]);
    await store.getState().loadSessions(WS);

    const state = store.getState();
    expect(findable(state, 'mine')).toBe(true);
    expect(sessionsOfBot(state.archivedByWorkspace, custom.id).map((item) => item.id)).toEqual([
      'mine',
    ]);
    expect(
      workspaceSessions(state.archivedByWorkspace[WS] ?? [], botIds).map((item) => item.id)
    ).toEqual(['orphanArchived']);
  });

  it('「归档闲置会话」照常归档 Bot 已删除的会话：它在工作区列表里看得见', async () => {
    const { api, store } = setup([
      session('plain'),
      session('orphan', { bot: { id: 'gone' } }),
      session('mine', { bot: { id: custom.id } }),
    ]);
    await store.getState().loadSessions(WS);
    const visible = workspaceSessions(store.getState().sessionsByWorkspace[WS] ?? [], botIds);
    await store.getState().archiveIdleSessions(
      WS,
      visible.map((item) => item.id)
    );

    expect(api.archive.mock.calls.map(([id]) => id).sort()).toEqual(['orphan', 'plain']);
    expect((store.getState().archivedByWorkspace[WS] ?? []).map((item) => item.id).sort()).toEqual([
      'orphan',
      'plain',
    ]);
  });

  it('已归档的 Bot 会话取消归档后回到 Bot 分区，不在工作区列表里重复；群会话归档前后均保留群标识', async () => {
    const chat = { pluginId: 'p', chatId: 'c' };
    const { store } = setup([
      session('mine', { bot: { id: custom.id }, archivedAt: 30 }),
      session('group', { bot: { id: assistant.id, chat }, archivedAt: 30 }),
    ]);
    await store.getState().loadSessions(WS);
    expect(sessionsOfBot(store.getState().sessionsByWorkspace, custom.id)).toEqual([]);
    expect(
      sessionsOfBot(store.getState().archivedByWorkspace, custom.id).map((item) => item.id)
    ).toEqual(['mine']);
    expect(
      sessionsOfBot(store.getState().archivedByWorkspace, assistant.id).map((item) => item.id)
    ).toEqual(['group']);
    expect(workspaceSessions(store.getState().archivedByWorkspace[WS] ?? [], botIds)).toEqual([]);
    expect(isGroupSession(findSession(store.getState(), 'group'))).toBe(true);

    await store.getState().unarchiveSession('mine');
    await store.getState().unarchiveSession('group');

    const state = store.getState();
    expect(sessionsOfBot(state.sessionsByWorkspace, custom.id).map((item) => item.id)).toEqual([
      'mine',
    ]);
    expect(sessionsOfBot(state.sessionsByWorkspace, assistant.id).map((item) => item.id)).toEqual([
      'group',
    ]);
    expect(sessionsOfBot(state.archivedByWorkspace, custom.id)).toEqual([]);
    expect(sessionsOfBot(state.archivedByWorkspace, assistant.id)).toEqual([]);
    expect(workspaceSessions(state.sessionsByWorkspace[WS] ?? [], botIds)).toEqual([]);
    expect(state.archivedByWorkspace[WS]).toEqual([]);
    expect(isGroupSession(findSession(state, 'group'))).toBe(true);
  });
});
