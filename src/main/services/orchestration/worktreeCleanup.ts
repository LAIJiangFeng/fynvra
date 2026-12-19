import type { Dirent } from 'node:fs';
import * as nodeFs from 'node:fs';
import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import {
  type Dispatch,
  type GitWorktreeManager,
  isDispatchSettled,
  type OrchestrationStore,
  type Task,
  type TaskStatus,
  type Worktree,
  type WorktreeStatus,
  workflowRunningDispatchIds,
} from '@fynvra/core';
import { errorMessage } from '@shared/guards';
import type { WorkerSessionLauncher } from './launcher';
import { isInsideDirectory } from './worktreesRoot';

/** 不能删的原因：没经 merge_worktree 合并、有未提交改动或未跟踪文件、合并之后又有新提交 */
export type MergedCleanupBlocker = 'not-merged' | 'dirty' | 'unmerged-commits';

let treeFs: typeof nodeFs | undefined;

/** 与 Node 内置 rimraf 重试的错误码一致 */
const TRANSIENT_RM_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EMFILE', 'ENFILE']);

/** 递归删除目录（只删链接本身，不跟随）；路径不存在算成功。 */
export async function removeTree(path: string): Promise<void> {
  // Electron 打过补丁的 fs 把 .asar 文件当目录，rimraf 删不掉；original-fs 是未打补丁的 fs
  treeFs ??= process.versions.electron
    ? (createRequire(import.meta.url)('original-fs') as typeof nodeFs)
    : nodeFs;
  // 会话的 dispose 已由调用方等到 worker 回执；这里重试约 5 秒，只为 Windows 上其他短暂占用
  // （杀毒软件、索引服务、刚在退出的进程）
  const started = Date.now();
  for (;;) {
    try {
      // 不用 maxRetries：rimraf 在每一层目录都重试，层层嵌套，深目录要几小时才失败
      await treeFs.promises.rm(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!TRANSIENT_RM_CODES.has(code) || Date.now() - started >= 5000) throw error;
      await new Promise((done) => setTimeout(done, 250));
    }
  }
}

