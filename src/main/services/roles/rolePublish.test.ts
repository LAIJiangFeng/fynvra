import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import type { Role } from '@fynvra/core';
import type { SkillEntry } from '@shared/types/llm';
import type { PluginEntry } from '@shared/types/plugins';
import {
  isRoleMarketId,
  type RolePublishInput,
  type RolePublishStep,
  validateRoleManifest,
} from '@shared/types/roleMarket';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureMainLocale } from '../../i18n';
import type { StoredMcpServer } from '../mcp/mcpRegistry';
import { contractGitSource, remoteSource } from './roleMarket';
import {
  buildRolePublication,
  contractMcpServer,
  contractPluginSource,
  createRolePublisher,
  gateIssues,
  generateRoleMarketId,
  isSecretFileName,
  type RolePublisherDeps,
  type RolePublishGate,
  rolePublishDigest,
  rolePullRequestBody,
} from './rolePublish';
import {
  isSafeRoleDir,
  type RolePublishExec,
  RolePublishWriteError,
  rolePublishBranch,
  rolePublishExec,
  submitRolePullRequest,
} from './rolePublishGit';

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

  it('市场 id：各种名称生成的 id 都符合契约（slug-6 位 hex，≤ 64）', () => {
    for (const name of [
      '测试工程师',
      '🚀🚀',
      '--',
      'A_B.C v2',
      '中文 mixed English 名称',
      'a'.repeat(100),
      // 截到 57 位时正好停在 `-` 后面，要去掉结尾的 `-`
      `${'b'.repeat(56)}-${'c'.repeat(10)}`,
    ]) {
      const id = generateRoleMarketId(name, '0a1b2c');
      expect(isRoleMarketId(id), id).toBe(true);
      expect(id.length, id).toBeLessThanOrEqual(64);
      expect(id.endsWith('-0a1b2c'), id).toBe(true);
    }
    expect(generateRoleMarketId('🚀🚀', 'ffffff')).toBe('role-ffffff');
    expect(generateRoleMarketId(`${'b'.repeat(56)}-${'c'.repeat(10)}`, '0a1b2c')).toBe(
      `${'b'.repeat(56)}-0a1b2c`
    );
  });

  it('git 来源反向往返：remoteSource(contractGitSource(pi 写法)) 还原成原来的串', () => {
    for (const remote of [
      'https://github.com/a/b@v1.2.0',
      'https://github.com/a/b',
      'https://git.example.com/team/repo.git@main',
      'https://git.example.com/x/y.git@release/1.0',
    ]) {
      const contract = contractGitSource(remote);
      expect(contract, remote).not.toBeNull();
      expect(remoteSource(contract ?? ''), remote).toBe(remote);
      expect(contractGitSource(remoteSource(contract ?? '')), remote).toBe(contract);
    }
    // 本机登记的 `git:<host>[:port]/<path>@ref` 写法：转成契约，装回来是等价的 https 写法
    expect(contractGitSource('git:git.example.com:8443/x/y@v3')).toBe(
      'git:https://git.example.com:8443/x/y#v3'
    );
    expect(remoteSource('git:https://git.example.com:8443/x/y#v3')).toBe(
      'https://git.example.com:8443/x/y@v3'
    );
  });

  it('插件来源（补充）：npm 不带版本原样；git:<host>/<path>@ref 写法；市场插件缺市场信息不能发布', () => {
    expect(contractPluginSource(plugin('npm', 'npm:pi-foo'))).toEqual({
      ok: true,
      source: 'npm:pi-foo',
    });
    expect(contractPluginSource(plugin('git', 'git:github.com/a/pi-bar@v2'))).toEqual({
      ok: true,
      source: 'git:https://github.com/a/pi-bar#v2',
    });
    expect(contractPluginSource(plugin('market', 'market'))).toEqual({
      ok: false,
      code: 'pluginSource',
    });
  });

  it('MCP（补充）：uvx 可以发布；http 传输的 http:// 地址、非法地址、非法键名都报出来', () => {
    expect(
      contractMcpServer(stdio({ command: 'uvx', args: ['mcp-server-fetch'], env: {} }))
    ).toEqual({
      ok: true,
      server: {
        name: 'filesystem',
        transport: 'stdio',
        command: 'uvx',
        args: ['mcp-server-fetch'],
        envKeys: [],
      },
    });
    const http = (url: string, headers?: Record<string, string>): StoredMcpServer => ({
      id: 'h',
      name: 'remote',
      transport: 'http',
      url,
      ...(headers ? { headers } : {}),
      enabled: true,
    });
    const codes = (server: StoredMcpServer) => {
      const result = contractMcpServer(server);
      return result.ok ? [] : result.issues.map((issue) => [issue.code, issue.ref, issue.detail]);
    };
    expect(codes(http('http://mcp.example.com/mcp'))).toEqual([
      ['mcpNotHttps', 'remote', 'http://mcp.example.com/mcp'],
    ]);
    expect(codes(http('not a url'))).toEqual([['mcpNotHttps', 'remote', 'not a url']]);
    expect(codes(http('https://mcp.example.com', { 'bad key': 'v' }))).toEqual([
      ['mcpInvalid', 'remote', 'bad key'],
    ]);
    expect(codes(stdio({ env: { 'BAD KEY': 'v' } }))).toEqual([
      ['mcpInvalid', 'filesystem', 'BAD KEY'],
    ]);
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

  it('技能目录不存在或不是目录：skillDirMissing；技能目录本身是链接：skillSymlink', async () => {
    const real = await makeSkill('real', { 'SKILL.md': 'x' });
    const gone: SkillEntry = {
      id: 'gone',
      name: '技能 gone',
      path: join(root, 'skills', 'gone'),
      enabled: true,
    };
    const filePath = join(root, 'not-a-dir.md');
    await writeFile(filePath, 'x');
    const file: SkillEntry = { id: 'file', name: '技能 file', path: filePath, enabled: true };
    const linkPath = join(root, 'skills', 'linked-root');
    await symlink(real.path, linkPath, 'junction');
    const linked: SkillEntry = { id: 'linked', name: '技能 linked', path: linkPath, enabled: true };
    const built = await buildRolePublication(
      { ...baseRole, skillIds: ['gone', 'file', 'linked'], mcpServerIds: [] },
      { skills: [gone, file, linked], mcp: [], plugins: [] },
      meta
    );
    expect(built.issues).toEqual([
      { code: 'skillDirMissing', ref: '技能 gone' },
      { code: 'skillDirMissing', ref: '技能 file' },
      { code: 'skillSymlink', ref: '技能 linked', detail: '.' },
    ]);
  });

  it('技能正好 5 MB 可以发布，多 1 字节就报 skillTooLarge', async () => {
    const limit = 5 * 1024 * 1024;
    const exact = await makeSkill('exact', { 'SKILL.md': 'x', 'blob.bin': limit - 1 });
    const over = await makeSkill('over', { 'SKILL.md': 'xy', 'blob.bin': limit - 1 });
    const fits = await buildRolePublication(
      { ...baseRole, skillIds: [exact.id], mcpServerIds: [] },
      { skills: [exact], mcp: [], plugins: [] },
      meta
    );
    expect(fits.issues).toEqual([]);
    expect(fits.preview.skills).toEqual([{ dir: 'exact', name: '技能 exact', size: limit }]);
    const tooBig = await buildRolePublication(
      { ...baseRole, skillIds: [over.id], mcpServerIds: [] },
      { skills: [over], mcp: [], plugins: [] },
      meta
    );
    expect(tooBig.issues).toEqual([{ code: 'skillTooLarge', ref: '技能 over' }]);
  });

  it('技能里 NFC / NFD 两种写法的同名文件（NTFS 上也建得出来）报 skillCaseConflict', async () => {
    const skill = await makeSkill('nfd', { 'SKILL.md': 'x', 'caf\u00e9.md': 'a' });
    await writeFile(join(skill.path, 'cafe\u0301.md'), 'b');
    // 文件系统自己做了规整（如 APFS）时只有一个文件，跳过
    if ((await readdir(skill.path)).length !== 3) return;
    const built = await buildRolePublication(
      { ...baseRole, skillIds: [skill.id], mcpServerIds: [] },
      { skills: [skill], mcp: [], plugins: [] },
      meta
    );
    expect(built.issues).toEqual([
      { code: 'skillCaseConflict', ref: '技能 nfd', detail: expect.stringMatching(/^caf/) },
    ]);
  });

  it('字段类问题按字段映射成错误码，失败项只带 code / ref / detail，不带英文原因', async () => {
    const fields = await buildRolePublication(
      {
        ...baseRole,
        name: 'x'.repeat(61),
        description: 'd'.repeat(1001),
        // 3 字节 × 22000 > 64 KB
        systemPrompt: '字'.repeat(22_000),
        model: { providerId: 'p', modelId: 'm'.repeat(201) },
        mcpServerIds: [],
      },
      { skills: [], mcp: [], plugins: [] },
      meta
    );
    expect(fields.issues).toEqual([
      { code: 'nameInvalid' },
      { code: 'descriptionInvalid' },
      { code: 'promptTooLarge' },
      { code: 'modelInvalid', detail: 'role.model.modelId' },
    ]);

    const dup = await buildRolePublication(
      { ...baseRole, mcpServerIds: ['a', 'b'] },
      {
        skills: [],
        mcp: [stdio({ id: 'a', name: 'dup', env: {} }), stdio({ id: 'b', name: 'dup', env: {} })],
        plugins: [],
      },
      meta
    );
    expect(dup.issues).toEqual([
      { code: 'mcpInvalid', ref: 'dup', detail: 'role.mcpServers[1].name' },
    ]);

    const many = Array.from({ length: 51 }, (_, i) =>
      stdio({ id: `m${i}`, name: `s${i}`, env: {} })
    );
    const tooMany = await buildRolePublication(
      { ...baseRole, mcpServerIds: many.map((server) => server.id) },
      { skills: [], mcp: many, plugins: [] },
      meta
    );
    expect(tooMany.issues).toEqual([{ code: 'tooMany', detail: 'role.mcpServers' }]);

    for (const issue of [...fields.issues, ...dup.issues, ...tooMany.issues]) {
      expect(Object.keys(issue).every((key) => ['code', 'ref', 'detail'].includes(key))).toBe(true);
    }
  });

  it('生成的 role.json 与 PR 正文：不含 env / header 值、providerId、本机路径、本机 id 与指令文件', async () => {
    const skill = { ...(await makeSkill('pdf', { 'SKILL.md': '# pdf' })), id: 'skill-local-id-1' };
    const servers: StoredMcpServer[] = [
      stdio({ id: 'mcp-local-id-1', env: { API_TOKEN: 'env-secret-value' } }),
      {
        id: 'mcp-local-id-2',
        name: 'remote',
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer header-secret-value' },
        enabled: true,
      },
    ];
    const market = {
      id: 'fynvra.demo',
      version: '1.0.0',
      sha256: 'a'.repeat(64),
      tier: 'official' as const,
    };
    const plugins = [
      plugin('market', 'market:fynvra.demo@1.0.0', {
        id: 'plugin-local-id-1',
        market,
        path: join(root, 'plugins', 'demo'),
      }),
      plugin('npm', 'npm:pi-foo@1.2.3', {
        id: 'plugin-local-id-2',
        path: join(root, 'plugins', 'f'),
      }),
      plugin('git', 'git:github.com/a/pi-bar@v2', {
        id: 'plugin-local-id-3',
        path: join(root, 'plugins', 'bar'),
      }),
    ];
    const role: Role = {
      ...baseRole,
      id: 'local-role-id-xyz',
      model: { providerId: 'my-relay-provider', modelId: 'claude-x', thinking: 'high' },
      instructionFileId: 'global-instr-1',
      skillIds: [skill.id],
      mcpServerIds: servers.map((server) => server.id),
      pluginIds: plugins.map((entry) => entry.id),
    };
    const built = await buildRolePublication(
      role,
      { skills: [skill], mcp: servers, plugins },
      meta
    );
    expect(built.issues).toEqual([]);
    expect(validateRoleManifest(JSON.parse(JSON.stringify(built.manifest))).ok).toBe(true);
    expect(built.manifest.role).toEqual({
      systemPrompt: '你是开发。',
      tools: 'all',
      approvalMode: 'full',
      model: { modelId: 'claude-x', thinking: 'high' },
      skills: ['pdf'],
      mcpServers: [
        {
          name: 'filesystem',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem'],
          envKeys: ['API_TOKEN'],
        },
        {
          name: 'remote',
          transport: 'http',
          url: 'https://mcp.example.com/mcp',
          headerKeys: ['Authorization'],
        },
      ],
      plugins: [
        { source: 'market:fynvra.demo' },
        { source: 'npm:pi-foo@1.2.3' },
        { source: 'git:https://github.com/a/pi-bar#v2' },
      ],
    });
    const text = JSON.stringify(built.manifest);
    const body = rolePullRequestBody(built.manifest);
    for (const banned of [
      'env-secret-value',
      'header-secret-value',
      'Bearer',
      'providerId',
      'my-relay-provider',
      // 本机路径：临时目录名不管怎么转义都会出现
      basename(root),
      'local-role-id-xyz',
      'global-instr-1',
      'instructionFileId',
      'skill-local-id-1',
      'mcp-local-id-1',
      'mcp-local-id-2',
      'plugin-local-id-1',
    ]) {
      expect(text, banned).not.toContain(banned);
      expect(body, banned).not.toContain(banned);
    }
    expect(body).toContain('npx -y @modelcontextprotocol/server-filesystem  [env: API_TOKEN]');
    expect(body).toContain('https://mcp.example.com/mcp  [headers: Authorization]');
    expect(body).toContain('git:https://github.com/a/pi-bar#v2');
    expect(body).toContain('Approval mode: `full`');
  });
});

