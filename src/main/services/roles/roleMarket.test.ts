import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonFileRoleStore } from '@fynvra/core';
import type { ModelProvider } from '@shared/types/llm';
import { type PluginEntry, parseRemotePluginSource } from '@shared/types/plugins';
import type { RoleInstallStep } from '@shared/types/roleMarket';
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { configureMainLocale } from '../../i18n';
import { createMcpRegistry, type McpRegistry } from '../mcp/mcpRegistry';
import type { MarketHttpGet } from '../plugins/marketHttp';
import { MarketHttpError } from '../plugins/marketHttp';
import { createSkillRegistry, type SkillRegistry } from '../skills/skillRegistry';
import {
  createRoleMarket,
  type PluginInstallOutcome,
  type RoleMarketDeps,
  remoteSource,
} from './roleMarket';

const BASE = 'https://example.test/dist/';
const ID = 'fullstack-dev-3f9a1c';

const keys = generateKeyPairSync('ed25519');
const PEM = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const other = generateKeyPairSync('ed25519');

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const signWith = (key: typeof keys.privateKey) => (bytes: Uint8Array) =>
  `${sign(null, bytes, key).toString('base64')}\n`;

function manifest(version: string, patch: (m: Record<string, unknown>) => void = () => {}) {
  const value: Record<string, unknown> = {
    schemaVersion: 1,
    id: ID,
    version,
    name: '全栈开发工程师',
    description: '一句话用途',
    author: 'someone',
    changelog: `v${version}`,
    role: {
      systemPrompt: `提示词 ${version}`,
      tools: 'all',
      approvalMode: 'full',
      model: { modelId: 'claude-opus-5-5', thinking: 'high' },
      skills: ['review'],
      mcpServers: [
        {
          name: 'playwright',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@playwright/mcp@latest'],
          envKeys: [],
        },
        {
          name: 'context7',
          transport: 'http',
          url: 'https://mcp.context7.com/mcp',
          headerKeys: ['CONTEXT7_API_KEY', 'OPTIONAL'],
        },
      ],
      plugins: [
        { source: 'market:com.example.foo' },
        { source: 'npm:pi-foo@1.2.3' },
        { source: 'git:https://github.com/example/pi-bar.git' },
      ],
    },
  };
  patch(value);
  return value;
}

function roleZip(version: string, files: Record<string, string> = {}, m = manifest(version)) {
  return zipSync(
    Object.fromEntries(
      Object.entries({
        'role.json': JSON.stringify(m),
        'skills/review/SKILL.md': `---\nname: review\ndescription: 审查 ${version}\n---\n正文 ${version}`,
        ...files,
      }).map(([key, value]) => [key, strToU8(value)])
    )
  );
}

interface VersionSpec {
  version: string;
  zip?: Uint8Array;
  size?: number;
  sha256?: string;
  readme?: string;
}

let dir: string;
let files: Map<string, Uint8Array>;
let http: Mock<MarketHttpGet>;
let skills: SkillRegistry;
let mcp: McpRegistry;
let roles: JsonFileRoleStore;
let plugins: PluginEntry[];
let installMarket: Mock<(id: string) => Promise<PluginInstallOutcome>>;
let installRemote: Mock<(source: string) => Promise<PluginInstallOutcome>>;
let providers: ModelProvider[];
let onChanged: Mock<(what: 'skills' | 'mcp' | 'roles') => void>;
let clock: number;

function plugin(id: string, source: string, market?: string): PluginEntry {
  return {
    id,
    name: id,
    source,
    kind: market ? 'market' : 'npm',
    path: `/plugins/${id}`,
    enabled: true,
    ...(market
      ? { market: { id: market, version: '1.0.0', sha256: 'a'.repeat(64), tier: 'reviewed' } }
      : {}),
  } as PluginEntry;
}

