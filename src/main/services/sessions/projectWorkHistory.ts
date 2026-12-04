import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { asRecord } from '@shared/guards';
import { type ChatMessage, type SessionSummary, splitChatFiles } from '@shared/types/chat';
import type { OrchestrationSnapshotView } from '@shared/types/orchestration';
import { redactSecrets, scanSecrets, secretLike } from '../secrets/scan';
import { projectHistory, sessionFilePath } from './history';
import { parseSessionId } from './sessionStore';

export const WORK_HISTORY_LIMITS = {
  hits: 30,
  snippet: 240,
  keyword: 160,
  workspaces: 16,
  sessions: 48,
  rows: 512,
  snapshotRows: 4096,
  sessionBytes: 1024 * 1024,
  totalBytes: 4 * 1024 * 1024,
  taskChars: 512 * 1024,
} as const;

export interface ProjectWorkHistoryQuery {
  keyword?: string;
  /** 毫秒时间戳，含起点，不含终点；自然日由调用方按本地时区换算。 */
  start?: number;
  end?: number;
  limit?: number;
}

type Snapshot = Pick<OrchestrationSnapshotView, 'runs' | 'tasks' | 'dispatches'>;

/** 仅由 Main 构造。快照是已授权、有界的内存视图，不含收件箱、工具输出或 worker 正文。 */
export interface ProjectWorkHistorySource {
  userDataDir: string;
  workspaceIds: ReadonlySet<string>;
  /** 项目内候选会话，按最近更新在前排列，含归档；枚举本身不授予读取权限。 */
  sessions: Iterable<SessionSummary>;
  /** 现查真实注册表与本次调用权限；会话、工作区或授权消失时返回 undefined。 */
  getReadableSession(id: string): SessionSummary | undefined;
  /** 每个工作区只放可读运行；确认没有运行用空快照，未知或不可读不放。 */
  snapshots: ReadonlyMap<string, Snapshot>;
  knownSecrets(): Promise<readonly string[]>;
  /** 上游已因预算或不可读裁剪了项目数据。 */
  incomplete?: boolean;
}

interface Evidence {
  workspaceId: string;
  sessionId: string;
  at: number;
  snippet: string;
}

/** 用户请求、助手自述均不是完成凭证。任务只证明当前状态，汇报的文件名不是提交记录。 */
export type ProjectWorkHistoryHit = Evidence &
  (
    | { kind: 'user-request' | 'assistant-report'; messageId: string }
    | {
        kind: 'task-record';
        taskId: string;
        runId: string;
        currentStatus: Snapshot['tasks'][number]['status'];
        dateSource: 'run-created' | 'dispatch-started' | 'dispatch-settled';
        field: 'task-title' | 'reported-file';
      }
  );

export interface ProjectWorkHistoryResult {
  hits: ProjectWorkHistoryHit[];
  incomplete: boolean;
}

function epoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}

/** 工具边界可复用此收窄；未知键（包括任何 id 或路径）直接拒绝。 */
export function parseProjectWorkHistoryQuery(raw: unknown): ProjectWorkHistoryQuery | null {
  const input = asRecord(raw);
  if (
    !input ||
    Object.keys(input).some((key) => !['keyword', 'start', 'end', 'limit'].includes(key))
  )
    return null;
  const { keyword, start, end, limit } = input;
  if (
    keyword !== undefined &&
    (typeof keyword !== 'string' || keyword.length > WORK_HISTORY_LIMITS.keyword || !keyword.trim())
  )
    return null;
  if (start !== undefined && !epoch(start)) return null;
  if (end !== undefined && !epoch(end)) return null;
  if (start !== undefined && end !== undefined && start >= end) return null;
  if (keyword === undefined && start === undefined && end === undefined) return null;
  if (
    limit !== undefined &&
    (typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > WORK_HISTORY_LIMITS.hits)
  )
    return null;
  return { keyword: keyword?.trim(), start, end, limit };
}

