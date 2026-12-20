import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  caseConflicts,
  entryNameProblem,
  isSkillDir,
  isValidPath,
  isVersion,
} from './lib/contract.mjs';
import { makeRegistry, validRole } from './lib/fixture.mjs';
import { loadRevoked, loadRoles } from './lib/roles.mjs';

// 按 mutate 修改合法角色后校验，返回错误列表
function errorsFor(mutate) {
  const role = validRole();
  mutate(role, role.role);
  const { root, writeRole } = makeRegistry();
  writeRole(role);
  return loadRoles(root).errors;
}

function rejects(mutate, pattern) {
  const errs = errorsFor(mutate);
  assert.ok(errs.length > 0, '应当校验失败');
  if (pattern)
    assert.ok(
      errs.some((e) => pattern.test(e)),
      `错误信息不含 ${pattern}：\n${errs.join('\n')}`
    );
}

test('合法角色通过校验', () => {
  const { root } = makeRegistry();
  const { roles, errors } = loadRoles(root);
  assert.deepEqual(errors, []);
  assert.equal(roles.length, 1);
  assert.deepEqual(loadRevoked(root).errors, []);
});

test('id 与目录名不一致', () => {
  rejects((r) => {
    r.id = 'other-role-abc123';
  }, /与目录名/);
});

test('市场 id 的格式与长度（不超过 64）', () => {
  // 最短形式 role-<6 位 hex>，以及正好 64 个字符，都合法
  for (const id of ['role-3f9a1c', `${'a'.repeat(57)}-abc123`]) {
    assert.deepEqual(loadRoles(makeRegistry({ ...validRole(), id }).root).errors, [], id);
  }
  // 缺 6 位 hex 后缀、大写、下划线、65 个字符
  for (const id of [
    'my-role',
    'role-ABC123',
    'My-role-abc123',
    'my_role-abc123',
    `${'a'.repeat(58)}-abc123`,
  ]) {
    const errs = loadRoles(makeRegistry({ ...validRole(), id }).root).errors;
    assert.ok(
      errs.some((e) => /市场 id/.test(e)),
      `${id} 应当被拒绝：\n${errs.join('\n')}`
    );
  }
});

test('providerId、instructionFileId 与未知字段', () => {
  rejects((_, x) => {
    x.model.providerId = 'anthropic';
  }, /providerId/);
  rejects((_, x) => {
    x.instructionFileId = 'abc';
  }, /instructionFileId/);
  rejects((r) => {
    r.localId = 'my-role';
  }, /不认识的字段 "localId"/);
  rejects((_, x) => {
    x.mcpServers[0].foo = 1;
  }, /不认识的字段 "foo"/);
  rejects((_, x) => {
    x.plugins[0].version = '1';
  }, /不认识的字段 "version"/);
});

test('MCP command 只能是 npx / uvx', () => {
  for (const cmd of ['node', 'C:\\x\\npx.exe', './npx', 'npx.cmd', '/usr/bin/npx']) {
    rejects((_, x) => {
      x.mcpServers[0].command = cmd;
    }, /command/);
  }
  assert.deepEqual(
    errorsFor((_, x) => {
      x.mcpServers[0].command = 'uvx';
    }),
    []
  );
});

test('MCP 参数不能是本机路径', () => {
  for (const arg of [
    './a.js',
    'C:\\a',
    '/usr/a',
    '~/a',
    'file:a',
    '.\\a',
    '\\\\srv\\a',
    '--cfg=C:/a',
  ]) {
    rejects((_, x) => {
      x.mcpServers[0].args = ['-y', arg];
    }, /本机路径/);
  }
});

test('MCP 参数允许重复的选项（契约只限制个数、长度和本机路径）', () => {
  // npx -p a -p b、uvx --with a --with b、mcp-remote 多个 --header 都是常见的合法写法
  assert.deepEqual(
    errorsFor((_, x) => {
      x.mcpServers[0].args = ['-y', '-p', 'pkg-a', '-p', 'pkg-b', 'cmd'];
    }),
    []
  );
});

