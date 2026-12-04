import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MemoryPreferences } from '@shared/types/settings';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitRunner } from '../gitRepository';
import { loadSqlite } from '../providers/import/fixtures';
import type { MemoryWitness } from './evidence';
import {
  createMemoryService,
  type MemoryCaller,
  type MemoryService,
  type MemoryServiceDeps,
} from './index';
import { buildIndexText, INDEX_MAX_CHARS, INDEX_MAX_ENTRIES } from './indexText';
import { MEMORY_MERGE_INTERVAL, type MemoryCompletion, type MemoryModel } from './maintenance';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SECRET = 'known-secret-value-1';
const DAY = 86_400_000;
const main: MemoryCaller = { sessionId: 's-main', workspaceId: 'w1' };
const direct: MemoryCaller = { ...main, sessionId: 's-direct' };
const worker: MemoryCaller = { ...main, sessionId: 's-worker', dispatchId: 'd1' };
const other: MemoryCaller = { ...main, sessionId: 's-other', workspaceId: 'w3' };
let dir: string;
let service: MemoryService;
let prefs: MemoryPreferences;
let now: number;
let model: MemoryModel | undefined;
let knownFails: boolean;
let submitted: Map<string, MemoryWitness>;
let task: MemoryWitness | undefined;
let complete: ReturnType<typeof vi.fn<MemoryCompletion>>;
let changed: string[][];

const runGit: GitRunner = async (_args, cwd) => ({
  ok: true,
  stdout: cwd === join(dir, 'w3') ? SHA_B : SHA_A,
});
const make = (overrides: Partial<MemoryServiceDeps> = {}) =>
  createMemoryService({
    dbPath: join(dir, 'memory.db'),
    runGit,
    now: () => now,
    preferences: () => ({ memory: prefs }),
    workspace: (id) =>
      ['w1', 'w2', 'w3'].includes(id) ? { path: join(dir, id), vcs: 'git' } : undefined,
    recentUserMessages: async (id) => {
      const witness = submitted.get(id);
      return witness ? [witness] : [];
    },
    taskWitness: async (caller, taskId) =>
      caller === main && task?.sourceTaskId === taskId ? task : undefined,
    knownSecrets: async () => {
      if (knownFails) throw new Error('nope');
      return [SECRET];
    },
    sessionModel: () => model,
    completeText: complete,
    onChanged: (ids) => changed.push(ids),
    ...overrides,
  });

beforeAll(loadSqlite);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fynvra-memory-svc-'));
  prefs = { enabled: true, expireDays: 28 };
  now = 1_000 * DAY;
  model = undefined;
  knownFails = false;
  submitted = new Map();
  task = undefined;
  changed = [];
  complete = vi.fn<MemoryCompletion>().mockResolvedValue({ ok: false });
  service = make();
});

async function close(s: MemoryService) {
  s.stop();
  (await s.database())?.close();
}

afterEach(async () => {
  await close(service);
  rmSync(dir, { recursive: true, force: true });
});

const user = (id: string, text: string, caller = main) =>
  submitted.set(caller.sessionId, { id, text, sourceSessionId: caller.sessionId });
const write = (input: unknown, caller = main) => service.handle(caller, 'write', input);
const automatic = (content: string, caller = main, extra = {}) =>
  write({ action: 'add', category: 'rule', content, ...extra }, caller);
const search = (input: unknown = {}, caller = main) => service.handle(caller, 'search', input);
const remember = (content: string, extra = {}, caller = main, quote = `记住：${content}`) => {
  user('remember', quote, caller);
  return automatic(content, caller, { quote, ...extra });
};
const list = async (id = 'w1') => {
  const result = await service.list(id);
  if (!result.ok) throw new Error(result.error);
  return result.memories;
};

