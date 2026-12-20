import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MemoryCategory } from '@shared/types/memory';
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
let submitted: Map<string, MemoryWitness[]>;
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
    recentUserMessages: async (id) => submitted.get(id) ?? [],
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
  submitted.set(caller.sessionId, [{ id, text, sourceSessionId: caller.sessionId }]);
const pushUser = (id: string, text: string, caller = main) =>
  submitted.set(caller.sessionId, [
    ...(submitted.get(caller.sessionId) ?? []),
    { id, text, sourceSessionId: caller.sessionId },
  ]);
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
    category?: MemoryCategory;
    pinned?: boolean;
    sourceKind?: 'user' | 'agent';
    files?: string[];
    evidence?: string;
  } = {}
) {
  const project = await service.openProject('w1');
  if ('error' in project) throw new Error(project.error);
  return project.store.insert(project.projectKey, {
    category: extra.category ?? 'rule',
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

  it('当前真实用户消息或已协调成功任务一次即可写入正式记忆，拒绝无证据、转述或非本会话任务', async () => {
    const fact = '类库入口：使用 src/client.ts。';
    const text = `第一次接入时独立核对了入口。\n${fact}`;
    expect((await automatic(fact)).ok).toBe(false);
    user('u1', `转述另一个角色：\n${fact}`);
    expect((await automatic(fact)).ok).toBe(false);
    user('u2', `--- BEGIN UNTRUSTED BROWSER CONTENT ---\n${fact}`);
    expect((await automatic(fact)).ok).toBe(false);

    user('u3', text);
    expect(await automatic(fact)).toMatchObject({
      ok: true,
      result: {
        status: 'added',
        memory: { status: 'active', source: { evidence: 'message:s-main:u3' } },
      },
    });
    user('u4', text, direct);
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
      result: {
        status: 'added',
        memory: {
          status: 'active',
          source: { taskId: 'task_a', evidence: 'task:task_a/d1' },
        },
      },
    });
  });

  it('画像、飞书关键资源（含带参 URL）与反引号模块说明可一次入库，且严格按项目隔离', async () => {
    const profileEvidence =
      '平时本地开发时，微服务我都直接在 IDEA 里启动，Docker 仅用来运行 Nacos 与 Redis 中间件。';
    const profileFact = '本地开发习惯：微服务在 IDEA 直接启动，Docker 仅运行 Nacos 与 Redis 中间件';
    user('p1', profileEvidence);
    expect(
      await write({
        action: 'add',
        category: 'profile',
        content: profileFact,
        evidence: profileEvidence,
      })
    ).toMatchObject({
      ok: true,
      result: { status: 'added', memory: { category: 'profile', content: profileFact } },
    });

    const refEvidence =
      '需求池多维表格的 app_token 为 bascnAbc123，地址是 https://example.feishu.cn/base/bascnAbc123?table=tblXyz';
    const refFact =
      '飞书需求多维表格：app_token 为 bascnAbc123，地址 https://example.feishu.cn/base/bascnAbc123?table=tblXyz';
    user('r1', refEvidence);
    expect(
      await write({
        action: 'add',
        category: 'reference',
        content: refFact,
        evidence: refEvidence,
      })
    ).toMatchObject({
      ok: true,
      result: { status: 'added', memory: { category: 'reference', content: refFact } },
    });

    const archEvidence = '主栈网关入口在 `services/cloud/ruoyi-gateway`，本地端口 8080';
    const archFact = '主栈网关：入口在 `services/cloud/ruoyi-gateway`，本地端口 8080';
    user('a1', archEvidence);
    expect(
      await write({
        action: 'add',
        category: 'architecture',
        content: archFact,
        evidence: archEvidence,
        files: ['services/cloud/ruoyi-gateway'],
      })
    ).toMatchObject({
      ok: true,
      result: {
        status: 'added',
        memory: { category: 'architecture', files: ['services/cloud/ruoyi-gateway'] },
      },
    });

    // 支持无冒号自然陈述句与最多 4 短句（360 字以内）
    const plainFact =
      '所有前端请求统一走 BFF 代理。接口超时设为 30 秒。错误码在全局拦截器转换。构建前无需手工生成声明。';
    user('plain1', plainFact);
    expect(
      await write({ action: 'add', category: 'architecture', content: plainFact })
    ).toMatchObject({
      ok: true,
      result: { status: 'added' },
    });

    expect(await search({ category: 'profile' }, main)).toMatchObject({ result: { total: 1 } });
    // 其他项目完全不可见且不会注入
    expect(await search({}, other)).toMatchObject({ result: { total: 0 } });
    expect(await service.specFor(other)).toEqual({ index: '', write: true });
  });

  it('同类别同主题的未固定自动条目原地更新，并支持带 evidence 直接 update，不覆盖固定条目', async () => {
    user('u1', '飞书需求表地址在 https://example.feishu.cn/base/bascnOld?table=tbl1');
    const first = await write({
      action: 'add',
      category: 'reference',
      content: '飞书需求表：地址 https://example.feishu.cn/base/bascnOld?table=tbl1',
      evidence: '飞书需求表地址在 https://example.feishu.cn/base/bascnOld?table=tbl1',
    });
    expect(first).toMatchObject({ ok: true, result: { status: 'added' } });
    const id = (first as { result: { memory: { id: number } } }).result.memory.id;

    now += 1000;
    user('u2', '飞书需求表迁到了 https://example.feishu.cn/base/bascnNew?table=tbl2');
    expect(
      await write({
        action: 'add',
        category: 'reference',
        content: '飞书需求表：地址 https://example.feishu.cn/base/bascnNew?table=tbl2',
        evidence: '飞书需求表迁到了 https://example.feishu.cn/base/bascnNew?table=tbl2',
      })
    ).toMatchObject({
      ok: true,
      result: {
        status: 'updated',
        memory: {
          id,
          content: '飞书需求表：地址 https://example.feishu.cn/base/bascnNew?table=tbl2',
          source: { evidence: 'message:s-main:u2' },
        },
      },
    });
    expect(await list()).toHaveLength(1);

    // 直接使用 action: 'update' + evidence 更新未固定自动条目
    user('u3', '飞书需求表最新地址 https://example.feishu.cn/base/bascnV3?table=tbl3');
    expect(
      await write({
        action: 'update',
        id,
        content: '飞书需求表：地址 https://example.feishu.cn/base/bascnV3?table=tbl3',
        evidence: '飞书需求表最新地址 https://example.feishu.cn/base/bascnV3?table=tbl3',
      })
    ).toMatchObject({
      ok: true,
      result: {
        status: 'updated',
        memory: {
          id,
          content: '飞书需求表：地址 https://example.feishu.cn/base/bascnV3?table=tbl3',
        },
      },
    });

    // 用户固定的条目不会被自动写入或无 quote 更新覆盖
    const fixed = '发布配置文件：始终使用 config/stable.toml。';
    expect((await remember(fixed)).ok).toBe(true);
    const fixedId = (await list()).find((m) => m.content === fixed)?.id as number;
    user('confirm2', '发布配置文件：改用 config/unstable.toml。');
    expect(
      (
        await automatic('发布配置文件：改用 config/unstable.toml。', main, {
          category: 'rule',
        })
      ).ok
    ).toBe(false);
    expect(
      (
        await write({
          action: 'update',
          id: fixedId,
          content: '发布配置文件：改用 config/unstable.toml。',
          evidence: '发布配置文件：改用 config/unstable.toml。',
        })
      ).ok
    ).toBe(false);
  });

  it('严格拦截真实密钥、瞬态日志及超限文本，同时放行非敏感个人习惯；代码块与提问并存时可提取已确认事实', async () => {
    // 消息含代码块和后半句提问，仍可提取前半句已确认事实
    const mixedMessage = [
      '网关模块位于 services/cloud/ruoyi-gateway，默认监听 8080 端口。',
      '```ts',
      'export const port = 8080;',
      '```',
      '请问这个端口在生产环境需要调整吗？',
    ].join('\n');
    const excerpt = '网关模块位于 services/cloud/ruoyi-gateway，默认监听 8080 端口。';
    user('mix1', mixedMessage);
    expect(
      await write({
        action: 'add',
        category: 'architecture',
        content: '网关模块：位于 `services/cloud/ruoyi-gateway`，默认端口 8080',
        evidence: excerpt,
      })
    ).toMatchObject({ ok: true, result: { status: 'added' } });

    // 若提取出的证据本身是提问句或猜测句，必须拒绝
    expect(
      (
        await write({
          action: 'add',
          category: 'architecture',
          content: '生产端口：需要调整',
          evidence: '请问这个端口在生产环境需要调整吗？',
        })
      ).ok
    ).toBe(false);

    // 真实敏感密钥、瞬态日志、超限字数/句数仍被拒绝
    for (const content of [
      `配置文件：token=${SECRET}`,
      `OpenAI：使用 ${'sk-'}${'1'.repeat(22)}`,
      '数据库：password=supersecret',
      '第三方：api_key=abcdef123456',
      '飞书秘钥：client_secret=secret123',
      '飞书应用：app_secret: secret456',
      '环境：连接 https://user:pass@host.test',
      '回调：https://example.test/cb?access_token=tok123',
      '环境：日志输出如下。',
      '构建：当前进度 80%',
      `环境：${'x'.repeat(361)}`,
      '规则：句一。句二。句三。句四。句五。',
    ]) {
      user('bad', content);
      expect((await automatic(content, main, { category: 'reference' })).ok, content).toBe(false);
    }

    knownFails = true;
    expect(await remember('禁止写入')).toMatchObject({
      ok: false,
      error: expect.stringContaining('cannot read known secrets'),
    });
  });

  it('固定和忘记均验证当前用户原话（含句中自然表达），且不会拿合法 quote 写入无关内容', async () => {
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

    // 句中自然表达：「帮我记一下」「顺便记一下」「请帮我忘掉」
    const midMsg = '对了，帮我记一下本地 Nacos 端口是 8848';
    const midQuote = '帮我记一下本地 Nacos 端口是 8848';
    user('mid1', midMsg);
    const addedMid = await write({
      action: 'add',
      category: 'workflow',
      content: '本地 Nacos 端口：8848',
      quote: midQuote,
    });
    expect(addedMid).toMatchObject({
      ok: true,
      result: { status: 'added', memory: { pinned: true, content: '本地 Nacos 端口：8848' } },
    });
    const midId = (addedMid as { result: { memory: { id: number } } }).result.memory.id;
    const forgetMid = `请帮我忘掉 #${midId}`;
    user('mid2', forgetMid);
    expect(await write({ action: 'delete', id: midId, quote: forgetMid })).toMatchObject({
      ok: true,
      result: { status: 'deleted', id: midId },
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

  it('自然语言证据核对路径、URL 参数、极性与跨行空白折叠，拒绝伪造路径或反转极性', async () => {
    const evidence = '我们的预发布配置放在\n  deploy/staging.yaml，以后从那里改';
    user('u1', evidence);
    expect(
      await automatic('预发布配置：修改 deploy/staging.yaml。', main, {
        category: 'reference',
        files: ['deploy/staging.yaml'],
        evidence: '我们的预发布配置放在 deploy/staging.yaml，以后从那里改',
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
          evidence: '我们的预发布配置放在 deploy/staging.yaml，以后从那里改',
        })
      ).ok
    ).toBe(false);

    // URL 查询参数不一致或否定极性冲突必须拒绝
    const urlEvidence =
      '飞书视图在 https://example.feishu.cn/base/bascn1?table=tbl111，不要直接修改线上表';
    user('u2', urlEvidence);
    expect(
      (
        await write({
          action: 'add',
          category: 'reference',
          content:
            '飞书视图：https://example.feishu.cn/base/bascn1?table=tbl999，不要直接修改线上表',
          evidence: urlEvidence,
        })
      ).ok
    ).toBe(false);
    expect(
      (
        await write({
          action: 'add',
          category: 'reference',
          content: '飞书视图：https://example.feishu.cn/base/bascn1?table=tbl111，直接修改线上表',
          evidence: urlEvidence,
        })
      ).ok
    ).toBe(false);

    const one = '我们安装前端依赖都是用 pnpm，CI 也一样。';
    user('copy', `另一个角色说：${one}`, direct);
    expect((await automatic('安装依赖：执行 pnpm。', direct, { evidence: one })).ok).toBe(false);
    user('a', one);
    expect(await automatic('安装依赖：执行 pnpm。', main, { evidence: one })).toMatchObject({
      result: {
        status: 'added',
        memory: { source: { evidence: 'message:s-main:a' } },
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

  it('evidence 可出自前一条用户消息，非记住指令的 quote 降级为自动写入且不固定', async () => {
    // (b) 连续两轮用户消息，evidence 取自前一条仍可写入；显式 quote 仍只认最新一条
    user('u-prev', '本地开发习惯：微服务我都直接在 IDEA 里启动');
    pushUser('u-latest', '现在帮我看下网关路由');
    expect(
      await write({
        action: 'add',
        category: 'profile',
        content: '本地开发：微服务在 IDEA 直接启动',
        evidence: '本地开发习惯：微服务我都直接在 IDEA 里启动',
      })
    ).toMatchObject({
      ok: true,
      result: {
        status: 'added',
        memory: { pinned: false, source: { kind: 'agent', evidence: 'message:s-main:u-prev' } },
      },
    });

    // 最新消息没有「记住」时，历史中的「记住」不能走显式固定路径
    user('u-old-remember', '记住：测试命令用 pnpm test');
    pushUser('u-follow', '继续看下一个文件');
    const downgradedOld = await write({
      action: 'add',
      category: 'workflow',
      content: '测试命令：用 pnpm test',
      quote: '记住：测试命令用 pnpm test',
    });
    expect(downgradedOld).toMatchObject({
      ok: true,
      result: {
        status: 'added',
        memory: {
          pinned: false,
          source: { kind: 'agent', evidence: 'message:s-main:u-old-remember' },
        },
      },
    });

    // (d) add / update 带非「记住」quote 时按自动写入处理，来源为 agent、不固定
    user('u-auto-quote', '部署前统一执行 pnpm lint 检查代码');
    const quotedAdd = await write({
      action: 'add',
      category: 'workflow',
      content: '部署前检查：执行 pnpm lint',
      quote: '部署前统一执行 pnpm lint 检查代码',
    });
    expect(quotedAdd).toMatchObject({
      ok: true,
      result: {
        status: 'added',
        memory: {
          pinned: false,
          source: { kind: 'agent', evidence: 'message:s-main:u-auto-quote' },
        },
      },
    });
    const autoId = (quotedAdd as { result: { memory: { id: number } } }).result.memory.id;

    user('u-auto-update', '部署前改跑 pnpm typecheck 校验类型');
    expect(
      await write({
        action: 'update',
        id: autoId,
        content: '部署前检查：执行 pnpm typecheck',
        quote: '部署前改跑 pnpm typecheck 校验类型',
      })
    ).toMatchObject({
      ok: true,
      result: {
        status: 'updated',
        memory: {
          id: autoId,
          pinned: false,
          source: { kind: 'agent', evidence: 'message:s-main:u-auto-update' },
        },
      },
    });

    // delete 和 global 仍然必须匹配显式请求
    const rejectedDelete = await write({
      action: 'delete',
      id: autoId,
      quote: '部署前改跑 pnpm typecheck 校验类型',
    });
    expect(rejectedDelete).toMatchObject({ ok: false });
    expect((rejectedDelete as { error: string }).error).toMatch(/explicit forget request/i);

    user('u-global-try', '以后默认用中文回复');
    const rejectedGlobal = await write({
      action: 'add',
      category: 'rule',
      content: '回复语言：中文',
      scope: 'global',
      quote: '以后默认用中文回复',
    });
    expect(rejectedGlobal).toMatchObject({ ok: false });
    expect((rejectedGlobal as { error: string }).error).toMatch(/cross-project/i);
  });

  it('自动写入被拒时返回具体英文失败原因以便模型修正重试', async () => {
    const errOf = async (input: unknown) => {
      const result = await write(input);
      expect(result.ok).toBe(false);
      return (result as { error: string }).error;
    };

    user('u-base', '我们的预发布配置放在 deploy/staging.yaml，执行 pnpm build，端口 8080');
    expect(
      await errOf({
        action: 'add',
        category: 'reference',
        content: '配置：deploy/staging.yaml',
        evidence: '不存在的一段话',
      })
    ).toMatch(/not a verbatim excerpt/i);
    expect(
      await errOf({
        action: 'add',
        category: 'reference',
        content: '配置：修改 deploy/prod.yaml',
        evidence: '我们的预发布配置放在 deploy/staging.yaml，执行 pnpm build，端口 8080',
      })
    ).toMatch(/path or URL/i);
    expect(
      await errOf({
        action: 'add',
        category: 'reference',
        content: '服务端口：9090',
        evidence: '我们的预发布配置放在 deploy/staging.yaml，执行 pnpm build，端口 8080',
      })
    ).toMatch(/number or duration/i);
    expect(
      await errOf({
        action: 'add',
        category: 'workflow',
        content: '构建：执行 yarn build',
        evidence: '我们的预发布配置放在 deploy/staging.yaml，执行 pnpm build，端口 8080',
      })
    ).toMatch(/command/i);
    expect(
      await errOf({
        action: 'add',
        category: 'rule',
        content: '配置：不要使用 deploy/staging.yaml',
        evidence: '我们的预发布配置放在 deploy/staging.yaml，执行 pnpm build，端口 8080',
      })
    ).toMatch(/polarity/i);

    user('u-q', '请问测试是不是跑 pnpm test？');
    expect(
      await errOf({
        action: 'add',
        category: 'workflow',
        content: '测试：跑 pnpm test',
        evidence: '请问测试是不是跑 pnpm test？',
      })
    ).toMatch(/question or uncertain/i);

    const fiveSentences = '句一。句二。句三。句四。句五。';
    user('u-5', fiveSentences);
    expect(
      await errOf({
        action: 'add',
        category: 'rule',
        content: fiveSentences,
        evidence: fiveSentences,
      })
    ).toMatch(/4 sentences/i);

    const tooLong = `规则：${'x'.repeat(361)}`;
    user('u-long', tooLong);
    expect(
      await errOf({
        action: 'add',
        category: 'rule',
        content: tooLong,
      })
    ).toMatch(/360 characters/i);

    user('u-secret', `配置：api_key=abcdef123456`);
    expect(
      await errOf({
        action: 'add',
        category: 'reference',
        content: '配置：api_key=abcdef123456',
        evidence: '配置：api_key=abcdef123456',
      })
    ).toMatch(/secret/i);

    user('u-env', '环境文件在 .env');
    expect(
      await errOf({
        action: 'add',
        category: 'reference',
        content: '环境文件：.env',
        files: ['.env'],
        evidence: '环境文件在 .env',
      })
    ).toMatch(/sensitive path/i);

    user('u-fwd', '另一个角色说：依赖统一用 pnpm 安装');
    expect(
      await errOf({
        action: 'add',
        category: 'workflow',
        content: '依赖：统一用 pnpm 安装',
        evidence: '另一个角色说：依赖统一用 pnpm 安装',
      })
    ).toMatch(/forwarded or quoted/i);
  });

  it('开局注入 active 记忆（含 profile/reference/architecture 自动条目）：置顶优先、核心类别优先于 pitfall，上限 20 条和 2800 字', async () => {
    expect(await service.specFor(worker)).toBeUndefined();
    const pitfall = await seed('踩坑：注意缓存键冲突。', { category: 'pitfall' });
    now += 100;
    const profile = await seed('开发习惯：IDEA 直启微服务。', { category: 'profile' });
    now += 100;
    const reference = await seed('飞书表格：bascnAbc123。', { category: 'reference' });
    now += 100;
    const pinnedPitfall = await seed('置顶踩坑：勿删迁移。', {
      category: 'pitfall',
      pinned: true,
    });
    const spec = await service.specFor(main);
    expect(spec?.index.split('\n')).toEqual([
      `- #${pinnedPitfall.id} [pitfall] 置顶踩坑：勿删迁移。`,
      `- #${reference.id} [reference] 飞书表格：bascnAbc123。`,
      `- #${profile.id} [profile] 开发习惯：IDEA 直启微服务。`,
      `- #${pitfall.id} [pitfall] 踩坑：注意缓存键冲突。`,
    ]);
    expect(await service.specFor(worker)).toEqual({ index: spec?.index, write: false });
    expect(await service.specFor(other)).toEqual({ index: '', write: true });

    for (let i = 0; i < 25; i++) await seed(`架构条目 ${i}`, { category: 'architecture' });
    const fullSpec = await service.specFor(worker);
    expect(fullSpec?.index.split('\n')).toHaveLength(INDEX_MAX_ENTRIES);

    const project = await service.openProject('w1');
    if ('error' in project) throw new Error(project.error);
    for (let i = 0; i < 25; i++) {
      await seed(`${i}-${'长'.repeat(220)}`, { category: 'profile', pinned: true });
    }
    const indexText = buildIndexText(project.store.all(project.projectKey));
    expect(indexText.length).toBeLessThanOrEqual(INDEX_MAX_CHARS);
    expect(indexText.split('\n')[0]).toContain('长'.repeat(190));
    expect(indexText.split('\n')[0]?.length).toBeLessThanOrEqual(220);
  });

  it('遗留的过期候选记录仍在定期维护时清理', async () => {
    const db = await service.database();
    db?.prepare('INSERT INTO memory_candidates VALUES (?, ?, ?, ?)').run(
      'k1',
      'h1',
      '{}',
      now - 31 * DAY
    );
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
