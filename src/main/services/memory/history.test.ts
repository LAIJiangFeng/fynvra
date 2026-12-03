import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendChatFiles } from '@shared/types/chat';
import type { OrchestrationSnapshotView } from '@shared/types/orchestration';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSessionStore,
  type SessionStore,
  type StoredSession,
} from '../sessions/sessionStore';
import { searchWorkHistory } from './history';

const at = new Date('2026-06-03T12:00:00').getTime();
const dates = { from: '2026-06-01', to: '2026-06-07' };
const caller = { sessionId: 'direct', workspaceId: 'local' };
const known = 'fixture-known-value';
let dir: string;
let store: SessionStore;
let snapshot: OrchestrationSnapshotView;
const secrets = vi.fn(async () => [known]);
const readSnapshot = vi.fn(async () => snapshot);
const source = () => ({
  agentDir: dir,
  sessions: store,
  workspaceExists: (id: string) => id === 'local',
  knownSecrets: secrets,
  readSnapshot,
});
const find = (raw: unknown, who = caller) => searchWorkHistory(source(), who, raw);
const entry = (id: string, role: string, content: unknown, time = at) =>
  JSON.stringify({ type: 'message', id, message: { role, content, timestamp: time } });
function session(id: string, patch: Partial<StoredSession> = {}, ...lines: string[]) {
  store.put({
    id,
    workspaceId: 'local',
    roleId: 'reviewer',
    title: '标题不作正文',
    cwd: dir,
    status: 'idle',
    createdAt: at - 1,
    updatedAt: at + 1,
    approvalMode: 'supervised',
    ...patch,
  });
  writeFileSync(join(dir, 'sessions', `${id}.jsonl`), lines.join('\n'));
}
beforeEach(() => {
  vi.clearAllMocks();
  dir = mkdtempSync(join(tmpdir(), 'fynvra-history-'));
  mkdirSync(join(dir, 'sessions'));
  store = createSessionStore({ filePath: join(dir, 'sessions.json') });
  snapshot = { runs: [], tasks: [], messages: [], worktrees: [], dispatches: [] };
  session('direct');
});
afterEach(() => {
  store.flush();
  rmSync(dir, { recursive: true, force: true });
});

