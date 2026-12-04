import { link, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chatFileCopyNote } from '@shared/chatFileText';
import { appendChatFiles, type SessionSummary } from '@shared/types/chat';
import type { OrchestrationSnapshotView } from '@shared/types/orchestration';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ORCHESTRATION_NOTICE_PREFIX } from '../agentHost/coordinatorWake';
import { resumePrompt } from '../agentHost/watchdog';
import {
  type ProjectWorkHistorySource,
  parseProjectWorkHistoryQuery,
  queryProjectWorkHistory,
  WORK_HISTORY_LIMITS,
} from './projectWorkHistory';

type Snapshot = Pick<OrchestrationSnapshotView, 'runs' | 'tasks' | 'dispatches'>;
const empty = (): Snapshot => ({ runs: [], tasks: [], dispatches: [] });
const session = (id: string, patch: Partial<SessionSummary> = {}): SessionSummary => ({
  id,
  workspaceId: 'w',
  roleId: 'orchestrator',
  status: 'idle',
  approvalMode: 'supervised',
  cwd: '/repo',
  title: '不可用标题推断完成',
  createdAt: 1,
  updatedAt: 100,
  ...patch,
});
const entry = (
  id: string,
  role: string,
  content: unknown,
  timestamp: number,
  parentId?: string | null
) => ({
  type: 'message',
  id,
  parentId,
  message: { role, timestamp, content },
});
const user = (text: string, at = 10) => entry('u', 'user', text, at);