it('空项目普通直聊按需查询，不触发归并；总开关、派发和档位在宿主层拒绝', async () => {
  const history = vi.fn().mockResolvedValue({ ok: true, result: { hits: [] } });
  service = make({ history });
  expect(await service.specFor(direct)).toEqual({ index: '', write: true });
  expect(history).not.toHaveBeenCalled();
  const input = { from: '2026-06-01', to: '2026-06-07' };
  expect((await service.handle(direct, 'history', input)).ok).toBe(true);
  for (const caller of [
    worker,
    { ...main, profile: 'restricted' as const },
    { ...main, profile: 'triage' as const },
  ]) {
    expect((await service.handle(caller, 'history', input)).ok).toBe(false);
  }
  prefs.enabled = false;
  expect((await service.handle(main, 'history', input)).ok).toBe(false);
  expect(history).toHaveBeenCalledTimes(1);
  expect(complete).not.toHaveBeenCalled();
});

async function seed(
  content: string,
  extra: {
    pinned?: boolean;
    sourceKind?: 'user' | 'agent';
    files?: string[];
    evidence?: string;
  } = {}
) {
  const project = await service.openProject('w1');
  if ('error' in project) throw new Error(project.error);
  return project.store.insert(project.projectKey, {
    category: 'rule',
    content,
    sourceKind: 'agent',
    evidence: 'message:s:m1',
    ...extra,
  });
}

