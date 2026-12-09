import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ExecFn, nodeExec } from '../exec';
import { runTool } from '../test-utils/pipeline';
import {
  checkGitExecutionArgs,
  createGitTool,
  GIT_EXEC_OUTPUT_MAX_CHARS,
  GIT_NON_INTERACTIVE_ENV,
} from './gitTool';

const hasGit = spawnSync('git', ['--version']).status === 0;

describe('checkGitExecutionArgs', () => {
  it('允许常用子命令、全局选项以及含换行的提交说明', () => {
    const allowed: string[][] = [
      ['status', '--short'],
      ['add', '-A'],
      ['commit', '-m', 'feat: summary\n\nbody line 1\n\tbody line 2'],
      ['commit', '-i', 'src/a.ts', '-m', 'include file'],
      ['commit', '-am', 'avoid --interactive flag'],
      ['commit', '-m', 'mention --interactive in message'],
      ['mv', 'a.ts', 'b.ts'],
      ['-c', 'core.ignorecase=false', 'mv', 'Foo.txt', 'foo.txt'],
      ['rm', '--cached', 'tmp.log'],
      ['stash', 'push', '-m', 'wip'],
      ['push', 'origin', 'main'],
      ['pull', '--rebase'],
      ['fetch', 'origin'],
      ['checkout', 'main'],
      ['switch', '-c', 'feat/x'],
      ['restore', '--staged', 'a.ts'],
      ['reset', '--hard', 'HEAD~1'],
      ['merge', '--no-ff', 'feat/x'],
      ['rebase', 'main'],
      ['cherry-pick', 'abc1234'],
      ['tag', 'v1.0.0'],
      ['branch', '-D', 'old'],
      ['add', '--', '-p'],
    ];
    for (const args of allowed) {
      expect(checkGitExecutionArgs(args)).toEqual({ ok: true });
    }
  });

  it('拦截空参数、非法控制字符与交互式 TTY 参数', () => {
    const rejected: [string[], string][] = [
      [[], 'empty'],
      [['status', ''], 'empty'],
      [['commit', '-m', 'bad\u0000msg'], 'control'],
      [['commit', '-m', 'bad\u001bmsg'], 'control'],
      [['add', '--interactive'], '--interactive'],
      [['add', '-i'], 'git add -i'],
      [['add', '-p'], 'git add -p'],
      [['add', '--patch'], 'git add --patch'],
      [['add', '-Ap'], 'git add -Ap'],
      [['rebase', '-i', 'HEAD~2'], 'git rebase -i'],
      [['rebase', '--interactive', 'HEAD~2'], '--interactive'],
      [['clean', '-i'], 'git clean -i'],
      [['checkout', '-p'], 'git checkout -p'],
      [['restore', '--patch', 'a.ts'], 'git restore --patch'],
      [['stash', 'push', '-p'], 'git stash -p'],
      [['commit', '-p'], 'git commit -p'],
      [['reset', '-p'], 'git reset -p'],
    ];
    for (const [args, expected] of rejected) {
      const result = checkGitExecutionArgs(args);
      expect(result.ok).toBe(false);
      expect(result.ok ? '' : result.error).toContain(expected);
    }
  });
});

