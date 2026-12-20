// 测试用：在临时目录里搭一个只含一个合法角色的注册表
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ROLE_ID = 'test-role-abc123';

export function validRole() {
  return {
    schemaVersion: 1,
    id: ROLE_ID,
    version: '1.0.0',
    name: '测试角色',
    description: '用于测试',
    author: 'tester',
    changelog: '首个版本',
    role: {
      systemPrompt: '你是测试角色。',
      tools: 'all',
      approvalMode: 'auto-edits',
      model: { modelId: 'claude-opus-5-5', thinking: 'high' },
      skills: ['demo'],
      mcpServers: [
        { name: 'pw', transport: 'stdio', command: 'npx', args: ['-y', 'x@1'], envKeys: ['K'] },
        { name: 'c7', transport: 'http', url: 'https://mcp.example.com/mcp', headerKeys: ['H'] },
      ],
      plugins: [
        { source: 'market:com.example.foo' },
        { source: 'npm:@scope/pi-foo@1.2.3' },
        { source: 'git:https://github.com/example/pi-bar.git#v1' },
      ],
    },
  };
}

const created = [];
// 测试进程退出时清理临时目录
process.on('exit', () => {
  for (const d of created) rmSync(d, { recursive: true, force: true });
});

export function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'fynvra-roles-'));
  created.push(dir);
  return dir;
}

// 返回 { root, roleDir, writeRole(obj) }
export function makeRegistry(role = validRole()) {
  const root = tmp();
  const roleDir = join(root, 'roles', role.id);
  mkdirSync(join(roleDir, 'skills', 'demo'), { recursive: true });
  writeFileSync(join(roleDir, 'skills', 'demo', 'SKILL.md'), '# demo\n');
  writeFileSync(join(roleDir, 'README.md'), '# 说明\n');
  writeFileSync(join(root, 'revoked.json'), '[]\n');
  const writeRole = (obj) => writeFileSync(join(roleDir, 'role.json'), JSON.stringify(obj));
  writeRole(role);
  return { root, roleDir, writeRole };
}
