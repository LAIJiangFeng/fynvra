import { describe, expect, it } from 'vitest';
import {
  isLocalPathArg,
  isPortableFileName,
  isRolePluginSource,
  nextRoleVersion,
  parseRoleIndex,
  parseRoleMarketInstallInput,
  parseRoleMarketRefreshInput,
  parseRoleMarketVersionInput,
  parseRolePublishCheckInput,
  parseRolePublishInput,
  type RoleManifestIssue,
  rolePublishVersionError,
  roleSkillDirName,
  roleSkillDirNames,
  validateRoleManifest,
  validateRolePackage,
} from './roleMarket';

const SHA = 'a'.repeat(64);

function version(v: string, extra: Record<string, unknown> = {}) {
  return {
    version: v,
    commit: 'c'.repeat(40),
    changelog: 'notes',
    publishedAt: '2026-12-20T03:10:00.000Z',
    package: { path: `packages/dev-3f9a1c/${v}.zip`, sha256: SHA, size: 100 },
    ...extra,
  };
}

function indexRole(extra: Record<string, unknown> = {}) {
  return {
    id: 'dev-3f9a1c',
    name: '开发',
    description: 'd',
    author: 'someone',
    versions: [version('1.0.0')],
    ...extra,
  };
}

describe('parseRoleIndex', () => {
  const top = { schemaVersion: 1, sequence: 3, generatedAt: '2026-12-20', revoked: [] };

  it('顶层不合法返回 null', () => {
    expect(parseRoleIndex(null)).toBeNull();
    expect(parseRoleIndex({ ...top, schemaVersion: 2, roles: [] })).toBeNull();
    expect(parseRoleIndex({ ...top, sequence: 0, roles: [] })).toBeNull();
    expect(parseRoleIndex({ ...top, sequence: 1.5, roles: [] })).toBeNull();
    expect(parseRoleIndex({ ...top, roles: {} })).toBeNull();
  });

  it('丢弃非法的角色、版本与撤回项，版本按新到旧排序，重复保留第一个', () => {
    const index = parseRoleIndex({
      ...top,
      roles: [
        indexRole({
          versions: [
            version('1.0.0'),
            version('2.0.0', { readme: { path: 'readme/x/2.0.0.md', sha256: SHA, size: 5 } }),
            version('1.5.0', { commit: 'zz' }),
            version('1.6.0', { package: { path: '../x.zip', sha256: SHA, size: 1 } }),
            version('1.7.0', { readme: { path: 'r.md', sha256: SHA, size: 300 * 1024 } }),
            version('1.0.0', { changelog: 'dup' }),
          ],
        }),
        indexRole({ name: '重复 id' }),
        indexRole({ id: 'fullstack-dev' }),
        indexRole({ id: 'other-abcdef', versions: [version('bad')] }),
        indexRole({ id: 'long-abcdef', name: 'x'.repeat(61) }),
        'junk',
      ],
      revoked: [
        { id: 'dev-3f9a1c', versions: ['1.0.0'], reason: 'r' },
        { id: 'dev-3f9a1c', versions: 'all', reason: 'x'.repeat(201) },
        { id: 'dev-3f9a1c', versions: ['nope'], reason: 'r' },
      ],
    });
    expect(index?.roles.map((role) => role.id)).toEqual(['dev-3f9a1c']);
    expect(index?.roles[0]?.name).toBe('开发');
    expect(index?.roles[0]?.versions.map((v) => v.version)).toEqual(['2.0.0', '1.0.0']);
    expect(index?.roles[0]?.versions[1]?.changelog).toBe('notes');
    expect(index?.revoked).toEqual([{ id: 'dev-3f9a1c', versions: ['1.0.0'], reason: 'r' }]);
  });
});