describe('项目记忆写入与权限', () => {
  it('拒绝多余字段、非法文件和受限会话；worker 只能搜项目记忆', async () => {
    for (const extra of [
      { force: true },
      { files: ['/etc/passwd'] },
      { files: ['C:/a.txt'] },
      { files: ['src/../a'] },
      { taskId: '../bad' },
    ]) {
      expect((await automatic('测试：使用 pnpm', main, extra)).ok).toBe(false);
    }
    for (const profile of ['triage', 'restricted'] as const)
      expect((await search({}, { ...main, profile })).ok).toBe(false);
    expect((await automatic('测试：使用 pnpm', worker)).ok).toBe(false);
    expect((await search({}, worker)).ok).toBe(true);
    expect((await search({ scope: 'global' }, worker)).ok).toBe(false);
    prefs = { ...prefs, enabled: false };
    expect((await search()).ok).toBe(false);
    expect(await service.specFor(main)).toBeUndefined();
  });

  it('同一消息、跨角色原样转述和同一任务重试都不能凑出第二次，真实独立对话可以', async () => {
    const fact = '类库入口：使用 src/client.ts。';
    const text = `第一次接入时独立核对了入口。\n${fact}`;
    expect((await automatic(fact)).ok).toBe(false);
    user('u1', text);
    expect(await automatic(fact)).toMatchObject({ ok: true, result: { status: 'candidate' } });
    expect(await automatic(fact)).toMatchObject({ result: { status: 'candidate' } });
    user('u2', text, direct);
    expect(await automatic(fact, direct)).toMatchObject({ result: { status: 'candidate' } });
    user('u3', `转述另一个角色：\n${fact}`, direct);
    expect((await automatic(fact, direct)).ok).toBe(false);
    expect(await search()).toMatchObject({ result: { total: 0 } });
    user('u4', `这次从另一个应用验证了同一个入口。\n${fact}`, direct);
    expect(await automatic(fact, direct)).toMatchObject({
      result: {
        status: 'added',
        memory: { source: { evidence: 'message:s-main:u1; message:s-direct:u4' } },
      },
    });
    expect(await automatic(fact, direct)).toMatchObject({ result: { status: 'exists' } });
    expect(await search({}, other)).toMatchObject({ result: { total: 0 } });
    expect(await search({}, { ...direct, workspaceId: 'w2' })).toMatchObject({
      result: { total: 1 },
    });

    const build = '构建：使用 pnpm run compile。';
    task = {
      id: 'd1',
      sourceTaskId: 'task_a',
      sourceSessionId: 'worker1',
      text: `第一轮独立验证。\n${build}`,
    };
    expect((await automatic(build, direct, { taskId: 'task_a' })).ok).toBe(false);
    expect(await automatic(build, main, { taskId: 'task_a' })).toMatchObject({
      result: { status: 'candidate' },
    });
    task = { ...task, id: 'd2', text: `同一任务重试。\n${build}` };
    expect(await automatic(build, main, { taskId: 'task_a' })).toMatchObject({
      result: { status: 'candidate' },
    });
    task = { ...task, id: 'd3', sourceTaskId: 'task_b', text: `另一任务独立检查。\n${build}` };
    expect(await automatic(build, main, { taskId: 'task_b' })).toMatchObject({
      result: { status: 'added' },
    });
  });

  it('同一普通会话中的不同真实用户事件也可组成两份证据', async () => {
    const fact = '构建：统一使用 pnpm。';
    user('eventA', `本地验证。\n${fact}`);
    expect(await automatic(fact)).toMatchObject({ result: { status: 'candidate' } });
    user('eventB', `检查 CI 配置。\n${fact}`);
    expect(await automatic(fact)).toMatchObject({ result: { status: 'added' } });
  });

  it('确认的关键项目入口可一次入库；无证据、密钥、日志、偏好或长内容不可自动写入', async () => {
    const fact = '发布配置文件：使用 config/release.toml。';
    user('confirm', `我确认：${fact}`);
    expect(
      await automatic(fact, main, { category: 'reference', files: ['config/release.toml'] })
    ).toMatchObject({ result: { status: 'added', memory: { files: ['config/release.toml'] } } });
    for (const content of [
      `配置文件：token=${SECRET}`,
      '环境：日志输出如下。',
      '环境：我喜欢快捷执行。',
      `环境：${'x'.repeat(181)}`,
      '环境：连接 https://user:pass@host.test',
    ]) {
      user('bad', `确认：${content}`);
      expect((await automatic(content, main, { category: 'reference' })).ok).toBe(false);
    }
    const fixed = '发布配置文件：始终使用 config/stable.toml。';
    expect((await remember(fixed)).ok).toBe(true);
    user('confirm2', `我确认：发布配置文件：使用 config/unstable.toml。`);
    expect(
      (
        await automatic('发布配置文件：使用 config/unstable.toml。', main, {
          category: 'reference',
        })
      ).ok
    ).toBe(false);
    knownFails = true;
    expect(await remember('禁止写入')).toMatchObject({
      ok: false,
      error: expect.stringContaining('cannot read known secrets'),
    });
  });

  it('固定和忘记均验证当前用户原话，且不会拿合法 quote 写入无关内容', async () => {
    const content = `提交前不要暴露 ${SECRET}`;
    expect(await remember(content)).toMatchObject({
      result: { status: 'added', memory: { pinned: true, content: '提交前不要暴露 [已移除密钥]' } },
    });
    const [{ id }] = await list();
    expect((await automatic('无关内容', main, { quote: `记住：${content}` })).ok).toBe(false);
    user('remember2', '记住：另一条约定');
    expect(
      (await write({ action: 'update', id, content: '另一条约定', quote: '记住：另一条约定' })).ok
    ).toBe(false);
    expect((await write({ action: 'delete', id })).ok).toBe(false);
    const wrong = '忘掉：#999';
    user('forget1', wrong);
    expect((await write({ action: 'delete', id, quote: wrong })).ok).toBe(false);
    const quote = `忘掉：#${id}`;
    user('forget2', quote);
    expect(await write({ action: 'delete', id, quote })).toMatchObject({
      result: { status: 'deleted', id },
    });
  });

  it('自然中文英文可以固定和忘掉同一偏好，无需照抄记忆格式', async () => {
    for (const [quote, note, forget] of [
      ['记住以后默认用中文回复', '回复语言：中文', '请忘掉以后默认用中文回复'],
      [
        'Please remember to always reply in English',
        'Response language: English',
        'Please forget to always reply in English',
      ],
    ]) {
      expect(await remember(note, {}, main, quote)).toMatchObject({
        result: { status: 'added', memory: { content: note, pinned: true } },
      });
      const [{ id }] = await list();
      user('forget', forget);
      expect(await write({ action: 'delete', id, quote: forget })).toMatchObject({
        result: { status: 'deleted' },
      });
    }
  });

  it('自然语言证据和拟写笔记独立保存，核对路径和独立事件', async () => {
    const evidence = '我们的预发布配置放在 deploy/staging.yaml，以后从那里改';
    user('u1', evidence);
    expect(
      await automatic('预发布配置：修改 deploy/staging.yaml。', main, {
        category: 'reference',
        files: ['deploy/staging.yaml'],
        evidence,
      })
    ).toMatchObject({
      result: {
        status: 'added',
        memory: {
          content: '预发布配置：修改 deploy/staging.yaml。',
          files: ['deploy/staging.yaml'],
          source: { evidence: 'message:s-main:u1' },
        },
      },
    });
    expect(
      (
        await automatic('预发布配置：修改 deploy/prod.yaml。', main, {
          category: 'reference',
          evidence,
        })
      ).ok
    ).toBe(false);

    const one = '我们安装前端依赖都是用 pnpm，CI 也一样。';
    const two = '我刚核对了流水线，安装依赖跑的是 pnpm，不需要 npm。';
    user('a', one);
    expect(await automatic('安装依赖：用 pnpm。', main, { evidence: one })).toMatchObject({
      result: { status: 'candidate' },
    });
    user('copy', `另一个角色说：${one}`, direct);
    expect((await automatic('安装依赖：执行 pnpm。', direct, { evidence: one })).ok).toBe(false);
    user('b', two, direct);
    expect(
      await automatic('安装依赖：执行 pnpm。', direct, { evidence: '安装依赖跑的是 pnpm' })
    ).toMatchObject({
      result: {
        status: 'added',
        memory: { source: { evidence: 'message:s-main:a; message:s-direct:b' } },
      },
    });
  });

  it('全局限于明确授权的低敏偏好，默认搜索、固定索引及 worker 不暴露', async () => {
    expect((await remember('回复语言：中文', { scope: 'global' })).ok).toBe(false);
    expect(
      (
        await remember(
          '服务器：example.test',
          { scope: 'global' },
          main,
          '跨项目记住：服务器：example.test'
        )
      ).ok
    ).toBe(false);
    expect(
      (await remember('回复语言：中文', { scope: 'global' }, main, '跨项目记住：回复语言：中文')).ok
    ).toBe(true);
    expect(
      (
        await remember(
          'Response language: English',
          { scope: 'global' },
          main,
          'Remember: globally: Response language: English'
        )
      ).ok
    ).toBe(true);
    expect(await search({}, other)).toMatchObject({ result: { total: 0 } });
    expect(await search({ scope: 'global' }, other)).toMatchObject({
      result: { total: 1, memories: [{ content: 'Response language: English' }] },
    });
    expect(await service.specFor(main)).toEqual({ index: '', write: true });
    expect((await search({ scope: 'global' }, worker)).ok).toBe(false);
  });

  it('只注入固定规则，上限 8 条和 1000 字；只有未固定记忆的 worker 仍可检索', async () => {
    expect(await service.specFor(worker)).toBeUndefined();
    await seed('未固定：不注入。');
    expect(await service.specFor(worker)).toEqual({ index: '', write: false });
    await remember('非规则固定内容', { category: 'reference' });
    for (let i = 0; i < 10; i++) await remember(`固定规则 ${i}`);
    const spec = await service.specFor(worker);
    expect(spec?.index.split('\n')).toHaveLength(INDEX_MAX_ENTRIES);
    expect(spec?.index).not.toMatch(/未固定|非规则/);
    const project = await service.openProject('w1');
    if ('error' in project) throw new Error(project.error);
    for (let i = 0; i < 10; i++) await seed(`${i}-${'长'.repeat(150)}`, { pinned: true });
    expect(buildIndexText(project.store.all(project.projectKey)).length).toBeLessThanOrEqual(
      INDEX_MAX_CHARS
    );
  });

  it('候选有独立限额、仅保存短笔记和证据定位，不保存原话，30 日淘汰', async () => {
    for (let i = 0; i < 102; i++) {
      const fact = `测试${i}：使用 pnpm。`;
      user(`u${i}`, `屏幕上出现可识别的临时标识。\n${fact}`);
      expect(await automatic(fact)).toMatchObject({ result: { status: 'candidate' } });
    }
    const db = await service.database();
    expect(db?.prepare('SELECT witness FROM memory_candidates').all()).toHaveLength(100);
    expect(JSON.stringify(db?.prepare('SELECT * FROM memory_candidates').all())).not.toContain(
      '屏幕上出现可识别的临时标识'
    );
    now += 30 * DAY;
    await service.sweep();
    expect(db?.prepare('SELECT * FROM memory_candidates').all()).toEqual([]);
  });

  it('IPC 管理、隔离和加密失败能正常反馈；打开失败后重试', async () => {
    expect(
      await service.create({ workspaceId: 'w1', category: 'rule', content: `用 ${SECRET}` })
    ).toMatchObject({ memory: { pinned: true, sourceKind: 'user', content: '用 [已移除密钥]' } });
    const [{ id }] = await list('w2');
    expect(await service.update({ workspaceId: 'w3', id, pinned: false })).toMatchObject({
      ok: false,
    });
    expect(await service.update({ workspaceId: 'w1', id, pinned: false })).toMatchObject({
      ok: true,
    });
    expect(await service.clear('w2')).toMatchObject({ ok: true, removed: 1 });
    expect(changed.at(-1)?.sort()).toEqual(['w1', 'w2']);
    const dbPath = join(dir, 'blocker');
    mkdirSync(dbPath);
    const blocked = make({ dbPath });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await blocked.specFor(main)).toBeUndefined();
      rmSync(dbPath, { recursive: true });
      expect(await blocked.specFor(main)).not.toBeUndefined();
    } finally {
      await close(blocked);
      warn.mockRestore();
    }
  });
});