/** 先预扣整份投影的字节；文件增长、短读或换链都不投影半个分支。 */
async function readBoundedHistory(
  root: string,
  id: string,
  reserve: (size: number) => boolean
): Promise<ChatMessage[]> {
  const agentDir = join(root, 'agent');
  // 先拒绝目录联接，再核对打开的文件，避免遍历越界目录。
  for (const dir of [agentDir, join(agentDir, 'sessions')]) {
    if (!(await lstat(dir)).isDirectory()) throw new Error('历史目录不可用');
  }
  const path = sessionFilePath(agentDir, id);
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > WORK_HISTORY_LIMITS.sessionBytes)
    throw new Error('历史文件不可用');
  if ((await realpath(path)) !== path) throw new Error('历史位置不可用');
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  );
  try {
    const stat = await file.stat({ bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      stat.ino !== before.ino ||
      (before.dev !== 0n && before.dev !== stat.dev) ||
      (await realpath(path)) !== path ||
      !reserve(Number(stat.size))
    )
      throw new Error('历史读取不可用');
    const buffer = Buffer.alloc(Number(stat.size));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const after = await file.stat({ bigint: true });
    if (bytesRead !== buffer.length || after.size !== stat.size || after.mtimeNs !== stat.mtimeNs)
      throw new Error('历史正在变化');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    // 聊天展示可忽略坏行；检索不能把损坏的分支尾部当作另一条分支的证据。
    const ids = new Set<string>();
    let tree: boolean | undefined;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const entry = asRecord(JSON.parse(line));
      if (!entry || typeof entry.type !== 'string' || typeof entry.id !== 'string')
        throw new Error('历史条目不可用');
      if (entry.type === 'session') continue;
      const linked = 'parentId' in entry;
      if (
        (tree !== undefined && tree !== linked) ||
        ids.has(entry.id) ||
        (linked &&
          entry.parentId !== null &&
          (typeof entry.parentId !== 'string' || !ids.has(entry.parentId)))
      )
        throw new Error('历史分支不可用');
      tree = linked;
      ids.add(entry.id);
    }
    return projectHistory(text, id);
  } finally {
    await file.close();
  }
}