const validManifest = () => ({
  schemaVersion: 1,
  id: 'fullstack-dev-3f9a1c',
  version: '1.0.0',
  name: '全栈开发工程师',
  description: '一句话用途',
  author: 'someone',
  changelog: '首个版本',
  role: {
    systemPrompt: '你是全栈工程师',
    tools: 'all',
    approvalMode: 'auto-edits',
    model: { modelId: 'claude-opus-5-5', thinking: 'high' },
    skills: ['frontend-review'],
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
        headerKeys: ['CONTEXT7_API_KEY'],
      },
    ],
    plugins: [
      { source: 'market:com.example.foo' },
      { source: 'npm:pi-foo@1.2.3' },
      { source: 'git:https://github.com/example/pi-bar.git' },
    ],
  },
});

type Mutate = (m: ReturnType<typeof validManifest>) => void;
const server = (m: ReturnType<typeof validManifest>, i: number) =>
  m.role.mcpServers[i] as Record<string, unknown>;

function issuesOf(mutate: Mutate): RoleManifestIssue[] {
  const manifest = validManifest();
  mutate(manifest);
  const result = validateRoleManifest(manifest);
  return result.ok ? [] : result.issues;
}

describe('validateRoleManifest', () => {
  it('接受契约示例，未知字段忽略', () => {
    const manifest = { ...validManifest(), extra: 1 };
    const result = validateRoleManifest(manifest);
    expect(result.ok).toBe(true);
    expect(result.ok && result.manifest.role.mcpServers).toHaveLength(2);
    expect(result.ok && result.manifest).not.toHaveProperty('extra');
  });

  it('可选字段缺省当空值，不拒绝', () => {
    const result = validateRoleManifest({
      schemaVersion: 1,
      id: 'fullstack-dev-3f9a1c',
      version: '1.0.0',
      name: '最小角色',
      author: 'someone',
      role: {
        tools: 'readonly',
        approvalMode: 'supervised',
        mcpServers: [
          { name: 'a', transport: 'stdio', command: 'uvx' },
          { name: 'b', transport: 'sse', url: 'https://x.test/sse' },
        ],
      },
    });
    expect(result).toEqual({
      ok: true,
      manifest: {
        schemaVersion: 1,
        id: 'fullstack-dev-3f9a1c',
        version: '1.0.0',
        name: '最小角色',
        description: '',
        author: 'someone',
        changelog: '',
        role: {
          tools: 'readonly',
          approvalMode: 'supervised',
          skills: [],
          mcpServers: [
            { name: 'a', transport: 'stdio', command: 'uvx', args: [], envKeys: [] },
            { name: 'b', transport: 'sse', url: 'https://x.test/sse', headerKeys: [] },
          ],
          plugins: [],
        },
      },
    });
  });

  it('mcpServers、plugins、skills 都缺省时通过，按空数组处理', () => {
    const result = validateRoleManifest({
      ...validManifest(),
      role: { tools: 'orchestrator', approvalMode: 'full' },
    });
    expect(result).toMatchObject({
      ok: true,
      manifest: {
        role: {
          tools: 'orchestrator',
          approvalMode: 'full',
          skills: [],
          mcpServers: [],
          plugins: [],
        },
      },
    });
  });

  it('model 只写 modelId 时通过，不带 thinking', () => {
    const result = validateRoleManifest({
      ...validManifest(),
      role: { ...validManifest().role, model: { modelId: 'claude-opus-5-5' } },
    });
    expect(result.ok && result.manifest.role.model).toEqual({ modelId: 'claude-opus-5-5' });
  });

  it('MCP 的 args 允许重复', () => {
    const issues = issuesOf((m) => (server(m, 0).args = ['-y', '-p', 'a', '-p', 'b', 'cmd']));
    expect(issues).toEqual([]);
  });

  it('插件来源重复时报错', () => {
    const issues = issuesOf((m) => (m.role.plugins = [{ source: 'npm:a' }, { source: 'npm:a' }]));
    expect(issues.map((issue) => issue.field)).toEqual(['role.plugins[1].source']);
  });

  it('非对象直接失败', () => {
    expect(validateRoleManifest('x')).toEqual({
      ok: false,
      issues: [{ field: '', reason: 'must be an object' }],
    });
  });

  it.each<[string, Mutate, string]>([
    ['schemaVersion', (m) => (m.schemaVersion = 2), 'schemaVersion'],
    ['id 不是市场 id', (m) => (m.id = 'fullstack-dev'), 'id'],
    ['version 非法', (m) => (m.version = '1.0'), 'version'],
    ['name 为空', (m) => (m.name = ''), 'name'],
    ['name 全是空白', (m) => (m.name = ' \t '), 'name'],
    ['author 全是空白', (m) => (m.author = '   '), 'author'],
    ['name 超过 60', (m) => (m.name = 'x'.repeat(61)), 'name'],
    ['description 超过 1000', (m) => (m.description = 'x'.repeat(1001)), 'description'],
    ['author 为空', (m) => (m.author = ''), 'author'],
    ['author 超过 100', (m) => (m.author = 'x'.repeat(101)), 'author'],
    ['changelog 超过 2000', (m) => (m.changelog = 'x'.repeat(2001)), 'changelog'],
    ['role 非对象', (m) => ((m as Record<string, unknown>).role = []), 'role'],
    ['role.id 不允许', (m) => ((m.role as Record<string, unknown>).id = 'dev'), 'role.id'],
    [
      'role.instructionFileId 不允许',
      (m) => ((m.role as Record<string, unknown>).instructionFileId = 'x'),
      'role.instructionFileId',
    ],
    [
      'role.providerId 不允许',
      (m) => ((m.role as Record<string, unknown>).providerId = 'anthropic'),
      'role.providerId',
    ],
    [
      'systemPrompt 超过 64 KB（按 UTF-8）',
      (m) => (m.role.systemPrompt = '中'.repeat(22 * 1024)),
      'role.systemPrompt',
    ],
    [
      'systemPrompt 非字符串',
      (m) => ((m.role as Record<string, unknown>).systemPrompt = 1),
      'role.systemPrompt',
    ],
    ['tools 非法', (m) => (m.role.tools = 'root'), 'role.tools'],
    ['approvalMode 非法', (m) => (m.role.approvalMode = 'yolo'), 'role.approvalMode'],
    ['model 非对象', (m) => ((m.role as Record<string, unknown>).model = 'x'), 'role.model'],
    [
      'model.providerId 不允许',
      (m) => ((m.role.model as Record<string, unknown>).providerId = 'anthropic'),
      'role.model.providerId',
    ],
    ['model.modelId 为空', (m) => (m.role.model.modelId = ''), 'role.model.modelId'],
    [
      'model.modelId 超过 200',
      (m) => (m.role.model.modelId = 'x'.repeat(201)),
      'role.model.modelId',
    ],
    ['model.thinking 非法', (m) => (m.role.model.thinking = 'ultra'), 'role.model.thinking'],
    [
      'model.thinking effort 非法',
      (m) => (m.role.model.thinking = 'effort:Max'),
      'role.model.thinking',
    ],
    ['skills 非数组', (m) => ((m.role as Record<string, unknown>).skills = 'x'), 'role.skills'],
    ['skills 目录名非法', (m) => (m.role.skills = ['a/b']), 'role.skills[0]'],
    ['skills 目录名为 ..', (m) => (m.role.skills = ['..']), 'role.skills[0]'],
    ['skills 目录名为 .', (m) => (m.role.skills = ['.']), 'role.skills[0]'],
    ['skills 目录名超过 64', (m) => (m.role.skills = ['x'.repeat(65)]), 'role.skills[0]'],
    ['skills 重复', (m) => (m.role.skills = ['a', 'a']), 'role.skills[1]'],
    [
      'skills 超过 50 个',
      (m) => (m.role.skills = Array.from({ length: 51 }, (_, i) => `s${i}`)),
      'role.skills',
    ],
    [
      'mcpServers 超过 50 个',
      (m) =>
        (m.role.mcpServers = Array.from({ length: 51 }, (_, i) => ({
          name: `s${i}`,
          transport: 'stdio',
          command: 'npx',
          args: [`pkg-${i}`],
          envKeys: [],
        }))),
      'role.mcpServers',
    ],
    [
      'mcpServers 非数组',
      (m) => ((m.role as Record<string, unknown>).mcpServers = {}),
      'role.mcpServers',
    ],
    ['mcp 项不是对象', (m) => ((m.role.mcpServers as unknown[])[0] = 'x'), 'role.mcpServers[0]'],
    ['mcp name 为空', (m) => (server(m, 0).name = ''), 'role.mcpServers[0].name'],
    ['mcp name 超过 64', (m) => (server(m, 0).name = 'x'.repeat(65)), 'role.mcpServers[0].name'],
    ['mcp name 含控制字符', (m) => (server(m, 0).name = 'a\nb'), 'role.mcpServers[0].name'],
    ['mcp name 重复', (m) => (server(m, 1).name = 'playwright'), 'role.mcpServers[1].name'],
    ['mcp transport 非法', (m) => (server(m, 0).transport = 'ws'), 'role.mcpServers[0].transport'],
    [
      'stdio command 不是 npx / uvx',
      (m) => (server(m, 0).command = 'node'),
      'role.mcpServers[0].command',
    ],
    ['stdio args 非数组', (m) => (server(m, 0).args = '-y'), 'role.mcpServers[0].args'],
    [
      'stdio args 超过 50 个',
      (m) => (server(m, 0).args = Array.from({ length: 51 }, () => 'a')),
      'role.mcpServers[0].args',
    ],
    [
      'stdio arg 超过 500',
      (m) => (server(m, 0).args = ['x'.repeat(501)]),
      'role.mcpServers[0].args[0]',
    ],
    ['stdio arg 以 . 开头', (m) => (server(m, 0).args = ['./a']), 'role.mcpServers[0].args[0]'],
    ['stdio arg 以 / 开头', (m) => (server(m, 0).args = ['/a']), 'role.mcpServers[0].args[0]'],
    ['stdio arg 以 \\ 开头', (m) => (server(m, 0).args = ['\\a']), 'role.mcpServers[0].args[0]'],
    ['stdio arg 以 ~ 开头', (m) => (server(m, 0).args = ['~/a']), 'role.mcpServers[0].args[0]'],
    [
      'stdio arg 含盘符',
      (m) => (server(m, 0).args = ['--dir=C:\\a']),
      'role.mcpServers[0].args[0]',
    ],
    [
      'stdio arg 以 file: 开头',
      (m) => (server(m, 0).args = ['FILE:x']),
      'role.mcpServers[0].args[0]',
    ],
    ['stdio 不能有 url', (m) => (server(m, 0).url = 'https://x.test'), 'role.mcpServers[0].url'],
    [
      'stdio 不能有 headerKeys',
      (m) => (server(m, 0).headerKeys = []),
      'role.mcpServers[0].headerKeys',
    ],
    [
      'stdio envKeys 键名非法',
      (m) => (server(m, 0).envKeys = ['1KEY']),
      'role.mcpServers[0].envKeys[0]',
    ],
    ['stdio envKeys 非数组', (m) => (server(m, 0).envKeys = 'K'), 'role.mcpServers[0].envKeys'],
    [
      'stdio envKeys 重复',
      (m) => (server(m, 0).envKeys = ['K', 'K']),
      'role.mcpServers[0].envKeys[1]',
    ],
    ['不能写 env 值', (m) => (server(m, 0).env = { K: 'v' }), 'role.mcpServers[0].env'],
    ['不能写 header 值', (m) => (server(m, 1).headers = { K: 'v' }), 'role.mcpServers[1].headers'],
    ['http url 不是 https', (m) => (server(m, 1).url = 'http://x.test'), 'role.mcpServers[1].url'],
    [
      'http url 不是合法 URL',
      (m) => (server(m, 1).url = 'https://exa mple'),
      'role.mcpServers[1].url',
    ],
    [
      'http url 超过 500',
      (m) => (server(m, 1).url = `https://x.test/${'a'.repeat(500)}`),
      'role.mcpServers[1].url',
    ],
    ['http 不能有 command', (m) => (server(m, 1).command = 'npx'), 'role.mcpServers[1].command'],
    ['http 不能有 args', (m) => (server(m, 1).args = []), 'role.mcpServers[1].args'],
    ['http 不能有 envKeys', (m) => (server(m, 1).envKeys = []), 'role.mcpServers[1].envKeys'],
    [
      'headerKeys 超过 128 字符',
      (m) => (server(m, 1).headerKeys = [`K${'a'.repeat(128)}`]),
      'role.mcpServers[1].headerKeys[0]',
    ],
    [
      'headerKeys 重复',
      (m) => (server(m, 1).headerKeys = ['K', 'K']),
      'role.mcpServers[1].headerKeys[1]',
    ],
    [
      'plugins 非数组',
      (m) => ((m.role as Record<string, unknown>).plugins = 'npm:a'),
      'role.plugins',
    ],
    [
      'plugins 超过 50 个',
      (m) => (m.role.plugins = Array.from({ length: 51 }, (_, i) => ({ source: `npm:p${i}` }))),
      'role.plugins',
    ],
    [
      'plugin 来源未知',
      (m) => (m.role.plugins = [{ source: 'file:/x' }]),
      'role.plugins[0].source',
    ],
    [
      'plugin market id 非法',
      (m) => (m.role.plugins = [{ source: 'market:Foo' }]),
      'role.plugins[0].source',
    ],
    [
      'plugin npm 包名非法',
      (m) => (m.role.plugins = [{ source: 'npm:-x' }]),
      'role.plugins[0].source',
    ],
    [
      'plugin npm 包名超过 214',
      (m) => (m.role.plugins = [{ source: `npm:${'a'.repeat(215)}` }]),
      'role.plugins[0].source',
    ],
    [
      'plugin npm 版本非法',
      (m) => (m.role.plugins = [{ source: 'npm:x@a b' }]),
      'role.plugins[0].source',
    ],
    [
      'plugin git 不是 https',
      (m) => (m.role.plugins = [{ source: 'git:http://x.test/a' }]),
      'role.plugins[0].source',
    ],
    [
      'plugin git 地址超过 500',
      (m) => (m.role.plugins = [{ source: `git:https://x.test/${'a'.repeat(490)}` }]),
      'role.plugins[0].source',
    ],
  ])('拒绝：%s', (_label, mutate, field) => {
    const issues = issuesOf(mutate);
    expect(issues.map((issue) => issue.field)).toContain(field);
    expect(issues.every((issue) => issue.reason.length > 0)).toBe(true);
  });

  it('一次报出所有问题', () => {
    const issues = issuesOf((m) => {
      m.name = '';
      m.role.tools = 'root';
      server(m, 0).command = 'node';
    });
    expect(issues.map((issue) => issue.field)).toEqual([
      'name',
      'role.tools',
      'role.mcpServers[0].command',
    ]);
  });

  it.each([
    'npm:@scope/pkg',
    'npm:pkg@^1.2.0',
    'npm:pkg@latest',
    'git:https://github.com/x/y.git#v1',
    'market:com.example.foo',
  ])('合法的插件来源 %s', (source) => {
    expect(isRolePluginSource(source)).toBe(true);
  });

  it('本机路径判定与注册表一致：URL 与 host:port 不算', () => {
    for (const arg of ['https://x', '--host=a:1', '-y', '@playwright/mcp@latest']) {
      expect(isLocalPathArg(arg)).toBe(false);
    }
    for (const arg of ['C:', 'c:\\a', '--x=C:\\a', './a', 'file:x', 'File:x']) {
      expect(isLocalPathArg(arg)).toBe(true);
    }
  });

  it('thinking 接受标准档位与 effort 写法', () => {
    for (const thinking of ['off', 'max', 'effort:ultra-2']) {
      expect(issuesOf((m) => (m.role.model.thinking = thinking))).toEqual([]);
    }
  });
});