test('MCP 传输方式与字段', () => {
  rejects((_, x) => {
    x.mcpServers[1].url = 'http://mcp.example.com/mcp';
  }, /https/);
  rejects((_, x) => {
    x.mcpServers[1].transport = 'sse';
    x.mcpServers[1].url = 'ftp://mcp.example.com';
  }, /https/);
  rejects((_, x) => {
    x.mcpServers[0].url = 'https://a.example.com';
  }, /"url"/);
  rejects((_, x) => {
    x.mcpServers[1].command = 'npx';
  }, /"command"/);
  rejects((_, x) => {
    x.mcpServers[1].name = x.mcpServers[0].name;
  }, /重复/);
  rejects((_, x) => {
    x.mcpServers[0].name = 'a\nb';
  }, /控制字符/);
  // sse 与 http 同样只接受 https
  assert.deepEqual(
    errorsFor((_, x) => {
      x.mcpServers[1].transport = 'sse';
    }),
    []
  );
  rejects((_, x) => {
    x.mcpServers[1].transport = 'sse';
    x.mcpServers[1].url = 'http://mcp.example.com/sse';
  }, /https/);
});

test('env / header 只能写键名', () => {
  rejects((_, x) => {
    x.mcpServers[0].env = { K: 'secret' };
  }, /env 的值/);
  rejects((_, x) => {
    x.mcpServers[1].headers = { H: 'secret' };
  }, /header 的值/);
  rejects((_, x) => {
    x.mcpServers[0].envKeys = ['K=secret'];
  }, /键名不合法/);
  rejects((_, x) => {
    x.mcpServers[0].envKeys = [{ K: 'secret' }];
  }, /键名不合法/);
  rejects((_, x) => {
    x.mcpServers[1].headerKeys = ['1abc'];
  }, /键名不合法/);
  rejects((_, x) => {
    x.mcpServers[0].envKeys = ['K', 'K'];
  }, /重复/);
  // args 不再去重后，headerKeys 仍然要去重
  rejects((_, x) => {
    x.mcpServers[1].headerKeys = ['H', 'H'];
  }, /重复/);
});

test('插件来源', () => {
  for (const source of [
    './plugin',
    'C:\\plugins\\a',
    'file:../a',
    'npm:file:../a',
    'git:http://github.com/a/b.git',
    'git:file:///a',
    'https://github.com/a/b.git',
    'local:abc',
    'market:Com.Example',
    // 与客户端 parseRemotePluginSource 对齐：含空白、没有仓库路径
    'git:https://github.com/a b/c.git',
    'git:https://github.com/a/b.git\t',
    'git:https://github.com/a/b.git#v 1',
    'git:https://github.com',
    'git:https://github.com/',
    'git:https://github.com/#v1',
  ]) {
    rejects((_, x) => {
      x.plugins = [{ source }];
    }, /source/);
  }
  // 三种合法写法：不带版本 / 带标签的 npm 包，不带 ref 的 git 地址
  for (const source of [
    'npm:pi-foo',
    'npm:pi-foo@latest',
    'git:https://github.com/example/pi-bar.git',
    'git:https://git.example.com:8443/x/y#v3',
    'market:com.example.foo-bar',
  ]) {
    assert.deepEqual(
      errorsFor((_, x) => {
        x.plugins = [{ source }];
      }),
      [],
      source
    );
  }
});

