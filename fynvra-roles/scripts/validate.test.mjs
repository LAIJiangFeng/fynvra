import assert from 'node:assert/strict';
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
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
  ]) {
    rejects((_, x) => {
      x.plugins = [{ source }];
    }, /source/);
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
  writeFileSync(
    join(root, 'revoked.json'),
    JSON.stringify([{ id: 'test-role-abc123', versions: 'all', reason: '有问题' }])
  );
  assert.deepEqual(loadRevoked(root).errors, []);
});