describe('推送闸门（可发布检查的拒绝项）', () => {
  const known = 'known-app-secret-value-42';
  const gate: RolePublishGate = {
    known: [known],
    local: { paths: ['/Users/alice'], hostName: 'alice-mbp', windows: false },
  };

  it('密钥文件名：.env / .env.*、证书私钥、ssh 私钥、包管理器凭据拒绝；示例文件放行', () => {
    for (const name of [
      '.env',
      '.ENV',
      '.env.local',
      '.env.production',
      'server.pem',
      'tls.KEY',
      'cert.p12',
      'cert.pfx',
      'id_rsa',
      'id_dsa',
      'id_ecdsa',
      'id_ed25519',
      '.npmrc',
      '.pypirc',
      '.netrc',
      '.git-credentials',
    ]) {
      expect(isSecretFileName(name), name).toBe(true);
    }
    for (const name of [
      '.env.example',
      '.env.sample',
      '.env.template',
      'SKILL.md',
      'id_rsa.pub',
      'keys.md',
      'env.md',
    ]) {
      expect(isSecretFileName(name), name).toBe(false);
    }
  });

  it('技能里的密钥文件、含密钥或本机信息的文本文件逐条拒绝；只报路径和类别，不带命中的值', async () => {
    const skill = await makeSkill('gate', {
      'SKILL.md': '# ok',
      '.env': 'TOKEN=x',
      '.env.example': 'TOKEN=',
      'keys/id_ed25519': 'x',
      'notes.md': `token: ${known}`,
      'ref/gh.md': `use ghp_${'a'.repeat(36)}`,
      'paths.md': 'see /Users/alice/projects/x',
      'host.md': 'built on alice-mbp',
    });
    // 二进制文件（前 8 KB 有 NUL）不扫内容
    await writeFile(
      join(skill.path, 'blob.bin'),
      Buffer.concat([Buffer.alloc(1), Buffer.from(known)])
    );
    const built = await buildRolePublication(
      { ...baseRole, skillIds: [skill.id], mcpServerIds: [] },
      { skills: [skill], mcp: [], plugins: [] },
      meta,
      gate
    );
    expect(built.issues).toEqual(
      expect.arrayContaining([
        { code: 'secretFile', ref: '技能 gate', detail: '.env' },
        { code: 'secretFile', ref: '技能 gate', detail: 'keys/id_ed25519' },
        { code: 'secretContent', detail: 'skills/gate/notes.md' },
        { code: 'secretContent', detail: 'skills/gate/ref/gh.md' },
        { code: 'localInfo', detail: 'skills/gate/paths.md' },
        { code: 'localInfo', detail: 'skills/gate/host.md' },
      ])
    );
    expect(built.issues).toHaveLength(6);
    expect(built.digest).toBeUndefined();
    expect(JSON.stringify(built.issues)).not.toContain(known);
    expect(JSON.stringify(built.issues)).not.toContain('alice');
  });

  it('role.json 过闸门：MCP 参数里的 POSIX 本机路径、提示词里的已知密钥都拒绝', async () => {
    const built = await buildRolePublication(
      { ...baseRole, systemPrompt: `key ${known}` },
      {
        skills: [],
        mcp: [stdio({ args: ['-y', 'srv', '--root=/Users/alice/x'], env: {} })],
        plugins: [],
      },
      meta,
      gate
    );
    expect(built.issues).toEqual([
      { code: 'secretContent', detail: 'role.json' },
      { code: 'localInfo', detail: 'role.json' },
    ]);
    expect(gateIssues('nothing here', 'PR', gate)).toEqual([]);
  });

  it('带账号密码的 URL：MCP 地址、MCP 参数、git 插件来源一律拒绝，不把它放进 detail', async () => {
    expect(
      contractMcpServer({
        id: 'h',
        name: 'remote',
        transport: 'http',
        url: 'https://user:pass@mcp.example.com/x',
        enabled: true,
      })
    ).toEqual({ ok: false, issues: [{ code: 'urlCredentials', ref: 'remote' }] });
    expect(contractMcpServer(stdio({ args: ['-y', 'srv', 'postgres://u:p@db:5432/x'] }))).toEqual({
      ok: false,
      issues: [{ code: 'urlCredentials', ref: 'filesystem' }],
    });
    expect(contractPluginSource(plugin('git', 'https://u:tok@github.com/a/b@v1'))).toEqual({
      ok: false,
      code: 'urlCredentials',
    });
    const built = await buildRolePublication(
      { ...baseRole, mcpServerIds: [], pluginIds: ['p-git'] },
      { skills: [], mcp: [], plugins: [plugin('git', 'https://u:tok@github.com/a/b')] },
      meta
    );
    expect(built.issues).toEqual([{ code: 'urlCredentials', ref: '插件 git' }]);
  });

  it('digest：文件顺序无关；id / version / changelog / author 不影响；内容或文件变了就变', () => {
    const manifest = (patch: object = {}) => ({
      schemaVersion: 1 as const,
      id: 'a-000000',
      version: '1.0.0',
      name: 'n',
      description: '',
      author: 'x',
      changelog: '',
      role: {
        tools: 'all' as const,
        approvalMode: 'full' as const,
        skills: [],
        mcpServers: [],
        plugins: [],
      },
      ...patch,
    });
    const files = [
      { path: 'skills/a/SKILL.md', sha256: '1'.repeat(64) },
      { path: 'skills/a/b.md', sha256: '2'.repeat(64) },
    ];
    const base = rolePublishDigest(manifest(), files);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(rolePublishDigest(manifest(), [...files].reverse())).toBe(base);
    expect(
      rolePublishDigest(
        manifest({ id: 'b-111111', version: '2.0.0', changelog: 'x', author: 'y' }),
        files
      )
    ).toBe(base);
    expect(rolePublishDigest(manifest({ name: 'm' }), files)).not.toBe(base);
    expect(rolePublishDigest(manifest(), files.slice(1))).not.toBe(base);
  });
});

