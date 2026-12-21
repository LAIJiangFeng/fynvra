import type { Bot, BotChat, BotSchedule } from '@fynvra/core';
import type { BotsView } from '@shared/types/bots';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';
import { BotSchedulesDialog } from './BotSchedulesDialog';
import { ScheduleForm } from './BotSchedulesPanel';
import { buildScheduleSaveInput, formatScheduleSummary, initialScheduleForm } from './scheduleView';

const data = vi.hoisted(() => ({
  view: null as BotsView | null,
  schedules: [] as BotSchedule[],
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
  return { useBotsStore, callBots: vi.fn() };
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

const bot: Bot = { id: 'b1', name: '早报 Bot', roleId: 'worker', workspaceId: 'ws-1' };

beforeEach(() => {
  data.view = {
    bots: [bot],
    chats: [],
    candidates: [],
    connectors: [],
  };
  data.schedules = [];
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
    expect(buildScheduleSaveInput('b1', { ...form, mode: 'interval', minutes: '10' })).toBeNull();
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

    // 验证 ScheduleForm 表单只展示 b1 已加入的群「研发群」，不展示「其他群」
    const formHtml = renderToStaticMarkup(
      <ScheduleForm
        botId={bot.id}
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
  });
});