function publish(
  versions: VersionSpec[],
  options: { sequence?: number; revoked?: unknown[]; signer?: (b: Uint8Array) => string } = {}
) {
  const entries = versions.map((spec) => {
    const bytes = spec.zip ?? roleZip(spec.version);
    const path = `packages/${ID}/${spec.version}.zip`;
    files.set(BASE + path, bytes);
    const entry: Record<string, unknown> = {
      version: spec.version,
      commit: 'c'.repeat(40),
      changelog: 'notes',
      publishedAt: '2026-12-20T03:10:00.000Z',
      package: { path, sha256: spec.sha256 ?? sha(bytes), size: spec.size ?? bytes.length },
    };
    if (spec.readme !== undefined) {
      const readme = strToU8(spec.readme);
      const readmePath = `readme/${ID}/${spec.version}.md`;
      files.set(BASE + readmePath, readme);
      entry.readme = { path: readmePath, sha256: sha(readme), size: readme.length };
    }
    return entry;
  });
  const index = strToU8(
    JSON.stringify({
      schemaVersion: 1,
      sequence: options.sequence ?? 1,
      generatedAt: '2026-12-20T03:10:00.000Z',
      roles: [
        { id: ID, name: '全栈开发工程师', description: 'd', author: 'someone', versions: entries },
      ],
      revoked: options.revoked ?? [],
    })
  );
  files.set(`${BASE}roles-index.json`, index);
  files.set(
    `${BASE}roles-index.json.sig`,
    strToU8((options.signer ?? signWith(keys.privateKey))(index))
  );
}

function create(overrides: Partial<RoleMarketDeps> = {}) {
  return createRoleMarket({
    http,
    publicKeys: [PEM],
    baseUrl: BASE,
    cachePath: join(dir, 'role-market.json'),
    roles,
    skillRoot: () => join(dir, 'role-skills'),
    skills,
    mcp,
    plugins: { list: async () => plugins, installMarket, installRemote },
    providers: async () => providers,
    onChanged,
    now: () => clock,
    platform: 'linux',
    ...overrides,
  });
}

const target = { marketId: ID, version: '1.0.0' };
const install = (
  market: ReturnType<typeof create>,
  input: Partial<{
    version: string;
    roleId: string;
    secrets: Record<string, Record<string, string>>;
  }> = {}
) =>
  market.install({
    marketId: ID,
    version: '1.0.0',
    roleId: 'fullstack',
    secrets: { context7: { CONTEXT7_API_KEY: 'secret-value', OPTIONAL: '' } },
    ...input,
  });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fynvra-role-market-'));
  files = new Map();
  http = vi.fn<MarketHttpGet>(async (url, { maxBytes }) => {
    const bytes = files.get(url);
    if (!bytes) throw new MarketHttpError('http-404');
    if (bytes.length > maxBytes) throw new MarketHttpError('too-large');
    return bytes;
  });
  skills = createSkillRegistry({ filePath: join(dir, 'skills.json'), platform: 'linux' });
  mcp = createMcpRegistry({ filePath: join(dir, 'mcp.json') });
  roles = new JsonFileRoleStore({ fs, dir: join(dir, 'roles') });
  plugins = [plugin('foo', 'market:com.example.foo@1.0.0', 'com.example.foo')];
  installMarket = vi.fn(async (id: string) => ({
    ok: true as const,
    plugin: plugin(id, `market:${id}`, id),
  }));
  installRemote = vi.fn(async (source: string) => {
    const entry = plugin(`p${plugins.length}`, source);
    plugins.push(entry);
    return { ok: true as const, plugin: entry };
  });
  providers = [
    {
      id: 'off',
      name: 'off',
      api: 'anthropic-messages',
      enabled: false,
      models: [{ id: 'claude-opus-5-5', name: 'x' }],
    },
    {
      id: 'relay',
      name: 'relay',
      api: 'anthropic-messages',
      enabled: true,
      models: [{ id: 'claude-opus-5-5', name: 'x' }],
    },
    {
      id: 'later',
      name: 'later',
      api: 'anthropic-messages',
      enabled: true,
      models: [{ id: 'claude-opus-5-5', name: 'x' }],
    },
  ] as ModelProvider[];
  onChanged = vi.fn();
  clock = 1_000_000;
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('remoteSource', () => {
  it.each([
    ['git:https://github.com/x/y.git', 'https://github.com/x/y.git'],
    ['git:https://github.com/x/y.git#v1', 'https://github.com/x/y.git@v1'],
    [
      'git:https://git.example.com/x/y.git#release/1.0',
      'https://git.example.com/x/y.git@release/1.0',
    ],
    ['git:https://git.example.com/x/y.git#', 'https://git.example.com/x/y.git'],
    ['git:https://git.example.com/x/y.git', 'https://git.example.com/x/y.git'],
    ['npm:pi-foo@1.2.3', 'npm:pi-foo@1.2.3'],
  ])('%s → %s', (source, expected) => {
    expect(remoteSource(source)).toBe(expected);
  });

  it('改写后的来源能过现有添加流程的校验，登记下来的来源就是复用比对用的串', () => {
    for (const source of [
      'git:https://github.com/x/y.git',
      'git:https://github.com/x/y.git#v1',
      'git:https://git.example.com/x/y.git',
      'git:https://git.example.com/x/y.git#release/1.0',
    ]) {
      const remote = remoteSource(source);
      // installPlugin 按 parseRemotePluginSource 的结果登记 source
      expect(parseRemotePluginSource(remote)).toEqual({ source: remote, kind: 'git' });
    }
  });
});

