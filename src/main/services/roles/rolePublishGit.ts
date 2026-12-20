// 「发布到市场」的 gh / git 流程（ARCHITECTURE「角色市场 · 发布」）：fork 注册表仓库 → 从上游浅克隆到临时目录 →
// 建分支 → 写入 roles/<市场 id>/ → 提交 → 推送到 fork → gh pr create。
// 所有命令都经注入的 ExecFn 以参数数组执行（生产用编排的 nodeExec，execFile 不经 shell）；临时目录成功失败都清理。
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExecFn } from '@fynvra/core';
import type { RolePublishStep } from '@shared/types/roleMarket';
import { translate } from '../../i18n';
import { isValidBranchName, pullRequestUrlOf } from '../orchestration/pullRequest';
import { errorCode } from '../plugins/market';

/** 注册表仓库 `owner/name` */
const REPOSITORY = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
/** GitHub 登录名 */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const PUSH_ATTEMPTS = 3;
const PUSH_RETRY_MS = 3000;

export function isRoleRegistryRepository(value: string): boolean {
  return REPOSITORY.test(value);
}

/** 分支名：`role/<市场 id>-<版本>`，只留 `[A-Za-z0-9._/-]` */
export function rolePublishBranch(marketId: string, version: string): string {
  return `role/${marketId}-${version}`.replace(/[^A-Za-z0-9._/-]/g, '-');
}

export interface RolePullRequestDeps {
  exec: ExecFn;
  /** 临时目录的父目录（生产为 os.tmpdir()） */
  tmpRoot: string;
  sleep?: (ms: number) => Promise<void>;
}

export interface RolePullRequestInput {
  /** 上游注册表仓库 `owner/name`，调用方已确认非空 */
  repository: string;
  marketId: string;
  version: string;
  /** 单行标题，调用方已规整 */
  title: string;
  body: string;
  /** 把 `roles/<市场 id>/` 写进克隆目录；login 是 gh 的登录名（role.json 的 author） */
  write(repoDir: string, login: string): Promise<void>;
}

export type RolePullRequestOutcome =
  | { ok: true; url: string; login: string }
  | { ok: false; step: RolePublishStep; error: string };

/** 命令输出进错误文本前：去掉 URL 里可能带的凭据，截短 */
function tail(result: { stdout: string; stderr: string }): string {
  const text = (result.stderr || result.stdout).trim().replace(/\/\/[^/\s@]+@/g, '//***@');
  return text.length > 500 ? `…${text.slice(-500)}` : text;
}