test('技能目录：缺 SKILL.md、超过 5 MB、对不上', () => {
  {
    const { root, roleDir } = makeRegistry();
    renameSync(
      join(roleDir, 'skills', 'demo', 'SKILL.md'),
      join(roleDir, 'skills', 'demo', 'x.md')
    );
    assert.ok(loadRoles(root).errors.some((e) => /缺少 SKILL\.md/.test(e)));
  }
  {
    const { root, roleDir } = makeRegistry();
    writeFileSync(join(roleDir, 'skills', 'demo', 'big.bin'), Buffer.alloc(5 * 1024 * 1024));
    assert.ok(loadRoles(root).errors.some((e) => /超过 5 MB/.test(e)));
  }
  {
    const { root, roleDir } = makeRegistry();
    mkdirSync(join(roleDir, 'skills', 'extra'));
    writeFileSync(join(roleDir, 'skills', 'extra', 'SKILL.md'), '#\n');
    assert.ok(loadRoles(root).errors.some((e) => /没有列在 role\.skills/.test(e)));
  }
  rejects((_, x) => {
    x.skills = ['demo', 'missing'];
  }, /不存在的技能目录/);
  rejects((_, x) => {
    x.skills = ['demo', 'demo'];
  }, /重复/);
  rejects((_, x) => {
    x.skills = ['..'];
  }, /技能目录名不合法/);
});

test('技能目录含符号链接', (t) => {
  const { root, roleDir } = makeRegistry();
  try {
    // junction 在 Windows 上无需管理员权限；其他系统会忽略该类型参数
    symlinkSync(roleDir, join(roleDir, 'skills', 'demo', 'link'), 'junction');
  } catch {
    t.skip('当前系统无法创建符号链接');
    return;
  }
  assert.ok(loadRoles(root).errors.some((e) => /符号链接/.test(e)));
});

test('版本号与其他顶层字段', () => {
  for (const v of ['1.0', 'v1.0.0', '1.0.0+build', '01.0.x', '']) {
    rejects((r) => {
      r.version = v;
    }, /version/);
  }
  rejects((r) => {
    r.schemaVersion = 2;
  }, /schemaVersion/);
  rejects((r) => {
    r.name = '';
  }, /name/);
  rejects((_, x) => {
    x.tools = 'write';
  }, /tools/);
  rejects((_, x) => {
    x.approvalMode = 'yolo';
  }, /approvalMode/);
  rejects((_, x) => {
    x.model.thinking = 'ultra';
  }, /thinking/);
  rejects((_, x) => {
    x.systemPrompt = 'a'.repeat(64 * 1024 + 1);
  }, /64 KB/);
  assert.deepEqual(
    errorsFor((_, x) => {
      x.model.thinking = 'effort:custom-1';
    }),
    []
  );
});

test('revoked.json 校验', () => {
  const { root } = makeRegistry();
  writeFileSync(
    join(root, 'revoked.json'),
    JSON.stringify([{ id: 'bad id', versions: ['x'], reason: 'r' }])
  );
  assert.ok(loadRevoked(root).errors.length >= 2);
  // 同一条撤回里的版本号不能重复
  writeFileSync(
    join(root, 'revoked.json'),
    JSON.stringify([{ id: 'test-role-abc123', versions: ['1.0.0', '1.0.0'], reason: 'r' }])
  );
  assert.match(loadRevoked(root).errors.join('\n'), /重复/);
  writeFileSync(
    join(root, 'revoked.json'),
    JSON.stringify([{ id: 'test-role-abc123', versions: 'all', reason: '有问题' }])
  );
  assert.deepEqual(loadRevoked(root).errors, []);
});

test('README.md 不能是空文件（客户端会丢弃 readme.size 为 0 的版本）', () => {
  const { root, roleDir } = makeRegistry();
  writeFileSync(join(roleDir, 'README.md'), '');
  assert.ok(loadRoles(root).errors.some((e) => /README\.md: 不能是空文件/.test(e)));
});

test('版本号不能含 ..，长度不超过 64', () => {
  rejects((r) => {
    r.version = '1.0.0-rc..1';
  }, /version/);
  rejects((r) => {
    r.version = `1.0.0-${'a'.repeat(59)}`; // 65 个字符
  }, /version/);
  assert.deepEqual(
    errorsFor((r) => {
      r.version = `1.0.0-${'a'.repeat(58)}`; // 恰好 64 个字符
    }),
    []
  );
  assert.equal(isVersion('1.0.0-rc..1'), false);
});