describe('validateRolePackage', () => {
  const file = (path: string, size = 10) => ({ segments: path.split('/'), size });
  const dir = (path: string) => ({ segments: path.split('/'), size: null });

  it('接受 role.json + skills/<目录>/…', () => {
    expect(
      validateRolePackage(
        ['a'],
        [
          file('role.json'),
          dir('skills'),
          dir('skills/a'),
          file('skills/a/SKILL.md'),
          file('skills/a/x/y.txt'),
        ]
      )
    ).toEqual([]);
  });

  it('拒绝根目录多余文件、未列出的技能、缺 SKILL.md、超过 5 MB、缺 role.json', () => {
    const fields = (issues: RoleManifestIssue[]) => issues.map((issue) => issue.field);
    expect(fields(validateRolePackage([], [file('role.json'), file('README.md')]))).toEqual([
      'README.md',
    ]);
    expect(fields(validateRolePackage([], [file('role.json'), file('skills/b/SKILL.md')]))).toEqual(
      ['skills/b/SKILL.md']
    );
    expect(fields(validateRolePackage(['a'], [file('role.json'), file('skills/a/x.md')]))).toEqual([
      'skills/a/SKILL.md',
    ]);
    expect(
      fields(
        validateRolePackage(
          ['a'],
          [file('role.json'), file('skills/a/SKILL.md', 5 * 1024 * 1024 + 1)]
        )
      )
    ).toEqual(['skills/a']);
    expect(fields(validateRolePackage([], []))).toEqual(['role.json']);
    expect(fields(validateRolePackage([], [file('role.json'), file('skills')]))).toEqual([
      'skills',
    ]);
  });
});