describe('未开放', () => {
  it.each([
    ['公钥为空', { publicKeys: [] }],
    ['基址为空', { baseUrl: '' }],
  ])('%s：显示未开放，不发任何网络请求', async (_label, overrides) => {
    publish([{ version: '1.0.0' }]);
    const market = create(overrides);
    expect(await market.state()).toEqual({ configured: false, roles: [] });
    expect(await market.refresh({ force: true })).toEqual({ configured: false, roles: [] });
    expect(await market.prepare(target)).toMatchObject({ ok: false });
    expect(await install(market)).toMatchObject({ ok: false });
    expect(http).not.toHaveBeenCalled();
  });
});

describe('刷新', () => {
  it('验签通过后列出角色，标出已安装 / 有新版本 / 已撤回', async () => {
    publish([{ version: '1.0.0', readme: '# hi' }]);
    const market = create();
    const state = await market.refresh();
    expect(state).toMatchObject({
      configured: true,
      sequence: 1,
      roles: [
        {
          id: ID,
          latest: { version: '1.0.0', hasReadme: true },
          updateAvailable: false,
        },
      ],
    });
    expect(state.roles[0]?.installed).toBeUndefined();
    expect(await install(market)).toMatchObject({ ok: true });

    publish([{ version: '1.1.0' }, { version: '1.0.0' }], {
      sequence: 2,
      revoked: [{ id: ID, versions: ['1.0.0'], reason: '有问题' }],
    });
    expect((await market.refresh({ force: true })).roles[0]).toMatchObject({
      installed: { roleId: 'fullstack', version: '1.0.0' },
      latest: { version: '1.1.0' },
      updateAvailable: true,
      revoked: { reason: '有问题' },
    });
  });

  it('拒绝验签失败的索引', async () => {
    publish([{ version: '1.0.0' }], { signer: signWith(other.privateKey) });
    const state = await create().refresh();
    expect(state.roles).toEqual([]);
    expect(state.error).toContain('bad-signature');
  });

  it('防回滚：拒绝序号比见过的小的索引，重启后仍然记得', async () => {
    publish([{ version: '1.0.0' }], { sequence: 5 });
    expect((await create().refresh()).sequence).toBe(5);
    publish([{ version: '1.0.0' }], { sequence: 3 });
    const market = create();
    expect((await market.state()).sequence).toBe(5);
    const state = await market.refresh({ force: true });
    expect(state.error).toContain('rollback');
    expect(state.sequence).toBe(5);
  });

  it('README 校验 sha256', async () => {
    publish([{ version: '1.0.0', readme: '# 说明' }]);
    const market = create();
    await market.refresh();
    expect(await market.readme(target)).toEqual({ ok: true, text: '# 说明' });
    files.set(`${BASE}readme/${ID}/1.0.0.md`, strToU8('# 改过'));
    const fresh = create();
    await fresh.refresh();
    expect(await fresh.readme(target)).toMatchObject({ ok: false });
  });
});