test('文件路径含 .. 子串即拒绝（与客户端 isSafeMarketPath 一致）', () => {
  assert.equal(isValidPath('packages/a/1.0.0.zip'), true);
  for (const p of ['packages/a/1.0.0-rc..1.zip', 'a/../b', 'a..b/c', '/a', 'a//b', 'a/./b']) {
    assert.equal(isValidPath(p), false, p);
  }
});

test('https 地址必须字面以 https:// 开头', () => {
  for (const url of [' https://x.example.com', 'HTTPS://x.example.com', 'https:x.example.com']) {
    rejects((_, x) => {
      x.mcpServers[1].url = url;
    }, /https/);
    rejects((_, x) => {
      x.plugins = [{ source: `git:${url}` }];
    }, /source/);
  }
});

test('长度按 UTF-16 .length 计数', () => {
  // 每个 emoji 占 2 个 UTF-16 码元：30 个是 60（通过），31 个是 62（超过 60）
  assert.deepEqual(
    errorsFor((r) => {
      r.name = '😀'.repeat(30);
    }),
    []
  );
  rejects((r) => {
    r.name = '😀'.repeat(31);
  }, /name/);
});

test('技能文件名不能含 \\、: 或控制字符（客户端 entrySegments 会拒绝）', () => {
  for (const n of ['a:b.md', 'a\\b.md', 'a\0b', 'a\nb', 'a\u007fb']) {
    assert.ok(entryNameProblem(n), JSON.stringify(n));
  }
  assert.equal(entryNameProblem('Notes.md'), null);
  // 能在当前系统建出来时，再走一遍完整校验
  const { root, roleDir } = makeRegistry();
  try {
    writeFileSync(join(roleDir, 'skills', 'demo', 'a:b.md'), 'x');
  } catch {
    return;
  }
  // Windows 上 a:b.md 会写成 NTFS 备用流而不报错，此时目录里没有这个文件
  if (!readdirSync(join(roleDir, 'skills', 'demo')).includes('a:b.md')) return;
  assert.ok(loadRoles(root).errors.some((e) => /不能含/.test(e)));
});

test('技能文件名符合 Windows 限制：禁用字符、保留名、结尾的点或空格', () => {
  const bad = [
    'a?.md',
    'a*b',
    'a|b',
    'a<b',
    'a>b',
    'a"b',
    'con.md',
    'CON',
    'Aux',
    'nul.txt',
    'com1.txt',
    'lpt9',
    'nul',
    'a.',
    'a ',
    '.',
    '..',
    // 与客户端 RESERVED_NAME 对齐：上标数字、CONIN$ / CONOUT$、保留名后跟空格
    'COM¹',
    'lpt³.txt',
    'CONIN$',
    'conout$.md',
    'con .md',
  ];
  for (const n of bad) assert.ok(entryNameProblem(n), JSON.stringify(n));
  const ok = [
    'console.md',
    'com10.md',
    'lpt0',
    'a.b',
    '中文说明.md',
    'a b.md',
    '#',
    '&',
    'aux-notes.md',
  ];
  for (const n of ok) assert.equal(entryNameProblem(n), null, JSON.stringify(n));
  // 技能目录名本身也要符合
  assert.equal(isSkillDir('con'), false);
  assert.equal(isSkillDir('a.'), false);
  assert.equal(isSkillDir('review-checklist'), true);
});

// 在 skills/demo 下按相对路径建文件；当前文件系统建不出来，或把名字改写了（如去掉结尾的点）时返回 false
function tryCreate(demo, rel) {
  const file = join(demo, ...rel.split('/'));
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'x');
  } catch {
    return false;
  }
  let dir = demo;
  for (const seg of rel.split('/')) {
    if (!readdirSync(dir).includes(seg)) return false;
    dir = join(dir, seg);
  }
  return true;
}

