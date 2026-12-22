import type { SessionSummary } from '@shared/types/chat';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';
import { knownBotIds } from '../bots/botView';
import { SessionList, SessionRow } from './SessionList';

type ButtonProps = {
  children?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
  'aria-label'?: string;
};

const data = vi.hoisted(() => ({
  state: {} as object,
  botIds: null as ReadonlySet<string> | null,
  buttons: [] as ButtonProps[],
  archiveIdle: vi.fn(),
}));
vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
// 真实的 store 模块加载时会碰 window：选择器用真的，状态由用例给
vi.mock('@/stores/sessions', async () => {
  const selectors = await import('@/stores/sessions/selectors');
  const useSessionsStore = (select: (state: never) => unknown) => select(data.state as never);
  useSessionsStore.getState = () => data.state;
  return { ...selectors, useSessionsStore };
});
vi.mock('@/components/bots/useBotIds', () => ({ useBotIds: () => data.botIds }));
vi.mock('@/lib/keybindings', () => ({
  SessionSearchButton: () => null,
  SessionSearchInput: () => null,
  useFilteredSessions: (_workspaceId: string, sessions: SessionSummary[]) => sessions,
}));
vi.mock('@/hooks/useNow', () => ({ useNow: () => 0 }));
vi.mock('./NewSessionButton', () => ({ NewSessionButton: () => null }));
vi.mock('./SessionBadges', () => ({ RoleBadge: () => null, StatusDot: () => null }));
vi.mock('./SessionModelBadge', () => ({ SessionModelBadge: () => null }));
// 静态渲染点不了按钮：记下按钮的参数，用例直接调它的 onClick
vi.mock('@/components/ui/button', async () => {
  const { createElement } = await import('react');
  return {
    Button: (props: ButtonProps) => {
      data.buttons.push(props);
      return createElement(
        'button',
        { type: 'button', disabled: props.disabled, 'aria-label': props['aria-label'] },
        props.children
      );
    },
  };
});
// 弹层在服务端渲染不出来：换成带开关标记的容器，只看确认框开没开
vi.mock('@/components/ui/dialog', async () => {
  const { createElement } = await import('react');
  type Props = { children?: ReactNode; open?: boolean };
  const pass = ({ children }: Props) => createElement('div', null, children);
  return {
    Dialog: ({ open, children }: Props) =>
      createElement('div', { 'data-dialog': open ? 'open' : 'closed' }, open ? children : null),
    DialogClose: pass,
    DialogContent: pass,
    DialogDescription: pass,
    DialogFooter: pass,
    DialogHeader: pass,
    DialogTitle: pass,
  };
});

const WS = 'ws';
const t = translatorOf('zh-CN');
const chat = { pluginId: 'p', chatId: 'c' };

function session(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    workspaceId: WS,
    roleId: 'general',
    title: id,
    cwd: '/repo',
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    approvalMode: 'auto-edits',
    ...extra,
  };
}

const plain = session('plain');
const orphan = session('orphan', { bot: { id: 'gone' } });
const mine = session('mine', { bot: { id: 'b1' } });
const group = session('group', { bot: { id: 'assistant', chat } });
const archivedPlain = session('archivedPlain', { archivedAt: 30 });
const archivedOrphan = session('archivedOrphan', { bot: { id: 'gone' }, archivedAt: 30 });
const archivedMine = session('archivedMine', { bot: { id: 'b1' }, archivedAt: 30 });
const archivedGroup = session('archivedGroup', { bot: { id: 'assistant', chat }, archivedAt: 30 });

/** 工作区 ws 的 store 状态：未归档 / 已归档两份列表，可带一条待确认的删除 */
function setState(
  sessions: SessionSummary[],
  archived: SessionSummary[] = [],
  pendingRemoval: string | null = null
) {
  data.buttons = [];
  data.archiveIdle.mockClear();
  data.state = {
    sessionsByWorkspace: { [WS]: sessions },
    archivedByWorkspace: { [WS]: archived },
    listErrors: {},
    runtimeBySession: {},
    bulkByWorkspace: {},
    pendingRemoval: pendingRemoval && {
      workspaceId: WS,
      sessionIds: [pendingRemoval],
      blocked: [],
    },
    workspaceId: WS,
    activeSessionId: null,
    loadSessions: async () => {},
    archiveIdleSessions: data.archiveIdle,
    archiveSessions: async () => ({ done: 0, failed: 0 }),
    requestRemoveSessions: () => {},
    confirmRemoveSessions: async () => ({ done: 0, failed: 0 }),
    cancelRemoveSessions: () => {},
    selectSession: async () => {},
    archiveSession: async () => ({ ok: true }),
    unarchiveSession: async () => ({ ok: true }),
  };
}

