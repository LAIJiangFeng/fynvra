import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { type ChatMessage, isOrchestrationNoticeText } from '@shared/types/chat';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';
import {
  parseMemoryClearInput,
  parseMemoryCreateInput,
  parseMemoryListInput,
  parseMemoryRemoveInput,
  parseMemoryUpdateInput,
} from '@shared/types/memory';
import type { OrchestrationSnapshotView } from '@shared/types/orchestration';
import { app, ipcMain } from 'electron';
import { translate } from '../i18n';
import { createMemoryService, type MemoryCaller, type MemoryService } from '../services/memory';
import { searchWorkHistory } from '../services/memory/history';
import { collectAppSecrets } from '../services/secrets';
import { readHistory, sessionFilePath } from '../services/sessions/history';
import { sendToAllWindows } from '../windows/createAppWindow';
import { getOrchestrationRegistry } from './orchestration';
import { getAgentHost, getSessionStore } from './sessions';
import { getSettingsFile } from './settings';
import { getWorkspaceService } from './workspaces';

const MAX_SUBMISSION_SESSIONS = 64;
const MAX_SESSION_SUBMISSIONS = 20;
const RECENT_USER_MESSAGES_LIMIT = 10;

let memoryService: MemoryService | null = null;
const submissions = new Map<string, string[]>();
const fingerprint = (text: string) => createHash('sha256').update(text.trim()).digest('hex');

/** 仅普通用户从 Renderer 直接发送且 Main 成功投递的消息才是可信用户证据（每会话保留最近 20 条指纹）。 */
export function noteMemoryUserPrompt(sessionId: string, text: string): void {
  const session = ordinarySession(sessionId);
  if (!session) return;
  const next = [...(submissions.get(sessionId) ?? []), fingerprint(text)].slice(
    -MAX_SESSION_SUBMISSIONS
  );
  submissions.delete(sessionId);
  submissions.set(sessionId, next);
  if (submissions.size > MAX_SUBMISSION_SESSIONS) {
    const oldest = submissions.keys().next().value;
    if (oldest !== undefined) submissions.delete(oldest);
  }
  getMemoryService().noteUserActivity(sessionId, session.workspaceId);
}

function ordinarySession(sessionId: string) {
  const session = getSessionStore().get(sessionId);
  return session && !session.dispatchId && !session.profile && session.archivedAt === undefined
    ? session
    : undefined;
}

/** 从会话历史中提取跳过编排通知且指纹命中的最近可信用户消息（按时间顺序排列）。 */
export function verifiedUserMessages(
  messages: readonly Pick<ChatMessage, 'id' | 'role' | 'text'>[],
  submitted: string | Iterable<string>,
  limit = RECENT_USER_MESSAGES_LIMIT
) {
  const known = typeof submitted === 'string' ? new Set([submitted]) : new Set(submitted);
  if (known.size === 0 || limit <= 0) return [];
  return messages
    .filter(
      ({ role, text }) =>
        role === 'user' && !isOrchestrationNoticeText(text) && known.has(fingerprint(text))
    )
    .slice(-limit);
}

/** 跳过编排通知后，最新的一条可信用户消息（供显式「记住 / 忘掉」使用）。 */
export function verifiedLatestUser(
  messages: readonly Pick<ChatMessage, 'id' | 'role' | 'text'>[],
  submitted: string | Iterable<string>
) {
  return verifiedUserMessages(messages, submitted, 1).at(-1);
}

export function settledTaskWitness(
  snapshot: OrchestrationSnapshotView | undefined,
  caller: MemoryCaller,
  taskId: string
) {
  const task = snapshot?.tasks.find((entry) => entry.id === taskId);
  if (
    !task ||
    task.status === 'abandoned' ||
    !snapshot?.runs.some(
      (run) =>
        run.id === task.runId &&
        run.workspaceId === caller.workspaceId &&
        run.coordinatorSessionId === caller.sessionId
    )
  )
    return;
  const dispatch = snapshot.dispatches
    .filter((item) => item.taskId === taskId)
    .sort((a, b) => b.startedAt - a.startedAt)[0];
  if (dispatch?.outcome !== 'succeeded' || dispatch.settledAt === undefined || !dispatch.summary)
    return;
  return {
    id: dispatch.id,
    text: dispatch.summary,
    sourceTaskId: taskId,
    sourceSessionId: dispatch.workerSessionId,
  };
}

