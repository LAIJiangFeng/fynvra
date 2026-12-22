import { type Bot, type BotChat, type BotSchedule, defaultBotConfig } from '@fynvra/core';
import type { BotsView } from '@shared/types/bots';
import { parseHTML } from 'linkedom';
import type { ReactNode } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';
import { BotSchedulesDialog } from './BotSchedulesDialog';
import { ScheduleForm } from './BotSchedulesPanel';
import { buildScheduleSaveInput, formatScheduleSummary, initialScheduleForm } from './scheduleView';

const data = vi.hoisted(() => ({
  view: null as BotsView | null,
  schedules: [] as BotSchedule[],
  savedPayloads: [] as unknown[],
}));

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
vi.mock('@/hooks/useNow', () => ({ useNow: () => 1_700_000_000_000 }));
vi.mock('@/lib/appDialog', () => ({ confirmDialog: vi.fn(async () => true) }));
vi.mock('@/stores/bots', () => {
  const state = () => ({
    view: data.view,
    schedules: data.schedules,
    schedulesError: null,
    refreshSchedules: vi.fn(async () => {}),
    toggle: vi.fn(),
  });
  const useBotsStore = (select: (value: ReturnType<typeof state>) => unknown) => select(state());
  useBotsStore.getState = state;
  return {
    useBotsStore,
    callBots: vi.fn(
      async (fn: (api: { saveSchedule: (input: unknown) => Promise<{ ok: true }> }) => unknown) =>
        fn({
          saveSchedule: async (input: unknown) => {
            data.savedPayloads.push(input);
            return { ok: true as const };
          },
        })
    ),
  };
});
vi.mock('@/stores/sessions', () => ({
  findSession: vi.fn(),
  useSessionsStore: { getState: () => ({ loadSessions: vi.fn(), selectSession: vi.fn() }) },
}));
vi.mock('@/stores/workspaces', () => ({
  useWorkspacesStore: { getState: () => ({ workspaces: [], refresh: vi.fn(async () => {}) }) },
}));
vi.mock('@/components/ui/dialog', async () => {
  const { createElement } = await import('react');
  const pass = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    Dialog: pass,
    DialogContent: pass,
    DialogFooter: pass,
    DialogHeader: pass,
    DialogTitle: pass,
  };
});

const bot: Bot = {
  id: 'b1',
  name: '早报 Bot',
  config: defaultBotConfig(),
  workspaceId: 'ws-1',
};

beforeEach(() => {
  data.view = {
    bots: [bot],
    chats: [],
    candidates: [],
    connectors: [],
  };
  data.schedules = [];
  data.savedPayloads = [];
});

describe('scheduleView 纯逻辑', () => {
  it('formatScheduleSummary 按类型输出可读摘要', () => {
    const t = translatorOf('zh-CN');
    expect(formatScheduleSummary({ kind: 'daily', time: '09:00' }, t)).toBe('每天 09:00');
    expect(
      formatScheduleSummary({ kind: 'daily', time: '09:00', weekdays: [1, 2, 3, 4, 5] }, t)
    ).toBe('每个工作日 09:00');
    expect(formatScheduleSummary({ kind: 'daily', time: '17:30', weekdays: [5] }, t)).toBe(
      '每周五 17:30'
    );
    expect(formatScheduleSummary({ kind: 'interval', minutes: 60 }, t)).toBe('每 60 分钟');
  });

  it('buildScheduleSaveInput 构造提交载荷且拒绝不合法输入', () => {
    const form = {
      ...initialScheduleForm(),
      name: ' 每日总结 ',
      prompt: '汇总工作',
      mode: 'weekdays' as const,
      time: '09:00',
    };
    expect(buildScheduleSaveInput('b1', form)).toEqual({
      botId: 'b1',
      name: '每日总结',
      prompt: '汇总工作',
      when: { kind: 'daily', time: '09:00', weekdays: [1, 2, 3, 4, 5] },
      deliver: { desktop: true, chats: [] },
      enabled: true,
    });
    expect(buildScheduleSaveInput('b1', { ...form, name: '   ' })).toBeNull();
    expect(buildScheduleSaveInput('b1', { ...form, mode: 'weekly', weekdays: [] })).toBeNull();
    expect(buildScheduleSaveInput('b1', { ...form, mode: 'interval', minutes: '1' })).toMatchObject(
      {
        when: { kind: 'interval', minutes: 1 },
      }
    );
    expect(
      buildScheduleSaveInput('b1', { ...form, mode: 'interval', minutes: '1441' })
    ).toMatchObject({
      when: { kind: 'interval', minutes: 1441 },
    });
    for (const invalidMinutes of ['', '   ', '0', '-1', '1.5', '525601']) {
      expect(
        buildScheduleSaveInput('b1', { ...form, mode: 'interval', minutes: invalidMinutes })
      ).toBeNull();
    }
  });
});

