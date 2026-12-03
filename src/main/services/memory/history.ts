import type { TaskStatus } from '@fynvra/core';
import { asRecord } from '@shared/guards';
import { splitChatFiles } from '@shared/types/chat';
import type { OrchestrationSnapshotView } from '@shared/types/orchestration';
import { parseWorkspaceId } from '@shared/types/workspace';
import { redactSecrets } from '../secrets';
import { readBoundedText } from '../sessions/boundedText';
import { projectHistory, sessionFilePath } from '../sessions/history';
import { parseSessionId, type SessionStore, type StoredSession } from '../sessions/sessionStore';
import { secretLike } from './evidence';
import type { MemoryCaller, MemoryToolResult } from './toolHost';

const MAX_SESSIONS = 24;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_MESSAGES = 400;
const MAX_TASKS = 1000;
const EXCERPT = 300;
const DAY = 86_400_000;

function calendarDay(raw: unknown) {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(raw)) return;
  const date = new Date(`${raw}T00:00:00`);
  if (Number.isNaN(date.getTime()) || date.getDate() !== Number(raw.slice(-2))) return;
  return date;
}

function filters(raw: unknown) {
  const args = asRecord(raw);
  if (!args || Object.keys(args).some((k) => !['query', 'from', 'to', 'limit'].includes(k))) return;
  if (
    args.query !== undefined &&
    (typeof args.query !== 'string' ||
      args.query.length > 120 ||
      /[\p{Cc}\p{Cf}]/u.test(args.query))
  )
    return;
  const query = args.query?.trim().toLowerCase();
  const limit = args.limit === undefined ? 10 : args.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 20) return;
  if (args.from === undefined && args.to === undefined)
    return query ? { query, limit, start: -Infinity, end: Infinity } : undefined;
  const from = calendarDay(args.from),
    to = calendarDay(args.to);
  if (
    !from ||
    !to ||
    from > to ||
    Date.parse(String(args.to)) - Date.parse(String(args.from)) >= 366 * DAY
  )
    return;
  return { query, limit, start: from.getTime(), end: to.setDate(to.getDate() + 1) };
}

interface HistorySource {
  agentDir: string;
  sessions: Pick<SessionStore, 'get' | 'list'>;
  workspaceExists(id: string): boolean;
  readSnapshot(id: string, maxBytes: number): Promise<OrchestrationSnapshotView | undefined>;
  knownSecrets(): Promise<string[]>;
}

interface Hit {
  source: 'message' | 'task';
  sessionId: string;
  id: string;
  role: 'user' | 'assistant' | 'task-registry';
  roleId: string;
  time: string;
  timeSource: 'message' | 'attempt-start' | 'attempt-settlement' | 'run-creation';
  excerpt: string;
  currentStatus?: TaskStatus;
}

