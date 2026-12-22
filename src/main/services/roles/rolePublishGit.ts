// 「发布到市场」的 gh / git 流程（ARCHITECTURE「角色市场 · 发布」）：检查上游仓库权限，有写权限时直推上游，
// 否则 fork 注册表仓库并确认 fork → 从上游浅克隆到临时目录 → 建分支 → 写入 roles/<市场 id>/ → 提交 → 推送 → gh pr create。
// 所有命令都以参数数组执行（execFile，不经 shell），cwd 一律是专属的空工作目录：Windows 找可执行文件时会先查 cwd，
// 克隆下来的上游内容不可信，绝不当 cwd。工作目录和克隆目录成功失败都清理。
import { execFile } from 'node:child_process';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExecFn } from '@fynvra/core';
import type { RolePublishErrorCode, RolePublishStep } from '@shared/types/roleMarket';
import { translate } from '../../i18n';
import { savedCommandEnvironment } from '../commandNetwork';
import { GIT_TIMEOUT_MS } from '../orchestration/nodeExec';
import { isValidBranchName, pullRequestUrlOf } from '../orchestration/pullRequest';
import { errorCode } from '../plugins/market';

/** 注册表仓库 `owner/name` */
const REPOSITORY = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
/** GitHub 登录名：字母数字和单个 `-`，不以 `-` 开头或结尾，≤ 39 */
const LOGIN = /^(?=.{1,39}$)[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;
const PUSH_ATTEMPTS = 3;
const PUSH_RETRY_MS = 3000;
/** 对上游具备写权限的 GitHub 仓库权限级别 */
const DIRECT_PUSH_PERMISSIONS = new Set(['ADMIN', 'MAINTAIN', 'WRITE']);

export function isRoleRegistryRepository(value: string): boolean {
  return REPOSITORY.test(value);
}

/** 分支名：`role/<市场 id>-<版本>-<随机后缀>`，只留 `[A-Za-z0-9._/-]`；后缀让同一版本重试时不撞上次的分支 */
export function rolePublishBranch(marketId: string, version: string, suffix: string): string {
  return `role/${marketId}-${version}-${suffix}`.replace(/[^A-Za-z0-9._/-]/g, '-');
}

type ExecResult = Awaited<ReturnType<ExecFn>>;

/** 同 ExecFn，另可给这条命令追加环境变量（提交身份） */
export type RolePublishExec = (
  cmd: string,
  args: readonly string[],
  cwd: string,
  env?: Readonly<Record<string, string>>
) => Promise<ExecResult>;

/** 生产用：同编排的 nodeExec（execFile，非零退出码照常 resolve，起不来或超时 reject），多一个 env 参数 */
export const rolePublishExec: RolePublishExec = (cmd, args, cwd, env) =>
  new Promise((resolve, reject) => {
    execFile(
      cmd,
      [...args],
      {
        cwd,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
        env: {
          ...savedCommandEnvironment(),
          GIT_TERMINAL_PROMPT: '0',
          GH_PROMPT_DISABLED: '1',
          ...env,
        },
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') reject(error);
        else resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
      }
    );
  });

export interface RolePullRequestDeps {
  exec: RolePublishExec;
  /** 临时目录的父目录（生产为 os.tmpdir()） */
  tmpRoot: string;
  /** 分支名的 6 位 hex 后缀 */
  randomHex: () => string;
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
  /** 把 `roles/<市场 id>/` 写进克隆目录；login 是 gh 的登录名（role.json 的 author）。抛出 RolePublishWriteError 给出错误码 */
  write(repoDir: string, login: string): Promise<void>;
}

export type RolePullRequestOutcome =
  | { ok: true; url: string; login: string }
  | { ok: false; step: RolePublishStep; error: string; code?: RolePublishErrorCode };

/** write 回调里可预期的失败 */
export class RolePublishWriteError extends Error {
  constructor(readonly code: 'manifestInvalid' | 'notAFile') {
    super(code);
  }
}

const WRITE_ERROR_TEXT = {
  manifestInvalid: 'roles.publishManifestInvalid',
  notAFile: 'roles.publishNotAFile',
} as const;

/** 命令输出进错误文本前：去掉 URL 里可能带的凭据，截短 */
function tail(result: { stdout: string; stderr: string }): string {
  const text = (result.stderr || result.stdout).trim().replace(/\/\/[^/\s@]+@/g, '//***@');
  return text.length > 500 ? `…${text.slice(-500)}` : text;
}

/** lstat；不存在时为 null */
async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * 克隆来的上游内容不可信：写入前逐级确认 roles、roles/<id>、roles/<id>/skills 是真目录，role.json 是普通文件（都可不存在）。
 * 任何一级是链接就拒绝，免得 rm / writeFile 跟着链接改到临时目录以外。
 */
export async function isSafeRoleDir(repoDir: string, marketId: string): Promise<boolean> {
  const isDirOrMissing = async (dir: string) => {
    const stat = await lstatOrNull(dir);
    return stat === null ? null : !stat.isSymbolicLink() && stat.isDirectory();
  };
  for (const dir of [join(repoDir, 'roles'), join(repoDir, 'roles', marketId)]) {
    const ok = await isDirOrMissing(dir);
    // 上一级不存在，下面的都不存在
    if (ok === null) return true;
    if (!ok) return false;
  }
  // skills 不存在时仍要看 role.json
  if ((await isDirOrMissing(join(repoDir, 'roles', marketId, 'skills'))) === false) return false;
  const manifest = await lstatOrNull(join(repoDir, 'roles', marketId, 'role.json'));
  return manifest === null || (!manifest.isSymbolicLink() && manifest.isFile());
}

/** 上游已有的 roles/<id>/role.json 的作者；没有为 null，读不懂为空串（按别人的处理） */
async function upstreamAuthor(repoDir: string, marketId: string): Promise<string | null> {
  let text: string;
  try {
    text = await readFile(join(repoDir, 'roles', marketId, 'role.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const author = (JSON.parse(text) as { author?: unknown }).author;
    return typeof author === 'string' ? author : '';
  } catch {
    return '';
  }
}

/** `gh repo view --json parent,nameWithOwner` 的输出：是上游的 fork 时返回 fork 的全名 */
export function forkNameOf(output: string, repository: string): string | null {
  try {
    const view = JSON.parse(output) as {
      nameWithOwner?: unknown;
      parent?: { name?: unknown; owner?: { login?: unknown } } | null;
    };
    const parent = view.parent;
    const parentName =
      parent && typeof parent.name === 'string' && typeof parent.owner?.login === 'string'
        ? `${parent.owner.login}/${parent.name}`
        : null;
    if (parentName === null || parentName.toLowerCase() !== repository.toLowerCase()) return null;
    return typeof view.nameWithOwner === 'string' && REPOSITORY.test(view.nameWithOwner)
      ? view.nameWithOwner
      : null;
  } catch {
    return null;
  }
}

export async function submitRolePullRequest(
  deps: RolePullRequestDeps,
  input: RolePullRequestInput
): Promise<RolePullRequestOutcome> {
  const { exec, tmpRoot } = deps;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  const { repository, marketId, version, title, body } = input;
  if (!REPOSITORY.test(repository)) {
    return {
      ok: false,
      step: 'check',
      code: 'notConfigured',
      error: translate('roles.publishNotConfigured'),
    };
  }
  const repoName = repository.slice(repository.indexOf('/') + 1);
  const branch = rolePublishBranch(marketId, version, deps.randomHex());
  if (!isValidBranchName(branch)) {
    return { ok: false, step: 'check', error: translate('roles.publishVersionInvalid') };
  }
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

  // 专属的空工作目录：所有 gh / git 命令的 cwd
  let work: string;
  try {
    work = await mkdtemp(join(tmpRoot, 'fynvra-role-publish-'));
  } catch (error) {
    return failed('check', 'mkdtemp', { stdout: '', stderr: errorCode(error) });
  }
  let cloneRoot: string | null = null;
  const run = async (
    cmd: string,
    args: readonly string[],
    env?: Readonly<Record<string, string>>
  ) => {
    try {
      return await exec(cmd, args, work, env);
    } catch (error) {
      // 进程起不来（没装、cwd 不存在）或超时
      return { code: -1, stdout: '', stderr: errorCode(error) };
    }
  };
  try {
    const ghVersion = await run('gh', ['--version']);
    if (ghVersion.code !== 0) {
      return {
        ok: false,
        step: 'gh',
        code: 'ghMissing',
        error: translate('roles.publishGhMissing'),
      };
    }
    const auth = await run('gh', ['auth', 'status', '--hostname', 'github.com']);
    if (auth.code !== 0) {
      return {
        ok: false,
        step: 'gh',
        code: 'ghLoggedOut',
        error: translate('roles.publishGhLoggedOut'),
      };
    }
    const user = await run('gh', ['api', 'user', '--jq', '.login']);
    const login = user.stdout.trim();
    if (user.code !== 0 || !LOGIN.test(login)) return failed('gh', 'gh api user', user);

    // 对上游仓库有写权限时直接推分支到上游；其他结果（READ / TRIAGE / 空 / 命令失败）照旧走 fork
    const permission = await run('gh', [
      'repo',
      'view',
      repository,
      '--json',
      'viewerPermission',
      '--jq',
      '.viewerPermission',
    ]);
    const directPush =
      permission.code === 0 && DIRECT_PUSH_PERMISSIONS.has(permission.stdout.trim());

    let pushTarget = `https://github.com/${repository}.git`;
    let prHead = branch;
    if (!directPush) {
      const fork = await run('gh', ['repo', 'fork', repository, '--clone=false']);
      // fork 已存在也算成功
      if (fork.code !== 0 && !/already exists/i.test(`${fork.stderr}\n${fork.stdout}`)) {
        return failed('fork', 'gh repo fork', fork);
      }
      // 确认 <login>/<仓库名> 确实是上游的 fork，不是同名的别的仓库
      const expected = `${login}/${repoName}`;
      const view = await run('gh', ['repo', 'view', expected, '--json', 'parent,nameWithOwner']);
      if (view.code !== 0) return failed('fork', 'gh repo view', view);
      const forkName = forkNameOf(view.stdout, repository);
      if (forkName === null) {
        return {
          ok: false,
          step: 'fork',
          code: 'notFork',
          error: translate('roles.publishNotFork', { repo: expected }),
        };
      }
      pushTarget = `https://github.com/${forkName}.git`;
      prHead = `${forkName.slice(0, forkName.indexOf('/'))}:${branch}`;
    }

    try {
      cloneRoot = await mkdtemp(join(tmpRoot, 'fynvra-role-clone-'));
    } catch (error) {
      return failed('clone', 'mkdtemp', { stdout: '', stderr: errorCode(error) });
    }
    const repoDir = join(cloneRoot, 'repo');
    // 从上游克隆：分支基于上游最新的默认分支；不还原符号链接
    const clone = await run('git', [
      'clone',
      '-c',
      'core.symlinks=false',
      '--depth',
      '1',
      `https://github.com/${repository}.git`,
      repoDir,
    ]);
    if (clone.code !== 0) return failed('clone', 'git clone', clone);
    const checkout = await run('git', ['-C', repoDir, 'checkout', '-b', branch]);
    if (checkout.code !== 0) return failed('clone', 'git checkout', checkout);

    try {
      if (!(await isSafeRoleDir(repoDir, marketId))) {
        return {
          ok: false,
          step: 'write',
          code: 'unsafeClone',
          error: translate('roles.publishUnsafeClone'),
        };
      }
      // 不向别人的角色开 PR：上游已有这个 id 时，作者必须是当前登录名（GitHub 登录名不分大小写）
      const author = await upstreamAuthor(repoDir, marketId);
      if (author !== null && author.toLowerCase() !== login.toLowerCase()) {
        return {
          ok: false,
          step: 'write',
          code: 'otherAuthor',
          error: translate('roles.publishOtherAuthor'),
        };
      }
      await input.write(repoDir, login);
    } catch (error) {
      if (error instanceof RolePublishWriteError) {
        return {
          ok: false,
          step: 'write',
          code: error.code,
          error: translate(WRITE_ERROR_TEXT[error.code]),
        };
      }
      return failed('write', 'write', { stdout: '', stderr: errorCode(error) });
    }
    const add = await run('git', ['-C', repoDir, 'add', '--all', '--', `roles/${marketId}`]);
    if (add.code !== 0) return failed('commit', 'git add', add);
    // 提交身份用 noreply：环境变量覆盖全局的 user / author / committer 配置和用户自己的 GIT_* 变量，
    // 不泄露真实邮箱；关掉签名，避免全局配置的签名程序弹窗卡住
    const email = `${login}@users.noreply.github.com`;
    const commit = await run(
      'git',
      ['-C', repoDir, '-c', 'commit.gpgsign=false', 'commit', '-m', title],
      {
        GIT_AUTHOR_NAME: login,
        GIT_AUTHOR_EMAIL: email,
        GIT_COMMITTER_NAME: login,
        GIT_COMMITTER_EMAIL: email,
      }
    );
    if (commit.code !== 0) return failed('commit', 'git commit', commit);

    let push = { code: -1, stdout: '', stderr: '' };
    for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt += 1) {
      // 凭据只借 gh：先用空的 credential.helper 清掉其他助手（不弹别的凭据窗口），再用 gh 的。
      // 这条 helper 由 git 交给 sh 执行，必须是常量字符串，绝不拼接任何变量
      push = await run('git', [
        '-C',
        repoDir,
        '-c',
        'credential.helper=',
        '-c',
        'credential.helper=!gh auth git-credential',
        'push',
        pushTarget,
        `HEAD:refs/heads/${branch}`,
      ]);
      if (push.code === 0) break;
      // 刚建好的 fork 可能还没就绪，稍等重试
      if (attempt < PUSH_ATTEMPTS) await sleep(PUSH_RETRY_MS);
    }
    if (push.code !== 0) return failed('push', 'git push', push);

    // 不传 --base：用上游的默认分支（克隆的也是它）
    const created = await run('gh', [
      'pr',
      'create',
      '--repo',
      repository,
      '--head',
      prHead,
      '--title',
      title,
      '--body',
      body,
    ]);
    const url = created.code === 0 ? pullRequestUrlOf(created.stdout) : undefined;
    if (url === undefined) {
      if (/already exists/i.test(`${created.stderr}\n${created.stdout}`)) {
        return {
          ok: false,
          step: 'pr',
          code: 'prExists',
          error: translate('roles.publishPrExists'),
        };
      }
      return failed('pr', 'gh pr create', created);
    }
    return { ok: true, url, login };
  } finally {
    for (const dir of [cloneRoot, work]) {
      if (dir === null) continue;
      await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch((error) => {
        console.warn(`[roles] publish temp cleanup failed: ${errorCode(error)}`);
      });
    }
  }
}