describe('准备安装', () => {
  async function prepared(spec: VersionSpec) {
    publish([spec]);
    const market = create();
    await market.refresh();
    return market.prepare(target);
  }

  it('返回完整预览：MCP 与插件标出复用，模型标出是否匹配', async () => {
    await mcp.addMany([
      {
        name: 'pw',
        transport: 'stdio',
        command: 'cmd',
        args: ['/c', 'npx', '@playwright/mcp@latest'],
      },
    ]);
    const result = await prepared({ version: '1.0.0' });
    expect(result).toMatchObject({
      ok: true,
      preview: {
        marketId: ID,
        version: '1.0.0',
        systemPrompt: '提示词 1.0.0',
        tools: 'all',
        approvalMode: 'full',
        model: { modelId: 'claude-opus-5-5', thinking: 'high', matched: true },
        skills: [{ name: 'review' }],
        mcpServers: [
          {
            name: 'playwright',
            command: 'npx',
            args: ['-y', '@playwright/mcp@latest'],
            reuse: true,
          },
          { name: 'context7', url: 'https://mcp.context7.com/mcp', reuse: false },
        ],
        plugins: [
          { source: 'market:com.example.foo', reuse: true },
          { source: 'npm:pi-foo@1.2.3', reuse: false },
          { source: 'git:https://github.com/example/pi-bar.git', reuse: false },
        ],
      },
    });
    expect(result.ok && result.preview.update).toBeUndefined();
    // 准备阶段不写任何配置
    expect(await skills.list()).toEqual([]);
    expect(await mcp.list()).toHaveLength(1);
  });

  it.each<[string, VersionSpec, string]>([
    ['sha256 不符', { version: '1.0.0', sha256: 'b'.repeat(64) }, 'sha256-mismatch'],
    ['大小不符', { version: '1.0.0', size: 10 }, ''],
    [
      '不安全的 zip 路径',
      { version: '1.0.0', zip: roleZip('1.0.0', { '../evil.txt': 'x' }) },
      'bad-entry-name',
    ],
    ['根目录多余文件', { version: '1.0.0', zip: roleZip('1.0.0', { 'run.sh': 'x' }) }, 'run.sh'],
    [
      'role.json 不合规',
      {
        version: '1.0.0',
        zip: roleZip(
          '1.0.0',
          {},
          manifest('1.0.0', (m) => ((m.role as Record<string, unknown>).tools = 'root'))
        ),
      },
      'role.tools',
    ],
    [
      'role.json 的 id 与索引不符',
      {
        version: '1.0.0',
        zip: roleZip(
          '1.0.0',
          {},
          manifest('1.0.0', (m) => (m.id = 'other-abcdef'))
        ),
      },
      'manifest-mismatch',
    ],
    [
      '技能缺 SKILL.md',
      {
        version: '1.0.0',
        zip: roleZip(
          '1.0.0',
          {},
          manifest(
            '1.0.0',
            (m) => ((m.role as Record<string, unknown>).skills = ['review', 'ghost'])
          )
        ),
      },
      'skills/ghost/SKILL.md',
    ],
  ])('拒绝：%s', async (_label, spec, code) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await prepared(spec);
    const logged = warn.mock.calls.flat().join(' ');
    warn.mockRestore();
    expect(result.ok).toBe(false);
    const error = result.ok ? '' : result.error;
    if (logged.includes('market package invalid')) {
      // 包不合规：界面只给通用提示，逐条原因只进日志
      expect(error).toBe('角色包不符合规范');
      expect(logged).toContain(code);
    } else {
      expect(error).toContain(code);
    }
  });

  it('拒绝撤回的版本', async () => {
    publish([{ version: '1.0.0' }], { revoked: [{ id: ID, versions: 'all', reason: '下架' }] });
    const market = create();
    await market.refresh();
    expect(await market.prepare(target)).toEqual({ ok: false, error: '这个版本已被撤回：下架' });
  });
});

