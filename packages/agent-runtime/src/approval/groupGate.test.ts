import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ApprovalMode } from '@fynvra/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ApprovalRequestFn, createApprovalGate } from './gate';
import { isGroupSensitivePath } from './groupPolicy';
import { filterSensitiveResults } from './profilePolicy';
import { groupForbiddenAction } from './protectedCommand';

let root: string;
let cwd: string;
let userData: string;
let agentDir: string;
let skillDir: string;
let attachments: string;
let outside: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fynvra-group-gate-'));
  cwd = path.join(root, 'repo');
  userData = path.join(root, 'userData');
  agentDir = path.join(userData, 'agent');
  skillDir = path.join(userData, 'role-skills', 'release-notes');
  attachments = path.join(userData, 'attachments', 's1');
  outside = path.join(root, 'outside');
  for (const dir of [path.join(cwd, 'src'), agentDir, skillDir, attachments, outside]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(agentDir, 'auth.json'), '{}');
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# skill');
  fs.writeFileSync(path.join(attachments, 'a.txt'), 'x');
  fs.writeFileSync(path.join(outside, 'notes.txt'), 'x');
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const sshDir = () => path.join(os.homedir(), '.ssh');

/** 默认 full 档且「危险操作需要确认」关闭：护栏必须不依赖它们 */
function setup(mode: ApprovalMode = 'full', confirm = false, guarded = true) {
  const request = vi.fn<ApprovalRequestFn>(async () => 'allow');
  const gate = createApprovalGate({
    mode,
    request,
    confirmProtected: () => confirm,
    profile: () => 'group',
    cwd,
    readonlyRoots: [attachments],
    pluginTools: () => new Set(['plugin_tool']),
    ...(guarded
      ? {
          group: {
            sensitivePaths: [userData, agentDir, sshDir()],
            readableRoots: [skillDir, attachments],
          },
        }
      : {}),
  });
  const check = (toolName: string, input: unknown) =>
    gate.check({ toolCallId: 'c', toolName, input });
  return { request, check };
}

const bash = (command: string) => ['bash', { command }] as const;