describe('IPC 入参', () => {
  it('refresh：undefined / {} / { force }', () => {
    expect(parseRoleMarketRefreshInput(undefined)).toEqual({ force: false });
    expect(parseRoleMarketRefreshInput({ force: true })).toEqual({ force: true });
    expect(parseRoleMarketRefreshInput({ force: 1 })).toBeNull();
    expect(parseRoleMarketRefreshInput({ x: 1 })).toBeNull();
  });

  it('version：拒绝多余键与非法值', () => {
    const ok = { marketId: 'dev-3f9a1c', version: '1.0.0' };
    expect(parseRoleMarketVersionInput(ok)).toEqual(ok);
    expect(parseRoleMarketVersionInput({ ...ok, path: 'x' })).toBeNull();
    expect(parseRoleMarketVersionInput({ ...ok, marketId: 'dev' })).toBeNull();
  });

  it('install：secrets 收窄键名并限制长度，__proto__ 只是普通键', () => {
    const base = { marketId: 'dev-3f9a1c', version: '1.0.0', roleId: 'dev' };
    expect(parseRoleMarketInstallInput({ ...base, secrets: { s: { KEY: 'v' } } })).toEqual({
      ...base,
      secrets: { s: { KEY: 'v' } },
    });
    expect(parseRoleMarketInstallInput(base)).toBeNull();
    expect(parseRoleMarketInstallInput({ ...base, secrets: {}, url: 'https://x' })).toBeNull();
    expect(parseRoleMarketInstallInput({ ...base, secrets: { s: { 'bad key': 'v' } } })).toBeNull();
    expect(
      parseRoleMarketInstallInput({ ...base, secrets: { s: { K: 'x'.repeat(8193) } } })
    ).toBeNull();
    const many = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`s${i}`, { K: 'x'.repeat(8000) }])
    );
    expect(parseRoleMarketInstallInput({ ...base, secrets: many })).toBeNull();
    const parsed = parseRoleMarketInstallInput({
      ...base,
      secrets: JSON.parse('{"__proto__":{"K":"v"}}'),
    });
    expect(parsed && Object.getPrototypeOf(parsed.secrets)).toBe(Object.prototype);
    expect(parsed && Object.hasOwn(parsed.secrets, '__proto__')).toBe(true);
  });
});