describe('本项目工作历史', () => {
  it('只按登记工作区查当前分支，返回用户、助手与任务快照的不同出处；纯日期不需关键词', async () => {
    session(
      'chat',
      { archivedAt: at + 100 },
      entry(
        'u',
        'user',
        appendChatFiles(`决定选用方案乙 ${known}`, [
          { name: 'private.txt', text: 'PRIVATE-ATTACHMENT' },
        ])
      ),
      entry(
        'a',
        'assistant',
        [
          { type: 'thinking', thinking: 'PRIVATE-THINKING' },
          { type: 'toolCall', id: 't1', name: 'read', arguments: { path: 'PRIVATE-ARG' } },
          { type: 'text', text: '我建议先部署方案乙。' },
        ],
        at + 1
      ),
      entry('out', 'toolResult', 'PRIVATE-OUTPUT'),
      entry('sys', 'system', 'PRIVATE-SYSTEM'),
      entry('s', 'user', '[Fynvra watchdog] PRIVATE-WAKE'),
      entry('notice', 'user', '[Fynvra orchestration] PRIVATE-WAKE'),
      entry('password', 'assistant', 'password = PRIVATE-PASSWORD'),
      entry('old', 'user', 'PRIVATE-OLD', new Date('2026-05-31T23:59:59').getTime()),
      entry('image', 'user', [{ type: 'image', mimeType: 'image/png', data: 'PRIVATE-IMAGE' }])
    );
    session('private', { profile: 'restricted' }, entry('m', 'user', 'PRIVATE-CHANNEL'));
    session('worker', { dispatchId: 'd' }, entry('m', 'user', 'PRIVATE-WORKER'));
    session('other', { workspaceId: 'elsewhere' }, entry('m', 'user', 'PRIVATE-FOREIGN'));
    const run = {
      id: 'run',
      workspaceId: 'local',
      coordinatorSessionId: 'chat',
      createdAt: at,
      objective: 'PRIVATE-OBJECTIVE',
    };
    snapshot.runs.push(
      run,
      { ...run, id: 'private-run', coordinatorSessionId: 'private' },
      { ...run, id: 'foreign-run', workspaceId: 'elsewhere' }
    );
    const task = {
      id: 'accepted',
      roleId: 'worker',
      runId: 'run',
      status: 'completed' as const,
      title: '部署方案乙',
      spec: 'PRIVATE-SPEC',
      dependsOn: [],
    };
    snapshot.tasks.push(
      task,
      { ...task, id: 'planned', status: 'todo', title: '之后改用方案甲' },
      { ...task, id: 'hidden', runId: 'private-run', title: 'PRIVATE-TASK' },
      { ...task, id: 'foreign', runId: 'foreign-run', title: 'PRIVATE-FOREIGN' }
    );
    snapshot.dispatches.push({
      id: 'd',
      taskId: 'accepted',
      workerSessionId: 'worker',
      worktreeId: '',
      branch: '',
      startedAt: at - 1,
      settledAt: at + 1,
      outcome: 'succeeded',
      summary: 'PRIVATE-REPORT',
    });
    const result = await find(dates);
    expect(result).toMatchObject({
      ok: true,
      result: {
        partial: false,
        hits: expect.arrayContaining([
          expect.objectContaining({
            sessionId: 'chat',
            id: 'u',
            role: 'user',
            excerpt: '决定选用方案乙 [已移除密钥]',
          }),
          expect.objectContaining({
            sessionId: 'chat',
            roleId: 'reviewer',
            id: 'a',
            role: 'assistant',
            time: new Date(at + 1).toISOString(),
            excerpt: '我建议先部署方案乙。',
          }),
          expect.objectContaining({
            id: 'accepted',
            role: 'task-registry',
            timeSource: 'attempt-settlement',
            currentStatus: 'completed',
          }),
          expect.objectContaining({
            id: 'planned',
            source: 'task',
            timeSource: 'run-creation',
            currentStatus: 'todo',
          }),
        ]),
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE-|fixture-known-value/);
    expect(await find({ query: '方案乙', limit: 2 })).toMatchObject({
      ok: true,
      result: { partial: true, gaps: ['result-limit'], hits: expect.any(Array) },
    });
    expect(await find({ query: known })).toMatchObject({ ok: true, result: { hits: [] } });
    expect(await find({ query: '方案甲', ...dates })).toMatchObject({
      ok: true,
      result: { hits: [{ id: 'planned' }] },
    });
  });
  it('当前分支以外的消息、已删除会话的孤立文件不被搜索', async () => {
    const line = (id: string, parentId: string | null) =>
      JSON.stringify({
        type: 'message',
        id,
        parentId,
        message: { role: 'user', timestamp: at, content: id },
      });
    session('branched', {}, line('root', null), line('detached', 'root'), line('leaf', 'root'));
    session('removed', {}, entry('m', 'user', 'detached'));
    store.remove('removed');
    expect(await find({ query: 'detached' })).toMatchObject({ ok: true, result: { hits: [] } });
    expect(await find({ query: 'leaf' })).toMatchObject({
      ok: true,
      result: { hits: [{ id: 'leaf' }] },
    });
  });
  it('伪造身份、路径、档位、派发及只剩父会话的记录，均不触及历史数据', async () => {
    for (const [id, patch] of Object.entries({
      wrong: { workspaceId: 'elsewhere' },
      triage: { profile: 'triage' },
      restricted: { profile: 'restricted' },
      worker: { dispatchId: 'dispatch' },
      child: { parentSessionId: 'p' },
      archived: { archivedAt: at },
    }) as [string, Partial<StoredSession>][]) {
      session(id, patch);
      expect((await find(dates, { ...caller, sessionId: id })).ok).toBe(false);
    }
    expect((await find(dates, { ...caller, workspaceId: 'elsewhere' })).ok).toBe(false);
    expect((await find(dates, { ...caller, sessionId: '../direct' })).ok).toBe(false);
    expect(secrets).not.toHaveBeenCalled();
    expect(readSnapshot).not.toHaveBeenCalled();
  });
  it.each([
    {},
    { query: ' ' },
    { query: 'a'.repeat(121) },
    { query: 'a\0b' },
    { ...dates, limit: 21 },
    { ...dates, limit: 0 },
    { ...dates, workspaceId: 'other' },
    { ...dates, path: '../sessions' },
    { ...dates, sessionId: '../direct' },
    { ...dates, from: '2026-02-30' },
    { ...dates, from: '2026-6-1' },
    { ...dates, to: '2025-01-01' },
    { ...dates, to: '2028-01-01' },
    { from: '2026-01-01' },
  ])('拒绝非法查询 %j', async (input) => {
    expect((await find(input)).ok).toBe(false);
    expect(readSnapshot).not.toHaveBeenCalled();
  });
  it('达到扫描预算或材料不可读时不谎称搜全，拿不到密钥表则不返回任何片段', async () => {
    for (let i = 0; i < 25; i++) session(`s${i}`);
    session('big', { updatedAt: at + 10 }, 'x'.repeat(4 * 1024 * 1024 + 1));
    session(
      'long',
      { updatedAt: at + 10 },
      ...Array.from({ length: 401 }, (_, i) => entry(`id${i}`, 'user', '文本'))
    );
    expect(await find({ query: '文本' })).toMatchObject({
      ok: true,
      result: {
        partial: true,
        gaps: expect.arrayContaining([
          'session-limit',
          'message-limit',
          'result-limit',
          'unreadable-or-oversize-session',
        ]),
      },
    });
    secrets.mockRejectedValueOnce(new Error('PRIVATE-ERROR'));
    expect(await find(dates)).toEqual({
      ok: false,
      error: 'Project history unavailable or query cancelled.',
    });
  });
});
