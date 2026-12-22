import { type Bot, defaultBotConfig } from '@fynvra/core';
import type { BotsView } from '@shared/types/bots';
import type { SessionSummary } from '@shared/types/chat';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { workspaceSessions } from './botView';
import { useBotIds } from './useBotIds';

type BotsSlice = { view: BotsView | null; error: string | null };

const data = vi.hoisted(() => ({ state: { view: null, error: null } as BotsSlice }));
// 真实的 store 模块加载时会碰 window.fynvra：换成按 selector 读给定状态
vi.mock('@/stores/bots', () => ({
  useBotsStore: (select: (state: BotsSlice) => unknown) => select(data.state),
}));

function session(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    workspaceId: 'ws',
    roleId: 'general',
    title: id,
    cwd: '/tmp',
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    approvalMode: 'auto-edits',
    ...extra,
  };
}

const custom: Bot = { id: 'b1', name: 'Reviewer', config: defaultBotConfig(), workspaceId: 'ws' };
const view = (bots: Bot[]): BotsView => ({ bots, chats: [], candidates: [], connectors: [] });
const list = [
  session('plain'),
  session('mine', { bot: { id: 'b1' } }),
  session('orphan', { bot: { id: 'gone' } }),
];

/** 把 useBotIds 的结果交给 onIds */
function Probe({ onIds }: { onIds: (ids: ReadonlySet<string> | null) => void }) {
  onIds(useBotIds());
  return null;
}

/** 按给定的 Bot 读取状态跑一次 useBotIds，返回工作区会话列表里显示的会话 */
function shownWhen(state: BotsSlice): string[] {
  data.state = state;
  const seen: Array<ReadonlySet<string> | null> = [];
  renderToStaticMarkup(<Probe onIds={(ids) => seen.push(ids)} />);
  expect(seen).toHaveLength(1);
  return workspaceSessions(list, seen[0] ?? null).map((item) => item.id);
}

describe('useBotIds：Bot 列表的读取状态决定工作区列表里藏哪些会话', () => {
  it('还没读到：先藏起带 bot 的会话，读到或失败后再归位', () => {
    expect(shownWhen({ view: null, error: null })).toEqual(['plain']);
  });

  it('从没读到就失败：按没有 Bot 处理，带 bot 的会话全部回到工作区列表', () => {
    expect(shownWhen({ view: null, error: 'boom' })).toEqual(['plain', 'mine', 'orphan']);
  });

  it('读到后：只藏仍存在的 Bot 的会话，Bot 已删的回到工作区列表', () => {
    expect(shownWhen({ view: view([custom]), error: null })).toEqual(['plain', 'orphan']);
  });

  it('读到过、之后刷新失败：沿用上次的 Bot 列表，会话不在两边来回跳', () => {
    expect(shownWhen({ view: view([custom]), error: 'boom' })).toEqual(['plain', 'orphan']);
  });
});