describe('validateRolePackage：文件名规则', () => {
  const file = (path: string) => ({ segments: path.split('/'), size: 10 });
  const base = [file('role.json'), file('skills/a/SKILL.md')];
  const fieldsOf = (extra: string[]) =>
    validateRolePackage(['a'], [...base, ...extra.map(file)]).map((issue) => issue.field);

  it('拒绝非法字符、控制字符、Windows 保留名、以点或空格结尾的名字', () => {
    for (const name of ['a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\\b', 'a\u0001b']) {
      expect(fieldsOf([`skills/a/${name}`])).toEqual([`skills/a/${name}`]);
    }
    for (const name of ['CON', 'nul.txt', 'com1', 'Lpt9.md', 'x.', 'x ']) {
      expect(fieldsOf([`skills/a/${name}`])).toEqual([`skills/a/${name}`]);
    }
    expect(fieldsOf(['skills/a/console.md', 'skills/a/.hidden', 'skills/a/com10'])).toEqual([]);
  });

  it('注册表最终版保留名：上标数字、CONIN$ / CONOUT$、点前带空格', () => {
    for (const name of ['COM¹', 'lpt³.txt', 'CONIN$', 'conout$.md', 'con .md', 'nul  ']) {
      expect(fieldsOf([`skills/a/${name}`])).toEqual([`skills/a/${name}`]);
    }
    expect(fieldsOf(['skills/a/conin.md', 'skills/a/com0'])).toEqual([]);
  });

  it('重名按 NFC 规整后转大写比较：σ / ς、NFC / NFD 也算重名', () => {
    expect(fieldsOf(['skills/a/σ.md', 'skills/a/ς.md'])).toEqual(['skills/a/ς.md']);
    const nfd = 'skills/a/e\u0301.md';
    expect(fieldsOf(['skills/a/\u00e9.md', nfd])).toEqual([nfd]);
  });
  it('整个包里路径不分大小写重名也拒绝', () => {
    expect(fieldsOf(['skills/a/Notes.md', 'skills/a/notes.md'])).toEqual(['skills/a/notes.md']);
    expect(fieldsOf(['skills/a/x/y.md', 'skills/a/X/y.md'])).toEqual(['skills/a/X/y.md']);
  });

  it('isPortableFileName', () => {
    expect(isPortableFileName('SKILL.md')).toBe(true);
    expect(isPortableFileName('')).toBe(false);
    expect(isPortableFileName('..')).toBe(false);
    expect(isPortableFileName('aux')).toBe(false);
  });

  it('保留名带扩展名、点前带空格、出现在目录段，以及 DEL / Tab 等控制字符都拒绝', () => {
    for (const path of [
      'skills/a/con.md',
      'skills/a/COM¹.md',
      'skills/a/aux/x.md',
      'skills/a/dir./x.md',
      'skills/a/dir /x.md',
      'skills/a/a\u007fb',
      'skills/a/a\u001fb',
      'skills/a/a\tb',
    ]) {
      expect(fieldsOf([path]), JSON.stringify(path)).toEqual([path]);
    }
  });

  it('不误伤：console.md、com10.md、中文名、带空格的名字、以保留名开头的普通名字', () => {
    expect(
      fieldsOf([
        'skills/a/console.md',
        'skills/a/com10.md',
        'skills/a/lpt10.txt',
        'skills/a/nullable.md',
        'skills/a/auxiliary',
        'skills/a/CONIN.md',
        'skills/a/参考资料.md',
        'skills/a/my notes.md',
        'skills/a/带 空格 目录/说明 文件.md',
      ])
    ).toEqual([]);
  });

  it('NFC / NFD 写法的同名目录也算重名', () => {
    expect(fieldsOf(['skills/a/caf\u00e9/x.md', 'skills/a/cafe\u0301/x.md'])).toEqual([
      'skills/a/cafe\u0301/x.md',
    ]);
  });
});

