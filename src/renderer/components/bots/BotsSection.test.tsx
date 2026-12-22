import { type Bot, type BotChat, defaultBotConfig } from '@fynvra/core';
import type { BotsView } from '@shared/types/bots';
import type { SessionSummary } from '@shared/types/chat';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';
import { BotsSection } from './BotsSection';
import { knownBotIds, workspaceSessions } from './botView';

type Row = { session: SessionSummary; title?: string };
type ArchivedToggleProps = {
  count: number;
  open: boolean;
  onToggle: () => void;
  onRemoveAll?: () => void;
};
type ButtonRecord = {
  'aria-label'?: string;
  disabled?: boolean;
  onClick?: () => void;
};

const data = vi.hoisted(() => ({
  view: null as BotsView | null,
  sectionOpen: true,
  expanded: {} as Record<string, boolean>,
  workspaces: [] as Array<{ id: string; name: string; hidden?: true }>,
  lists: {} as Record<string, SessionSummary[]>,
  archivedLists: {} as Record<string, SessionSummary[]>,
  bulkByWorkspace: {} as Record<
    string,
    { kind: 'archive' | 'remove'; done: number; total: number }
  >,
  botIds: null as ReadonlySet<string> | null,
  loadSessions: vi.fn(async (_workspaceId: string) => {}),
  archiveIdle: vi.fn(async (_workspaceId: string, _onlyIds?: readonly string[]) => ({
    done: 0,
    failed: 0,
  })),
  requestRemove: vi.fn((_workspaceId: string, _sessionIds: readonly string[]) => {}),
  showBotConfig: vi.fn(),
  rows: [] as Row[],
  archivedToggles: [] as ArchivedToggleProps[],
  buttons: [] as ButtonRecord[],
  owns: null as ((sessionId: string) => boolean) | null,
  menuHandlers: [] as Array<{ label: string; onClick?: () => void }>,
}));
// 服务端渲染不跑 effect：改成渲染时就地执行，用来验证展开 Bot 时的补加载
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useEffect: (effect: () => void) => {
      effect();
    },
  };
});
vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
// 真实的 store 模块加载时会碰 window.fynvra：只给分区读到的字段
vi.mock('@/stores/bots', () => {
  const state = () => ({
    view: data.view,
    error: null,
    sectionOpen: data.sectionOpen,
    expanded: data.expanded,
    toggleSection: () => {},
    toggle: () => {},
    refresh: async () => {},
  });
  const useBotsStore = (select: (value: ReturnType<typeof state>) => unknown) => select(state());
  useBotsStore.getState = state;
  return {
    useBotsStore,
    confirmRemoveBot: vi.fn(async () => false),
    startBotSession: vi.fn(async () => true),
  };
});
vi.mock('@/components/ui/dropdown-menu', async () => {
  const { createElement } = await import('react');
  type Props = { children?: ReactNode; onClick?: () => void };
  return {
    DropdownMenu: ({ children }: Props) => createElement('div', null, children),
    DropdownMenuTrigger: ({ children }: Props) =>
      createElement('button', { type: 'button' }, children),
    DropdownMenuContent: ({ children }: Props) => createElement('ul', null, children),
    DropdownMenuItem: ({ children, onClick }: Props) => {
      const label = Array.isArray(children)
        ? children.filter((item) => typeof item === 'string').join('')
        : typeof children === 'string'
          ? children
          : '';
      data.menuHandlers.push({ label, onClick });
      return createElement('li', { role: 'menuitem' }, children);
    },
    DropdownMenuSeparator: () => null,
  };
});
vi.mock('@/components/settings/settingsViewStore', () => ({
  useSettingsViewStore: {
    getState: () => ({ showBotConfig: data.showBotConfig }),
  },
}));
vi.mock('@/stores/workspaces', () => {
  const state = () => ({ workspaces: data.workspaces, selectedId: 'ws' });
  const useWorkspacesStore = (select: (value: ReturnType<typeof state>) => unknown) =>
    select(state());
  useWorkspacesStore.getState = state;
  return { useWorkspacesStore };
});
vi.mock('@/components/ui/button', async (importOriginal) => {
  const { createElement } = await import('react');
  const actual = await importOriginal<typeof import('@/components/ui/button')>();
  type Props = Parameters<typeof actual.Button>[0];
  return {
    ...actual,
    Button: (props: Props) => {
      data.buttons.push({
        'aria-label': props['aria-label'],
        disabled: props.disabled,
        onClick: props.onClick as (() => void) | undefined,
      });
      return createElement(actual.Button, props);
    },
  };
});
vi.mock('@/stores/sessions', () => {
  const state = () => ({
    sessionsByWorkspace: data.lists,
    archivedByWorkspace: data.archivedLists,
    bulkByWorkspace: data.bulkByWorkspace,
    workspaceId: 'ws',
    activeSessionId: null,
    loadSessions: data.loadSessions,
    archiveIdleSessions: data.archiveIdle,
    requestRemoveSessions: data.requestRemove,
    selectSession: async () => {},
  });
  const useSessionsStore = (select: (value: ReturnType<typeof state>) => unknown) =>
    select(state());
  useSessionsStore.getState = state;
  return { useSessionsStore, selectStatusOf: () => () => 'idle' };
});
vi.mock('@/components/chat/SessionList', () => ({
  SessionRow: (props: Row) => {
    data.rows.push(props);
    return null;
  },
  ArchivedToggle: (props: ArchivedToggleProps) => {
    data.archivedToggles.push(props);
    return null;
  },
  BulkRemoveDialog: ({ owns }: { owns: (sessionId: string) => boolean }) => {
    data.owns = owns;
    return null;
  },
}));
vi.mock('./useBotIds', () => ({ useBotIds: () => data.botIds }));
vi.mock('./BotDialog', () => ({ BotDialog: () => null }));
vi.mock('./BotSchedulesDialog', () => ({ BotSchedulesDialog: () => null }));