// ---------------------------------------------------------------- gh / git 流程

type Call = {
  cmd: string;
  args: readonly string[];
  cwd: string;
  env?: Readonly<Record<string, string>>;
};

const FORK_VIEW = JSON.stringify({
  nameWithOwner: 'octocat/roles',
  parent: { name: 'roles', owner: { login: 'fynvra' } },
});

function fakeExec(
  overrides: (
    call: Call
  ) =>
    | { code: number; stdout?: string; stderr?: string }
    | undefined
    | Promise<{ code: number; stdout?: string; stderr?: string } | undefined> = () => undefined
) {
  const calls: Call[] = [];
  let snapshot: { roleJson: string; files: string[] } | null = null;
  const exec: RolePublishExec = async (cmd, args, cwd, env) => {
    const call = { cmd, args, cwd, ...(env ? { env } : {}) };
    calls.push(call);
    const custom = await overrides(call);
    if (custom) return { stdout: '', stderr: '', ...custom };
    if (cmd === 'gh' && args[0] === 'api') return { code: 0, stdout: 'octocat\n', stderr: '' };
    if (cmd === 'gh' && args[0] === 'repo' && args[1] === 'view') {
      if (args.includes('viewerPermission')) return { code: 0, stdout: 'READ\n', stderr: '' };
      return { code: 0, stdout: FORK_VIEW, stderr: '' };
    }
    if (cmd === 'gh' && args[0] === 'pr') {
      return { code: 0, stdout: 'https://github.com/fynvra/roles/pull/7\n', stderr: '' };
    }
    if (cmd === 'git' && args[2] === 'add') {
      const roleDir = join(args[1] ?? '', ...(args.at(-1) ?? '').split('/'));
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
    // 空串：setup 包装的 publish 先跑一次检查，填上检查返回的 digest
    digest: '',
  };
  const published = { ...baseRole, market: { id: 'my-dev-3f9a1c', version: '1.0.0' } };
  const branch = 'role/my-dev-3f9a1c-1.1.0-abcdef';

  async function setup(
    exec: RolePublishExec,
    patch: Partial<RolePublisherDeps> = {},
    role: Role = published
  ) {
    const skill = await makeSkill('pdf', { 'SKILL.md': '# pdf' });
    const roles = memoryRoles({ ...role, skillIds: [skill.id] });
    const tmp = join(root, 'tmp');
    await mkdir(tmp, { recursive: true });
    let saved = 0;
    const real = createRolePublisher({
      repository: 'fynvra/roles',
      roles,
      skills: { list: async () => [skill] },
      mcp: { list: async () => [stdio()] },
      plugins: { list: async () => [] },
      knownSecrets: async () => [],
      localInfo: async () => ({ paths: [] }),
      marketRoles: async () => [],
      exec,
      tmpRoot: () => tmp,
      onRoleSaved: () => {
        saved += 1;
      },
      randomHex: () => 'abcdef',
      sleep: async () => {},
      ...patch,
    });
    // 模拟界面：先检查，再把检查返回的 digest 原样传回
    const publisher = {
      check: real.check,
      publish: async (value: RolePublishInput) => {
        if (value.digest !== '') return real.publish(value);
        const checked = await real.check(value.roleId);
        return real.publish({ ...value, digest: (checked.ok && checked.check.digest) || '' });
      },
    };
    return { publisher, roles, tmp, saved: () => saved };
  }

  it('仓库未配置：直接返回「注册表仓库未配置」，什么命令都不调', async () => {
    const fake = fakeExec();
    const { publisher } = await setup(fake.exec, { repository: '' });
    expect(await publisher.publish(input)).toEqual({
      ok: false,
      step: 'check',
      code: 'notConfigured',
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
    const repoDir = fake.calls.find((call) => call.args[0] === 'clone')?.args.at(-1) ?? '';
    expect(fake.calls.map((call) => [call.cmd, ...call.args])).toEqual([
      ['gh', '--version'],
      ['gh', 'auth', 'status', '--hostname', 'github.com'],
      ['gh', 'api', 'user', '--jq', '.login'],
      [
        'gh',
        'repo',
        'view',
        'fynvra/roles',
        '--json',
        'viewerPermission',
        '--jq',
        '.viewerPermission',
      ],
      ['gh', 'repo', 'fork', 'fynvra/roles', '--clone=false'],
      ['gh', 'repo', 'view', 'octocat/roles', '--json', 'parent,nameWithOwner'],
      [
        'git',
        'clone',
        '-c',
        'core.symlinks=false',
        '--depth',
        '1',
        'https://github.com/fynvra/roles.git',
        repoDir,
      ],
      ['git', '-C', repoDir, 'checkout', '-b', branch],
      ['git', '-C', repoDir, 'add', '--all', '--', 'roles/my-dev-3f9a1c'],
      [
        'git',
        '-C',
        repoDir,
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
        '--head',
        `octocat:${branch}`,
        '--title',
        'Update role: 我的开发 1.1.0',
        '--body',
        expect.stringContaining('修了提示词'),
      ],
    ]);
    // 所有命令的 cwd 都是同一个专属空目录：不是 tmpdir 本身，也不是克隆目录或其上级
    const work = fake.calls[0]?.cwd ?? '';
    expect(fake.calls.every((call) => call.cwd === work)).toBe(true);
    expect(work).not.toBe(tmp);
    expect(dirname(work)).toBe(tmp);
    expect(repoDir.startsWith(work)).toBe(false);
    // 提交身份用 noreply，只给 commit 这一条
    const commit = fake.calls.find((call) => call.args.includes('commit'));
    expect(commit?.env).toEqual({
      GIT_AUTHOR_NAME: 'octocat',
      GIT_AUTHOR_EMAIL: 'octocat@users.noreply.github.com',
      GIT_COMMITTER_NAME: 'octocat',
      GIT_COMMITTER_EMAIL: 'octocat@users.noreply.github.com',
    });
    expect(fake.calls.filter((call) => call.env !== undefined)).toHaveLength(1);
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
      code: 'ghMissing',
      error: expect.stringContaining('未安装 gh'),
    });
    expect(missing.calls).toHaveLength(1);

    const throwing: RolePublishExec = async () => {
      throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
    };
    const b = await setup(throwing);
    expect(await b.publisher.publish(input)).toMatchObject({ ok: false, step: 'gh' });

    const loggedOut = fakeExec((call) => (call.args[1] === 'status' ? { code: 1 } : undefined));
    const c = await setup(loggedOut.exec);
    expect(await c.publisher.publish(input)).toMatchObject({
      ok: false,
      step: 'gh',
      code: 'ghLoggedOut',
      error: 'gh 未登录，请先在终端运行 gh auth login',
    });
    expect(loggedOut.calls).toHaveLength(2);
  });

  it('fork 已存在算成功；推送失败会重试，最终失败时清理临时目录且不写回 market', async () => {
    let pushes = 0;
    const fake = fakeExec((call) => {
      if (call.args[1] === 'fork') return { code: 1, stderr: 'octocat/roles already exists' };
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

  type Reply = { code: number; stdout?: string; stderr?: string };
  const stepFailures: Array<{
    name: string;
    fail: (call: Call) => Reply | undefined;
    step: RolePublishStep;
    command: string;
  }> = [
    {
      name: 'gh api user 失败',
      fail: (call) =>
        call.args[0] === 'api' ? { code: 1, stderr: 'HTTP 401: Bad credentials' } : undefined,
      step: 'gh',
      command: 'gh api user',
    },
    {
      name: 'gh 返回的登录名不合规',
      fail: (call) =>
        call.args[0] === 'api' ? { code: 0, stdout: 'bad login; rm -rf ~\n' } : undefined,
      step: 'gh',
      command: 'gh api user',
    },
    {
      name: 'fork 失败',
      fail: (call) =>
        call.args[0] === 'repo' ? { code: 1, stderr: 'HTTP 403: Forbidden' } : undefined,
      step: 'fork',
      command: 'gh repo fork',
    },
    {
      name: '建分支失败',
      fail: (call) =>
        call.args[2] === 'checkout' ? { code: 128, stderr: 'fatal: bad branch' } : undefined,
      step: 'clone',
      command: 'git checkout',
    },
    {
      name: 'git add 失败',
      fail: (call) =>
        call.args[2] === 'add' ? { code: 128, stderr: 'fatal: pathspec' } : undefined,
      step: 'commit',
      command: 'git add',
    },
    {
      name: 'git commit 失败',
      fail: (call) =>
        call.args.includes('commit') ? { code: 1, stderr: 'hook rejected' } : undefined,
      step: 'commit',
      command: 'git commit',
    },
    {
      name: 'gh pr create 失败',
      fail: (call) =>
        call.args[0] === 'pr' ? { code: 1, stderr: 'GraphQL: No commits between' } : undefined,
      step: 'pr',
      command: 'gh pr create',
    },
  ];

  it.each(stepFailures)(
    '$name：停在 $step，后面的命令不再执行，清理临时目录，不写回 market',
    async ({ fail, step, command }) => {
      const fake = fakeExec(fail);
      const { publisher, roles, tmp, saved } = await setup(fake.exec);
      const result = await publisher.publish(input);
      expect(result).toMatchObject({ ok: false, step });
      expect(result.ok ? '' : result.error).toContain(`${command} 失败`);
      // 失败的就是最后一条命令
      expect(fail(fake.calls.at(-1) as Call)).toBeDefined();
      expect(await readdir(tmp)).toEqual([]);
      expect(roles.current().market).toEqual(published.market);
      expect(saved()).toBe(0);
    }
  );

  it('临时工作目录建不出来：停在 check，不调用任何命令，不写回 market', async () => {
    const fake = fakeExec();
    const missing = join(root, 'missing-tmp');
    const { publisher, roles, saved } = await setup(fake.exec, { tmpRoot: () => missing });
    const result = await publisher.publish(input);
    expect(result).toMatchObject({ ok: false, step: 'check' });
    expect(result.ok ? '' : result.error).toContain('mkdtemp');
    expect(fake.calls).toEqual([]);
    expect(existsSync(missing)).toBe(false);
    expect(roles.current().market).toEqual(published.market);
    expect(saved()).toBe(0);
  });

  it('检查之后技能文件被换成链接：停在 write，不提交不推送，清理临时目录', async () => {
    const elsewhere = join(root, 'elsewhere');
    await mkdir(elsewhere, { recursive: true });
    const skillFile = join(root, 'skills', 'pdf', 'SKILL.md');
    const fake = fakeExec((call) => {
      // 检查已通过、克隆完成后，把技能文件换成指向别处的链接
      if (call.args[2] === 'checkout') {
        rmSync(skillFile);
        symlinkSync(elsewhere, skillFile, 'junction');
      }
      return undefined;
    });
    const { publisher, roles, tmp, saved } = await setup(fake.exec);
    const result = await publisher.publish(input);
    expect(result).toMatchObject({ ok: false, step: 'write', code: 'notAFile' });
    expect(fake.calls.at(-1)?.args[2]).toBe('checkout');
    expect(await readdir(tmp)).toEqual([]);
    expect(roles.current().market).toEqual(published.market);
    expect(saved()).toBe(0);
  });

  it('发布新版本：先删掉 roles/<id>/skills 里原有的文件再写入，README 和其他角色不动', async () => {
    let otherKept = false;
    const fake = fakeExec((call) => {
      if (call.args[0] === 'clone') {
        // 模拟上游仓库里已有的上一版与其他角色
        const roleDir = join(call.args.at(-1) ?? '', 'roles', 'my-dev-3f9a1c');
        mkdirSync(join(roleDir, 'skills', 'old'), { recursive: true });
        writeFileSync(join(roleDir, 'skills', 'old', 'SKILL.md'), 'old');
        mkdirSync(join(roleDir, 'skills', 'pdf'), { recursive: true });
        writeFileSync(join(roleDir, 'skills', 'pdf', 'stale.md'), 'stale');
        writeFileSync(join(roleDir, 'README.md'), '# readme');
        writeFileSync(join(roleDir, 'role.json'), '{"version":"1.0.0","author":"OctoCat"}');
        const other = join(call.args.at(-1) ?? '', 'roles', 'other-123456');
        mkdirSync(other, { recursive: true });
        writeFileSync(join(other, 'role.json'), '{}');
      }
      if (call.args[2] === 'add') {
        otherKept = existsSync(join(call.args[1] ?? '', 'roles', 'other-123456', 'role.json'));
      }
      return undefined;
    });
    const { publisher } = await setup(fake.exec);
    expect(await publisher.publish(input)).toMatchObject({ ok: true });
    expect(fake.snapshot()?.files).toEqual([
      'README.md',
      'role.json',
      'skills',
      join('skills', 'pdf'),
      join('skills', 'pdf', 'SKILL.md'),
    ]);
    expect(JSON.parse(fake.snapshot()?.roleJson ?? '{}')).toMatchObject({
      id: 'my-dev-3f9a1c',
      version: '1.1.0',
    });
    expect(otherKept).toBe(true);
  });

  it('推送第一次失败（fork 还没就绪）：等 3 秒重试，成功就继续开 PR；三次都失败只在中间等两次', async () => {
    let pushes = 0;
    const waits: number[] = [];
    const fake = fakeExec((call) => {
      if (!call.args.includes('push')) return undefined;
      pushes += 1;
      return pushes === 1 ? { code: 128, stderr: 'repository not found' } : undefined;
    });
    const sleep = async (ms: number) => {
      waits.push(ms);
    };
    const { publisher, roles } = await setup(fake.exec, { sleep });
    expect(await publisher.publish(input)).toMatchObject({
      ok: true,
      url: 'https://github.com/fynvra/roles/pull/7',
    });
    expect(pushes).toBe(2);
    expect(waits).toEqual([3000]);
    expect(fake.calls.at(-1)?.args.slice(0, 2)).toEqual(['pr', 'create']);
    expect(roles.current().market).toEqual({ id: 'my-dev-3f9a1c', version: '1.1.0' });

    waits.length = 0;
    const always = fakeExec((call) => (call.args.includes('push') ? { code: 1 } : undefined));
    const second = await setup(always.exec, { sleep });
    expect(await second.publisher.publish(input)).toMatchObject({ ok: false, step: 'push' });
    expect(waits).toEqual([3000, 3000]);
  });

  it('外部命令只用参数数组：名称里的 shell 元字符原样作为单个参数，不拼命令行', async () => {
    const fake = fakeExec();
    const name = '我的 "dev" $(whoami) & echo `id` | x; y';
    const { publisher } = await setup(fake.exec, {}, { ...published, name });
    expect(await publisher.publish(input)).toMatchObject({ ok: true });
    const title = `Update role: ${name} 1.1.0`;
    expect(new Set(fake.calls.map((call) => call.cmd))).toEqual(new Set(['gh', 'git']));
    for (const call of fake.calls) {
      expect(call.args.every((arg) => typeof arg === 'string')).toBe(true);
    }
    const commit = fake.calls.find((call) => call.args.includes('commit'));
    expect(commit?.args.slice(-2)).toEqual(['-m', title]);
    const pr = fake.calls.find((call) => call.args[0] === 'pr');
    expect(pr?.args[(pr?.args.indexOf('--title') ?? 0) + 1]).toBe(title);
  });

  it('仓库地址不是 owner/name 时也按未配置处理，不调用任何命令', async () => {
    for (const repository of [
      ' ',
      'roles',
      'https://github.com/fynvra/roles',
      'fynvra/roles/extra',
      'fynvra/roles;rm',
    ]) {
      const fake = fakeExec();
      const { publisher } = await setup(fake.exec, { repository });
      expect(await publisher.publish(input), repository).toEqual({
        ok: false,
        step: 'check',
        code: 'notConfigured',
        error: '注册表仓库未配置',
      });
      expect(fake.calls).toEqual([]);
    }
  });

  it('内置角色：检查报 builtin 且没有预览；发布直接拒绝，不调用命令', async () => {
    const fake = fakeExec();
    const { publisher, saved } = await setup(
      fake.exec,
      {},
      { ...baseRole, id: 'worker', builtin: true }
    );
    const checked = await publisher.check('worker');
    expect(checked).toMatchObject({ ok: true, check: { issues: [{ code: 'builtin' }] } });
    expect(checked.ok ? checked.check.preview : 'error').toBeUndefined();
    expect(await publisher.publish({ ...input, roleId: 'worker', version: '1.0.0' })).toMatchObject(
      { ok: false, step: 'check', issues: [{ code: 'builtin' }] }
    );
    expect(fake.calls).toEqual([]);
    expect(saved()).toBe(0);
  });

  it('检查（仓库已配置）：只读本机不调命令，返回将要上传的内容', async () => {
    const fake = fakeExec();
    const { publisher } = await setup(
      fake.exec,
      { plugins: { list: async () => [plugin('npm', 'npm:pi-foo@1.2.3')] } },
      { ...published, pluginIds: ['p-npm'] }
    );
    const checked = await publisher.check('my-dev');
    expect(fake.calls).toEqual([]);
    expect(checked).toMatchObject({
      ok: true,
      check: {
        repositoryConfigured: true,
        name: '我的开发',
        market: { id: 'my-dev-3f9a1c', version: '1.0.0' },
        issues: [],
        preview: {
          tools: 'all',
          approvalMode: 'full',
          model: { modelId: 'claude-x', thinking: 'high' },
          mcpServers: [
            {
              name: 'filesystem',
              command: 'npx',
              args: ['-y', '@modelcontextprotocol/server-filesystem'],
              envKeys: ['API_TOKEN'],
            },
          ],
          plugins: ['npm:pi-foo@1.2.3'],
          skills: [{ dir: 'pdf', name: '技能 pdf', size: 5 }],
        },
      },
    });
    const preview = checked.ok ? checked.check.preview : undefined;
    expect(preview?.files.map((file) => file.path)).toEqual(['role.json', 'skills/pdf/SKILL.md']);
    expect(preview?.totalSize).toBe(preview?.files.reduce((sum, file) => sum + file.size, 0));
    expect(JSON.stringify(checked)).not.toContain('secret-value-123');
    expect(JSON.stringify(checked)).not.toContain('providerId');
  });

  it('PR 开好了但写回 market 失败：仍返回 PR 链接并带提示，不广播', async () => {
    const fake = fakeExec();
    const role: Role = { ...published, skillIds: ['skill-pdf'] };
    const { publisher, saved } = await setup(fake.exec, {
      roles: {
        get: async (id: string) => (id === role.id ? role : undefined),
        save: async () => ({ ok: false as const, error: 'disk full' }),
      },
    });
    expect(await publisher.publish(input)).toEqual({
      ok: true,
      url: 'https://github.com/fynvra/roles/pull/7',
      market: { id: 'my-dev-3f9a1c', version: '1.1.0' },
      warning: 'PR 已创建，但记录市场 id 失败：disk full',
    });
    expect(saved()).toBe(0);
  });

  it('上游克隆里 roles/<id> 是链接：拒绝写入，不提交不推送，链接指向的目录不受影响', async () => {
    const elsewhere = join(root, 'victim');
    await mkdir(join(elsewhere, 'skills', 'keep'), { recursive: true });
    await writeFile(join(elsewhere, 'skills', 'keep', 'x.md'), 'keep');
    const fake = fakeExec(async (call) => {
      if (call.args[0] === 'clone') {
        const roles = join(call.args.at(-1) ?? '', 'roles');
        await mkdir(roles, { recursive: true });
        await symlink(elsewhere, join(roles, 'my-dev-3f9a1c'), 'junction');
      }
      return undefined;
    });
    const { publisher, tmp, saved } = await setup(fake.exec);
    expect(await publisher.publish(input)).toMatchObject({
      ok: false,
      step: 'write',
      code: 'unsafeClone',
      error: '注册表仓库里的 roles 目录含符号链接或类型不对，已停止发布',
    });
    expect(fake.calls.at(-1)?.args[2]).toBe('checkout');
    expect(existsSync(join(elsewhere, 'skills', 'keep', 'x.md'))).toBe(true);
    expect(await readdir(tmp)).toEqual([]);
    expect(saved()).toBe(0);
  });

  it('isSafeRoleDir：逐级确认 roles、roles/<id>、skills 是目录，role.json 是文件；不存在算安全', async () => {
    const repo = join(root, 'repo');
    await mkdir(repo, { recursive: true });
    expect(await isSafeRoleDir(repo, 'x-000000')).toBe(true);
    // core.symlinks=false 时链接被检出成普通文件：类型不对同样拒绝
    await writeFile(join(repo, 'roles'), 'target');
    expect(await isSafeRoleDir(repo, 'x-000000')).toBe(false);
    await rm(join(repo, 'roles'));
    await mkdir(join(repo, 'roles', 'x-000000'), { recursive: true });
    await symlink(root, join(repo, 'roles', 'x-000000', 'skills'), 'junction');
    expect(await isSafeRoleDir(repo, 'x-000000')).toBe(false);
    await rm(join(repo, 'roles', 'x-000000', 'skills'));
    await mkdir(join(repo, 'roles', 'x-000000', 'role.json'));
    expect(await isSafeRoleDir(repo, 'x-000000')).toBe(false);
    await rm(join(repo, 'roles', 'x-000000', 'role.json'), { recursive: true });
    await writeFile(join(repo, 'roles', 'x-000000', 'role.json'), '{}');
    expect(await isSafeRoleDir(repo, 'x-000000')).toBe(true);
  });

  it('上游已有这个 id 且作者不是当前登录名：停下，提示作为新角色发布', async () => {
    const fake = fakeExec((call) => {
      if (call.args[0] === 'clone') {
        const roleDir = join(call.args.at(-1) ?? '', 'roles', 'my-dev-3f9a1c');
        mkdirSync(roleDir, { recursive: true });
        writeFileSync(join(roleDir, 'role.json'), '{"author":"someone-else"}');
      }
      return undefined;
    });
    const { publisher, saved } = await setup(fake.exec);
    expect(await publisher.publish(input)).toMatchObject({
      ok: false,
      step: 'write',
      code: 'otherAuthor',
      error: '这个市场角色属于其他作者，请选择作为新角色发布',
    });
    expect(fake.calls.some((call) => call.args.includes('push'))).toBe(false);
    expect(saved()).toBe(0);
  });

  it('<login>/<仓库名> 不是上游的 fork：报错，不克隆不推送', async () => {
    for (const stdout of [
      JSON.stringify({ nameWithOwner: 'octocat/roles', parent: null }),
      JSON.stringify({
        nameWithOwner: 'octocat/roles',
        parent: { name: 'roles', owner: { login: 'evil' } },
      }),
      'not json',
    ]) {
      const fake = fakeExec((call) => (call.args[1] === 'view' ? { code: 0, stdout } : undefined));
      const { publisher } = await setup(fake.exec);
      expect(await publisher.publish(input), stdout).toMatchObject({
        ok: false,
        step: 'fork',
        code: 'notFork',
        error: 'octocat/roles 不是注册表仓库的 fork，已停止推送；请改名或删除这个仓库后重试',
      });
      expect(fake.calls.some((call) => call.cmd === 'git')).toBe(false);
    }
  });

  it('同一版本重试：分支名带随机后缀，不 force push；PR 已存在时明确提示', async () => {
    expect(rolePublishBranch('my-dev-3f9a1c', '1.1.0', '0a1b2c')).toBe(
      'role/my-dev-3f9a1c-1.1.0-0a1b2c'
    );
    const hexes = ['111111', '222222'];
    const branches: string[] = [];
    for (const hex of hexes) {
      const fake = fakeExec();
      const { publisher } = await setup(fake.exec, { randomHex: () => hex });
      await publisher.publish(input);
      const push = fake.calls.find((call) => call.args.includes('push'));
      expect(push?.args.some((arg) => arg.startsWith('-f') || arg.includes('force'))).toBe(false);
      branches.push(push?.args.at(-1) ?? '');
    }
    expect(branches).toEqual([
      'HEAD:refs/heads/role/my-dev-3f9a1c-1.1.0-111111',
      'HEAD:refs/heads/role/my-dev-3f9a1c-1.1.0-222222',
    ]);

    const exists = fakeExec((call) =>
      call.args[0] === 'pr'
        ? { code: 1, stderr: 'a pull request for branch "x" into branch "main" already exists' }
        : undefined
    );
    const { publisher, saved } = await setup(exists.exec);
    expect(await publisher.publish(input)).toMatchObject({
      ok: false,
      step: 'pr',
      code: 'prExists',
      error: '这个分支已经有 PR 了，请到 GitHub 上查看',
    });
    expect(saved()).toBe(0);
  });

  it('digest 不一致（检查之后内容变了）：拒绝并提示重新检查，不调用命令', async () => {
    const fake = fakeExec();
    const { publisher } = await setup(fake.exec);
    expect(await publisher.publish({ ...input, digest: 'f'.repeat(64) })).toEqual({
      ok: false,
      step: 'check',
      code: 'contentChanged',
      error: '要发布的内容已变化，请重新检查',
    });
    // 检查之后改了技能文件
    const checked = await publisher.check('my-dev');
    const digest = checked.ok ? (checked.check.digest ?? '') : '';
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    await writeFile(join(root, 'skills', 'pdf', 'SKILL.md'), '# changed');
    expect(await publisher.publish({ ...input, digest })).toMatchObject({ code: 'contentChanged' });
    expect(fake.calls).toEqual([]);
  });

  it('PR 标题和正文也过闸门：更新说明里有已知密钥时拒绝，不调用命令', async () => {
    const fake = fakeExec();
    const secret = 'known-app-secret-value-42';
    const { publisher } = await setup(fake.exec, { knownSecrets: async () => [secret] });
    const result = await publisher.publish({ ...input, changelog: `换了 key ${secret}` });
    expect(result).toMatchObject({
      ok: false,
      step: 'check',
      // 更新说明同时写进 role.json 和 PR 正文，两处都报
      issues: [
        { code: 'secretContent', detail: 'role.json' },
        { code: 'secretContent', detail: 'PR' },
      ],
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(fake.calls).toEqual([]);
  });

  it('write 步骤的可预期失败映射成错误码和文案，不落成未知错误', async () => {
    const tmp = join(root, 'tmp-write');
    await mkdir(tmp, { recursive: true });
    for (const [code, text] of [
      ['manifestInvalid', '写入时 role.json 没有通过角色包规范校验'],
      ['notAFile', '技能文件在检查之后变成了链接或特殊文件，请重新检查'],
    ] as const) {
      const fake = fakeExec();
      const result = await submitRolePullRequest(
        { exec: fake.exec, tmpRoot: tmp, randomHex: () => 'abcdef' },
        {
          repository: 'fynvra/roles',
          marketId: 'my-dev-3f9a1c',
          version: '1.1.0',
          title: 't',
          body: 'b',
          write: async () => {
            throw new RolePublishWriteError(code);
          },
        }
      );
      expect(result).toEqual({ ok: false, step: 'write', code, error: text });
      expect(await readdir(tmp)).toEqual([]);
    }
  });

  it('默认的随机后缀：纯中文名称第一次发布得到 role-<6 位 hex>，并写回本机角色', async () => {
    const fake = fakeExec();
    const { publisher, roles } = await setup(fake.exec, { randomHex: undefined }, baseRole);
    const result = await publisher.publish({ ...input, version: '1.0.0' });
    expect(result).toMatchObject({ ok: true, market: { version: '1.0.0' } });
    const id = result.ok ? result.market.id : '';
    expect(id).toMatch(/^role-[0-9a-f]{6}$/);
    expect(roles.current().market).toEqual({ id, version: '1.0.0' });
    expect(fake.calls.find((call) => call.args[2] === 'add')?.args.at(-1)).toBe(`roles/${id}`);
  });

  it('每条 gh / git 命令执行时 cwd 都是同一个已存在的空目录，与克隆目录互不包含', async () => {
    const seen: Array<{ cwd: string; entries: string[] }> = [];
    const fake = fakeExec((call) => {
      // 目录不存在时 readdirSync 抛错，命令随之失败
      seen.push({ cwd: call.cwd, entries: readdirSync(call.cwd) });
      return undefined;
    });
    const { publisher, tmp } = await setup(fake.exec);
    expect(await publisher.publish(input)).toMatchObject({ ok: true });
    expect(seen).toHaveLength(fake.calls.length);
    expect(new Set(seen.map((item) => item.cwd)).size).toBe(1);
    for (const item of seen) expect(item.entries).toEqual([]);
    const work = seen[0]?.cwd ?? '';
    const repoDir = fake.calls.find((call) => call.args[0] === 'clone')?.args.at(-1) ?? '';
    expect(work).not.toBe(tmp);
    expect(relative(work, repoDir).startsWith('..')).toBe(true);
    expect(relative(repoDir, work).startsWith('..')).toBe(true);
    expect(await readdir(tmp)).toEqual([]);
  });

  it('isSafeRoleDir：roles、roles/<id>、skills、role.json 任一级是链接或被检出成普通文件都拒绝', async () => {
    const outside = join(root, 'outside');
    await mkdir(outside, { recursive: true });
    const id = 'x-000000';
    const roleDir = (repo: string) => join(repo, 'roles', id);
    const cases: Array<[string, (repo: string) => Promise<void>]> = [
      ['roles 是链接', (repo) => symlink(outside, join(repo, 'roles'), 'junction')],
      [
        'roles/<id> 是链接',
        async (repo) => {
          await mkdir(join(repo, 'roles'));
          await symlink(outside, roleDir(repo), 'junction');
        },
      ],
      [
        'skills 是链接',
        async (repo) => {
          await mkdir(roleDir(repo), { recursive: true });
          await symlink(outside, join(roleDir(repo), 'skills'), 'junction');
        },
      ],
      [
        // 开发顺手修的缺陷：skills 不存在时也要检查 role.json
        'skills 不存在、role.json 是链接',
        async (repo) => {
          await mkdir(roleDir(repo), { recursive: true });
          await symlink(outside, join(roleDir(repo), 'role.json'), 'junction');
        },
      ],
      [
        'skills 是目录、role.json 是链接',
        async (repo) => {
          await mkdir(join(roleDir(repo), 'skills'), { recursive: true });
          await symlink(outside, join(roleDir(repo), 'role.json'), 'junction');
        },
      ],
      [
        // core.symlinks=false 时链接被检出成内容为目标路径的普通文件
        'roles/<id> 被检出成普通文件',
        async (repo) => {
          await mkdir(join(repo, 'roles'));
          await writeFile(roleDir(repo), '../../outside');
        },
      ],
      [
        'skills 被检出成普通文件',
        async (repo) => {
          await mkdir(roleDir(repo), { recursive: true });
          await writeFile(join(roleDir(repo), 'skills'), '../../outside');
        },
      ],
    ];
    for (const [name, arrange] of cases) {
      const repo = await mkdtemp(join(root, 'repo-'));
      await arrange(repo);
      expect(await isSafeRoleDir(repo, id), name).toBe(false);
    }
    // 对照：真目录 + 普通文件放行
    const ok = await mkdtemp(join(root, 'repo-'));
    await mkdir(join(roleDir(ok), 'skills'), { recursive: true });
    await writeFile(join(roleDir(ok), 'role.json'), '{}');
    expect(await isSafeRoleDir(ok, id)).toBe(true);
    expect(await readdir(outside)).toEqual([]);
  });

  it('带账号密码的 URL（MCP 参数、MCP 地址、git 插件来源）在检查结果里只有类别和引用名', async () => {
    const fake = fakeExec();
    const { publisher } = await setup(
      fake.exec,
      {
        mcp: {
          list: async () => [
            stdio({ args: ['-y', 'srv', 'postgresql://u:pw-secret-1@h/db'] }),
            {
              id: 'remote',
              name: 'remote',
              transport: 'sse',
              url: 'https://tok-secret-2@mcp.example.com/sse',
              enabled: true,
            },
          ],
        },
        plugins: {
          list: async () => [plugin('git', 'https://u:tok-secret-3@github.com/a/b@v1')],
        },
      },
      { ...published, mcpServerIds: ['fs', 'remote'], pluginIds: ['p-git'] }
    );
    const checked = await publisher.check('my-dev');
    expect(checked.ok ? checked.check.issues : checked).toEqual([
      { code: 'urlCredentials', ref: 'filesystem' },
      { code: 'urlCredentials', ref: 'remote' },
      { code: 'urlCredentials', ref: '插件 git' },
    ]);
    expect(checked.ok ? checked.check.preview : 'error').toBeUndefined();
    const text = JSON.stringify(checked);
    for (const leaked of ['pw-secret-1', 'tok-secret-2', 'tok-secret-3', 'postgresql:']) {
      expect(text, leaked).not.toContain(leaked);
    }
    expect(fake.calls).toEqual([]);
  });

  it('上游已有的 role.json 读不懂或没有字符串 author 时按别人的角色处理，停下不推送', async () => {
    for (const content of ['not json', '{"version":"1.0.0"}', '{"author":42}']) {
      const fake = fakeExec((call) => {
        if (call.args[0] === 'clone') {
          const dir = join(call.args.at(-1) ?? '', 'roles', 'my-dev-3f9a1c');
          mkdirSync(dir, { recursive: true });
          writeFileSync(join(dir, 'role.json'), content);
        }
        return undefined;
      });
      const { publisher, saved } = await setup(fake.exec);
      expect(await publisher.publish(input), content).toMatchObject({
        ok: false,
        step: 'write',
        code: 'otherAuthor',
      });
      expect(fake.calls.some((call) => call.args.includes('push'))).toBe(false);
      expect(saved()).toBe(0);
    }
  });

  it('viewerPermission 为 ADMIN 等写权限时跳过 fork，直推上游且 PR head 不带 owner 前缀', async () => {
    for (const permission of ['ADMIN', 'MAINTAIN', 'WRITE']) {
      const fake = fakeExec((call) =>
        call.args[1] === 'view' && call.args.includes('viewerPermission')
          ? { code: 0, stdout: `${permission}\n` }
          : undefined
      );
      const { publisher, roles, saved } = await setup(fake.exec);
      const result = await publisher.publish(input);
      expect(result, permission).toEqual({
        ok: true,
        url: 'https://github.com/fynvra/roles/pull/7',
        market: { id: 'my-dev-3f9a1c', version: '1.1.0' },
      });
      expect(
        fake.calls.some((call) => call.args[1] === 'fork'),
        permission
      ).toBe(false);
      expect(
        fake.calls.some((call) => call.args[1] === 'view' && call.args[2] === 'octocat/roles'),
        permission
      ).toBe(false);
      const push = fake.calls.find((call) => call.args.includes('push'));
      expect(push?.args.slice(-2), permission).toEqual([
        'https://github.com/fynvra/roles.git',
        `HEAD:refs/heads/${branch}`,
      ]);
      const pr = fake.calls.find((call) => call.args[0] === 'pr');
      expect(pr?.args[(pr?.args.indexOf('--head') ?? -2) + 1], permission).toBe(branch);
      expect(roles.current().market).toEqual({ id: 'my-dev-3f9a1c', version: '1.1.0' });
      expect(saved()).toBe(1);
    }
  });

  it('viewerPermission 为 READ（或 TRIAGE / 空 / 查询失败）时照旧走 fork 流程', async () => {
    for (const reply of [
      { code: 0, stdout: 'READ\n' },
      { code: 0, stdout: 'TRIAGE\n' },
      { code: 0, stdout: '' },
      { code: 1, stderr: 'HTTP 403' },
    ]) {
      const fake = fakeExec((call) =>
        call.args[1] === 'view' && call.args.includes('viewerPermission') ? reply : undefined
      );
      const { publisher } = await setup(fake.exec);
      expect(await publisher.publish(input)).toMatchObject({ ok: true });
      expect(fake.calls.some((call) => call.args[1] === 'fork')).toBe(true);
      const push = fake.calls.find((call) => call.args.includes('push'));
      expect(push?.args.slice(-2)).toEqual([
        'https://github.com/octocat/roles.git',
        `HEAD:refs/heads/${branch}`,
      ]);
      const pr = fake.calls.find((call) => call.args[0] === 'pr');
      expect(pr?.args[(pr?.args.indexOf('--head') ?? -2) + 1]).toBe(`octocat:${branch}`);
    }
  });

  it('check：未关联 market 时返回去首尾空白、不分大小写同名的市场条目；已有 market 时不返回', async () => {
    const fake = fakeExec();
    const index = [
      {
        id: 'feishu-assistant-823646',
        name: 'feishu assistant',
        version: '1.0.0',
        author: 'LAIJiangFeng',
      },
      { id: 'other-123456', name: 'Other Role', version: '2.0.0', author: 'someone' },
    ];
    const unlinked = await setup(
      fake.exec,
      { marketRoles: async () => index },
      { ...baseRole, name: '  Feishu Assistant ' }
    );
    const checked = await unlinked.publisher.check('my-dev');
    expect(checked).toMatchObject({
      ok: true,
      check: {
        sameNameMarket: [index[0]],
      },
    });
    expect(checked.ok ? checked.check.market : undefined).toBeUndefined();

    // 读索引失败时降级为空数组，不影响检查
    const failed = await setup(
      fake.exec,
      {
        marketRoles: async () => {
          throw new Error('offline');
        },
      },
      baseRole
    );
    expect(await failed.publisher.check('my-dev')).toMatchObject({
      ok: true,
      check: { sameNameMarket: [] },
    });

    // 已有 market 时不附带 sameNameMarket
    const linked = await setup(fake.exec, { marketRoles: async () => index }, published);
    const linkedCheck = await linked.publisher.check('my-dev');
    expect(linkedCheck.ok && linkedCheck.check.sameNameMarket).toBeUndefined();
  });

  it('linkMarketId：在索引里时使用它的 id 并要求版本更大；不在索引里时拒绝', async () => {
    const index = [
      {
        id: 'feishu-assistant-823646',
        name: '飞书助手',
        version: '1.0.0',
        author: 'octocat',
      },
    ];
    const notNewer = fakeExec();
    const a = await setup(notNewer.exec, { marketRoles: async () => index }, baseRole);
    expect(
      await a.publisher.publish({
        ...input,
        version: '1.0.0',
        linkMarketId: 'feishu-assistant-823646',
      })
    ).toMatchObject({
      ok: false,
      step: 'check',
      error: '版本号必须比上次发布的 1.0.0 新',
    });
    expect(notNewer.calls).toEqual([]);

    const missing = fakeExec();
    const b = await setup(missing.exec, { marketRoles: async () => index }, baseRole);
    expect(
      await b.publisher.publish({
        ...input,
        version: '1.1.0',
        linkMarketId: 'missing-123456',
      })
    ).toMatchObject({
      ok: false,
      step: 'check',
      code: 'linkNotFound',
      error: expect.stringContaining('missing-123456'),
    });
    expect(missing.calls).toEqual([]);

    const okExec = fakeExec();
    const c = await setup(okExec.exec, { marketRoles: async () => index }, baseRole);
    const result = await c.publisher.publish({
      ...input,
      version: '1.1.0',
      linkMarketId: 'feishu-assistant-823646',
    });
    expect(result).toEqual({
      ok: true,
      url: 'https://github.com/fynvra/roles/pull/7',
      market: { id: 'feishu-assistant-823646', version: '1.1.0' },
    });
    expect(okExec.calls.find((call) => call.args[2] === 'add')?.args.at(-1)).toBe(
      'roles/feishu-assistant-823646'
    );
    expect(c.roles.current().market).toEqual({
      id: 'feishu-assistant-823646',
      version: '1.1.0',
    });

    // asNew 为 true 时忽略 linkMarketId，照旧生成新 id
    const asNewExec = fakeExec();
    const d = await setup(asNewExec.exec, { marketRoles: async () => index }, baseRole);
    const asNewResult = await d.publisher.publish({
      ...input,
      version: '1.0.0',
      asNew: true,
      linkMarketId: 'missing-123456',
    });
    expect(asNewResult).toMatchObject({
      ok: true,
      market: { id: 'role-abcdef', version: '1.0.0' },
    });
  });

  it('角色已有 market 时忽略 linkMarketId', async () => {
    const fake = fakeExec();
    const { publisher, roles } = await setup(fake.exec, { marketRoles: async () => [] }, published);
    const result = await publisher.publish({
      ...input,
      version: '1.1.0',
      linkMarketId: 'nonexistent-999999',
    });
    expect(result).toEqual({
      ok: true,
      url: 'https://github.com/fynvra/roles/pull/7',
      market: { id: 'my-dev-3f9a1c', version: '1.1.0' },
    });
    expect(roles.current().market).toEqual({ id: 'my-dev-3f9a1c', version: '1.1.0' });
  });
});

describe('rolePublishExec（生产执行器，真实子进程）', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('参数数组原样传给子进程；追加的提交身份覆盖用户自己的 GIT_* 变量；关掉 git / gh 的交互提示', async () => {
    // 用户环境里有真实邮箱和交互提示：都要被覆盖
    vi.stubEnv('GIT_AUTHOR_EMAIL', 'real-user@example.com');
    vi.stubEnv('GIT_COMMITTER_EMAIL', 'real-user@example.com');
    vi.stubEnv('GIT_TERMINAL_PROMPT', '1');
    const keys = [
      'GIT_AUTHOR_NAME',
      'GIT_AUTHOR_EMAIL',
      'GIT_COMMITTER_NAME',
      'GIT_COMMITTER_EMAIL',
      'GIT_TERMINAL_PROMPT',
      'GH_PROMPT_DISABLED',
    ];
    const script = `process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), env: ${JSON.stringify(keys)}.map((key) => process.env[key] ?? null) }))`;
    const args = ['$(whoami)', 'a & echo injected', '`id`; ls | cat', '"q" %PATH%'];
    const email = 'octocat@users.noreply.github.com';
    const result = await rolePublishExec(process.execPath, ['-e', script, ...args], root, {
      GIT_AUTHOR_NAME: 'octocat',
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: 'octocat',
      GIT_COMMITTER_EMAIL: email,
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      argv: args,
      env: ['octocat', email, 'octocat', email, '0', '1'],
    });
  });

  it('非零退出码照常返回；命令起不来时 reject（发布流程据此判定未安装 gh）', async () => {
    expect(await rolePublishExec(process.execPath, ['-e', 'process.exit(3)'], root)).toMatchObject({
      code: 3,
    });
    await expect(rolePublishExec('fynvra-no-such-command-xyz', [], root)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