/** worktree 的 `.git` 已不在（目录已删或删到一半）。 */
export async function worktreeGone(worktree: Worktree): Promise<boolean> {
  try {
    await lstat(join(worktree.path, '.git'));
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/**
 * worktree 的 git 状态；没有 `.git`（目录已不在或删到一半）时直接当作干净：检出已不存在，
 * 没有未提交改动可保护，分支上的提交仍由分支删除规则（-d / 用户确认后 -D）保护。
 */
async function worktreeStatus(
  git: GitWorktreeManager,
  worktree: Worktree,
  task?: Task
): ReturnType<GitWorktreeManager['status']> {
  if (await worktreeGone(worktree)) {
    return { ok: true, status: { dirty: false, ahead: 0, behind: 0 } };
  }
  return cleanupStatus(git, worktree, task);
}

/**
 * 清理判定用的 worktree 状态：带 PR 的任务以已推送的 headCommit 为基准，
 * ahead / behind 都为 0 即 HEAD 等于已推送提交（见 {@link mergedCleanupBlocker}）。
 */
export function cleanupStatus(
  git: GitWorktreeManager,
  worktree: Worktree,
  task: Pick<Task, 'pullRequest'> | undefined
): ReturnType<GitWorktreeManager['status']> {
  const pushed = task?.pullRequest?.headCommit;
  return pushed === undefined
    ? git.status(worktree)
    : git.status({ path: worktree.path, baseRef: pushed, baseCommit: pushed });
}

export type MergedCleanupResult =
  | { removed: true }
  | { removed: false; reason: 'no-worktree' | MergedCleanupBlocker }
  | { removed: false; reason: 'failed'; error: string };

/**
 * 归档时能不能删 worker 的 worktree：任务经 merge_worktree 合并过（completed），git 也确认干净、
 * 没有合并之后的新提交（相对基准分支当前位置 ahead 为 0）。能删返回 null。
 * `pullRequest`：任务经 open_pull_request 完成，`status` 相对已推送提交（{@link cleanupStatus}），
 * HEAD 必须正好等于它。
 */
export function mergedCleanupBlocker(
  taskStatus: TaskStatus | undefined,
  status: WorktreeStatus,
  pullRequest = false
): MergedCleanupBlocker | null {
  if (taskStatus !== 'completed') return 'not-merged';
  if (status.dirty) return 'dirty';
  if (pullRequest) return status.ahead > 0 || status.behind > 0 ? 'unmerged-commits' : null;
  return status.ahead > 0 ? 'unmerged-commits' : null;
}

export interface MergedCleanupDeps {
  store: OrchestrationStore;
  git: GitWorktreeManager;
  launcher: WorkerSessionLauncher;
  repoPath: string;
}

/**
 * 删掉 dispatch 的 worktree 与分支，前提是已合并且干净（{@link mergedCleanupBlocker}）；否则原样保留。
 * 目录用 Node 的 rm 删（只删 junction/符号链接本身，不进入指向的目录），再 `git worktree prune`：
 * 装过依赖的 worktree 上 `git worktree remove` 要半分钟，rm 只要几秒。先停 worker 再删。
 */
export async function cleanupMergedWorktree(
  deps: MergedCleanupDeps,
  dispatch: Dispatch | undefined
): Promise<MergedCleanupResult> {
  const worktree = dispatch && deps.store.worktrees.get(dispatch.worktreeId);
  if (dispatch === undefined || worktree === undefined) {
    return { removed: false, reason: 'no-worktree' };
  }
  const task = deps.store.tasks.get(dispatch.taskId);
  const status = await worktreeStatus(deps.git, worktree, task);
  if (!status.ok) return { removed: false, reason: 'failed', error: status.error };
  const blocker = mergedCleanupBlocker(
    task?.status,
    status.status,
    task?.pullRequest !== undefined
  );
  if (blocker !== null) return { removed: false, reason: blocker };

  if (resolve(worktree.path) === resolve(deps.repoPath)) {
    return { removed: false, reason: 'failed', error: 'refusing to delete the repository itself' };
  }
  // 先停 worker：它的进程可能还占着 worktree 里的文件
  await deps.launcher.disposeSession(dispatch.workerSessionId).catch(() => undefined);
  try {
    await removeTree(worktree.path);
  } catch (error) {
    return { removed: false, reason: 'failed', error: errorMessage(error) };
  }
  const pruned = await deps.git.prune(deps.repoPath);
  if (!pruned.ok) return { removed: false, reason: 'failed', error: pruned.error };
  deps.store.worktrees.delete(worktree.id);
  // PR 未合并，本地分支保留；其余用 -d，git 再确认一次分支已合并进当前检出的分支
  if (task?.pullRequest === undefined) {
    await deps.git.deleteBranch({ repoPath: deps.repoPath, branch: worktree.branch });
  }
  return { removed: true };
}

/**
 * 删除会话（本身没在运行）时它的 worktree：'none' 没有；'clean' 已合并且干净；
 * 任务还在进行时：'handed-off' 任务已由别的会话在做（只删记录、不动 worktree）；
 * 'stopped' 它是 worker 已停的当前尝试（确认后放弃任务）；'busy' 同一工作流任务还有其他份在运行；
 * 否则是挡住的原因
 */
export type SessionWorktreeCheck =
  | 'none'
  | 'clean'
  | 'handed-off'
  | 'stopped'
  | 'busy'
  | MergedCleanupBlocker;

/** 任务还在进行时，这个会话的尝试的处境（调用方已确认会话本身没在运行） */
function activeTaskCheck(
  store: OrchestrationStore,
  task: Task,
  dispatch: Dispatch
): 'handed-off' | 'stopped' | 'busy' {
  if (task.workflow !== undefined) {
    const running = workflowRunningDispatchIds(task.workflow);
    // 不在运行中的份里：工作流由引擎推进（含无份运行的间隙），不靠这个会话
    if (!running.includes(dispatch.id)) return 'handed-off';
    return running.length === 1 ? 'stopped' : 'busy';
  }
  const current =
    store.activeDispatch(task.id) ??
    store.dispatches.list((entry) => entry.taskId === task.id).at(-1);
  if (current?.id === dispatch.id && !isDispatchSettled(dispatch)) return 'stopped';
  const othersWorking = store.dispatches
    .list((entry) => entry.taskId === task.id)
    .some(
      (entry) => entry.workerSessionId !== dispatch.workerSessionId && !isDispatchSettled(entry)
    );
  return othersWorking ? 'handed-off' : 'stopped';
}

/** 'stopped' 时放弃任务要用的尝试：运行中的工作流份用自己，否则用任务当前的尝试（同 host 的 resolveCurrent） */
export function abandonTarget(store: OrchestrationStore, task: Task, dispatch: Dispatch): Dispatch {
  if (task.workflow && workflowRunningDispatchIds(task.workflow).includes(dispatch.id)) {
    return dispatch;
  }
  return (
    store.activeDispatch(task.id) ??
    store.dispatches.list((entry) => entry.taskId === task.id).at(-1) ??
    dispatch
  );
}

export async function checkSessionWorktree(
  deps: Pick<MergedCleanupDeps, 'store' | 'git'>,
  dispatch: Dispatch | undefined
): Promise<SessionWorktreeCheck | { error: string }> {
  const worktree = dispatch && deps.store.worktrees.get(dispatch.worktreeId);
  if (dispatch === undefined || worktree === undefined) return 'none';
  const task = deps.store.tasks.get(dispatch.taskId);
  if (task?.status === 'todo' || task?.status === 'in-progress') {
    return activeTaskCheck(deps.store, task, dispatch);
  }
  const status = await worktreeStatus(deps.git, worktree, task);
  if (!status.ok) return { error: status.error };
  return (
    mergedCleanupBlocker(task?.status, status.status, task?.pullRequest !== undefined) ?? 'clean'
  );
}

/**
 * 删 worktree 目录之前：先删掉里面所有符号链接 / junction 本身，绝不进入或删除它们指向的目录。
 * 递归删除曾跟随 node_modules junction 删掉主仓库的文件。目录不存在时什么都不做。
 * `keepInside`：只删最终目标不在它之内的链接（指向外面、指向它本身或悬空的），指向内部的保留。
 */
export async function unlinkLinksIn(
  dir: string,
  options: { keepInside?: string } = {}
): Promise<void> {
  const { keepInside } = options;
  let root: string | undefined;
  if (keepInside !== undefined) {
    try {
      root = await realpath(keepInside);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
  await unlinkLinksUnder(dir, root);
}

async function unlinkLinksUnder(dir: string, root: string | undefined): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    // 目录项自带类型（junction 也报为链接），省掉逐项 lstat；类型未知时才 lstat
    const known = entry.isSymbolicLink() || entry.isDirectory() || entry.isFile();
    const info = known ? entry : await lstat(path);
    if (info.isSymbolicLink()) {
      if (root !== undefined && (await linksStrictlyInside(path, root))) continue;
      // Windows 的目录链接有时 unlink 不了，换 rmdir；两者都只删链接本身
      await unlink(path).catch(() => rmdir(path));
    } else if (info.isDirectory()) {
      await unlinkLinksUnder(path, root);
    }
  }
}

/** 链接的最终目标严格位于 `root` 之内；解析失败（悬空）算不在。 */
async function linksStrictlyInside(link: string, root: string): Promise<boolean> {
  const target = await realpath(link).catch(() => undefined);
  return (
    target !== undefined && isInsideDirectory(target, root) && !isInsideDirectory(root, target)
  );
}