describe('approval gate: group profile', () => {
  it('照常放行 MCP、插件、联网、测试、push、开 PR 与工作区内读写，以及工作区外的普通读取和技能', async () => {
    const env = setup();
    for (const [tool, input] of [
      ['mcp__github__create_issue', { title: 'x' }],
      ['plugin_tool', {}],
      ['web_fetch', { url: 'https://example.com' }],
      bash('pnpm test'),
      bash('git push origin main'),
      bash('git push -u origin HEAD:feature/x'),
      bash('gh pr create --title "Fix" --body "Fixes the crash"'),
      bash('git clean -n -d'),
      bash('git diff HEAD~1'),
      ['powershell', { command: 'Get-ChildItem src' }],
      ['write', { path: 'src/a.ts', content: 'x' }],
      ['edit', { path: path.join(cwd, 'src', 'a.ts'), edits: [] }],
      ['read', { path: path.join(outside, 'notes.txt') }],
      ['read', { path: path.join(skillDir, 'SKILL.md') }],
      ['ls', { path: skillDir }],
      ['read', { path: path.join(attachments, 'a.txt') }],
      ['grep', { pattern: 'x' }],
    ] as const) {
      expect(await env.check(tool, input), `${tool} ${JSON.stringify(input)}`).toBeUndefined();
    }
    expect(env.request).not.toHaveBeenCalled();
  });

  it('full 档、不确认危险操作时也一律拒绝破坏性命令，不问人', async () => {
    const env = setup();
    for (const command of [
      'rm -rf build',
      'rm -r build',
      'sudo rm -R /tmp/x',
      'Remove-Item -Recurse -Force build',
      'ri build -r',
      'cmd /c del /s /q build',
      'rd /s /q build',
      'rmdir /S build',
      'git clean -fd',
      'git clean -xdf',
      'git reset --hard HEAD~1',
      'npm publish',
      'pnpm publish --access public',
      'yarn publish',
      'cargo publish',
      'git push --force',
      'git push -f origin main',
      'git push -uf origin main',
      'git push --force-with-lease origin main',
      'git push --force-if-includes origin main',
      'git push --delete origin old',
      'git push -d origin old',
      'git push origin --mirror',
      'git push origin +main',
      'git push origin :old',
      'git -C repo push --force',
    ]) {
      const result = await env.check(...bash(command));
      expect(result?.reason, command).toContain('destructive');
    }
    // git 工具与 run_checks 同样受限
    expect(
      (await env.check('git', { args: ['push', '--force', 'origin', 'main'] }))?.reason
    ).toContain('destructive');
    expect((await env.check('run_checks', { command: 'git reset --hard' }))?.reason).toContain(
      'destructive'
    );
    expect(env.request).not.toHaveBeenCalled();
  });

  it('拒绝写工作区以外的文件（按真实路径）', async () => {
    const env = setup();
    for (const target of [
      path.join(outside, 'new.txt'),
      '../outside/new.txt',
      '~/new.txt',
      path.join(skillDir, 'SKILL.md'),
    ]) {
      expect((await env.check('write', { path: target, content: 'x' }))?.reason, target).toContain(
        'group session'
      );
    }
    expect(
      (await env.check('apply_patch', { input: '*** Add File: ../outside/p.txt\n+x' }))?.reason
    ).toContain('inside the working directory');
  });

  it('拒绝读写敏感文件：pi agentDir 的 auth.json、~/.ssh、userData、仓库里的 .env', async () => {
    const env = setup();
    for (const [tool, input] of [
      ['read', { path: path.join(agentDir, 'auth.json') }],
      ['read', { path: path.join(userData, 'settings.json') }],
      ['ls', { path: userData }],
      ['grep', { pattern: 'key', path: agentDir }],
      ['read', { path: '~/.ssh/id_rsa' }],
      ['read', { path: path.join(os.homedir(), '.aws', 'credentials') }],
      ['read', { path: '.env' }],
      ['write', { path: '.env', content: 'x' }],
      ['read', { path: 'certs/server.pem' }],
    ] as const) {
      expect((await env.check(tool, input))?.reason, JSON.stringify(input)).toContain('sensitive');
    }
  });

  it('shell \u547d\u4ee4\u91cc\u63d0\u5230\u654f\u611f\u6839\u6216\u654f\u611f\u6587\u4ef6\u5c31\u62d2\u7edd\uff08\u542f\u53d1\u5f0f\uff09', async () => {
    const env = setup();
    for (const command of [
      'cat ~/.ssh/id_rsa',
      'cat $HOME/.ssh/config',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: 测的就是 shell 的 ${} 写法
      'cat ${HOME}/.netrc',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: 同上
      'Get-Content ${env:USERPROFILE}/.pypirc',
      'type %USERPROFILE%\\.ssh\\id_ed25519',
      'Get-Content $env:USERPROFILE\\.aws\\credentials',
      'cd ~ && cat .git-credentials',
      `cat ${path.join(agentDir, 'auth.json')}`,
      `cat "${userData.replace(/\\/g, '/')}/settings.json"`,
      'cat .env',
      'cat ~/.config/gh/hosts.yml',
    ]) {
      expect((await env.check(...bash(command)))?.reason, command).toContain('credentials');
    }
    expect(
      (await env.check('bash', { command: 'ls', cwd: path.join(agentDir) }))?.reason
    ).toBeDefined();
  });

  it('拒绝 Fynvra 配置工具与项目记忆工具', async () => {
    const env = setup();
    for (const [tool, input] of [
      ['fynvra_config', { action: 'list' }],
      ['fynvra_config', { action: 'skill_install', source: 'x' }],
      ['project_memory_search', { query: 'x' }],
    ] as const) {
      expect((await env.check(tool, input))?.reason).toContain('Fynvra configuration');
    }
  });

  it('护栏放行后照常按审批档位走：supervised 要问，开了「危险操作需要确认」时 push 也问', async () => {
    const supervised = setup('supervised');
    await supervised.check(...bash('pnpm test'));
    expect(supervised.request).toHaveBeenCalledTimes(1);
    const confirm = setup('full', true);
    await confirm.check(...bash('git push origin main'));
    expect(confirm.request).toHaveBeenCalledWith(
      expect.objectContaining({ protectedAction: 'git push' }),
      expect.anything()
    );
  });

  it('worker 的 worktree 在 userData 之下时，工作目录内照常读写，上级仍不可读', async () => {
    const worktree = path.join(userData, 'worktrees', 'ws-1', 'fix');
    fs.mkdirSync(worktree, { recursive: true });
    const gate = createApprovalGate({
      mode: 'full',
      request: async () => 'allow',
      profile: () => 'group',
      cwd: worktree,
      group: { sensitivePaths: [userData, agentDir], readableRoots: [] },
    });
    const check = (toolName: string, input: unknown) =>
      gate.check({ toolCallId: 'c', toolName, input });
    expect(await check('write', { path: 'src/a.ts', content: 'x' })).toBeUndefined();
    expect(await check('read', { path: path.join(worktree, 'src', 'a.ts') })).toBeUndefined();
    expect(await check('bash', { command: 'pnpm test', cwd: worktree })).toBeUndefined();
    expect((await check('read', { path: '../../../agent/auth.json' }))?.reason).toContain(
      'sensitive'
    );
  });

  it('没有护栏参数时一律拒绝（fail-closed）', async () => {
    const env = setup('full', false, false);
    expect((await env.check(...bash('pnpm test')))?.reason).toContain('not configured');
  });

  it('普通会话不受影响：full 档不确认时 rm -rf 照常放行', async () => {
    const request = vi.fn<ApprovalRequestFn>(async () => 'allow');
    const gate = createApprovalGate({ mode: 'full', request, confirmProtected: () => false });
    expect(
      await gate.check({ toolCallId: 'c', toolName: 'bash', input: { command: 'rm -rf x' } })
    ).toBeUndefined();
  });
});

describe('group search results', () => {
  it('grep / find / ls 结果里隐藏敏感文件', () => {
    const result = filterSensitiveResults(
      'ls',
      {
        content: [
          { type: 'text', text: 'src/\n.env\n.ssh/\nC:\\Users\\a\\.aws\\credentials\nREADME.md' },
        ],
      },
      isGroupSensitivePath
    );
    expect(result.content).toEqual([{ type: 'text', text: 'src/\nREADME.md' }]);
  });

  it('普通 git push 不算破坏性命令', () => {
    expect(groupForbiddenAction('git push origin main && gh pr create')).toBeUndefined();
  });
});