describe('BotSchedulesDialog', () => {
  it('渲染计划列表、频率摘要、运行结果与底部无人值守提示；编辑表单只列出当前 Bot 已加入的群', () => {
    const chats: BotChat[] = [
      { pluginId: 'feishu', chatId: 'c1', type: 'group', title: '研发群', botIds: ['b1', 'b2'] },
      { pluginId: 'feishu', chatId: 'c2', type: 'group', title: '其他群', botIds: ['b2'] },
    ];
    data.view = { bots: [bot], chats, candidates: [], connectors: [] };
    data.schedules = [
      {
        id: 's1',
        botId: 'b1',
        name: '每日汇总',
        prompt: '总结',
        when: { kind: 'daily', time: '09:00', weekdays: [1, 2, 3, 4, 5] },
        deliver: { desktop: true, chats: [] },
        enabled: true,
        lastRunAt: 1_700_000_000_000 - 120_000,
        lastStatus: 'ok',
        lastSessionId: 'sess-1',
      },
    ];
    const html = renderToStaticMarkup(<BotSchedulesDialog bot={bot} onClose={() => {}} />);
    expect(html).toContain('定时任务 · 早报 Bot');
    expect(html).toContain('每日汇总');
    expect(html).toContain('每个工作日 09:00');
    expect(html).toContain('成功');
    expect(html).toContain('打开这次会话');
    expect(html).toContain('Fynvra 运行时才会执行，错过的不补跑；需要审批的操作会被跳过');

    // 验证 ScheduleForm 表单：未开群聊时隐藏推送到群选项，只保留桌面通知；开启群聊后只展示当前 Bot 已加入的群「研发群」
    const noGroupFormHtml = renderToStaticMarkup(
      <ScheduleForm
        botId={bot.id}
        groupsEnabled={false}
        editing={null}
        embedded={false}
        chats={chats.filter((chat) => chat.botIds.includes(bot.id))}
        connectors={[{ pluginId: 'feishu', name: 'Connector' }]}
        onBack={() => {}}
        onSaved={() => {}}
      />
    );
    expect(noGroupFormHtml).toContain('桌面通知');
    expect(noGroupFormHtml).not.toContain('群 / 私聊');
    expect(noGroupFormHtml).not.toContain('研发群');

    const formHtml = renderToStaticMarkup(
      <ScheduleForm
        botId={bot.id}
        groupsEnabled
        editing={null}
        embedded={false}
        chats={chats.filter((chat) => chat.botIds.includes(bot.id))}
        connectors={[{ pluginId: 'feishu', name: 'Connector' }]}
        onBack={() => {}}
        onSaved={() => {}}
      />
    );
    expect(formHtml).toContain('研发群');
    expect(formHtml).not.toContain('其他群');

    // 间隔模式：min/max 跟随常量且不再显示「15–1440 分钟」提示
    const intervalHtml = renderToStaticMarkup(
      <ScheduleForm
        botId={bot.id}
        groupsEnabled={false}
        editing={{
          id: 's-int',
          botId: bot.id,
          name: '高频',
          prompt: 'tick',
          when: { kind: 'interval', minutes: 1 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        }}
        embedded={false}
        chats={[]}
        connectors={[]}
        onBack={() => {}}
        onSaved={() => {}}
      />
    );
    expect(intervalHtml).toContain('min="1"');
    expect(intervalHtml).toContain('max="525600"');
    expect(intervalHtml).not.toContain('15–1440');
    expect(intervalHtml).not.toContain('15-1440');
  });

  it('未开群聊时编辑已有计划：界面不显示推送到群，但保存时保留原有群推送目标', async () => {
    const existing: BotSchedule = {
      id: 's1',
      botId: 'b1',
      name: '每日汇总',
      prompt: '总结',
      when: { kind: 'daily', time: '09:00' },
      deliver: { desktop: true, chats: [{ pluginId: 'feishu', chatId: 'c1' }] },
      enabled: true,
    };
    const chats: BotChat[] = [
      { pluginId: 'feishu', chatId: 'c1', type: 'group', title: '研发群', botIds: ['b1'] },
    ];
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const globals = globalThis as Record<string, unknown>;
    const previous = {
      window: globals.window,
      document: globals.document,
      HTMLElement: globals.HTMLElement,
      Element: globals.Element,
      Node: globals.Node,
    };
    globals.window = window;
    globals.document = window.document;
    globals.HTMLElement = window.HTMLElement;
    globals.Element = window.Element;
    globals.Node = window.Node;
    const container = window.document.getElementById('root');
    if (!container) throw new Error('missing root');
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <ScheduleForm
            botId="b1"
            groupsEnabled={false}
            editing={existing}
            embedded={false}
            chats={chats}
            connectors={[{ pluginId: 'feishu', name: 'Connector' }]}
            onBack={() => {}}
            onSaved={() => {}}
          />
        );
      });
      expect(container.innerHTML).not.toContain('群 / 私聊');
      const form = container.querySelector('form');
      await act(async () => {
        form?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
      expect(data.savedPayloads).toEqual([
        {
          id: 's1',
          botId: 'b1',
          name: '每日汇总',
          prompt: '总结',
          when: { kind: 'daily', time: '09:00' },
          deliver: { desktop: true, chats: [{ pluginId: 'feishu', chatId: 'c1' }] },
          enabled: true,
        },
      ]);
    } finally {
      act(() => {
        root.unmount();
      });
      Object.assign(globals, previous);
    }
  });
});
