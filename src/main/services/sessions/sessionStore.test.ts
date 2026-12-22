import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSessionStore,
  parseSessionId,
  parseSessionsFile,
  type StoredSession,
} from './sessionStore';

function session(patch: Partial<StoredSession> = {}): StoredSession {
  return {
    id: 'session-1',
    workspaceId: 'ws-1',
    roleId: 'worker',
    title: 'Worker',
    cwd: 'C:\\repos\\demo',
    status: 'idle',
    createdAt: 1_000,
    updatedAt: 1_000,
    approvalMode: 'auto-edits',
    ...patch,
  };
}

let dir = '';
let filePath = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fynvra-sessions-'));
  filePath = join(dir, 'sessions.json');
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const readDisk = () => JSON.parse(readFileSync(filePath, 'utf8'));

describe('parseSessionId', () => {
  it.each(['session-1', 'a', 'f3b2c1d0-1234-4abc-8def-0123456789ab', 'x_y'])('accepts %j', (id) => {
    expect(parseSessionId(id)).toBe(id);
  });

  it.each([42, '', null, '../sessions.json', 'C:\\x', 'a b', 'a'.repeat(65), 'a.jsonl'])(
    'rejects %j',
    (raw) => {
      expect(parseSessionId(raw)).toBeNull();
    }
  );
});

describe('parseSessionsFile', () => {
  it('returns no sessions for missing, corrupt or foreign data', () => {
    expect(parseSessionsFile(undefined)).toEqual([]);
    expect(parseSessionsFile('nope')).toEqual([]);
    expect(parseSessionsFile({ sessions: 'nope' })).toEqual([]);
  });

  it('keeps valid records, drops invalid and duplicate ones, and strips unknown fields', () => {
    const valid = session({
      worktreeId: 'wt_1',
      dispatchId: 'dsp_1',
      parentSessionId: 'session-0',
      model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5' },
      autoTitle: true,
    });
    const parsed = parseSessionsFile({
      version: 1,
      sessions: [
        // 分支是 Main 每次现读的，不落盘：磁盘上有也丢掉
        { ...valid, apiKey: 'sk-should-not-survive', branch: 'main' },
        { ...valid, title: 'duplicate id' },
        session({ id: '../evil' }),
        session({ id: 'no-role', roleId: 'Not A Slug' }),
        session({ id: 'no-cwd', cwd: '' }),
        session({ id: 'bad-status', status: 'busy' as never }),
        session({ id: 'bad-time', createdAt: Number.NaN }),
        session({ id: 'bad-model', model: { providerId: 'x' } as never }),
        null,
      ],
    });
    expect(parsed).toEqual([valid]);
  });

  it('keeps the session profile, treats a missing one as a normal session and drops an unknown one', () => {
    const triage = session({ id: 'triage', profile: 'triage', approvalMode: 'supervised' });
    const restricted = session({
      id: 'restricted',
      profile: 'restricted',
      approvalMode: 'supervised',
    });
    const legacy = session({ id: 'legacy' });
    const parsed = parseSessionsFile({
      sessions: [triage, restricted, legacy, { ...session({ id: 'odd' }), profile: 'admin' }],
    });
    // 读不懂的档位不能退成普通会话
    expect(parsed).toEqual([triage, restricted, legacy]);
    expect(parsed[2]).not.toHaveProperty('profile');
  });

  it('keeps the bot field (with or without chat) and drops sessions whose bot field is unreadable', () => {
    const desk = session({ id: 'desk', bot: { id: 'assistant' } });
    const group = session({
      id: 'group',
      bot: { id: 'assistant', chat: { pluginId: 'p', chatId: 'g' } },
    });
    const parsed = parseSessionsFile({
      sessions: [
        desk,
        group,
        { ...session({ id: 'bad1' }), bot: 'assistant' },
        { ...session({ id: 'bad2' }), bot: { id: 'assistant', chat: { pluginId: 'p' } } },
        { ...session({ id: 'extra' }), bot: { id: 'b', note: 'x' } },
      ],
    });
    expect(parsed).toEqual([desk, group, session({ id: 'extra', bot: { id: 'b' } })]);
  });

  it('normalizes the approval mode of profile sessions to supervised', () => {
    const parsed = parseSessionsFile({
      sessions: [
        session({ id: 'triage', profile: 'triage', approvalMode: 'auto-edits' }),
        session({ id: 'restricted', profile: 'restricted', approvalMode: 'full' }),
        session({ id: 'plain', approvalMode: 'auto-edits' }),
        // 群会话保留角色的审批档位（重启后不变成需要审批）
        session({ id: 'group', profile: 'group', approvalMode: 'full' }),
      ],
    });
    expect(parsed.map((s) => s.approvalMode)).toEqual([
      'supervised',
      'supervised',
      'auto-edits',
      'full',
    ]);
    expect(parsed[3]?.profile).toBe('group');
  });

  it('keeps the thinking level of the session model and drops only a level fynvra does not know', () => {
    const thinking = session({
      id: 'thinking',
      model: { providerId: 'openai', modelId: 'gpt-5.5', thinking: 'xhigh' },
    });
    const extraModelField = {
      ...session({ id: 'extra' }),
      model: { providerId: 'openai', modelId: 'gpt-5.5', apiKey: 'sk-x' },
    };
    const unknownLevel = {
      ...session({ id: 'unknown-level' }),
      model: { providerId: 'openai', modelId: 'gpt-5.5', thinking: 'ultra' },
    };
    const parsed = parseSessionsFile({ sessions: [thinking, extraModelField, unknownLevel] });
    const bare = { providerId: 'openai', modelId: 'gpt-5.5' };
    expect(parsed).toEqual([
      thinking,
      { ...extraModelField, model: bare },
      { ...unknownLevel, model: bare },
    ]);
  });

  it('keeps the approval mode the session was switched to', () => {
    const parsed = parseSessionsFile({
      sessions: [
        session({ id: 'a', roleId: 'worker', approvalMode: 'full' }),
        session({ id: 'b', roleId: 'orchestrator', approvalMode: 'supervised' }),
      ],
    });
    expect(parsed.map((entry) => entry.approvalMode)).toEqual(['full', 'supervised']);
  });

  it("gives records without a valid approval mode the built-in role's mode, other roles supervised", () => {
    const { approvalMode: _none, ...older } = session();
    const parsed = parseSessionsFile({
      sessions: [
        { ...older, id: 'coordinator', roleId: 'orchestrator' },
        { ...older, id: 'worker', roleId: 'worker' },
        // 自定义角色的档位要读角色文件才知道：fail-closed，按全程审批，用户可在输入框里切
        { ...older, id: 'custom', roleId: 'tester' },
        // 不认识的档位（如更新版本写的）只丢档位，不丢会话
        { ...older, id: 'unknown', roleId: 'worker', approvalMode: 'yolo' },
      ],
    });
    expect(parsed.map((entry) => [entry.id, entry.approvalMode])).toEqual([
      ['coordinator', 'full'],
      ['worker', 'auto-edits'],
      ['custom', 'supervised'],
      ['unknown', 'auto-edits'],
    ]);
  });

  it('keeps the archive time and drops only an invalid one', () => {
    const parsed = parseSessionsFile({
      sessions: [
        session({ id: 'archived', archivedAt: 5_000 }),
        { ...session({ id: 'bad-time' }), archivedAt: 'yesterday' },
        { ...session({ id: 'nan' }), archivedAt: Number.NaN },
        session({ id: 'active' }),
      ],
    });
    expect(parsed.map((entry) => [entry.id, entry.archivedAt])).toEqual([
      ['archived', 5_000],
      ['bad-time', undefined],
      ['nan', undefined],
      ['active', undefined],
    ]);
    expect(parsed[1]).not.toHaveProperty('archivedAt');
  });

  it('resets statuses that cannot outlive the previous app run', () => {
    const parsed = parseSessionsFile({
      sessions: [
        session({ id: 'a', status: 'running' }),
        session({ id: 'b', status: 'waiting-approval' }),
        session({ id: 'c', status: 'error' }),
      ],
    });
    expect(parsed.map((entry) => entry.status)).toEqual(['idle', 'idle', 'error']);
  });
});