/** 历史比共享笔记更私密：只按会话登记的工作区，不合并 clone、fork 或同根提交。 */
export async function searchWorkHistory(
  source: HistorySource,
  caller: MemoryCaller,
  raw: unknown,
  signal?: AbortSignal
): Promise<MemoryToolResult> {
  const filter = filters(raw);
  if (!filter)
    return {
      ok: false,
      error:
        'Expected keywords (up to 120 characters) and/or two valid inclusive dates (YYYY-MM-DD, up to 366 days), limit 1–20; no other fields.',
    };
  const { workspaceId, sessionId } = caller;
  const allowed = (s: StoredSession | undefined) =>
    s &&
    s.workspaceId === workspaceId &&
    parseSessionId(s.id) &&
    !s.profile &&
    !s.dispatchId &&
    !s.parentSessionId;
  const authorized = () => {
    const session = source.sessions.get(sessionId);
    return (
      !caller.profile &&
      !caller.dispatchId &&
      parseWorkspaceId(workspaceId) &&
      source.workspaceExists(workspaceId) &&
      allowed(session) &&
      session?.archivedAt === undefined
    );
  };
  if (!authorized())
    return { ok: false, error: 'Project history is not available in this session.' };
  try {
    const secrets = await source.knownSecrets();
    const hits: Hit[] = [];
    const gaps = new Set<string>();
    let matches = 0;
    const { start, end, query, limit } = filter;
    const inRange = (at: number) =>
      at > 0 && at >= start && at < end && Number.isFinite(new Date(at).getTime());
    const consider = (at: number, text: string, ref: Omit<Hit, 'time' | 'excerpt'>) => {
      if (
        !inRange(at) ||
        !parseSessionId(ref.id) ||
        [ref.id, ref.sessionId, ref.roleId].some(
          (id) => id.length > 64 || redactSecrets(id, secrets) !== id
        )
      )
        return;
      // 先剔除疑似凭据和附件，再脱敏、匹配与截断；不可从命中与否探测密钥。
      if (
        !text ||
        /<file\s|session-attachments[\\/]/iu.test(text) ||
        secretLike.test(text) ||
        /["'](?:[\w-]*(?:password|token|secret|api[_-]?key))["']\s*:/iu.test(text)
      )
        return;
      const safe = redactSecrets(text, secrets).replace(/\s+/gu, ' ').trim();
      if (!safe) return;
      const index = query ? safe.toLowerCase().indexOf(query) : 0;
      if (index < 0) return;
      const pos = Math.max(0, index - 60);
      const excerpt = `${pos ? '…' : ''}${safe.slice(pos, pos + EXCERPT)}${pos + EXCERPT < safe.length ? '…' : ''}`;
      hits.push({ ...ref, time: new Date(at).toISOString(), excerpt });
      hits.sort(
        (a, b) =>
          b.time.localeCompare(a.time) ||
          a.sessionId.localeCompare(b.sessionId) ||
          a.id.localeCompare(b.id)
      );
      if (hits.length > limit) hits.pop();
      matches++;
    };

    const sessions = source.sessions
      .list(workspaceId)
      .filter((s) => allowed(s) && s.createdAt < end && s.updatedAt >= start);
    if (sessions.length > MAX_SESSIONS) gaps.add('session-limit');
    for (const session of sessions.slice(0, MAX_SESSIONS)) {
      signal?.throwIfAborted();
      try {
        const text = await readBoundedText(
          sessionFilePath(source.agentDir, session.id),
          MAX_FILE_BYTES
        );
        const messages = projectHistory(text, session.id);
        if (messages.length > MAX_MESSAGES) gaps.add('message-limit');
        for (const message of messages.slice(-MAX_MESSAGES)) {
          const body = splitChatFiles(message.text).text.trim();
          if (/^\[Fynvra\s/iu.test(body)) continue;
          consider(message.createdAt, body, {
            source: 'message',
            role: message.role,
            roleId: session.roleId,
            sessionId: session.id,
            id: message.id,
            timeSource: 'message',
          });
        }
      } catch {
        gaps.add('unreadable-or-oversize-session');
      }
    }
    signal?.throwIfAborted();
    const snapshot = await source.readSnapshot(workspaceId, MAX_FILE_BYTES);
    if (!snapshot || snapshot.tasks.length > MAX_TASKS) gaps.add('unavailable-or-oversize-tasks');
    else {
      const runs = new Map(
        snapshot.runs
          .filter(
            (r) =>
              r.workspaceId === workspaceId && allowed(source.sessions.get(r.coordinatorSessionId))
          )
          .map((r) => [r.id, r])
      );
      const times = new Map<string, { at: number; kind: 'attempt-start' | 'attempt-settlement' }>();
      const dispatched = new Set<string>();
      for (const d of snapshot.dispatches) {
        dispatched.add(d.taskId);
        for (const [at, kind] of [
          [d.startedAt, 'attempt-start'],
          [d.settledAt, 'attempt-settlement'],
        ] as const) {
          if (at !== undefined && inRange(at) && at >= (times.get(d.taskId)?.at ?? 0))
            times.set(d.taskId, { at, kind });
        }
      }
      for (const task of snapshot.tasks) {
        const run = runs.get(task.runId);
        const time = times.get(task.id);
        if (!run || (!time && dispatched.has(task.id))) continue;
        consider(time?.at ?? run.createdAt, task.title, {
          source: 'task',
          role: 'task-registry',
          roleId: task.roleId,
          sessionId: run.coordinatorSessionId,
          id: task.id,
          currentStatus: task.status,
          timeSource: time?.kind ?? 'run-creation',
        });
      }
    }
    if (matches > hits.length) gaps.add('result-limit');
    if (!authorized() || signal?.aborted)
      return { ok: false, error: 'Project history query cancelled.' };
    return {
      ok: true,
      result: {
        scope: 'registered-workspace',
        hits: hits.filter((hit) => allowed(source.sessions.get(hit.sessionId))),
        partial: gaps.size > 0,
        gaps: [...gaps],
      },
    };
  } catch {
    return { ok: false, error: 'Project history unavailable or query cancelled.' };
  }
}
