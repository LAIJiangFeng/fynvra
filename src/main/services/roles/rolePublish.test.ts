import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecFn, Role } from '@fynvra/core';
import type { SkillEntry } from '@shared/types/llm';
import type { PluginEntry } from '@shared/types/plugins';
import { type RolePublishInput, validateRoleManifest } from '@shared/types/roleMarket';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configureMainLocale } from '../../i18n';
import type { StoredMcpServer } from '../mcp/mcpRegistry';
import { contractGitSource, remoteSource } from './roleMarket';
import {
  buildRolePublication,
  contractMcpServer,
  contractPluginSource,
  createRolePublisher,
  generateRoleMarketId,
  type RolePublisherDeps,
} from './rolePublish';

let root: string;

beforeEach(async () => {
  configureMainLocale({ language: () => 'zh-CN', systemLanguages: () => [] });
  root = await mkdtemp(join(tmpdir(), 'fynvra-role-publish-test-'));
});

afterEach(async () => {
  configureMainLocale(null);
  await rm(root, { recursive: true, force: true });
});

function plugin(kind: PluginEntry['kind'], source: string, extra: Partial<PluginEntry> = {}) {
  return {
    id: `p-${kind}`,
    name: `插件 ${kind}`,
    source,
    kind,
    path: join('C:', 'plugins', kind),
    enabled: true,
    installedAt: 1,
    ...extra,
  } satisfies PluginEntry;
}

const stdio = (patch: Partial<StoredMcpServer> = {}): StoredMcpServer => ({
  id: 'fs',
  name: 'filesystem',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-filesystem'],
  env: { API_TOKEN: 'secret-value-123' },
  enabled: true,
  ...patch,
});

describe('映射规则', () => {
  it('git 来源：pi 的 @ref 与契约的 #ref 往返一致', () => {
    for (const contract of [
      'git:https://github.com/a/b#v1.2.0',
      'git:https://github.com/a/b',
      'git:https://git.example.com/team/repo.git#main',
    ]) {
      expect(contractGitSource(remoteSource(contract))).toBe(contract);
    }
    expect(contractGitSource('git:github.com/a/b@v1')).toBe('git:https://github.com/a/b#v1');
    expect(contractGitSource('https://github.com/a/b@')).toBe('git:https://github.com/a/b');
    expect(contractGitSource('http://github.com/a/b')).toBeNull();
    expect(contractGitSource('npm:x')).toBeNull();
  });

  it('插件来源：市场 / npm / git 映射，本地插件不能发布', () => {
    const market = {
      id: 'fynvra.demo',
      version: '1.0.0',
      sha256: 'a'.repeat(64),
      tier: 'official' as const,
    };
    expect(contractPluginSource(plugin('market', 'market', { market }))).toEqual({
      ok: true,
      source: 'market:fynvra.demo',
    });
    expect(contractPluginSource(plugin('npm', 'npm:@scope/pkg@1.2.0'))).toEqual({
      ok: true,
      source: 'npm:@scope/pkg@1.2.0',
    });
    expect(contractPluginSource(plugin('git', 'https://github.com/a/b@v2'))).toEqual({
      ok: true,
      source: 'git:https://github.com/a/b#v2',
    });
    expect(contractPluginSource(plugin('local', 'D:\\plugins\\x'))).toEqual({
      ok: false,
      code: 'pluginLocal',
    });
    expect(contractPluginSource(plugin('npm', 'npm:Bad Name'))).toEqual({
      ok: false,
      code: 'pluginSource',
    });
  });

  it('MCP：保留命令与参数，env / header 只取键名', () => {
    expect(contractMcpServer(stdio())).toEqual({
      ok: true,
      server: {
        name: 'filesystem',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem'],
        envKeys: ['API_TOKEN'],
      },
    });
    const http: StoredMcpServer = {
      id: 'h',
      name: 'remote',
      transport: 'http',
      url: 'https://mcp.example.com/x',
      headers: { Authorization: 'Bearer abc' },
      enabled: true,
    };
    expect(contractMcpServer(http)).toEqual({
      ok: true,
      server: {
        name: 'remote',
        transport: 'http',
        url: 'https://mcp.example.com/x',
        headerKeys: ['Authorization'],
      },
    });
  });

  it('MCP：非 npx / uvx 命令、本机路径参数、http:// 地址不能发布', () => {
    const codes = (server: StoredMcpServer) => {
      const result = contractMcpServer(server);
      return result.ok ? [] : result.issues.map((issue) => [issue.code, issue.detail]);
    };
    expect(codes(stdio({ command: 'node' }))).toEqual([['mcpCommand', 'node']]);
    expect(codes(stdio({ args: ['C:\\tools\\server.js', './data', 'ok'] }))).toEqual([
      ['mcpLocalPath', 'C:\\tools\\server.js'],
      ['mcpLocalPath', './data'],
    ]);
    expect(
      codes({
        id: 's',
        name: 'sse',
        transport: 'sse',
        url: 'http://mcp.example.com',
        enabled: true,
      })
    ).toEqual([['mcpNotHttps', 'http://mcp.example.com']]);
  });

  it('市场 id：名称 slug + 6 位 hex；纯中文用 role；总长不超过 64', () => {
    expect(generateRoleMarketId('Full Stack Dev', '3f9a1c')).toBe('full-stack-dev-3f9a1c');
    expect(generateRoleMarketId('测试工程师', 'abcdef')).toBe('role-abcdef');
    const long = generateRoleMarketId('a'.repeat(100), '000000');
    expect(long.length).toBeLessThanOrEqual(64);
    expect(long.endsWith('-000000')).toBe(true);
  });
});