describe('createSessionStore', () => {
  it('only proves absence after a complete load or an explicit removal', () => {
    expect(createSessionStore({ filePath }).exists('missing')).toBe(false);
    writeFileSync(filePath, '{ broken');
    const unreadable = createSessionStore({ filePath });
    expect(unreadable.exists('missing')).toBeUndefined();
    unreadable.put(session());
    expect(unreadable.exists('session-1')).toBe(true);
    unreadable.remove('session-1');
    expect(unreadable.exists('session-1')).toBe(false);
    unreadable.flush();
    writeFileSync(
      filePath,
      JSON.stringify({ version: 1, sessions: [session(), { id: 'invalid' }] })
    );
    const partial = createSessionStore({ filePath });
    expect(partial.exists('session-1')).toBe(true);
    expect(partial.exists('invalid')).toBeUndefined();
    expect(partial.exists('missing')).toBeUndefined();
  });

  it('starts empty without a file and lists sessions of one workspace, newest first', () => {
    const store = createSessionStore({ filePath });
    expect(store.list('ws-1')).toEqual([]);
    store.put(session({ id: 'old', updatedAt: 1 }));
    store.put(session({ id: 'new', updatedAt: 5, autoTitle: true }));
    store.put(session({ id: 'other', workspaceId: 'ws-2' }));
    expect(store.list('ws-1').map((entry) => entry.id)).toEqual(['new', 'old']);
    // 内部字段不进 IPC 视图
    expect(store.list('ws-1')[0]).not.toHaveProperty('autoTitle');
    expect(store.get('new')?.autoTitle).toBe(true);
  });

  it('merges updates and removes records', () => {
    const store = createSessionStore({ filePath });
    store.put(session());
    expect(store.update('session-1', { status: 'running', updatedAt: 9 })).toMatchObject({
      status: 'running',
      updatedAt: 9,
      title: 'Worker',
    });
    expect(store.update('missing', { status: 'idle' })).toBeUndefined();
    expect(store.remove('session-1')?.id).toBe('session-1');
    expect(store.remove('session-1')).toBeUndefined();
    expect(store.list('ws-1')).toEqual([]);
  });

  it('brings an archived session back to the list once it runs again', () => {
    const store = createSessionStore({ filePath });
    store.put(session({ archivedAt: 5_000 }));
    // 归档的会话换模型、换审批档位、出错：仍在归档里
    store.update('session-1', { approvalMode: 'full', updatedAt: 6_000 });
    store.update('session-1', { status: 'error', updatedAt: 7_000 });
    expect(store.get('session-1')?.archivedAt).toBe(5_000);
    // 用户在归档的会话里发了消息，或主 agent 打回 / 发消息给它：回到会话列表
    const running = store.update('session-1', { status: 'running', updatedAt: 8_000 });
    expect(running).not.toHaveProperty('archivedAt');
    expect(store.get('session-1')).not.toHaveProperty('archivedAt');
    expect(store.list('ws-1')[0]).not.toHaveProperty('archivedAt');
  });

  it('loads what an earlier store wrote', () => {
    const first = createSessionStore({ filePath });
    first.put(session({ autoTitle: true }));
    expect(first.flush()).toBe(true);
    const second = createSessionStore({ filePath });
    expect(second.get('session-1')).toEqual(session({ autoTitle: true }));
  });

  it('modelPinned 只认字面量 true，不进 IPC 视图，可清除并持久化', () => {
    const parsed = parseSessionsFile({
      sessions: [
        session({ id: 'pinned', modelPinned: true }),
        { ...session({ id: 'str' }), modelPinned: 'yes' },
        { ...session({ id: 'false-val' }), modelPinned: false },
        { ...session({ id: 'num' }), modelPinned: 1 },
      ],
    });
    expect(parsed.map((item) => item.modelPinned)).toEqual([true, undefined, undefined, undefined]);
    expect(parsed[1]).not.toHaveProperty('modelPinned');

    const store = createSessionStore({ filePath });
    store.put(session({ id: 'group-1' }));
    store.update('group-1', { modelPinned: true });
    expect(store.get('group-1')?.modelPinned).toBe(true);
    expect(store.list('ws-1')[0]).not.toHaveProperty('modelPinned');
    expect(store.flush()).toBe(true);
    expect(createSessionStore({ filePath }).get('group-1')?.modelPinned).toBe(true);

    store.update('group-1', { modelPinned: false });
    expect(store.get('group-1')).not.toHaveProperty('modelPinned');
    expect(store.flush()).toBe(true);
    expect(createSessionStore({ filePath }).get('group-1')).not.toHaveProperty('modelPinned');
  });

  it('重启后群会话（group 档位）保留档位与角色自己的审批档位，渠道档位仍规范成 supervised', () => {
    const first = createSessionStore({ filePath });
    const group = session({
      id: 'group',
      roleId: 'assistant',
      approvalMode: 'full',
      profile: 'group',
      bot: { id: 'assistant', chat: { pluginId: 'p', chatId: 'g1' } },
    });
    const worker = session({ id: 'group-worker', approvalMode: 'auto-edits', profile: 'group' });
    first.put(group);
    first.put(worker);
    first.put(session({ id: 'restricted', approvalMode: 'full', profile: 'restricted' }));
    expect(first.flush()).toBe(true);
    const second = createSessionStore({ filePath });
    expect(second.get('group')).toEqual(group);
    expect(second.get('group-worker')).toEqual(worker);
    expect(second.get('restricted')?.approvalMode).toBe('supervised');
  });

  it('debounces writes and replaces the file atomically', () => {
    vi.useFakeTimers();
    const store = createSessionStore({ filePath, debounceMs: 200 });
    store.put(session({ id: 'a' }));
    store.put(session({ id: 'b' }));
    expect(existsSync(filePath)).toBe(false);
    vi.advanceTimersByTime(200);
    expect(readDisk()).toEqual({
      version: 1,
      sessions: [session({ id: 'a' }), session({ id: 'b' })],
    });
    expect(readdirSync(dir)).toEqual(['sessions.json']);
  });

  it('keeps pending changes when a write fails and retries on the next flush', () => {
    mkdirSync(filePath);
    const store = createSessionStore({ filePath });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    store.put(session());
    expect(store.flush()).toBe(false);
    expect(errors).toHaveBeenCalled();
    rmSync(filePath, { recursive: true });
    expect(store.flush()).toBe(true);
    expect(readDisk().sessions).toHaveLength(1);
    errors.mockRestore();
  });

  it('ignores a corrupt file and overwrites it on the next write', () => {
    writeFileSync(filePath, '{ not json');
    const store = createSessionStore({ filePath });
    expect(store.list('ws-1')).toEqual([]);
    store.put(session());
    store.flush();
    expect(readDisk().sessions).toHaveLength(1);
  });
});