describe('发布：版本号与技能目录名', () => {
  it('nextRoleVersion：第一次 1.0.0，之后补丁号加 1', () => {
    expect(nextRoleVersion()).toBe('1.0.0');
    expect(nextRoleVersion('1.2.3')).toBe('1.2.4');
    expect(nextRoleVersion('2.0.9-beta.1')).toBe('2.0.10');
    // 按数值加 1，不按字符串
    expect(nextRoleVersion('1.0.9')).toBe('1.0.10');
    expect(rolePublishVersionError(nextRoleVersion('1.0.9'), '1.0.9')).toBeNull();
    expect(rolePublishVersionError('1.0.9', '1.0.10')).toBe('notNewer');
  });

  it('rolePublishVersionError：格式不对、不比上一版新', () => {
    expect(rolePublishVersionError('1.0.0')).toBeNull();
    expect(rolePublishVersionError('1.0')).toBe('invalid');
    expect(rolePublishVersionError('1.0.0', '1.0.0')).toBe('notNewer');
    expect(rolePublishVersionError('0.9.9', '1.0.0')).toBe('notNewer');
    expect(rolePublishVersionError('1.0.1', '1.0.0')).toBeNull();
    expect(rolePublishVersionError('1.0.0', '1.0.0-beta')).toBeNull();
  });

  it('roleSkillDirName：规整成合规目录名', () => {
    expect(roleSkillDirName('pdf-tools')).toBe('pdf-tools');
    expect(roleSkillDirName('我的 技能')).toBe('skill');
    expect(roleSkillDirName('我的 pdf 技能')).toBe('pdf');
    expect(roleSkillDirName('a b.')).toBe('a-b');
    expect(roleSkillDirName('...')).toBe('skill');
    expect(roleSkillDirName('con')).toBe('skill-con');
    expect(roleSkillDirName('x'.repeat(80))).toHaveLength(64);
  });

  it('roleSkillDirNames：规整后不分大小写重名时加后缀', () => {
    expect(roleSkillDirNames(['My Skill', 'my-skill', 'MY_SKILL', 'my skill'])).toEqual([
      'My-Skill',
      'my-skill-2',
      'MY_SKILL',
      'my-skill-3',
    ]);
    const long = roleSkillDirNames(['y'.repeat(70), 'Y'.repeat(70)]);
    expect(long[1]).toBe(`${'Y'.repeat(62)}-2`);
  });
});

