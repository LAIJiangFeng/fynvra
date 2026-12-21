import { useSettingsViewStore } from '../../components/settings/settingsViewStore';
import { getSessionsApi } from '../../lib/api/sessions';
import { diffTabsStoreFor } from '../diffTabs';
import { connectFilesAutoRefresh, filesStoreFor } from '../files';
import { useTerminalsStore } from '../terminals';
import { useWorkspacesStore } from '../workspaces';
import {
  ensureWorkspaceTabs,
  markWorkspaceInteraction,
  rememberWorkspaceSession,
  useWorkspaceTabsStore,
} from '../workspaceTabs';
import { connectSessionsStore, createSessionsStore } from './createSessionsStore';
import { findSession } from './selectors';

export type {
  FileRejection,
  ImageRejection,
  QueuedMessage,
  SessionsState,
} from './createSessionsStore';
export type { PendingApproval, SessionRuntime, TimelineMessage, UsageTotals } from './reducer';
export * from './selectors';

// RENDERER_VITE_SESSIONS_MOCK=1 pnpm dev：不接 Main，用内存 mock 演示会话（无需模型 key）
const api = getSessionsApi({ mock: import.meta.env.RENDERER_VITE_SESSIONS_MOCK === '1' });

let restoringSelection = false;
let sessionNavigation = 0;

/** 会话列表、选中、草稿与正文投影；Main 的推送经 reducer 归并。按字段订阅。 */
export const useSessionsStore = createSessionsStore(api, {
  onSelectSession(workspaceId, session): void {
    if (restoringSelection) return;
    rememberWorkspaceSession(workspaceId, useSessionsStore.getState().activeSessionId);
    sessionNavigation++;
    markWorkspaceInteraction(workspaceId);
    const hidden = useWorkspacesStore
      .getState()
      .workspaces.some((workspace) => workspace.id === workspaceId && workspace.hidden);
    // 选中的是 Bot 会话时只切右侧工作区上下文，不展开左侧工作区列表
    useWorkspacesStore
      .getState()
      .select(workspaceId, { expand: session?.bot === undefined && !hidden });
    useTerminalsStore.getState().select(workspaceId, null);
    filesStoreFor(workspaceId, window.fynvra.files).getState().showChat();
  },
});

connectSessionsStore(useSessionsStore, api);
// 任何会话（含派发的 worker）改了文件后自动刷新当前工作区的文件树
connectFilesAutoRefresh(api.onEvent, window, () => useWorkspacesStore.getState().selectedId);
// agent 可能在会话里 git init：同样的触发刷新工作区列表，Main 重新检测 vcs（5 秒内不重复）
let workspacesRefresh: ReturnType<typeof setTimeout> | undefined;
api.onEvent(({ event }) => {
  if (event.type !== 'tool_end' && event.type !== 'agent_settled') return;
  clearTimeout(workspacesRefresh);
  workspacesRefresh = setTimeout(() => void useWorkspacesStore.getState().refresh(), 600);
});
useSessionsStore.subscribe((state, previous) => {
  if (
    state.workspaceId &&
    state.workspaceId === previous.workspaceId &&
    state.activeSessionId !== previous.activeSessionId &&
    !restoringSelection
  )
    rememberWorkspaceSession(state.workspaceId, state.activeSessionId);
});

/** 同步读取最新选择，不让延后的 React effect 用旧工作区覆盖刚点的会话。 */
export function connectSessionsWorkspace(): () => void {
  let current: string | null | undefined;
  let generation = 0;
  const sync = () => {
    const workspaceId = useWorkspacesStore.getState().selectedId;
    if (workspaceId === current) return;
    current = workspaceId;
    const request = ++generation;
    const navigation = sessionNavigation;
    useSessionsStore.getState().setWorkspace(workspaceId);
    if (!workspaceId) return;
    void ensureWorkspaceTabs(workspaceId).then(async () => {
      await useSessionsStore.getState().loadSessions(workspaceId);
      if (
        request !== generation ||
        navigation !== sessionNavigation ||
        useWorkspacesStore.getState().selectedId !== workspaceId ||
        useSessionsStore.getState().activeSessionId
      )
        return;
      const sessionId = useWorkspaceTabsStore.getState().views[workspaceId]?.sessionId;
      if (!sessionId) return;
      const state = useSessionsStore.getState();
      const exists = [
        ...(state.sessionsByWorkspace[workspaceId] ?? []),
        ...(state.archivedByWorkspace[workspaceId] ?? []),
      ].some((session) => session.id === sessionId);
      if (!exists) {
        if (!state.listErrors[workspaceId]) rememberWorkspaceSession(workspaceId, null);
        return;
      }
      // selectSession updates selection synchronously; its later history response cannot show chat.
      restoringSelection = true;
      try {
        void state.selectSession(sessionId, workspaceId);
      } finally {
        restoringSelection = false;
      }
    });
  };
  const unsubscribe = useWorkspacesStore.subscribe(sync);
  sync();
  return () => {
    generation++;
    unsubscribe();
  };
}

// --- notifications ---
// 点了桌面通知：通过与侧栏相同的选择入口同步会话、工作区及文件视图
window.fynvra.notifications.onFocusSession(({ workspaceId, sessionId }) => {
  useSettingsViewStore.getState().close();
  const sessions = useSessionsStore.getState();
  if (findSession(sessions, sessionId)) {
    void sessions.selectSession(sessionId, workspaceId);
    return;
  }
  void sessions.loadSessions(workspaceId).then(() => {
    void useSessionsStore.getState().selectSession(sessionId, workspaceId);
  });
});

// 屏幕上正看着的聊天报给 Main；设置、文件、差异或终端盖住时为 null。
// 启动时先报一次：页面重新加载后，Main 记着的还是加载前看的那个会话
let viewing: string | null | undefined;
let watchedWorkspace: string | null | undefined;
let unwatchViews: (() => void) | undefined;
function reportViewing(): void {
  const workspaceId = useWorkspacesStore.getState().selectedId;
  const files = workspaceId ? filesStoreFor(workspaceId, window.fynvra.files) : undefined;
  const diffs = workspaceId ? diffTabsStoreFor(workspaceId) : undefined;
  if (watchedWorkspace !== workspaceId) {
    unwatchViews?.();
    watchedWorkspace = workspaceId;
    const unsubscribes = workspaceId
      ? [
          files?.subscribe(reportViewing),
          diffs?.subscribe(reportViewing),
          useTerminalsStore.subscribe((state, previous) => {
            if (state.selected[workspaceId] !== previous.selected[workspaceId]) reportViewing();
          }),
        ]
      : [];
    unwatchViews = () => {
      for (const unsubscribe of unsubscribes) unsubscribe?.();
    };
  }
  const sessions = useSessionsStore.getState();
  const next =
    !workspaceId ||
    sessions.workspaceId !== workspaceId ||
    useSettingsViewStore.getState().open ||
    files?.getState().selectedId ||
    diffs?.getState().selectedId ||
    useTerminalsStore.getState().selected[workspaceId]
      ? null
      : sessions.activeSessionId;
  if (next === viewing) return;
  viewing = next;
  void window.fynvra.notifications.setViewing(next);
}
reportViewing();
useSessionsStore.subscribe(reportViewing);
useSettingsViewStore.subscribe(reportViewing);
useWorkspacesStore.subscribe(reportViewing);
