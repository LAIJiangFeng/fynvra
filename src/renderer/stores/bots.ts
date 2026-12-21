import type { Bot, BotSchedule } from '@fynvra/core';
import { errorMessage } from '@shared/guards';
import type { BotsView } from '@shared/types/bots';
import { create } from 'zustand';
import { translate } from '../i18n';
import { confirmDialog, messageBox } from '../lib/appDialog';
import { useSessionsStore } from './sessions';
import { useWorkspacesStore } from './workspaces';

export interface BotsState {
  /** Main 给的视图；null = 还没读到 */
  view: BotsView | null;
  /** 读取失败的原因 */
  error: string | null;
  /** 全部 Bot 的定时任务列表 */
  schedules: BotSchedule[];
  /** 读取定时任务失败的原因 */
  schedulesError: string | null;
  /** 侧栏里的 Bot 分区是否展开（只在内存里保存，默认展开） */
  sectionOpen: boolean;
  /** 侧栏里展开了会话列表的 Bot */
  expanded: Readonly<Record<string, boolean>>;
  refresh(): Promise<void>;
  refreshSchedules(): Promise<void>;
  toggleSection(open?: boolean): void;
  toggle(botId: string, open?: boolean): void;
}

const api = window.fynvra.bots;

/** IPC 调用抛错时也收成 `{ ok: false, error }`，调用方统一按结果提示 */
export async function callBots<T extends { ok: boolean }>(
  call: (botsApi: typeof api) => Promise<T>
): Promise<T | { ok: false; error: string }> {
  try {
    return await call(api);
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

let requestSeq = 0;
let schedulesRequestSeq = 0;

export const useBotsStore = create<BotsState>()((set) => ({
  view: null,
  error: null,
  schedules: [],
  schedulesError: null,
  sectionOpen: true,
  expanded: {},

  async refresh() {
    const request = ++requestSeq;
    const schedulesRequest = ++schedulesRequestSeq;
    const [result, schedulesResult] = await Promise.all([
      callBots((botsApi) => botsApi.list()),
      callBots((botsApi) => botsApi.listSchedules()),
    ]);
    // 过期回包丢弃
    if (request !== requestSeq) return;
    set((state) => ({
      ...(result.ok ? { view: result.view, error: null } : { error: result.error }),
      ...(schedulesRequest === schedulesRequestSeq
        ? schedulesResult.ok
          ? { schedules: schedulesResult.schedules, schedulesError: null }
          : { schedulesError: schedulesResult.error }
        : {
            schedules: state.schedules,
            schedulesError: state.schedulesError,
          }),
    }));
  },

  async refreshSchedules() {
    const request = ++schedulesRequestSeq;
    const result = await callBots((botsApi) => botsApi.listSchedules());
    if (request !== schedulesRequestSeq) return;
    set(
      result.ok
        ? { schedules: result.schedules, schedulesError: null }
        : { schedulesError: result.error }
    );
  },

  toggleSection(open) {
    set((state) => {
      const next = open ?? !state.sectionOpen;
      return next === state.sectionOpen ? state : { sectionOpen: next };
    });
  },

  toggle(botId, open) {
    set((state) => ({
      expanded: { ...state.expanded, [botId]: open ?? state.expanded[botId] !== true },
    }));
  },
}));

/** 弹窗确认后删除指定 Bot；取消或失败时返回 false，失败时弹窗提示 */
export async function confirmRemoveBot(
  bot: Pick<Bot, 'id' | 'name' | 'workspaceId'>
): Promise<boolean> {
  const workspace = bot.workspaceId
    ? useWorkspacesStore.getState().workspaces.find((item) => item.id === bot.workspaceId)
    : undefined;
  const confirmed = await confirmDialog({
    message: translate('bots.removeConfirm', { name: bot.name }),
    detail: workspace?.hidden
      ? translate('bots.removeStandaloneDetail')
      : translate('bots.removeDetail'),
    confirmLabel: translate('bots.remove'),
    destructive: true,
  });
  if (!confirmed) return false;
  const result = await callBots((botsApi) => botsApi.remove(bot.id));
  if (!result.ok) {
    void messageBox({
      type: 'error',
      title: translate('bots.actionFailed'),
      message: result.error,
      buttons: [translate('common.close')],
    });
  }
  void useBotsStore.getState().refresh();
  return result.ok;
}

/** 打开或新建 Bot 桌面会话：展开 Bot、必要时刷新隐藏工作区列表并选中会话 */
export async function startBotSession(
  botId: string,
  { fresh }: { fresh: boolean }
): Promise<boolean> {
  const result = await callBots((botsApi) =>
    fresh ? botsApi.newSession(botId) : botsApi.openSession(botId)
  );
  if (!result.ok) {
    void messageBox({
      type: 'error',
      title: translate('bots.openFailed'),
      message: result.error,
      buttons: [translate('common.close')],
    });
    return false;
  }
  useBotsStore.getState().toggle(botId, true);
  const { session } = result;
  if (!useWorkspacesStore.getState().workspaces.some((item) => item.id === session.workspaceId)) {
    await useWorkspacesStore.getState().refresh();
  }
  const sessions = useSessionsStore.getState();
  await sessions.loadSessions(session.workspaceId);
  await sessions.selectSession(session.id, session.workspaceId);
  return true;
}

api.onChanged(() => {
  void useBotsStore.getState().refresh();
});
void useBotsStore.getState().refresh();