const AUTOMATED = /\[Fynvra (?:watchdog|orchestration)\]/i;
const ATTACHMENT =
  /<\/?file\b|<img\b|session-attachments[\\/]|\[Attachment too large|data:image\/|;base64,|[A-Za-z0-9+/_-]{100,}={0,2}/i;

export async function queryProjectWorkHistory(
  source: ProjectWorkHistorySource,
  raw: unknown
): Promise<ProjectWorkHistoryResult> {
  const query = parseProjectWorkHistoryQuery(raw);
  if (!query) throw new TypeError('无效的工作历史查询');
  const { start = 0, end = Infinity, limit = 12 } = query;
  const keyword = query.keyword?.toLowerCase() ?? '';
  const result: ProjectWorkHistoryResult = { hits: [], incomplete: source.incomplete === true };
  try {
    const secrets = await source.knownSecrets();
    if (!Array.isArray(secrets) || !secrets.every((s) => typeof s === 'string'))
      throw new Error('无法脱敏');
    const safeId = (id: string) => parseSessionId(id) !== null && !scanSecrets(id, secrets).hit;
    const workspaces = new Set<string>();
    for (const id of source.workspaceIds) {
      if (workspaces.size === WORK_HISTORY_LIMITS.workspaces) {
        result.incomplete = true;
        break;
      }
      workspaces.add(id);
    }
    const readable = (workspace: string, id: string) => {
      if (
        !workspaces.has(workspace) ||
        !source.workspaceIds.has(workspace) ||
        !safeId(workspace) ||
        !safeId(id)
      )
        return undefined;
      const row = source.getReadableSession(id);
      return row?.id === id &&
        row.workspaceId === workspace &&
        row.profile === undefined &&
        row.parentSessionId === undefined &&
        row.dispatchId === undefined &&
        row.worktreeId === undefined
        ? row
        : undefined;
    };
    const inRange = (at: number) => epoch(at) && at >= start && at < end;
    const snippet = (text: string) => {
      if (AUTOMATED.test(text) || ATTACHMENT.test(text) || secretLike.test(text)) return '';
      const clean = redactSecrets(text, secrets).replace(/\s+/g, ' ').trim();
      const pos = clean.toLowerCase().indexOf(keyword);
      if (pos < 0) return '';
      const offset = Math.max(0, pos - 40);
      return clean.slice(offset, offset + WORK_HISTORY_LIMITS.snippet);
    };
    const add = (hit: ProjectWorkHistoryHit) => {
      result.hits.push(hit);
      result.hits.sort((a, b) => b.at - a.at);
      if (result.hits.length > limit) {
        result.hits.pop();
        result.incomplete = true;
      }
    };
    let rows = 0;
    let files = 0;
    let remaining: number = WORK_HISTORY_LIMITS.totalBytes;
    const reserve = (size: number) => {
      if (size > WORK_HISTORY_LIMITS.sessionBytes || size > remaining) return false;
      remaining -= size;
      return true;
    };
    let root: string | undefined;
    for (const candidate of source.sessions) {
      if (++rows > WORK_HISTORY_LIMITS.rows) {
        result.incomplete = true;
        break;
      }
      const session = readable(candidate.workspaceId, candidate.id);
      if (!session || session.createdAt >= end || session.updatedAt < start) continue;
      if (++files > WORK_HISTORY_LIMITS.sessions || remaining === 0) {
        result.incomplete = true;
        break;
      }
      try {
        root ??= await realpath(source.userDataDir);
        if (!readable(session.workspaceId, session.id)) continue;
        const messages = await readBoundedHistory(root, session.id, reserve);
        let directTurn = false;
        for (const message of messages) {
          const body = splitChatFiles(message.text).text;
          if (message.role === 'user') directTurn = !AUTOMATED.test(body);
          if (!directTurn) continue;
          // 历史投影用 0 表示时间缺失，不能当作实际发生日期。
          if (!message.createdAt) {
            result.incomplete = true;
            continue;
          }
          if (!inRange(message.createdAt) || !safeId(message.id)) continue;
          const excerpt = snippet(body);
          if (excerpt)
            add({
              kind: message.role === 'user' ? 'user-request' : 'assistant-report',
              workspaceId: session.workspaceId,
              sessionId: session.id,
              messageId: message.id,
              at: message.createdAt,
              snippet: excerpt,
            });
        }
      } catch {
        result.incomplete = true;
      }
    }

    // 任务没有验收时间。只标注运行创建或某次派发的实际时间，状态始终是当前快照的值。
    let snapshotRows: number = WORK_HISTORY_LIMITS.snapshotRows;
    const tail = <T>(list: readonly T[]) => {
      const count = Math.min(snapshotRows, WORK_HISTORY_LIMITS.rows, list.length);
      if (list.length > count) result.incomplete = true;
      snapshotRows -= count;
      return list.slice(list.length - count);
    };
    let taskChars: number = WORK_HISTORY_LIMITS.taskChars;
    const taskSnippet = (text: string) => {
      if (text.length > taskChars) {
        result.incomplete = true;
        return '';
      }
      taskChars -= text.length;
      return snippet(text);
    };
    for (const workspaceId of workspaces) {
      const snapshot = source.snapshots.get(workspaceId);
      if (!snapshot) {
        result.incomplete = true;
        continue;
      }
      const runs = new Map(
        tail(snapshot.runs)
          .filter(
            (r) =>
              r.workspaceId === workspaceId &&
              readable(workspaceId, r.coordinatorSessionId) &&
              safeId(r.id)
          )
          .map((r) => [r.id, r])
      );
      const attempts = new Map<string, Snapshot['dispatches']>();
      const dispatches = tail(snapshot.dispatches);
      for (const d of dispatches) {
        const group = attempts.get(d.taskId) ?? [];
        group.push(d);
        attempts.set(d.taskId, group);
      }
      for (const task of tail(snapshot.tasks)) {
        const run = runs.get(task.runId);
        if (!run || !safeId(task.id)) continue;
        const base = {
          kind: 'task-record' as const,
          workspaceId,
          sessionId: run.coordinatorSessionId,
          taskId: task.id,
          runId: run.id,
          currentStatus: task.status,
        };
        const title = taskSnippet(task.title);
        const group = attempts.get(task.id);
        if (!group) {
          if (title && dispatches.length === snapshot.dispatches.length && inRange(run.createdAt))
            add({
              ...base,
              field: 'task-title',
              dateSource: 'run-created',
              at: run.createdAt,
              snippet: title,
            });
          continue;
        }
        let latest: ProjectWorkHistoryHit | undefined;
        for (const d of group) {
          const settled = d.settledAt !== undefined && inRange(d.settledAt);
          const at = (settled ? d.settledAt : undefined) ?? d.startedAt;
          if (!inRange(at) || (latest && latest.at >= at)) continue;
          let file = '';
          if (!title && settled && d.filesModified) {
            for (const path of tail(d.filesModified)) {
              file = taskSnippet(path);
              if (file) break;
            }
          }
          if (title || file)
            latest = {
              ...base,
              field: title ? 'task-title' : 'reported-file',
              dateSource: settled ? 'dispatch-settled' : 'dispatch-started',
              at,
              snippet: title || file,
            };
        }
        if (latest) add(latest);
      }
    }
    // 磁盘读取期间可能撤销权限；在交付前同步重查，不把已掉权限的老结果带出去。
    result.hits = result.hits.filter((hit) => readable(hit.workspaceId, hit.sessionId));
    return result;
  } catch {
    return { hits: [], incomplete: true };
  }
}