const assistant: Bot = { id: 'assistant', name: '小助理', config: defaultBotConfig() };
const custom: Bot = { id: 'b1', name: 'Reviewer', config: defaultBotConfig() };

function session(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    workspaceId: 'ws',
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

beforeEach(() => {
  data.sectionOpen = true;
  data.expanded = {};
  data.workspaces = [{ id: 'ws', name: 'repo' }];
  data.lists = {};
  data.archivedLists = {};
  data.bulkByWorkspace = {};
  data.botIds = null;
  data.loadSessions.mockClear();
  data.archiveIdle.mockClear();
  data.requestRemove.mockClear();
  data.showBotConfig.mockClear();
  data.rows = [];
  data.archivedToggles = [];
  data.buttons = [];
  data.owns = null;
  data.menuHandlers = [];
});

function render(bots: Bot[], chats: BotChat[] = [], Section = BotsSection): string {
  data.view = { bots, chats, candidates: [], connectors: [] };
  return renderToStaticMarkup(<Section />);
}

describe('Bot 分区：统一显示与菜单', () => {
  it('不显示「内置」或「未选工作区」提示，更多菜单包含「配置…」并可跳转 Bot 配置页签，不含「群」入口', () => {
    const html = render([assistant, custom]);
    expect(html).not.toContain(translatorOf('zh-CN')('bots.builtin'));
    expect(html).not.toContain('未选工作区');
    expect(
      data.menuHandlers.some((item) => item.label === translatorOf('zh-CN')('bots.edit'))
    ).toBe(true);
    const configItem = data.menuHandlers.find(
      (item) => item.label === translatorOf('zh-CN')('bots.configure')
    );
    expect(configItem).toBeDefined();
    configItem?.onClick?.();
    expect(data.showBotConfig).toHaveBeenCalledWith('assistant');
    expect(data.menuHandlers.some((item) => item.label === '群')).toBe(false);
  });

  it('专属文件夹 Bot（hidden 工作区或尚无 workspaceId）不显示角色名、「专属文件夹」或私有目录名；绑定了可见项目时副标题只显示项目名', () => {
    const htmlNoWs = render([custom]);
    expect(htmlNoWs).not.toContain('>通用<');
    expect(htmlNoWs).not.toContain('专属文件夹');
    data.workspaces = [
      { id: 'ws', name: 'repo' },
      { id: 'ws-private', name: 'secret-private-dir-name', hidden: true },
    ];
    const htmlHidden = render([{ ...custom, workspaceId: 'ws-private' }]);
    expect(htmlHidden).not.toContain('>通用<');
    expect(htmlHidden).not.toContain('专属文件夹');
    expect(htmlHidden).not.toContain('secret-private-dir-name');
    const htmlBound = render([{ ...custom, workspaceId: 'ws' }]);
    expect(htmlBound).toContain('>repo<');
  });

  it('左栏 Bot 条目显示圆角头像与对应背景色', () => {
    const html = render([
      assistant,
      { ...custom, avatar: { kind: 'preset', id: 'guardian', color: '#26262E' } },
    ]);
    expect(html).toContain('size-8');
    expect(html).toContain('background-color:#26262E');
    expect(html).toContain('<img');
    expect(html).toContain('定时任务…');
  });

  it('开启「允许在群聊里使用」后任意 Bot 副标题显示「可用于群聊」，未开启不显示', () => {
    const normalHtml = render([assistant, custom]);
    expect(normalHtml).not.toContain('可用于群聊');

    const enabledHtml = render([
      { ...assistant, workspaceId: 'ws', groups: true },
      { ...custom, groups: true },
    ]);
    expect(enabledHtml).toContain('repo · 可用于群聊');
    expect(enabledHtml).toContain('>可用于群聊<');
    expect(enabledHtml).not.toContain('通用');
  });
});

describe('Bot 分区：展开后的会话', () => {
  const chat = { pluginId: 'p', chatId: 'c' };
  const t = translatorOf('zh-CN');
  const plain = session('plain');
  const mine = session('mine', { bot: { id: 'b1' } });
  const orphan = session('orphan', { bot: { id: 'gone' } });
  const group = session('group', { bot: { id: 'assistant', chat } });
  const archivedPlain = session('archivedPlain', { archivedAt: 30 });
  const archivedMine = session('archivedMine', { bot: { id: 'b1' }, archivedAt: 30 });
  const archivedOrphan = session('archivedOrphan', { bot: { id: 'gone' }, archivedAt: 30 });
  const archivedGroup = session('archivedGroup', {
    bot: { id: 'assistant', chat },
    archivedAt: 30,
  });

  it('展开的 Bot 用会话行列出它在各工作区的会话，最近的在前；群会话按群名显示，群已移除时用会话标题', () => {
    data.lists = {
      ws: [
        plain,
        session('older', { bot: { id: 'b1' }, updatedAt: 1 }),
        session('known', { bot: { id: 'assistant', chat }, updatedAt: 3 }),
        session('removed', {
          bot: { id: 'assistant', chat: { pluginId: 'p', chatId: 'gone' } },
          updatedAt: 2,
        }),
      ],
      old: [session('newer', { workspaceId: 'old', bot: { id: 'b1' }, updatedAt: 5 })],
    };
    data.expanded = { assistant: true, b1: true };
    render(
      [assistant, custom],
      [{ ...chat, type: 'group', title: '研发群', botIds: ['assistant'] }]
    );
    expect(data.rows.map((row) => [row.session.id, row.title])).toEqual([
      ['known', '研发群'],
      ['removed', 'removed'],
      ['newer', 'newer'],
      ['older', 'older'],
    ]);
  });

  it('删除确认框只开一个：Bot 分区接管的未归档与已归档会话恰好是工作区列表不显示的（Bot 列表读到前后都是）', () => {
    const activeList = [plain, mine, orphan, group];
    const archivedList = [archivedPlain, archivedMine, archivedOrphan, archivedGroup];
    const all = [...activeList, ...archivedList];
    data.lists = { ws: activeList };
    data.archivedLists = { ws: archivedList };
    const owned = () => all.filter((item) => data.owns?.(item.id)).map((item) => item.id);
    for (const botIds of [knownBotIds([assistant, custom]), null]) {
      data.botIds = botIds;
      render([assistant, custom]);
      const shown = workspaceSessions(all, botIds).map((item) => item.id);
      expect(owned()).toEqual(all.map((item) => item.id).filter((id) => !shown.includes(id)));
    }
    data.botIds = knownBotIds([assistant, custom]);
    render([assistant, custom]);
    expect(owned()).toEqual(['mine', 'group', 'archivedMine', 'archivedGroup']);
  });

  it('一键归档闲置会话：按工作区分组传该 Bot 的未归档会话 id，不含别的 Bot 和普通会话', () => {
    const b1Ws1 = session('b1-ws1', { bot: { id: 'b1' }, updatedAt: 10 });
    const b1Ws2 = session('b1-ws2', { workspaceId: 'ws2', bot: { id: 'b1' }, updatedAt: 20 });
    data.lists = {
      ws: [plain, group, b1Ws1],
      ws2: [b1Ws2, session('other-ws2', { workspaceId: 'ws2', bot: { id: 'assistant' } })],
    };
    data.expanded = { b1: true };
    render([assistant, custom]);

    const btn = data.buttons.find((item) => item['aria-label'] === t('sessions.bulk.archiveIdle'));
    expect(btn?.disabled).toBe(false);
    btn?.onClick?.();

    expect(data.archiveIdle).toHaveBeenCalledTimes(2);
    expect(data.archiveIdle).toHaveBeenCalledWith('ws2', ['b1-ws2']);
    expect(data.archiveIdle).toHaveBeenCalledWith('ws', ['b1-ws1']);
  });

  it('归档会话与批量操作状态：有归档时显示折叠区、不显示空提示；删除全部已归档只传该 Bot 的 id；任一所在工作区批量中则禁用', () => {
    const a1 = session('a1', { bot: { id: 'b1' }, archivedAt: 10 });
    const a2 = session('a2', { workspaceId: 'ws2', bot: { id: 'b1' }, archivedAt: 40 });
    data.lists = { ws: [plain] };
    data.archivedLists = {
      ws: [archivedPlain, a1, archivedGroup],
      ws2: [a2],
    };
    data.expanded = { b1: true };
    const html = render([assistant, custom]);

    // 只有归档会话、没有未归档会话时：不显示「还没有会话」，「归档闲置会话」禁用，底部显示「已归档」
    expect(html).not.toContain(t('bots.noSessions'));
    const archiveBtn = data.buttons.find(
      (item) => item['aria-label'] === t('sessions.bulk.archiveIdle')
    );
    expect(archiveBtn?.disabled).toBe(true);
    expect(data.archivedToggles).toHaveLength(1);
    expect(data.archivedToggles[0]?.count).toBe(2);
    expect(data.archivedToggles[0]?.open).toBe(false);
    data.archivedToggles[0]?.onRemoveAll?.();
    expect(data.requestRemove).toHaveBeenCalledWith('ws2', ['a2', 'a1']);

    // 不相关工作区在跑批量操作时不受影响
    data.buttons = [];
    data.archivedToggles = [];
    data.bulkByWorkspace = { other: { kind: 'remove', done: 0, total: 1 } };
    render([assistant, custom]);
    expect(data.archivedToggles[0]?.onRemoveAll).toBeDefined();

    // 该 Bot 会话所在的任一工作区在 bulkByWorkspace 里时禁用全部已归档删除与一键归档
    data.buttons = [];
    data.archivedToggles = [];
    data.lists = { ws: [mine] };
    data.bulkByWorkspace = { ws2: { kind: 'remove', done: 0, total: 1 } };
    render([assistant, custom]);
    expect(
      data.buttons.find((item) => item['aria-label'] === t('sessions.bulk.archiveIdle'))?.disabled
    ).toBe(true);
    expect(data.archivedToggles[0]?.onRemoveAll).toBeUndefined();

    // 未归档与已归档都为空时才显示「还没有会话」，不显示「已归档」
    data.lists = {};
    data.archivedLists = {};
    data.bulkByWorkspace = {};
    data.archivedToggles = [];
    const emptyHtml = render([assistant, custom]);
    expect(emptyHtml).toContain(t('bots.noSessions'));
    expect(data.archivedToggles).toHaveLength(0);
  });

  // 放在最后：补加载的标记是模块级的（整个应用只做一次），这里换一份新加载的模块
  it('首次展开时补加载还没加载过的工作区，只加载一次；工作区还没读到时等读到再加载，加载失败不重试', async () => {
    vi.resetModules();
    const { BotsSection: Fresh } = await import('./BotsSection');
    const loads = (workspaceId: string) =>
      data.loadSessions.mock.calls.filter(([id]) => id === workspaceId).length;
    data.lists = { ws: [] };
    data.workspaces = [];

    render([custom], [], Fresh);
    expect(data.loadSessions).not.toHaveBeenCalled();

    // 展开了，但工作区列表还没读到
    data.expanded = { b1: true };
    render([custom], [], Fresh);
    expect(data.loadSessions).not.toHaveBeenCalled();

    // 读到后补加载没加载过的（含 hidden 私有工作区）；已加载过的 ws 不重拉
    data.workspaces = [
      { id: 'ws', name: 'repo' },
      { id: 'old', name: 'old' },
      { id: 'other', name: 'other', hidden: true },
    ];
    render([custom], [], Fresh);
    expect([loads('ws'), loads('old'), loads('other')]).toEqual([0, 1, 1]);

    // 加载失败（列表里仍没有 old / other），再渲染也不重试
    render([custom], [], Fresh);
    render([custom], [], Fresh);
    expect([loads('ws'), loads('old'), loads('other')]).toEqual([0, 1, 1]);
  });
});