const baseRole: Role = {
  id: 'my-dev',
  name: '我的开发',
  description: '写代码',
  systemPrompt: '你是开发。',
  model: { providerId: 'anthropic', modelId: 'claude-x', thinking: 'high' },
  skillIds: [],
  mcpServerIds: ['fs'],
  pluginIds: [],
  tools: 'all',
  approvalMode: 'full',
};

async function makeSkill(
  name: string,
  files: Record<string, string | number>
): Promise<SkillEntry> {
  const dir = join(root, 'skills', name);
  await mkdir(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const path = join(dir, ...rel.split('/'));
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, typeof content === 'number' ? Buffer.alloc(content) : content);
  }
  return { id: `skill-${name}`, name: `技能 ${name}`, path: dir, enabled: true };
}

const meta = { id: 'my-dev-3f9a1c', version: '1.0.0', changelog: '', author: 'octocat' };

describe('可发布检查', () => {
  it('通过时生成合规的 role.json：不含 env 值、providerId、本机路径和本机 id', async () => {
    const skill = await makeSkill('pdf tools', { 'SKILL.md': '# pdf', 'ref/a.md': 'x' });
    const role = { ...baseRole, skillIds: [skill.id], instructionFileId: 'global-1' };
    const built = await buildRolePublication(
      role,
      { skills: [skill], mcp: [stdio()], plugins: [] },
      meta
    );
    expect(built.issues).toEqual([]);
    expect(validateRoleManifest(built.manifest).ok).toBe(true);
    expect(built.manifest.role.skills).toEqual(['pdf-tools']);
    expect(built.manifest.role.model).toEqual({ modelId: 'claude-x', thinking: 'high' });
    expect(built.manifest.role.approvalMode).toBe('full');
    const text = JSON.stringify(built.manifest);
    for (const banned of [
      'secret-value-123',
      'providerId',
      'anthropic',
      root,
      'my-dev"',
      'global-1',
    ]) {
      expect(text).not.toContain(banned);
    }
    expect(built.preview.files.map((file) => file.path)).toEqual([
      'role.json',
      'skills/pdf-tools/SKILL.md',
      'skills/pdf-tools/ref/a.md',
    ]);
    expect(built.preview.instructionFileDropped).toBe(true);
  });

  it('逐条列出：缺引用、本地插件、MCP 不合规、技能缺 SKILL.md、超过 5 MB', async () => {
    const noManifest = await makeSkill('a', { 'readme.md': 'x' });
    const big = await makeSkill('b', { 'SKILL.md': 'x', 'blob.bin': 5 * 1024 * 1024 });
    const role: Role = {
      ...baseRole,
      skillIds: [noManifest.id, big.id, 'ghost-skill'],
      mcpServerIds: ['fs', 'ghost-mcp'],
      pluginIds: ['p-local', 'ghost-plugin'],
    };
    const built = await buildRolePublication(
      role,
      {
        skills: [noManifest, big],
        mcp: [stdio({ command: 'C:\\node.exe' })],
        plugins: [plugin('local', 'D:\\x')],
      },
      meta
    );
    expect(built.issues.map((issue) => [issue.code, issue.ref])).toEqual([
      ['skillMissing', 'ghost-skill'],
      ['skillNoManifest', '技能 a'],
      ['skillTooLarge', '技能 b'],
      ['mcpCommand', 'filesystem'],
      ['mcpMissing', 'ghost-mcp'],
      ['pluginLocal', '插件 local'],
      ['pluginMissing', 'ghost-plugin'],
    ]);
  });

  it('技能里的符号链接、不合规文件名、只差大小写的文件都报出来', async () => {
    const skill = await makeSkill('c', { 'SKILL.md': 'x', 'Notes.md': 'a' });
    const target = await makeSkill('target', { 'SKILL.md': 'x' });
    await symlink(target.path, join(skill.path, 'linked'), 'junction');
    await writeFile(join(skill.path, 'bad.'), 'x');
    const built = await buildRolePublication(
      { ...baseRole, skillIds: [skill.id], mcpServerIds: [] },
      { skills: [skill], mcp: [], plugins: [] },
      meta
    );
    expect(built.issues.map((issue) => [issue.code, issue.detail])).toEqual(
      expect.arrayContaining([
        ['skillSymlink', 'linked'],
        ['skillBadName', 'bad.'],
      ])
    );
    // 大小写冲突：在大小写敏感的文件系统上才建得出两个文件，这里直接测路径集合规则
    const lower = await makeSkill('d', { 'SKILL.md': 'x' });
    await writeFile(join(lower.path, 'notes.md'), 'a');
    const second = await writeFile(join(lower.path, 'NOTES.md'), 'b').then(
      () => true,
      () => false
    );
    if (second && (await readdir(lower.path)).length === 3) {
      const caseBuilt = await buildRolePublication(
        { ...baseRole, skillIds: [lower.id], mcpServerIds: [] },
        { skills: [lower], mcp: [], plugins: [] },
        meta
      );
      expect(caseBuilt.issues.map((issue) => issue.code)).toContain('skillCaseConflict');
    }
  });

  it('技能目录名规整后重名：不分大小写去重', async () => {
    const one = await makeSkill('My Skill', { 'SKILL.md': 'x' });
    const twoDir = join(root, 'other', 'my-skill');
    await mkdir(twoDir, { recursive: true });
    await writeFile(join(twoDir, 'SKILL.md'), 'y');
    const two: SkillEntry = { id: 'two', name: '二', path: twoDir, enabled: true };
    const built = await buildRolePublication(
      { ...baseRole, skillIds: [one.id, two.id], mcpServerIds: [] },
      { skills: [one, two], mcp: [], plugins: [] },
      meta
    );
    expect(built.issues).toEqual([]);
    expect(built.manifest.role.skills).toEqual(['My-Skill', 'my-skill-2']);
  });

  it('内置角色不能发布', async () => {
    const built = await buildRolePublication(
      { ...baseRole, id: 'worker', builtin: true, mcpServerIds: [] },
      { skills: [], mcp: [], plugins: [] },
      meta
    );
    expect(built.issues.map((issue) => issue.code)).toContain('builtin');
  });
});