let root: string;
let dir: string;
let records: Map<string, SessionSummary>;
let snapshots: Map<string, Snapshot>;
let source: ProjectWorkHistorySource;
async function history(id: string, ...lines: unknown[]) {
  await writeFile(join(dir, `${id}.jsonl`), `${lines.map((x) => JSON.stringify(x)).join('\n')}\n`);
}
function register(row: SessionSummary) {
  records.set(row.id, row);
  return row;
}
function run(owner: string, workspaceId = 'w') {
  return {
    id: `run-${owner}`,
    workspaceId,
    coordinatorSessionId: owner,
    objective: '目标不是执行记录',
    createdAt: 10,
  };
}
function task(owner: string, title: string): Snapshot['tasks'][number] {
  return {
    id: `task-${owner}`,
    runId: `run-${owner}`,
    roleId: 'worker',
    title,
    spec: '原始任务书',
    status: 'in-review',
    dependsOn: [],
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(process.cwd(), '.work-history-test-'));
  dir = join(root, 'agent', 'sessions');
  await mkdir(dir, { recursive: true });
  records = new Map();
  snapshots = new Map([['w', empty()]]);
  source = {
    userDataDir: root,
    workspaceIds: new Set(['w']),
    get sessions() {
      return records.values();
    },
    getReadableSession: (id) => records.get(id),
    snapshots,
    knownSecrets: async () => ['private-value'],
  };
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('项目工作历史', () => {
  it('仅按日期跨普通会话及归档检索，按证据时间排序，区分意图、自述与当前任务状态', async () => {
    register(session('main'));
    register(session('archived', { workspaceId: 'other-mount', archivedAt: 80 }));
    source.workspaceIds = new Set(['w', 'other-mount']);
    snapshots.set('other-mount', empty());
    await history('main', user('请改配置', 20), entry('a', 'assistant', '配置已完成', 24));
    await history('archived', user('归档中的需求', 16), entry('a', 'assistant', '区间终点', 30));
    snapshots.set('w', {
      runs: [run('main')],
      tasks: [task('main', '调整配置')],
      dispatches: [
        {
          id: 'd',
          taskId: 'task-main',
          workerSessionId: 'unreadable-worker',
          worktreeId: '',
          branch: '',
          startedAt: 10,
          settledAt: 27,
          outcome: 'succeeded',
          summary: '已验收（自述）',
          filesModified: ['src/settings.json'],
        },
      ],
    });
    const result = await queryProjectWorkHistory(source, { start: 16, end: 30 });
    expect(result.incomplete).toBe(false);
    expect(
      result.hits.map(({ kind, at, sessionId, snippet }) => [kind, at, sessionId, snippet])
    ).toEqual([
      ['task-record', 27, 'main', '调整配置'],
      ['assistant-report', 24, 'main', '配置已完成'],
      ['user-request', 20, 'main', '请改配置'],
      ['user-request', 16, 'archived', '归档中的需求'],
    ]);
    expect(result.hits[0]).toMatchObject({
      runId: 'run-main',
      taskId: 'task-main',
      field: 'task-title',
      dateSource: 'dispatch-settled',
      currentStatus: 'in-review',
    });
    const file = await queryProjectWorkHistory(source, {
      keyword: 'SETTINGS.JSON',
      start: 20,
      end: 28,
    });
    expect(file.hits).toEqual([
      expect.objectContaining({
        field: 'reported-file',
        snippet: 'src/settings.json',
        currentStatus: 'in-review',
      }),
    ]);
    expect(
      (await queryProjectWorkHistory(source, { keyword: 'settings.json', end: 27 })).hits
    ).toEqual([]);
  });

  it('运行日期不冒充完成时间；返回上限只留最近证据', async () => {
    register(session('one'));
    snapshots.set('w', { runs: [run('one')], tasks: [task('one', '准备配置')], dispatches: [] });
    await history('one', user('准备配置', 8));
    const result = await queryProjectWorkHistory(source, { keyword: '配置', limit: 1 });
    expect(result).toEqual({
      incomplete: true,
      hits: [expect.objectContaining({ kind: 'task-record', at: 10, dateSource: 'run-created' })],
    });
  });

  it('当前分支只取直接对话，自动提示及其回复、思考、工具、附件与外置路径都不出现', async () => {
    register(session('one'));
    const visible = appendChatFiles('请核对配置 private-value', [
      { name: 'secret.md', text: '文档正文' },
      chatFileCopyNote('file.log', {
        path: '/private/session-attachments/one/copy',
        bytes: 123,
        lines: 3,
      }),
    ]);
    await history(
      'one',
      entry('root', 'user', '旧分支请求', 1, null),
      entry('sibling', 'assistant', '旧分支回复', 2, 'root'),
      entry(
        'msg',
        'user',
        [
          { type: 'text', text: visible },
          { type: 'image', mimeType: 'image/png', data: 'hidden-image' },
        ],
        10,
        null
      ),
      entry(
        'a',
        'assistant',
        [
          { type: 'thinking', thinking: '思考原文' },
          { type: 'toolCall', id: 'call', name: 'read', arguments: { path: '工具参数' } },
          { type: 'text', text: `核对结果 sk-${'X'.repeat(25)}` },
        ],
        11,
        'msg'
      ),
      entry('t', 'toolResult', '工具原文', 12, 'a'),
      entry('n', 'user', ORCHESTRATION_NOTICE_PREFIX, 13, 't'),
      entry('auto', 'assistant', '转述 worker 内容', 14, 'n'),
      entry('w', 'user', resumePrompt(1, 2, '守护原因'), 15, 'auto'),
      entry('auto2', 'assistant', '守护回复', 16, 'w'),
      entry('b', 'user', 'data:image/png;base64,abcdefgh', 17, 'auto2'),
      entry('p', 'assistant', '我读取了 C:\\User Data\\session-attachments\\one\\copy', 18, 'b'),
      entry('x', 'user', '<file name="t">\n未闭合附件内容', 19, 'p'),
      entry('live', 'user', '真的用户消息', 20, 'x')
    );
    expect(
      (await queryProjectWorkHistory(source, { start: 0 })).hits.map((h) => h.snippet)
    ).toEqual(['真的用户消息', '核对结果 [已移除密钥]', '请核对配置 [已移除密钥]']);
    expect((await queryProjectWorkHistory(source, { keyword: 'private-value' })).hits).toEqual([]);
  });

  it('候选与运行必须绑定项目内真实且可读的普通所有者；被派发的会话即使无 profile 也不取正文', async () => {
    const rows = [
      session('ok'),
      session('foreign', { workspaceId: 'foreign' }),
      session('triage', { profile: 'triage' }),
      session('child', { parentSessionId: 'triage' }),
      session('orphan', { parentSessionId: 'missing' }),
      session('worker', { dispatchId: 'd' }),
      session('lost'),
      session('../outside'),
    ];
    for (const row of rows) register(row);
    register(session('unset', { profile: 'restricted' }));
    source = { ...source, sessions: rows.map(({ id }) => session(id)) };
    records.delete('lost');
    const checked = vi.fn((id: string) => records.get(id));
    source.getReadableSession = checked;
    for (const id of ['ok', 'foreign', 'triage', 'child', 'orphan', 'worker', 'lost', 'unset'])
      await history(id, user(id));
    snapshots.set('w', {
      runs: [
        ...rows.map((r) => run(r.id)),
        run('unset'),
        { ...run('ok', 'foreign'), id: 'forged' },
      ],
      tasks: [
        ...rows.map((r) => task(r.id, r.id)),
        task('unset', '秘密'),
        { ...task('ok', '串项目任务'), runId: 'forged' },
      ],
      dispatches: [],
    });
    const result = await queryProjectWorkHistory(source, { start: 1 });
    expect(result.hits.map((hit) => hit.snippet)).toEqual(['ok', 'ok']);
    expect(result.incomplete).toBe(false);
    expect(checked).not.toHaveBeenCalledWith('../outside');
  });

  it('读取期间失去权限，不交付前面已经收集的片段', async () => {
    register(session('first'));
    register(session('second'));
    for (const id of records.keys()) await history(id, user('配置'));
    source.getReadableSession = (id) => {
      if (id === 'second') records.delete('first');
      return records.get(id);
    };
    expect(
      (await queryProjectWorkHistory(source, { keyword: '配置' })).hits.map((h) => h.sessionId)
    ).toEqual(['second']);
  });

  it('未登记的赋值与 JSON 凭据也不能通过关键词或时间范围取回', async () => {
    register(session('one'));
    await history(
      'one',
      user('password = opaque-project-value'),
      entry('a', 'assistant', '{"api_key":"opaque-project-value"}', 11)
    );
    for (const query of [{ keyword: 'opaque-project-value' }, { start: 1 }]) {
      expect((await queryProjectWorkHistory(source, query)).hits).toEqual([]);
    }
  });

  it('拒绝扩大授权的键、无约束查询与非法时间；密钥源失败时不读不回显异常', async () => {
    const secrets = vi.fn(async () => {
      throw new Error('private-value');
    });
    source.knownSecrets = secrets;
    for (const query of [
      null,
      {},
      { keyword: '  ' },
      { start: 2, end: 2 },
      { start: Infinity },
      { end: -1 },
      { start: '2026-01-01' },
      { keyword: 'x', limit: 31 },
      { keyword: 'x', workspaceId: 'foreign' },
      { keyword: 'x', sessionId: 'id' },
      { start: 1, path: '../outside' },
    ]) {
      expect(parseProjectWorkHistoryQuery(query)).toBeNull();
      await expect(queryProjectWorkHistory(source, query)).rejects.toThrow('无效的工作历史查询');
    }
    expect(secrets).not.toHaveBeenCalled();
    const get = vi.fn();
    source.getReadableSession = get;
    register(session('one'));
    expect(await queryProjectWorkHistory(source, { start: 1 })).toEqual({
      hits: [],
      incomplete: true,
    });
    expect(get).not.toHaveBeenCalled();
  });

  it('会话缺失、损坏或单文件过大时明确不完整，仍返回可读会话', async () => {
    for (const id of ['lost', 'broken', 'branch', 'big', 'ok']) register(session(id));
    await history('branch', entry('orphan', 'user', '不能当作完整分支', 10, 'missing'));
    await writeFile(join(dir, 'broken.jsonl'), `${JSON.stringify(user('坏尾部之前'))}\n{`);
    await writeFile(
      join(dir, 'big.jsonl'),
      JSON.stringify(user('x'.repeat(WORK_HISTORY_LIMITS.sessionBytes)))
    );
    await history('ok', user('可读会话'));
    expect(await queryProjectWorkHistory(source, { start: 1 })).toEqual({
      hits: [expect.objectContaining({ snippet: '可读会话' })],
      incomplete: true,
    });
  });

  it('上游已裁剪时保留不完整标记；长消息只交付命中附近的短片段', async () => {
    register(session('one'));
    source.incomplete = true;
    await history('one', user(`${'上下文'.repeat(200)}配置.json${'后文'.repeat(200)}`));
    const result = await queryProjectWorkHistory(source, { keyword: '配置.json' });
    expect(result.incomplete).toBe(true);
    expect(result.hits[0]?.snippet).toContain('配置.json');
    expect(result.hits[0]?.snippet).toHaveLength(WORK_HISTORY_LIMITS.snippet);
  });

  it('整次预算耗尽不读后续文件，不把超大附件当成片段', async () => {
    const body = ' '.repeat(WORK_HISTORY_LIMITS.sessionBytes - 512);
    const count = Math.floor(WORK_HISTORY_LIMITS.totalBytes / WORK_HISTORY_LIMITS.sessionBytes);
    for (let i = 0; i <= count; i++) {
      const id = `session-${i}`;
      register(session(id));
      await history(
        id,
        entry(
          'u',
          'user',
          [
            { type: 'text', text: id },
            { type: 'image', mimeType: 'image/png', data: body },
          ],
          10
        )
      );
    }
    const result = await queryProjectWorkHistory(source, { start: 1 });
    expect(result.hits).toHaveLength(count);
    expect(result.hits.map((hit) => hit.sessionId)).not.toContain(`session-${count}`);
    expect(result.incomplete).toBe(true);
  });

  it('跳过多重硬链接及越界目录联接，不投影链接目标', async () => {
    register(session('linked'));
    const outside = join(root, 'other');
    await mkdir(outside);
    const file = join(outside, 'linked.jsonl');
    await writeFile(file, JSON.stringify(user('外部会话')));
    await link(file, join(dir, 'linked.jsonl'));
    const blocked = { hits: [], incomplete: true };
    expect(await queryProjectWorkHistory(source, { start: 0 })).toEqual(blocked);
    await rm(join(dir, 'linked.jsonl'));
    await rename(dir, join(root, 'original'));
    await symlink(outside, dir, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await queryProjectWorkHistory(source, { start: 0 })).toEqual(blocked);
  });
});