test('技能里的文件名或目录名不符合 Windows 限制时完整校验报错（当前系统建不出来的名字跳过）', (t) => {
  // Node 在 Windows 上走 \\?\ 长路径，保留名和结尾的点、空格也建得出来；禁用字符只在 Linux、macOS 上建得出来（CI 是 ubuntu）
  const cases = [
    ['con.md', /Windows 保留名/],
    ['CON', /Windows 保留名/],
    ['com1.txt', /Windows 保留名/],
    ['lpt9', /Windows 保留名/],
    ['nul', /Windows 保留名/],
    ['Aux/x.md', /Windows 保留名/],
    ['a.', /以 \. 或空格结尾/],
    ['a ', /以 \. 或空格结尾/],
    ['sub./x.md', /以 \. 或空格结尾/],
    ['a?.md', /不能含/],
    ['a*b', /不能含/],
    ['a|b', /不能含/],
    ['a<b', /不能含/],
    ['a>b', /不能含/],
    ['a"b', /不能含/],
    ['d?x/y.md', /不能含/],
  ];
  const skipped = [];
  for (const [rel, re] of cases) {
    const { root, roleDir } = makeRegistry();
    if (!tryCreate(join(roleDir, 'skills', 'demo'), rel)) {
      skipped.push(rel);
      continue;
    }
    const errs = loadRoles(root).errors;
    assert.ok(
      errs.some((e) => re.test(e)),
      `${JSON.stringify(rel)} 应当被拒绝：\n${errs.join('\n')}`
    );
  }
  if (skipped.length) t.diagnostic(`当前系统建不出来、未走完整校验：${JSON.stringify(skipped)}`);
  if (skipped.length === cases.length) t.skip('当前文件系统建不出这些名字');
});

test('技能目录名是 Windows 保留名或以点结尾时完整校验报错', () => {
  for (const d of ['con', 'Aux', 'lpt1', 'a.']) {
    const role = validRole();
    role.role.skills = ['demo', d];
    const { root, roleDir } = makeRegistry(role);
    try {
      mkdirSync(join(roleDir, 'skills', d));
      writeFileSync(join(roleDir, 'skills', d, 'SKILL.md'), '# x\n');
    } catch {
      // 建不出这个目录时，role.json 里的 role.skills 照样要被拦下
    }
    const errs = loadRoles(root).errors;
    assert.ok(
      errs.some((e) => e.includes(`技能目录名不合法 ${JSON.stringify(d)}`)),
      `${d} 应当被拒绝：\n${errs.join('\n')}`
    );
  }
});

test('不误伤：console.md、com10.md、aux-notes.md、a.b、中文、空格、#、& 等名字完整校验通过', () => {
  const role = validRole();
  role.role.skills = ['demo', 'console', 'com10', 'a.b'];
  const { root, roleDir } = makeRegistry(role);
  const skills = join(roleDir, 'skills');
  const names = [
    'console.md',
    'com10.md',
    'aux-notes.md',
    'a.b',
    'lpt0',
    '.gitkeep',
    '中文说明.md',
    'a b.md',
    'a#b.md',
    'a&b.md',
    '中文 目录#1&2/说明 v1.md',
  ];
  for (const rel of names) {
    const file = join(skills, 'demo', ...rel.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, rel);
  }
  for (const d of ['console', 'com10', 'a.b']) {
    mkdirSync(join(skills, d));
    writeFileSync(join(skills, d, 'SKILL.md'), `# ${d}\n`);
  }
  const { roles, errors } = loadRoles(root);
  assert.deepEqual(errors, []);
  const paths = roles[0].files.map((f) => f.path);
  for (const rel of names) assert.ok(paths.includes(`skills/demo/${rel}`), rel);
  for (const d of ['console', 'com10', 'a.b']) assert.ok(paths.includes(`skills/${d}/SKILL.md`), d);
});

test('技能里的文件名或目录名含控制字符时完整校验报错（DEL 在 Windows 上也建得出来）', (t) => {
  // 文件名、目录名各一例；上一条用例的 a:b.md 在 Windows 上建不出来，这里换成控制字符 U+007F
  for (const rel of ['a\u007fb.md', 'sub\u007fdir/x.md']) {
    const { root, roleDir } = makeRegistry();
    const file = join(roleDir, 'skills', 'demo', ...rel.split('/'));
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, 'x');
    } catch {
      t.skip('当前文件系统不允许文件名含 U+007F');
      return;
    }
    const errs = loadRoles(root).errors;
    assert.ok(
      errs.some((e) => /不能含/.test(e)),
      `${JSON.stringify(rel)} 应当被拒绝：\n${errs.join('\n')}`
    );
  }
});

