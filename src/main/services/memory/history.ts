import { asRecord } from '@shared/guards';
import type { OrchestrationSnapshotView } from '@shared/types/orchestration';
import { parseWorkspaceId } from '@shared/types/workspace';
import {
  type ProjectWorkHistorySource,
  parseProjectWorkHistoryQuery,
  queryProjectWorkHistory,
} from '../sessions/projectWorkHistory';
import { parseSessionId, type SessionStore } from '../sessions/sessionStore';
import type { MemoryCaller, MemoryToolResult } from './toolHost';

function calendarDay(raw: unknown) {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(raw)) return;
  const date = new Date(`${raw}T00:00:00`);
  return date.getDate() === Number(raw.slice(-2)) ? date : undefined;
}

function filters(raw: unknown) {
  const args = asRecord(raw);
  if (!args || Object.keys(args).some((k) => !['query', 'from', 'to', 'limit'].includes(k))) return;
  const { query: keyword, from, to, limit = 10 } = args;
  if (
    keyword !== undefined &&
    (typeof keyword !== 'string' || keyword.length > 120 || /[\p{Cc}\p{Cf}]/u.test(keyword))
  )
    return;
  if (typeof limit !== 'number' || limit > 20) return;
  if (from === undefined && to === undefined)
    return parseProjectWorkHistoryQuery({ keyword, limit });
  const first = calendarDay(from),
    last = calendarDay(to);
  if (!first || !last || Date.parse(String(to)) - Date.parse(String(from)) >= 366 * 86_400_000)
    return;
  return parseProjectWorkHistoryQuery({
    keyword,
    limit,
    start: first.getTime(),
    end: last.setDate(last.getDate() + 1),
  });
}

interface HistorySource {
  userDataDir: string;
  sessions: Pick<SessionStore, 'get' | 'list'>;
  workspaceExists(id: string): boolean;
  readSnapshot(id: string, maxBytes: number): Promise<OrchestrationSnapshotView | undefined>;
  knownSecrets(): Promise<string[]>;
}

/** 工具适配层只确定调用者、授权的工作区和编排快照；正文投影和检索统一交给会话内核。 */
export async function searchWorkHistory(
  source: HistorySource,
  caller: MemoryCaller,
  raw: unknown,
  signal?: AbortSignal
): Promise<MemoryToolResult> {
  const query = filters(raw);
  if (!query)
    return {
      ok: false,
      error:
        'Expected keywords (up to 120 characters) and/or valid local dates (YYYY-MM-DD, up to 366 days), limit 1–20; no other fields.',
    };
  const { workspaceId, sessionId } = caller;
  const readable = (id: string) => {
    const session = parseSessionId(id) ? source.sessions.get(id) : undefined;
    return session &&
      session.workspaceId === workspaceId &&
      session.profile === undefined &&
      session.dispatchId === undefined &&
      session.parentSessionId === undefined &&
      session.worktreeId === undefined
      ? session
      : undefined;
  };
  const authorized = () => {
    const session = readable(sessionId);
    return (
      !signal?.aborted &&
      caller.profile === undefined &&
      caller.dispatchId === undefined &&
      session &&
      session.archivedAt === undefined &&
      parseWorkspaceId(workspaceId) &&
      source.workspaceExists(workspaceId)
    );
  };
  const denied = {
    ok: false,
    error: 'Project history is unavailable or the query was cancelled.',
  } as const;
  if (!authorized()) return denied;
  try {
    const snapshot = await source.readSnapshot(workspaceId, 4 * 1024 * 1024);
    if (!authorized()) return denied;
    const snapshots = new Map<
      string,
      Pick<OrchestrationSnapshotView, 'runs' | 'tasks' | 'dispatches'>
    >();
    if (snapshot) {
      const runs = snapshot.runs
        .filter((run) => run.workspaceId === workspaceId && readable(run.coordinatorSessionId))
        .map((run) => ({ ...run, objective: '' }));
      const runIds = new Set(runs.map((run) => run.id));
      const tasks = snapshot.tasks
        .filter((task) => runIds.has(task.runId))
        .map(({ id, runId, title, status, roleId }) => ({
          id,
          runId,
          title,
          status,
          roleId,
          spec: '',
          dependsOn: [],
        }));
      const taskIds = new Set(tasks.map((task) => task.id));
      const dispatches = snapshot.dispatches
        .filter((d) => taskIds.has(d.taskId))
        .map(({ id, taskId, startedAt, settledAt, filesModified }) => ({
          id,
          taskId,
          startedAt,
          settledAt,
          filesModified,
          workerSessionId: '',
          worktreeId: '',
          branch: '',
        }));
      snapshots.set(workspaceId, { runs, tasks, dispatches });
    }
    const result = await queryProjectWorkHistory(
      {
        userDataDir: source.userDataDir,
        workspaceIds: new Set([workspaceId]),
        sessions: source.sessions.list(workspaceId),
        getReadableSession: (id) => (authorized() ? readable(id) : undefined),
        snapshots,
        incomplete: !snapshot,
        knownSecrets: source.knownSecrets,
      } satisfies ProjectWorkHistorySource,
      query
    );
    return authorized() ? { ok: true, result } : denied;
  } catch {
    return { ok: false, error: 'Project history unavailable.' };
  }
}