// ---------------------------------------------------------------- gh / git 流程

type Call = { cmd: string; args: readonly string[]; cwd: string };

function fakeExec(
  overrides: (call: Call) => { code: number; stdout?: string; stderr?: string } | undefined = () =>
    undefined
) {
  const calls: Call[] = [];
  let snapshot: { roleJson: string; files: string[] } | null = null;
  const exec: ExecFn = async (cmd, args, cwd) => {
    const call = { cmd, args, cwd };
    calls.push(call);
    const custom = overrides(call);
    if (custom) return { stdout: '', stderr: '', ...custom };
    if (cmd === 'gh' && args[0] === 'api') return { code: 0, stdout: 'octocat\n', stderr: '' };
    if (cmd === 'gh' && args[0] === 'pr') {
      return { code: 0, stdout: 'https://github.com/fynvra/roles/pull/7\n', stderr: '' };
    }
    if (cmd === 'git' && args[2] === 'add') {
      const roleDir = join(args[1] ?? '', ...(args[3] ?? '').split('/'));
      const files = await readdir(roleDir, { recursive: true });
      snapshot = {
        roleJson: await readFile(join(roleDir, 'role.json'), 'utf8'),
        files: files.map(String).sort(),
      };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  return { exec, calls, snapshot: () => snapshot };
}

function memoryRoles(initial: Role) {
  let saved: Role = initial;
  return {
    get: async (id: string) => (id === saved.id ? saved : undefined),
    save: async (role: Role) => {
      saved = role;
      return { ok: true as const, role };
    },
    current: () => saved,
  };
}

describe('发布流程（假执行器）', () => {
  const input: RolePublishInput = {
    roleId: 'my-dev',
    version: '1.1.0',
    changelog: '修了提示词',
    asNew: false,
  };
  const published = { ...baseRole, market: { id: 'my-dev-3f9a1c', version: '1.0.0' } };

  async function setup(
    exec: ExecFn,
    patch: Partial<RolePublisherDeps> = {},
    role: Role = published
  ) {
    const skill = await makeSkill('pdf', { 'SKILL.md': '# pdf' });
    const roles = memoryRoles({ ...role, skillIds: [skill.id] });
    const tmp = join(root, 'tmp');
    await mkdir(tmp, { recursive: true });
    let saved = 0;
    const publisher = createRolePublisher({
      repository: 'fynvra/roles',
      roles,
      skills: { list: async () => [skill] },
      mcp: { list: async () => [stdio()] },
      plugins: { list: async () => [] },
      exec,
      tmpRoot: () => tmp,
      onRoleSaved: () => {
        saved += 1;
      },
      randomHex: () => 'abcdef',
      sleep: async () => {},
      ...patch,
    });
    return { publisher, roles, tmp, saved: () => saved };
  }

  it('仓库未配置：直接返回「注册表仓库未配置」，什么命令都不调', async () => {
    const fake = fakeExec();
    const { publisher } = await setup(fake.exec, { repository: '' });
    expect(await publisher.publish(input)).toEqual({
      ok: false,
      step: 'check',
      error: '注册表仓库未配置',
    });
    expect(fake.calls).toEqual([]);
    const checked = await publisher.check('my-dev');
    expect(checked).toMatchObject({ ok: true, check: { repositoryConfigured: false, issues: [] } });
    expect(fake.calls).toEqual([]);
  });

  it('成功：命令与参数数组正确，写入 roles/<id>/，返回 PR 链接并写回 market，清理临时目录', async () => {
    const fake = fakeExec();
    const { publisher, roles, tmp, saved } = await setup(fake.exec);
    const result = await publisher.publish(input);
    expect(result).toEqual({
      ok: true,
      url: 'https://github.com/fynvra/roles/pull/7',
      market: { id: 'my-dev-3f9a1c', version: '1.1.0' },
    });
    const repoDir = fake.calls.find((call) => call.args[0] === 'clone')?.args[4] ?? '';
    const branch = 'role/my-dev-3f9a1c-1.1.0';
    expect(fake.calls.map((call) => [call.cmd, ...call.args])).toEqual([
      ['gh', '--version'],
      ['gh', 'auth', 'status'],
      ['gh', 'api', 'user', '--jq', '.login'],
      ['gh', 'repo', 'fork', 'fynvra/roles', '--clone=false'],
      ['git', 'clone', '--depth', '1', 'https://github.com/fynvra/roles.git', repoDir],
      ['git', '-C', repoDir, 'checkout', '-b', branch],
      ['git', '-C', repoDir, 'add', 'roles/my-dev-3f9a1c'],
      [
        'git',
        '-C',
        repoDir,
        '-c',
        'user.name=octocat',
        '-c',
        'user.email=octocat@users.noreply.github.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-m',
        'Update role: 我的开发 1.1.0',
      ],
      [
        'git',
        '-C',
        repoDir,
        '-c',
        'credential.helper=',
        '-c',
        'credential.helper=!gh auth git-credential',
        'push',
        'https://github.com/octocat/roles.git',
        `HEAD:refs/heads/${branch}`,
      ],
      [
        'gh',
        'pr',
        'create',
        '--repo',
        'fynvra/roles',
        '--base',
        'main',
        '--head',
        `octocat:${branch}`,
        '--title',
        'Update role: 我的开发 1.1.0',
        '--body',
        expect.stringContaining('修了提示词'),
      ],
    ]);
    const body = fake.calls.at(-1)?.args.at(-1) ?? '';
    expect(body).toContain('npx -y @modelcontextprotocol/server-filesystem');
    expect(body).toContain('`full`');
    expect(body).not.toContain('secret-value-123');

    const snapshot = fake.snapshot();
    expect(snapshot?.files).toEqual([
      'role.json',
      'skills',
      join('skills', 'pdf'),
      join('skills', 'pdf', 'SKILL.md'),
    ]);
    const manifest = JSON.parse(snapshot?.roleJson ?? '{}');
    expect(validateRoleManifest(manifest).ok).toBe(true);
    expect(manifest).toMatchObject({ id: 'my-dev-3f9a1c', version: '1.1.0', author: 'octocat' });
    expect(snapshot?.roleJson).not.toContain('secret-value-123');
    expect(snapshot?.roleJson).not.toContain('providerId');

    expect(roles.current().market).toEqual({ id: 'my-dev-3f9a1c', version: '1.1.0' });
    expect(saved()).toBe(1);
    expect(await readdir(tmp)).toEqual([]);
  });

  it('第一次发布或作为新角色：生成新的市场 id', async () => {
    const fake = fakeExec();
    const { publisher, roles } = await setup(fake.exec, {}, baseRole);
    const result = await publisher.publish({ ...input, version: '1.0.0' });
    expect(result).toMatchObject({ ok: true, market: { id: 'role-abcdef', version: '1.0.0' } });
    expect(roles.current().market).toEqual({ id: 'role-abcdef', version: '1.0.0' });

    const again = fakeExec();
    const second = await setup(again.exec);
    expect(
      await second.publisher.publish({ ...input, version: '1.0.0', asNew: true })
    ).toMatchObject({
      ok: true,
      market: { id: 'role-abcdef', version: '1.0.0' },
    });
  });

  it('版本号不比上一版新：不调用命令', async () => {
    const fake = fakeExec();
    const { publisher } = await setup(fake.exec);
    expect(await publisher.publish({ ...input, version: '1.0.0' })).toMatchObject({
      ok: false,
      step: 'check',
      error: '版本号必须比上次发布的 1.0.0 新',
    });
    expect(fake.calls).toEqual([]);
  });

  it('可发布检查不通过：返回逐条原因，不调用命令', async () => {
    const fake = fakeExec();
    const { publisher } = await setup(fake.exec, {
      mcp: { list: async () => [stdio({ command: 'node' })] },
    });
    const result = await publisher.publish(input);
    expect(result).toMatchObject({ ok: false, step: 'check', issues: [{ code: 'mcpCommand' }] });
    expect(fake.calls).toEqual([]);
  });

  it('没装 gh / 没登录：明确提示，不再往下走', async () => {
    const missing = fakeExec((call) => (call.args[0] === '--version' ? { code: -1 } : undefined));
    const a = await setup(missing.exec);
    expect(await a.publisher.publish(input)).toMatchObject({
      ok: false,
      step: 'gh',
      error: expect.stringContaining('未安装 gh'),
    });
    expect(missing.calls).toHaveLength(1);

    const throwing: ExecFn = async () => {
      throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
    };
    const b = await setup(throwing);
    expect(await b.publisher.publish(input)).toMatchObject({ ok: false, step: 'gh' });

    const loggedOut = fakeExec((call) => (call.args[1] === 'status' ? { code: 1 } : undefined));
    const c = await setup(loggedOut.exec);
    expect(await c.publisher.publish(input)).toMatchObject({
      ok: false,
      step: 'gh',
      error: 'gh 未登录，请先在终端运行 gh auth login',
    });
    expect(loggedOut.calls).toHaveLength(2);
  });

  it('fork 已存在算成功；推送失败会重试，最终失败时清理临时目录且不写回 market', async () => {
    let pushes = 0;
    const fake = fakeExec((call) => {
      if (call.args[0] === 'repo') return { code: 1, stderr: 'octocat/roles already exists' };
      if (call.args.includes('push')) {
        pushes += 1;
        return { code: 1, stderr: 'remote: https://user:token@github.com denied' };
      }
      return undefined;
    });
    const { publisher, roles, tmp, saved } = await setup(fake.exec);
    const result = await publisher.publish(input);
    expect(result).toMatchObject({ ok: false, step: 'push' });
    expect(result.ok ? '' : result.error).not.toContain('token');
    expect(pushes).toBe(3);
    expect(fake.calls.some((call) => call.args[1] === 'create')).toBe(false);
    expect(await readdir(tmp)).toEqual([]);
    expect(roles.current().market).toEqual(published.market);
    expect(saved()).toBe(0);
  });

  it('克隆失败、PR 输出里没有链接：都清理临时目录', async () => {
    for (const fail of ['clone', 'pr'] as const) {
      const fake = fakeExec((call) =>
        (fail === 'clone' && call.args[0] === 'clone') || (fail === 'pr' && call.args[0] === 'pr')
          ? { code: fail === 'pr' ? 0 : 128, stdout: '' }
          : undefined
      );
      const { publisher, tmp } = await setup(fake.exec);
      expect(await publisher.publish(input)).toMatchObject({ ok: false, step: fail });
      expect(await readdir(tmp)).toEqual([]);
      expect(existsSync(tmp)).toBe(true);
    }
  });
});