describe('安装', () => {
  async function ready() {
    publish([{ version: '1.0.0' }]);
    const market = create();
    await market.refresh();
    return market;
  }

  it('多个技能与已有技能同名：依次加「(市场id)」「(市场id 2)」…，不会装失败', async () => {
    await skills.add([{ name: 'review', path: join(dir, 'mine') }]);
    const skill = (body: string) => `---\nname: review\ndescription: d\n---\n${body}`;
    const zip = roleZip(
      '1.0.0',
      { 'skills/b/SKILL.md': skill('b'), 'skills/c/SKILL.md': skill('c') },
      manifest('1.0.0', (m) => {
        (m.role as Record<string, unknown>).skills = ['review', 'b', 'c'];
      })
    );
    publish([{ version: '1.0.0', zip }]);
    const market = create();
    await market.refresh();
    expect(await install(market)).toMatchObject({ ok: true });
    expect((await skills.list()).map((entry) => entry.name)).toEqual([
      'review',
      `review (${ID})`,
      `review (${ID} 2)`,
      `review (${ID} 3)`,
    ]);
  });

  it('同一角色里 3 个技能同名、本机没有同名：登记为「名称」「名称 (市场id)」「名称 (市场id 2)」', async () => {
    const skill = (body: string) => `---\nname: Review\ndescription: d\n---\n${body}`;
    const zip = roleZip(
      '1.0.0',
      { 'skills/b/SKILL.md': skill('b'), 'skills/c/SKILL.md': skill('c') },
      manifest('1.0.0', (m) => {
        (m.role as Record<string, unknown>).skills = ['review', 'b', 'c'];
      })
    );
    publish([{ version: '1.0.0', zip }]);
    const market = create();
    await market.refresh();
    const result = await install(market);
    expect(result).toMatchObject({ ok: true });
    const registered = await skills.list();
    // 大小写不同也算同名
    expect(registered.map((entry) => entry.name)).toEqual([
      'review',
      `Review (${ID})`,
      `Review (${ID} 2)`,
    ]);
    expect(result.ok ? result.role.skillIds : []).toEqual(registered.map((entry) => entry.id));
  });
  it('技能 → MCP → 插件 → 角色：原样保留工具策略与审批档位，记下市场 id', async () => {
    // 用户自己的同名技能和同命令的 MCP
    await skills.add([{ name: 'review', path: join(dir, 'mine') }]);
    await mcp.addMany([
      {
        name: 'pw',
        transport: 'stdio',
        command: 'cmd',
        args: ['/c', 'npx', '@playwright/mcp@latest'],
      },
    ]);
    const market = await ready();
    const result = await install(market);
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;

    // 技能写进 <root>/<市场 id>/<目录>，名称冲突时加后缀，不动用户的技能
    const all = await skills.list();
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ name: 'review', path: join(dir, 'mine') });
    expect(all[1]).toMatchObject({
      name: `review (${ID})`,
      path: join(dir, 'role-skills', ID, 'review'),
    });
    expect(await readFile(join(dir, 'role-skills', ID, 'review', 'SKILL.md'), 'utf8')).toContain(
      '正文 1.0.0'
    );

    // MCP：同命令的复用，新建的带使用者填的 header 值，空值不写
    const servers = await mcp.list();
    expect(servers).toHaveLength(2);
    expect(servers[1]).toMatchObject({
      name: 'context7',
      transport: 'http',
      url: 'https://mcp.context7.com/mcp',
      headers: { CONTEXT7_API_KEY: 'secret-value' },
    });
    expect(servers[1]?.headers).not.toHaveProperty('OPTIONAL');

    // 插件：已装的 market 插件复用；npm / git 走添加流程，git 去掉前缀
    expect(installMarket).not.toHaveBeenCalled();
    expect(installRemote.mock.calls.map(([source]) => source)).toEqual([
      'npm:pi-foo@1.2.3',
      'https://github.com/example/pi-bar.git',
    ]);

    expect(result.role).toEqual({
      id: 'fullstack',
      name: '全栈开发工程师',
      description: '一句话用途',
      systemPrompt: '提示词 1.0.0',
      // 第一个已启用、有同 modelId 的服务
      model: { providerId: 'relay', modelId: 'claude-opus-5-5', thinking: 'high' },
      skillIds: [all[1]?.id],
      mcpServerIds: [servers[0]?.id, servers[1]?.id],
      pluginIds: ['foo', 'p1', 'p2'],
      tools: 'all',
      approvalMode: 'full',
      market: { id: ID, version: '1.0.0' },
    });
    expect(await roles.get('fullstack')).toEqual(result.role);
    expect(onChanged.mock.calls.map(([what]) => what)).toEqual(['skills', 'mcp', 'roles']);
  });

  it('本机没有同 modelId 的模型时不设模型；market: 插件走插件市场安装', async () => {
    providers = [];
    plugins = [];
    const result = await install(await ready());
    expect(result.ok && result.role.model).toBeUndefined();
    expect(installMarket).toHaveBeenCalledWith('com.example.foo');
  });

  it('本机 id 被占用时报错，什么都不装', async () => {
    const market = await ready();
    for (const roleId of ['worker', 'fullstack']) {
      if (roleId === 'fullstack') {
        await roles.save({
          id: 'fullstack',
          name: 'x',
          skillIds: [],
          mcpServerIds: [],
          tools: 'all',
          approvalMode: 'supervised',
        });
      }
      const result = await install(market, { roleId });
      expect(result).toMatchObject({ ok: false });
      expect(result.ok || result.step).toBeUndefined();
    }
    expect(await skills.list()).toEqual([]);
    expect(await mcp.list()).toEqual([]);
    expect(installRemote).not.toHaveBeenCalled();
  });

  it('更新：覆盖原角色并保留本机 id；id 不同或不是新版本时拒绝', async () => {
    const market = await ready();
    expect(await install(market)).toMatchObject({ ok: true });
    expect(await install(market)).toMatchObject({ ok: false });

    publish([{ version: '1.1.0' }, { version: '1.0.0' }], { sequence: 2 });
    await market.refresh({ force: true });
    const prepared = await market.prepare({ marketId: ID, version: '1.1.0' });
    expect(prepared.ok && prepared.preview.update).toEqual({
      roleId: 'fullstack',
      fromVersion: '1.0.0',
    });
    expect(await install(market, { version: '1.1.0', roleId: 'other' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('fullstack'),
    });
    const updated = await install(market, { version: '1.1.0' });
    expect(updated).toMatchObject({
      ok: true,
      role: { id: 'fullstack', systemPrompt: '提示词 1.1.0', market: { id: ID, version: '1.1.0' } },
    });
    // 技能目录被新版本替换，登记复用
    expect(await skills.list()).toHaveLength(1);
    expect(await readFile(join(dir, 'role-skills', ID, 'review', 'SKILL.md'), 'utf8')).toContain(
      '正文 1.1.0'
    );
    expect(await mcp.list()).toHaveLength(2);
    expect((await roles.list()).filter((role) => role.market?.id === ID)).toHaveLength(1);
  });

  it('某一步失败就停下：报告步骤，不保存角色，已装的保留', async () => {
    installRemote.mockResolvedValueOnce({ ok: false, error: 'boom' });
    const result = await install(await ready());
    expect(result).toMatchObject({
      ok: false,
      step: 'plugins',
      error: expect.stringContaining('boom'),
    });
    expect(await roles.get('fullstack')).toBeUndefined();
    expect(await skills.list()).toHaveLength(1);
    expect(await mcp.list()).toHaveLength(2);
  });

  it('prepare 的暂存包供安装复用，安装结束（含失败）后释放', async () => {
    const market = await ready();
    const packageCalls = () => http.mock.calls.filter(([url]) => url.endsWith('.zip')).length;
    expect((await market.prepare(target)).ok).toBe(true);
    installRemote.mockResolvedValueOnce({ ok: false, error: 'boom' });
    expect((await install(market)).ok).toBe(false);
    expect(packageCalls()).toBe(1);
    // 失败后已释放：再装会重新下载
    expect((await install(market)).ok).toBe(true);
    expect(packageCalls()).toBe(2);
  });

  it('安装成功后也释放暂存包：再次 prepare 会重新下载', async () => {
    const market = await ready();
    const packageCalls = () => http.mock.calls.filter(([url]) => url.endsWith('.zip')).length;
    expect((await market.prepare(target)).ok).toBe(true);
    expect((await install(market)).ok).toBe(true);
    // 安装复用了 prepare 的暂存包
    expect(packageCalls()).toBe(1);
    expect((await market.prepare(target)).ok).toBe(true);
    expect(packageCalls()).toBe(2);
  });

  it('再次 prepare 换包时先释放上一个：新包校验失败也不再留着旧包', async () => {
    publish([{ version: '1.1.0', sha256: 'b'.repeat(64) }, { version: '1.0.0' }]);
    const market = create();
    await market.refresh();
    const calls = (version: string) =>
      http.mock.calls.filter(([url]) => url.endsWith(`/${version}.zip`)).length;
    expect((await market.prepare(target)).ok).toBe(true);
    expect(await market.prepare({ marketId: ID, version: '1.1.0' })).toMatchObject({ ok: false });
    expect((await install(market)).ok).toBe(true);
    // 1.0.0 的暂存包在换包时已释放，安装时重新下载
    expect(calls('1.0.0')).toBe(2);
  });

  it('新建 stdio MCP 时写入使用者填的 env 值，只写声明过的键', async () => {
    const withEnv = manifest('1.0.0', (m) => {
      const servers = (m.role as { mcpServers: Array<Record<string, unknown>> }).mcpServers;
      if (servers[0]) servers[0].envKeys = ['API_KEY', 'UNSET'];
    });
    publish([{ version: '1.0.0', zip: roleZip('1.0.0', {}, withEnv) }]);
    const market = create();
    await market.refresh();
    const result = await install(market, {
      secrets: {
        playwright: { API_KEY: 'k-123', EXTRA: 'x' },
        context7: { CONTEXT7_API_KEY: 'v' },
      },
    });
    expect(result).toMatchObject({ ok: true });
    const created = (await mcp.list()).find((server) => server.name === 'playwright');
    expect(created).toMatchObject({
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest'],
    });
    // 没填的 UNSET 不写，没声明的 EXTRA 也不写
    expect(created?.env).toEqual({ API_KEY: 'k-123' });
    expect(result.ok && result.role.mcpServerIds).toContain(created?.id);
  });

  it('npm / git 来源相同的已装插件直接复用，不再安装', async () => {
    plugins.push(
      plugin('mine-npm', 'npm:pi-foo@1.2.3'),
      plugin('mine-git', 'https://github.com/example/pi-bar.git')
    );
    const result = await install(await ready());
    expect(installRemote).not.toHaveBeenCalled();
    expect(installMarket).not.toHaveBeenCalled();
    expect(result.ok && result.role.pluginIds).toEqual(['foo', 'mine-npm', 'mine-git']);
  });

  it('git 来源的 #ref 转成 @ref 再安装，复用也按转换后的来源比对', async () => {
    const withRef = (m: Record<string, unknown>) => {
      (m.role as Record<string, unknown>).plugins = [
        { source: 'git:https://git.example.com/a/pi-bar.git#v1.2' },
        { source: 'git:https://github.com/example/pi-baz.git#main' },
      ];
    };
    publish([{ version: '1.0.0', zip: roleZip('1.0.0', {}, manifest('1.0.0', withRef)) }]);
    plugins.push(plugin('mine-baz', 'https://github.com/example/pi-baz.git@main'));
    const market = create();
    await market.refresh();
    const result = await install(market);
    expect(installRemote.mock.calls.map(([source]) => source)).toEqual([
      'https://git.example.com/a/pi-bar.git@v1.2',
    ]);
    expect(result.ok && result.role.pluginIds).toContain('mine-baz');
  });

  it('git #ref 改写后装上的插件，更新时按改写后的来源复用：托管、非托管主机与不带 ref', async () => {
    const withRef = (m: Record<string, unknown>) => {
      (m.role as Record<string, unknown>).plugins = [
        { source: 'git:https://git.example.com/a/pi-bar.git#v1.2' },
        { source: 'git:https://github.com/example/pi-baz.git#main' },
        { source: 'git:https://git.example.com/a/pi-qux.git' },
      ];
    };
    const zipOf = (version: string) => roleZip(version, {}, manifest(version, withRef));
    publish([{ version: '1.0.0', zip: zipOf('1.0.0') }]);
    const market = create();
    await market.refresh();
    const first = await install(market);
    if (!first.ok) throw new Error(first.error);
    expect(installRemote.mock.calls.map(([source]) => source)).toEqual([
      'https://git.example.com/a/pi-bar.git@v1.2',
      'https://github.com/example/pi-baz.git@main',
      'https://git.example.com/a/pi-qux.git',
    ]);

    publish(
      [
        { version: '1.1.0', zip: zipOf('1.1.0') },
        { version: '1.0.0', zip: zipOf('1.0.0') },
      ],
      { sequence: 2 }
    );
    await market.refresh({ force: true });
    const prepared = await market.prepare({ marketId: ID, version: '1.1.0' });
    // 预览的复用标记与安装用同一套比对
    expect(prepared.ok && prepared.preview.plugins.map((item) => item.reuse)).toEqual([
      true,
      true,
      true,
    ]);
    const updated = await install(market, { version: '1.1.0' });
    expect(installRemote).toHaveBeenCalledTimes(3);
    expect(updated.ok && updated.role.pluginIds).toEqual(first.role.pluginIds);
  });

  it('更新会覆盖本机改动（审批档位、名称），保留本机 id', async () => {
    const market = await ready();
    const first = await install(market);
    if (!first.ok) throw new Error(first.error);
    // 使用者在本机改过这个角色
    await roles.save({
      ...first.role,
      name: '我改过',
      approvalMode: 'supervised',
      tools: 'readonly',
    });
    publish([{ version: '1.1.0' }, { version: '1.0.0' }], { sequence: 2 });
    await market.refresh({ force: true });
    const updated = await install(market, { version: '1.1.0' });
    expect(updated).toMatchObject({
      ok: true,
      role: {
        id: 'fullstack',
        name: '全栈开发工程师',
        tools: 'all',
        approvalMode: 'full',
        market: { id: ID, version: '1.1.0' },
      },
    });
    expect(await roles.get('fullstack')).toMatchObject({ approvalMode: 'full', tools: 'all' });
  });

  it.each<[RoleInstallStep, () => Promise<ReturnType<typeof create>>]>([
    [
      'download',
      async () => {
        const market = await ready();
        files.delete(`${BASE}packages/${ID}/1.0.0.zip`);
        return market;
      },
    ],
    [
      'verify',
      async () => {
        publish([{ version: '1.0.0', sha256: 'b'.repeat(64) }]);
        const market = create();
        await market.refresh();
        return market;
      },
    ],
    [
      'mcp',
      async () => {
        publish([{ version: '1.0.0' }]);
        const market = create({
          mcp: {
            list: () => mcp.list(),
            addMany: async (servers) => servers.map(() => ({ ok: false, error: 'boom' })),
          },
        });
        await market.refresh();
        return market;
      },
    ],
    [
      'role',
      async () => {
        publish([{ version: '1.0.0' }]);
        const market = create({
          roles: {
            list: () => roles.list(),
            save: async () => ({ ok: false, error: 'disk-full' }),
          },
        });
        await market.refresh();
        return market;
      },
    ],
  ])('%s 步骤失败：返回这个 step，不保存角色', async (step, setup) => {
    const result = await install(await setup());
    expect(result).toMatchObject({ ok: false, step });
    expect(await roles.get('fullstack')).toBeUndefined();
    expect(onChanged).not.toHaveBeenCalledWith('roles');
  });

  it.each<[string, Uint8Array, string]>([
    [
      'role.json 违反规则',
      roleZip(
        '1.0.0',
        {},
        manifest('1.0.0', (m) => ((m.role as Record<string, unknown>).tools = 'root'))
      ),
      'role.tools',
    ],
    ['包结构不合规', roleZip('1.0.0', { 'run.sh': 'x' }), 'run.sh'],
    [
      'name 全是空白',
      roleZip(
        '1.0.0',
        {},
        manifest('1.0.0', (m) => (m.name = ' \t '))
      ),
      'name: must not be blank',
    ],
    [
      'author 全是空白',
      roleZip(
        '1.0.0',
        {},
        manifest('1.0.0', (m) => (m.author = '   '))
      ),
      'author: must not be blank',
    ],
  ])(
    '包不合规（%s）：prepare 就拒绝，只给翻译好的通用提示，原因只进日志',
    async (_label, zip, reason) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        publish([{ version: '1.0.0', zip }]);
        const market = create();
        await market.refresh();
        expect(await market.prepare(target)).toEqual({ ok: false, error: '角色包不符合规范' });
        expect(await install(market)).toEqual({
          ok: false,
          step: 'verify',
          error: '角色包不符合规范',
        });
        expect(warn.mock.calls.flat().join(' ')).toContain(reason);
      } finally {
        warn.mockRestore();
      }
      // 什么都没装
      expect(await skills.list()).toEqual([]);
      expect(await mcp.list()).toEqual([]);
      expect(installRemote).not.toHaveBeenCalled();
      expect(await roles.get('fullstack')).toBeUndefined();
    }
  );

  it('英文界面下包不合规给英文的通用提示，不带逐条原因', async () => {
    configureMainLocale({ language: () => 'en', systemLanguages: () => [] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      publish([{ version: '1.0.0', zip: roleZip('1.0.0', { 'run.sh': 'x' }) }]);
      const market = create();
      await market.refresh();
      expect(await market.prepare(target)).toEqual({
        ok: false,
        error: 'The role package does not follow the contract',
      });
    } finally {
      warn.mockRestore();
      configureMainLocale(null);
    }
  });

  it('技能写盘失败时停在 skills 步骤', async () => {
    // 技能根目录被一个文件占住
    await writeFile(join(dir, 'role-skills'), 'x');
    const result = await install(await ready());
    expect(result).toMatchObject({ ok: false, step: 'skills' });
    expect(await mcp.list()).toEqual([]);
  });
});