describe('createGitTool', () => {
  function fakeExec(stdout = '', code = 0, stderr = '') {
    return vi.fn<ExecFn>(async () => ({ code, stdout, stderr }));
  }

  it('携带 --no-pager、60s 超时与非交互环境变量执行 git', async () => {
    const exec = fakeExec('[main 1234567] feat: demo\n');
    const run = await runTool(createGitTool('/repo', exec), {
      args: ['commit', '-m', 'feat: demo'],
    });
    expect(run.isError).toBe(false);
    expect(exec).toHaveBeenCalledWith(
      'git',
      ['--no-pager', 'commit', '-m', 'feat: demo'],
      '/repo',
      expect.objectContaining({
        timeoutMs: 60_000,
        env: expect.objectContaining(GIT_NON_INTERACTIVE_ENV),
      })
    );
    expect(run.text).toContain('feat: demo');
  });

  it('兼容字符串参数和前导 git，同时支持 stderr 正常输出与非零退出报错', async () => {
    const okExec = fakeExec('', 0, "Switched to branch 'feat/a'\n");
    const okTool = createGitTool('/repo', okExec);
    const switched = await runTool(okTool, { args: 'git switch -c feat/a' });
    expect(switched.isError).toBe(false);
    expect(switched.text).toContain("Switched to branch 'feat/a'");
    expect(okExec.mock.calls[0]?.[1]).toEqual(['--no-pager', 'switch', '-c', 'feat/a']);

    const failExec = fakeExec('nothing to commit', 1, 'error: pathspec missing');
    const failed = await runTool(createGitTool('/repo', failExec), { args: ['commit', '-m', 'x'] });
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain('exited with code 1');
    expect(failed.text).toContain('error: pathspec missing');
    expect(failed.text).toContain('nothing to commit');
  });

  it('按 30,000 字符上限截断长输出且异常时不抛出未捕获异常', async () => {
    const longExec = fakeExec(`${'x'.repeat(GIT_EXEC_OUTPUT_MAX_CHARS)}TAIL_MARKER`);
    const truncated = await runTool(createGitTool('/repo', longExec), { args: ['log'] });
    expect(truncated.text).not.toContain('TAIL_MARKER');
    expect(truncated.text).toContain('truncated');

    const throwingExec: ExecFn = () => {
      throw new Error('exec exploded');
    };
    const tool = createGitTool('/repo', throwingExec);
    const crashed = await runTool(tool, { args: ['status'] });
    expect(crashed.isError).toBe(true);
    expect(crashed.text).toContain('exec exploded');

    const bad = await tool.execute(
      'call',
      { args: [123] } as never,
      undefined,
      undefined,
      {} as never
    );
    expect(bad.isError).toBe(true);
  });
});

describe.runIf(hasGit)('createGitTool 真实仓库集成测试', () => {
  let repoDir = '';

  beforeAll(async () => {
    repoDir = await mkdtemp(path.join(tmpdir(), 'fynvra-git-tool-'));
    const init = await nodeExec('git', ['init'], repoDir);
    expect(init.code).toBe(0);
    await nodeExec('git', ['config', 'user.name', 'Test User'], repoDir);
    await nodeExec('git', ['config', 'user.email', 'test@example.com'], repoDir);
  });

  afterAll(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  it('支持在真实仓库执行 git add、多行 commit 与大小写重命名 git mv', async () => {
    const tool = createGitTool(repoDir, nodeExec);
    await writeFile(path.join(repoDir, 'Foo.txt'), 'hello\n', 'utf8');

    const addRes = await runTool(tool, { args: ['add', 'Foo.txt'] });
    expect(addRes.isError).toBe(false);

    const multilineMsg = 'feat: add Foo\n\nSecond paragraph with details.';
    const commitRes = await runTool(tool, { args: ['commit', '-m', multilineMsg] });
    expect(commitRes.isError).toBe(false);

    const logRes = await nodeExec('git', ['log', '-1', '--pretty=%B'], repoDir);
    expect(logRes.code).toBe(0);
    expect(logRes.stdout.trim()).toBe(multilineMsg);

    // 大小写改名：验证 git mv 支持仅大小写变更的重命名提交
    const mvRes = await runTool(tool, {
      args: ['mv', 'Foo.txt', 'foo.txt'],
    });
    expect(mvRes.isError).toBe(false);

    const mvCommit = await runTool(tool, { args: ['commit', '-m', 'chore: rename Foo to foo'] });
    expect(mvCommit.isError).toBe(false);

    const lsFiles = await nodeExec('git', ['ls-files'], repoDir);
    expect(lsFiles.stdout.trim().split(/\r?\n/)).toEqual(['foo.txt']);

    const statusRes = await runTool(tool, { args: ['status', '--short'] });
    expect(statusRes.isError).toBe(false);
    expect(statusRes.text).toContain('(no output)');
  });
});