/** 工作区 id → 路径与 vcs；没有时 undefined。 */
function memoryWorkspace(workspaceId: string) {
  const workspace = getWorkspaceService().get(workspaceId);
  return workspace ? { path: workspace.repoPath, vcs: workspace.vcs } : undefined;
}

/** Main 唯一的项目记忆服务（库在 `<userData>/memory/memory.db`）；userData 路径在启动早期才确定，所以延迟创建 */
export function getMemoryService(): MemoryService {
  memoryService ??= createMemoryService({
    dbPath: join(app.getPath('userData'), 'memory', 'memory.db'),
    preferences: () => getSettingsFile().read().preferences,
    workspace: memoryWorkspace,
    history: (caller, input, signal) =>
      searchWorkHistory(
        {
          userDataDir: app.getPath('userData'),
          sessions: getSessionStore(),
          workspaceExists: (id) => !!getWorkspaceService().get(id),
          readSnapshot: (id, maxBytes) => getOrchestrationRegistry().readSnapshot(id, maxBytes),
          knownSecrets: collectAppSecrets,
        },
        caller,
        input,
        signal
      ),
    recentUserMessages: async (sessionId) => {
      const submitted = submissions.get(sessionId);
      if (!submitted?.length || !ordinarySession(sessionId)) return [];
      const agentDir = join(app.getPath('userData'), 'agent');
      const messages = await readHistory(sessionFilePath(agentDir, sessionId), sessionId);
      const current = submissions.get(sessionId);
      if (!current?.length || !ordinarySession(sessionId)) return [];
      return verifiedUserMessages(messages, current).map((message) => ({
        id: message.id,
        text: message.text,
        sourceSessionId: sessionId,
      }));
    },
    taskWitness: async (caller, taskId) => {
      const session = ordinarySession(caller.sessionId);
      if (session?.workspaceId !== caller.workspaceId) return;
      return settledTaskWitness(
        await getOrchestrationRegistry().readSnapshot(caller.workspaceId),
        caller,
        taskId
      );
    },
    sessionModel: (sessionId, workspaceId) => {
      const session = ordinarySession(sessionId);
      if (session?.workspaceId !== workspaceId || !session.model) return;
      const { providerId, modelId, thinking } = session.model;
      return { providerId, modelId, ...(thinking !== undefined ? { thinking } : {}) };
    },
    completeText: (input) => getAgentHost().completeText(input),
    knownSecrets: collectAppSecrets,
    onChanged: (workspaceIds) => sendToAllWindows(IPC_CHANNELS.MEMORY_CHANGED, { workspaceIds }),
  });
  return memoryService;
}

const invalid = (): IpcResult<never> => ({ ok: false, error: translate('common.invalidArgs') });

/** `memory:*`：入参一律按 unknown 收窄（拒绝多余键），返回给 Renderer 的只有 MemoryView */
export function registerMemoryHandlers(service: () => MemoryService = getMemoryService): void {
  ipcMain.handle(IPC_CHANNELS.MEMORY_LIST, (_event, raw: unknown) => {
    const input = parseMemoryListInput(raw);
    return input ? service().list(input.workspaceId) : invalid();
  });
  ipcMain.handle(IPC_CHANNELS.MEMORY_CREATE, (_event, raw: unknown) => {
    const input = parseMemoryCreateInput(raw);
    return input ? service().create(input) : invalid();
  });
  ipcMain.handle(IPC_CHANNELS.MEMORY_UPDATE, (_event, raw: unknown) => {
    const input = parseMemoryUpdateInput(raw);
    return input ? service().update(input) : invalid();
  });
  ipcMain.handle(IPC_CHANNELS.MEMORY_REMOVE, (_event, raw: unknown) => {
    const input = parseMemoryRemoveInput(raw);
    return input ? service().remove(input) : invalid();
  });
  ipcMain.handle(IPC_CHANNELS.MEMORY_CLEAR, (_event, raw: unknown) => {
    const input = parseMemoryClearInput(raw);
    return input ? service().clear(input.workspaceId) : invalid();
  });
}