describe('周期归并', () => {
  it('切到 gpt-6.2-astra xhigh 后按该模型请求并生成短摘要，原文停用可恢复', async () => {
    const shorter = await seed('缓存配置：默认把缓存保存到本地目录。', {
      evidence: 'message:s:short',
    });
    const duplicate = await seed('缓存配置：缓存文件统一放在机器自己的本地目录。', {
      evidence: 'task:other',
      files: ['config/cache.toml'],
    });
    const unique = await seed('索引：开启增量构建。');
    const manual = await seed('缓存：用户手工记录。', { sourceKind: 'user' });
    expect(complete).not.toHaveBeenCalled();
    await service.sweep();
    service.noteUserActivity(main.sessionId, main.workspaceId);
    await service.sweep();
    expect(complete).not.toHaveBeenCalled();
    model = { providerId: 'provider', modelId: 'A', thinking: 'medium' };
    service.noteUserActivity(main.sessionId, main.workspaceId);
    model = { providerId: 'selected', modelId: 'gpt-6.2-astra', thinking: 'xhigh' };
    const content = '缓存配置：缓存存本地。';
    complete.mockResolvedValue({
      ok: true,
      text: JSON.stringify([{ ids: [shorter.id, duplicate.id], content }]),
    });
    await Promise.all([service.sweep(), service.sweep(), service.sweep()]);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({
        model: { providerId: 'selected', modelId: 'gpt-6.2-astra' },
        thinking: 'xhigh',
        maxTokens: 8192,
        timeoutMs: 120_000,
      })
    );
    expect(complete.mock.calls[0][0]).not.toHaveProperty('sessionId');
    expect(complete.mock.calls[0][0].prompt).not.toMatch(/索引|手工记录|message:s|config\/cache/);
    expect(await list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          content,
          status: 'active',
          evidence: `memory:#${shorter.id}; memory:#${duplicate.id}`,
          files: ['config/cache.toml'],
        }),
        expect.objectContaining({
          id: shorter.id,
          status: 'disabled',
          content: shorter.content,
          evidence: 'message:s:short',
        }),
        expect.objectContaining({
          id: duplicate.id,
          status: 'disabled',
          content: duplicate.content,
          evidence: 'task:other',
        }),
        expect.objectContaining({ id: unique.id, status: 'active' }),
        expect.objectContaining({ id: manual.id, status: 'active' }),
      ])
    );
    expect(await search()).toMatchObject({ result: { total: 3 } });
    expect(
      await service.update({ workspaceId: 'w1', id: shorter.id, status: 'active' })
    ).toMatchObject({ memory: { status: 'active', content: shorter.content } });
    now += 100 * DAY;
    await service.sweep();
    expect((await list()).find(({ id }) => id === manual.id)?.status).toBe('active');
  });

  it('请求失败保留原条目；重启的周预算和未变化指纹都不会重复请求', async () => {
    await seed('缓存：使用本地目录。');
    await seed('缓存: 使用本地目录。使用本地目录。');
    model = { providerId: 'selected', modelId: 'missing' };
    service.noteUserActivity(main.sessionId, main.workspaceId);
    await service.sweep();
    expect(await list()).toHaveLength(2);
    await close(service);
    service = make();
    now += DAY;
    model = { providerId: 'selected', modelId: 'available' };
    service.noteUserActivity(main.sessionId, main.workspaceId);
    await service.sweep();
    now += MEMORY_MERGE_INTERVAL;
    service.noteUserActivity(main.sessionId, main.workspaceId);
    await service.sweep();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(await list()).toHaveLength(2);
  });

  it('归档达到上限时不请求模型，也不淘汰原文', async () => {
    const project = await service.openProject('w1');
    if ('error' in project) throw new Error(project.error);
    for (let i = 0; i < 100; i++) {
      const archive = await seed(`旧来源：历史摘要原文 ${i}。`);
      project.store.db
        .prepare("UPDATE memories SET status = 'disabled', consolidated_into = 999 WHERE id = ?")
        .run(archive.id);
    }
    await seed('缓存：用本地目录。');
    await seed('缓存：默认使用本地目录。');
    model = { providerId: 'selected', modelId: 'gpt-6.2-astra', thinking: 'xhigh' };
    service.noteUserActivity(main.sessionId, main.workspaceId);
    await service.sweep();
    expect(complete).not.toHaveBeenCalled();
    expect(await search()).toMatchObject({ result: { total: 2 } });
    expect(await list()).toHaveLength(102);
  });

  it('拒绝混写不同条件，并发用户编辑不被归并覆盖', async () => {
    const short = await seed('连接配置：预发布使用 deploy/staging.yaml，重试 3 次。');
    const long = await seed('连接配置：生产不使用 deploy/prod.yaml，重试 5 次。');
    const similar = await seed('连接配置：预发布读 deploy/staging.yaml，重试上限是 3 次。');
    model = { providerId: 'selected', modelId: 'B' };
    service.noteUserActivity(main.sessionId, main.workspaceId);
    const content = '连接配置：预发布用 deploy/staging.yaml，最多重试 3 次。';
    complete.mockResolvedValue({
      ok: true,
      text: JSON.stringify([{ ids: [short.id, long.id], content }]),
    });
    await service.sweep();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(await search()).toMatchObject({ result: { total: 3 } });
    now += MEMORY_MERGE_INTERVAL;
    service.noteUserActivity(main.sessionId, main.workspaceId);
    await seed('连接配置：预发布读取 deploy/staging.yaml，设为重试 3 次。');
    complete.mockImplementationOnce(async () => {
      await service.update({
        workspaceId: 'w1',
        id: similar.id,
        content: '连接配置：用户修订。',
        pinned: false,
      });
      return { ok: true, text: JSON.stringify([{ ids: [short.id, similar.id], content }]) };
    });
    await service.sweep();
    expect(await list()).toHaveLength(4);
    expect((await list()).find(({ id }) => id === similar.id)).toMatchObject({
      content: '连接配置：用户修订。',
      sourceKind: 'user',
    });
  });
});