test('包内路径转小写后不能重复', () => {
  assert.deepEqual(caseConflicts(['role.json', 'skills/a/SKILL.md', 'skills/a/x.md']), []);
  assert.equal(caseConflicts(['skills/a/Notes.md', 'skills/a/notes.md']).length, 1);
  // 目录与目录、文件与目录只差大小写也算冲突
  assert.equal(caseConflicts(['skills/Foo/SKILL.md', 'skills/foo/SKILL.md']).length, 1);
  assert.equal(caseConflicts(['skills/a/x', 'skills/a/X/y']).length, 1);
  // 大小写敏感的文件系统上走一遍完整校验
  const { root, roleDir } = makeRegistry();
  writeFileSync(join(roleDir, 'skills', 'demo', 'Notes.md'), 'a');
  writeFileSync(join(roleDir, 'skills', 'demo', 'notes.md'), 'b');
  if (readdirSync(join(roleDir, 'skills', 'demo')).length === 3) {
    assert.ok(loadRoles(root).errors.some((e) => /只差大小写/.test(e)));
  }
  rejects((_, x) => {
    x.skills = ['demo', 'Demo'];
  }, /只差大小写/);
});

test('包内路径转小写后相同时完整校验报错（开尔文符号 U+212A 转小写是 k，Windows 上也能和 k 并存）', (t) => {
  // 上一条用例的 Notes.md / notes.md 只在大小写敏感的文件系统上走完整校验
  const K = '\u212a';
  // 文件与文件、目录与目录、文件与目录前缀
  for (const [a, b] of [
    [`${K}.md`, 'k.md'],
    [`${K}/x.md`, 'k/y.md'],
    [K, 'k/y.md'],
  ]) {
    const { root, roleDir } = makeRegistry();
    const demo = join(roleDir, 'skills', 'demo');
    try {
      for (const rel of [a, b]) {
        const file = join(demo, ...rel.split('/'));
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, rel);
      }
    } catch {
      t.skip('当前文件系统把 U+212A 和 k 视为同名');
      return;
    }
    // 文件系统把两者合成一个时（如 macOS），没法构造这种包，跳过
    if (readdirSync(demo).length !== 3) {
      t.skip('当前文件系统把 U+212A 和 k 视为同名');
      return;
    }
    const errs = loadRoles(root).errors;
    assert.ok(
      errs.some((e) => /只差大小写/.test(e)),
      `${a} 与 ${b} 应当冲突：\n${errs.join('\n')}`
    );
  }
});

test('重名按客户端口径：NFC 规整后转大写（σ / ς、NFC / NFD）', (t) => {
  const nfc = '\u00e9.md';
  const nfd = 'e\u0301.md';
  assert.equal(caseConflicts(['skills/a/σ.md', 'skills/a/ς.md']).length, 1);
  assert.equal(caseConflicts([`skills/a/${nfc}`, `skills/a/${nfd}`]).length, 1);
  assert.equal(caseConflicts([`skills/${nfc}/x`, `skills/${nfd}/y`]).length, 1);
  // 开尔文符号经 NFC 规整成 K，仍与 k 冲突
  assert.equal(caseConflicts(['skills/a/\u212a.md', 'skills/a/k.md']).length, 1);
  // 文件系统能让两者并存时走一遍完整校验
  for (const [a, b] of [
    ['σ.md', 'ς.md'],
    [nfc, nfd],
  ]) {
    const { root, roleDir } = makeRegistry();
    const demo = join(roleDir, 'skills', 'demo');
    writeFileSync(join(demo, a), 'a');
    writeFileSync(join(demo, b), 'b');
    if (readdirSync(demo).length !== 3) {
      t.diagnostic(`当前文件系统把 ${a} 和 ${b} 视为同名，跳过完整校验`);
      continue;
    }
    assert.ok(
      loadRoles(root).errors.some((e) => /只差大小写/.test(e)),
      `${a} / ${b}`
    );
  }
});