/** 渲染工作区 ws 的会话列表；仍存在的 Bot 是小助理和 b1 */
function renderList(): string {
  data.botIds = knownBotIds([
    { id: 'assistant', name: '小助理' },
    { id: 'b1', name: 'Reviewer' },
  ]);
  return renderToStaticMarkup(<SessionList workspaceId={WS} />);
}

describe('工作区会话列表里的 Bot 会话', () => {
  it('「归档闲置会话」只交给 store 列表里看得见的会话：Bot 已删的算，仍存在的 Bot 的不算', () => {
    setState([plain, orphan, mine, group]);
    renderList();
    data.buttons
      .find((props) => props['aria-label'] === t('sessions.bulk.archiveIdle'))
      ?.onClick?.();
    expect(data.archiveIdle).toHaveBeenCalledWith(WS, ['plain', 'orphan']);
  });

  it('删除确认框：这里接管工作区显示的会话（含 Bot 已删的未归档与已归档会话）；仍存在 Bot 的未归档与已归档会话都归 Bot 分区', () => {
    const opened = (sessionId: string) => {
      setState(
        [plain, orphan, mine, group],
        [archivedPlain, archivedOrphan, archivedMine, archivedGroup],
        sessionId
      );
      return renderList().includes('data-dialog="open"');
    };
    expect(
      [
        'plain',
        'orphan',
        'mine',
        'group',
        'archivedPlain',
        'archivedOrphan',
        'archivedMine',
        'archivedGroup',
      ].filter(opened)
    ).toEqual(['plain', 'orphan', 'archivedPlain', 'archivedOrphan']);
  });

  it('工作区列表只包含普通和已删 Bot 的已归档会话：只有仍存在 Bot 的已归档会话时禁用选择模式', () => {
    setState([], [archivedMine, archivedGroup]);
    renderList();
    expect(
      data.buttons.find((props) => props['aria-label'] === t('sessions.bulk.select'))?.disabled
    ).toBe(true);

    setState([], [archivedMine, archivedOrphan]);
    renderList();
    expect(
      data.buttons.find((props) => props['aria-label'] === t('sessions.bulk.select'))?.disabled
    ).toBe(false);
  });
});

describe('会话行（工作区列表和 Bot 分区共用）', () => {
  /** 渲染一行，返回它的标记文字与悬停操作 */
  function row(item: SessionSummary, title?: string) {
    const archived = item.archivedAt !== undefined;
    setState(archived ? [] : [item], archived ? [item] : []);
    const html = renderToStaticMarkup(<SessionRow session={item} title={title} />);
    return {
      html,
      badges: [...html.matchAll(/<span data-slot="badge"[^>]*>([^<]*)<\/span>/g)].map(
        ([, text]) => text
      ),
      actions: data.buttons.map((props) => props['aria-label']),
    };
  }

  it('Bot 的会话带「Bot」标记，群会话（含已归档的）带「群」标记，普通会话不带', () => {
    expect(row(mine).badges).toEqual([t('bots.title')]);
    expect(row(group).badges).toEqual([t('bots.group')]);
    expect(row(archivedGroup).badges).toEqual([t('bots.group')]);
    expect(row(plain).badges).toEqual([]);
  });

  it('Bot 会话和普通会话一样能归档、删除，已归档的能恢复；运行中的不给', () => {
    expect(row(mine).actions).toEqual([t('sessions.archive'), t('sessions.remove')]);
    expect(row(archivedMine).actions).toEqual([t('sessions.unarchive'), t('sessions.remove')]);
    expect(row({ ...mine, status: 'running' }).actions).toEqual([]);
  });

  it('传了标题（Bot 分区里群会话的群名）就显示它，没传显示会话标题', () => {
    expect(row(group, '研发群').html).toContain('>研发群<');
    expect(row(group).html).toContain('>group<');
  });
});