describe('发布 IPC 入参', () => {
  it('check：只收 roleId', () => {
    expect(parseRolePublishCheckInput({ roleId: 'dev' })).toEqual({ roleId: 'dev' });
    expect(parseRolePublishCheckInput({ roleId: '../x' })).toBeNull();
    expect(parseRolePublishCheckInput({ roleId: 'dev', path: '/tmp' })).toBeNull();
    expect(parseRolePublishCheckInput('dev')).toBeNull();
  });

  it('publish：拒绝多余键、非法版本、超长说明、非布尔 asNew、非 64 位 hex 的 digest', () => {
    const ok = {
      roleId: 'dev',
      version: '1.0.0',
      changelog: '首发',
      asNew: false,
      digest: 'a'.repeat(64),
    };
    expect(parseRolePublishInput(ok)).toEqual(ok);
    expect(parseRolePublishInput({ ...ok, linkMarketId: 'feishu-assistant-823646' })).toEqual({
      ...ok,
      linkMarketId: 'feishu-assistant-823646',
    });
    expect(parseRolePublishInput({ ...ok, linkMarketId: undefined })).toEqual(ok);
    for (const linkMarketId of ['feishu', 'Dev-123456', null, 123]) {
      expect(parseRolePublishInput({ ...ok, linkMarketId })).toBeNull();
    }
    expect(parseRolePublishInput({ ...ok, repository: 'evil/repo' })).toBeNull();
    expect(parseRolePublishInput({ ...ok, version: 'v1' })).toBeNull();
    expect(parseRolePublishInput({ ...ok, changelog: 'x'.repeat(2001) })).toBeNull();
    expect(parseRolePublishInput({ ...ok, asNew: 'yes' })).toBeNull();
    expect(parseRolePublishInput({ ...ok, roleId: 'Dev' })).toBeNull();
    for (const digest of [undefined, 'a'.repeat(63), 'A'.repeat(64), 'g'.repeat(64), 1]) {
      expect(parseRolePublishInput({ ...ok, digest })).toBeNull();
    }
    const { digest: _omit, ...noDigest } = ok;
    expect(parseRolePublishInput(noDigest)).toBeNull();
  });
});