test('role.skills 的重名检查与包内路径同一口径（σ / ς、NFC / NFD）', () => {
  // 这些名字本身也不是合法的技能目录名，这里只看重名检查有没有认出它们
  for (const pair of [
    ['σ', 'ς'],
    ['\u00e9', 'e\u0301'],
    ['\u1e9e', '\u00df'],
    ['\u0130', 'i\u0307'],
  ]) {
    rejects((_, x) => {
      x.skills = ['demo', ...pair];
    }, /role\.skills 中有只差大小写的技能/);
  }
});

test('重名同时按小写键比较，保住旧规则（ẞ / ß、İ / i̇）', () => {
  assert.equal(caseConflicts(['skills/a/\u1e9e.md', 'skills/a/\u00df.md']).length, 1);
  assert.equal(caseConflicts(['skills/a/\u0130.md', 'skills/a/i\u0307.md']).length, 1);
  assert.equal(caseConflicts(['skills/\u1e9e/x', 'skills/\u00df/y']).length, 1);
});

test('重名口径不误伤不同的名字（é / e、σ / s、ö / o）', (t) => {
  const pairs = [
    ['\u00e9.md', 'e.md'],
    ['σ.md', 's.md'],
    ['\u00f6.md', 'o.md'],
    ['\u00f6/a.md', 'o/a.md'],
  ];
  for (const [a, b] of pairs) {
    assert.deepEqual(caseConflicts([`skills/demo/${a}`, `skills/demo/${b}`]), [], `${a} / ${b}`);
  }
  // 完整校验：这些名字放在一起也能通过
  const { root, roleDir } = makeRegistry();
  const demo = join(roleDir, 'skills', 'demo');
  for (const rel of pairs.flat()) {
    const file = join(demo, ...rel.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, rel);
  }
  // SKILL.md 加上各个名字的第一段
  if (readdirSync(demo).length !== new Set(pairs.flat().map((r) => r.split('/')[0])).size + 1) {
    t.diagnostic('当前文件系统合并了其中的名字，跳过完整校验');
    return;
  }
  assert.deepEqual(loadRoles(root).errors, []);
});

test('role.skills 的重名检查不误伤不同的名字（é / e、σ / s、ö / o）', () => {
  // 这些名字本身会因为不是合法的技能目录名而报错，这里只看有没有被当成重名
  for (const pair of [
    ['\u00e9', 'e'],
    ['σ', 's'],
    ['\u00f6', 'o'],
  ]) {
    const errs = errorsFor((_, x) => {
      x.skills = ['demo', ...pair];
    });
    assert.ok(!errs.some((e) => /只差大小写/.test(e)), `${pair.join(' / ')}：\n${errs.join('\n')}`);
  }
});

test('技能目录名不合法时带上具体原因', () => {
  rejects((_, x) => {
    x.skills = ['demo', 'con'];
  }, /技能目录名不合法 "con"：.*Windows 保留名/);
  rejects((_, x) => {
    x.skills = ['demo', 'a.'];
  }, /技能目录名不合法 "a\."：.*以 \. 或空格结尾/);
  rejects((_, x) => {
    x.skills = ['demo', 'a/b'];
  }, /技能目录名不合法 "a\/b"：只能含/);
});

test('预发布标识每段不能为空', () => {
  for (const v of ['1.0.0-a.', '1.0.0-.a', '1.0.0-', '1.0.0-a..b']) {
    assert.equal(isVersion(v), false, v);
  }
  assert.equal(isVersion('1.0.0-rc.1'), true);
  rejects((r) => {
    r.version = '1.0.0-a.';
  }, /version/);
});

test('name、author 去掉首尾空白后不能为空', () => {
  rejects((r) => {
    r.name = '   ';
  }, /name: 不能只有空白/);
  rejects((r) => {
    r.author = '\t';
  }, /author: 不能只有空白/);
});