export async function submitRolePullRequest(
  deps: RolePullRequestDeps,
  input: RolePullRequestInput
): Promise<RolePullRequestOutcome> {
  const { exec, tmpRoot } = deps;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  const { repository, marketId, version, title, body } = input;
  if (!REPOSITORY.test(repository)) {
    return { ok: false, step: 'check', error: translate('roles.publishNotConfigured') };
  }
  const repoName = repository.slice(repository.indexOf('/') + 1);
  const branch = rolePublishBranch(marketId, version);
  if (!isValidBranchName(branch)) {
    return { ok: false, step: 'check', error: translate('roles.publishVersionInvalid') };
  }
  const run = async (cmd: string, args: readonly string[], cwd: string) => {
    try {
      return await exec(cmd, args, cwd);
    } catch (error) {
      // 进程起不来（没装、cwd 不存在）或超时
      return { code: -1, stdout: '', stderr: errorCode(error) };
    }
  };
  const failed = (
    step: RolePublishStep,
    command: string,
    result: { stdout: string; stderr: string }
  ) =>
    ({
      ok: false,
      step,
      error: translate('roles.publishCommandFailed', { command, error: tail(result) }),
    }) as const;

  const ghVersion = await run('gh', ['--version'], tmpRoot);
  if (ghVersion.code !== 0)
    return { ok: false, step: 'gh', error: translate('roles.publishGhMissing') };
  const auth = await run('gh', ['auth', 'status'], tmpRoot);
  if (auth.code !== 0)
    return { ok: false, step: 'gh', error: translate('roles.publishGhLoggedOut') };
  const user = await run('gh', ['api', 'user', '--jq', '.login'], tmpRoot);
  const login = user.stdout.trim();
  if (user.code !== 0 || !LOGIN.test(login)) return failed('gh', 'gh api user', user);

  const fork = await run('gh', ['repo', 'fork', repository, '--clone=false'], tmpRoot);
  // fork 已存在也算成功
  if (fork.code !== 0 && !/already exists/i.test(`${fork.stderr}\n${fork.stdout}`)) {
    return failed('fork', 'gh repo fork', fork);
  }

  let tmp: string;
  try {
    tmp = await mkdtemp(join(tmpRoot, 'fynvra-role-publish-'));
  } catch (error) {
    return {
      ok: false,
      step: 'clone',
      error: translate('roles.publishCommandFailed', {
        command: 'mkdtemp',
        error: errorCode(error),
      }),
    };
  }
  try {
    const repoDir = join(tmp, 'repo');
    // 从上游克隆：分支基于上游最新的默认分支
    const clone = await run(
      'git',
      ['clone', '--depth', '1', `https://github.com/${repository}.git`, repoDir],
      tmp
    );
    if (clone.code !== 0) return failed('clone', 'git clone', clone);
    const checkout = await run('git', ['-C', repoDir, 'checkout', '-b', branch], tmp);
    if (checkout.code !== 0) return failed('clone', 'git checkout', checkout);

    try {
      await input.write(repoDir, login);
    } catch (error) {
      return {
        ok: false,
        step: 'write',
        error: translate('roles.publishCommandFailed', {
          command: 'write',
          error: errorCode(error),
        }),
      };
    }
    const add = await run('git', ['-C', repoDir, 'add', `roles/${marketId}`], tmp);
    if (add.code !== 0) return failed('commit', 'git add', add);
    // noreply 邮箱：不泄露作者的真实邮箱；关掉签名，避免全局配置的签名程序弹窗卡住
    const commit = await run(
      'git',
      [
        '-C',
        repoDir,
        '-c',
        `user.name=${login}`,
        '-c',
        `user.email=${login}@users.noreply.github.com`,
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-m',
        title,
      ],
      tmp
    );
    if (commit.code !== 0) return failed('commit', 'git commit', commit);

    const forkUrl = `https://github.com/${login}/${repoName}.git`;
    let push = { code: -1, stdout: '', stderr: '' };
    for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt += 1) {
      // 凭据只借 gh：先用空的 credential.helper 清掉其他助手（不弹别的凭据窗口），再用 gh 的。
      // 这条 helper 由 git 交给 sh 执行，必须是常量字符串，绝不拼接任何变量
      push = await run(
        'git',
        [
          '-C',
          repoDir,
          '-c',
          'credential.helper=',
          '-c',
          'credential.helper=!gh auth git-credential',
          'push',
          forkUrl,
          `HEAD:refs/heads/${branch}`,
        ],
        tmp
      );
      if (push.code === 0) break;
      // 刚建好的 fork 可能还没就绪，稍等重试
      if (attempt < PUSH_ATTEMPTS) await sleep(PUSH_RETRY_MS);
    }
    if (push.code !== 0) return failed('push', 'git push', push);

    const created = await run(
      'gh',
      [
        'pr',
        'create',
        '--repo',
        repository,
        '--base',
        'main',
        '--head',
        `${login}:${branch}`,
        '--title',
        title,
        '--body',
        body,
      ],
      repoDir
    );
    const url = created.code === 0 ? pullRequestUrlOf(created.stdout) : undefined;
    if (url === undefined) return failed('pr', 'gh pr create', created);
    return { ok: true, url, login };
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch((error) => {
      console.warn(`[roles] publish temp cleanup failed: ${errorCode(error)}`);
    });
  }
}
