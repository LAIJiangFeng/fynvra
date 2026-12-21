import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isValidBotId } from '@fynvra/core';
import type { Workspace, WorkspaceAddResult, WorkspaceSummary } from '@shared/types/workspace';
import { translate } from '../i18n';
import { type GitInitResult, initGitRepository } from './gitInit';
import { createGitInitWatcher } from './gitInitWatcher';
import {
  type DirectoryInspection,
  type GitRunner,
  inspectDirectory,
  runGit,
  samePath,
} from './gitRepository';
import type { SettingsFile } from './settingsFile';

export interface WorkspaceServiceOptions {
  settings: SettingsFile;
  inspect?: (dir: string, options: { plain: boolean }) => Promise<DirectoryInspection>;
  newId?: () => string;
  home?: string;
  platform?: NodeJS.Platform;
  now?: () => number;
  /** refreshVcs 写入了变化后调用（ipc 层接 workspaces:changed 广播） */
  onChanged?: () => void;
  /** 监视普通目录工作区根目录的 `.git` 出现（内置终端里 git init 后自动转为 git）；用完调 dispose() */
  watchGitInit?: boolean;
  /** initGit 用的 git 执行器（测试注入假实现） */
  run?: GitRunner;
  /** initGit 的默认提交者名（测试注入） */
  gitUserName?: () => string;
  /** 独立 Bot 私有目录根（`<userData>/bots`） */
  botsDir?: string;
}

/** 同一工作区两次 vcs 重新检测的最小间隔。 */
const VCS_RECHECK_MS = 5_000;

/** 仓库子目录：Main 先问用户挂仓库根目录（`repoRoot`），还是把子目录按普通目录挂入。 */
export type AddDirectoryResult =
  | WorkspaceAddResult
  | { ok: false; code: 'not-repo-root'; repoRoot: string; error: string };

/** 工作区注册表：数据存在 settings.json，完整路径只留在 Main，对外视图是 WorkspaceSummary。 */
export function createWorkspaceService({
  settings,
  inspect = (dir, options) => inspectDirectory(dir, options),
  newId = randomUUID,
  home = homedir(),
  platform = process.platform,
  now = Date.now,
  onChanged,
  watchGitInit = false,
  run = runGit,
  gitUserName,
  botsDir,
}: WorkspaceServiceOptions) {
  const lastChecked = new Map<string, number>();
  const gitInit = watchGitInit
    ? createGitInitWatcher((id) => {
        service.refreshVcs(id, { force: true }).catch((error) => {
          console.warn('[workspaces] vcs re-detection failed:', error);
        });
      })
    : undefined;
  const syncWatchers = () =>
    gitInit?.sync(
      new Map(
        settings
          .read()
          .workspaces.filter((workspace) => workspace.vcs === 'none' && !workspace.hidden)
          .map((workspace) => [workspace.id, workspace.repoPath])
      )
    );
  const summarize = (workspace: Workspace): WorkspaceSummary => ({
    id: workspace.id,
    name: workspace.name,
    displayPath: toDisplayPath(workspace.repoPath, home, platform),
    vcs: workspace.vcs,
    ...(workspace.defaultBranch ? { defaultBranch: workspace.defaultBranch } : {}),
    ...(workspace.hidden ? { hidden: true as const } : {}),
  });

  const service = {
    list(): WorkspaceSummary[] {
      return settings.read().workspaces.map(summarize);
    },

    /** Main 内部按 id 取完整记录（含 repoPath），不经 IPC 暴露。 */
    get(id: string): Workspace | undefined {
      return settings.read().workspaces.find((workspace) => workspace.id === id);
    },

    /** 按 Bot id 查找它的独立私有工作区 */
    findByBotId(botId: string): Workspace | undefined {
      return settings.read().workspaces.find((workspace) => workspace.botId === botId);
    },

    /** 计算 Bot 默认私有目录路径；未配置 botsDir 或 botId 非法时返回 undefined */
    defaultBotPath(botId: string): string | undefined {
      if (!botsDir || !isValidBotId(botId)) return undefined;
      return join(botsDir, botId);
    },

    /**
     * 为独立 Bot 准备私有目录与隐藏普通工作区（同一个 Bot 复用同一个，按 botId 查找）。
     * 仅默认路径缺失时用 mkdir recursive 创建，自定义私有路径不存在时不静默建目录；首次登记时广播工作区变更。
     */
    async ensureForBot(botId: string, name: string): Promise<Workspace> {
      if (!isValidBotId(botId)) throw new Error(`invalid bot id: ${botId}`);
      if (!botsDir) throw new Error('botsDir is not configured');
      const defaultPath = join(botsDir, botId);
      const existing = service.findByBotId(botId);
      if (existing) {
        if (samePath(resolve(existing.repoPath), resolve(defaultPath), platform)) {
          await mkdir(existing.repoPath, { recursive: true });
        }
        return existing;
      }
      const repoPath = defaultPath;
      await mkdir(repoPath, { recursive: true });
      const candidate: Workspace = {
        id: newId(),
        name: name.trim() || botId,
        repoPath,
        vcs: 'none',
        hidden: true,
        botId,
      };
      let resolved: Workspace | undefined;
      let created = false;
      settings.update((current) => {
        const found = current.workspaces.find((item) => item.botId === botId);
        if (found) {
          resolved = found;
          return current;
        }
        created = true;
        resolved = candidate;
        return { ...current, workspaces: [...current.workspaces, candidate] };
      });
      if (created) onChanged?.();
      return resolved ?? candidate;
    },

    /** 修改 Bot 唯一私有工作区的目录路径（保持工作区 id 不变），有变更时广播工作区变更 */
    relocateForBot(botId: string, repoPath: string): Workspace | undefined {
      if (!isValidBotId(botId)) throw new Error(`invalid bot id: ${botId}`);
      let updated: Workspace | undefined;
      const { changed } = settings.update((current) => {
        const existing = current.workspaces.find((workspace) => workspace.botId === botId);
        if (!existing) return current;
        if (samePath(resolve(existing.repoPath), resolve(repoPath), platform)) {
          updated = existing;
          return current;
        }
        updated = { ...existing, repoPath };
        return {
          ...current,
          workspaces: current.workspaces.map((workspace) =>
            workspace.id === existing.id ? (updated as Workspace) : workspace
          ),
        };
      });
      if (changed) onChanged?.();
      return updated;
    },

    /**
     * 挂入目录：git 仓库根目录是 git 工作区，其他目录（以及 `plain` 时）是普通目录；
     * 仓库子目录返回 not-repo-root。同一目录重复挂入返回已有记录（不改它的 vcs）。
     */
    async addDirectory(dir: string, { plain = false } = {}): Promise<AddDirectoryResult> {
      const inspection = await inspect(dir, { plain });
      if (!inspection.ok) return inspection;
      const existing = settings
        .read()
        .workspaces.find((workspace) => samePath(workspace.repoPath, inspection.root, platform));
      if (existing) return { ok: true, workspace: summarize(existing), created: false };

      const workspace: Workspace = {
        id: newId(),
        name: inspection.name,
        repoPath: inspection.root,
        vcs: inspection.vcs,
        ...(inspection.vcs === 'git' ? { defaultBranch: inspection.defaultBranch } : {}),
      };
      settings.update((current) => ({
        ...current,
        workspaces: [...current.workspaces, workspace],
      }));
      syncWatchers();
      return { ok: true, workspace: summarize(workspace), created: true };
    },

    /**
     * 重新检测工作区的 vcs（用户可能在挂入后 git init 或删了 .git），变了才写 settings。
     * none → git 只在目录本身是仓库根目录时；仓库子目录（not-repo-root）是用户有意按普通目录挂的，保持 none。
     * git → none 只在目录已完全不是仓库时；出错或 not-repo-root 都不动。同一工作区 5 秒内只查一次
     * （`force` 跳过节流，供 `.git` 监视器使用）。`onlyPlain` 只查根目录已有 `.git` 的普通目录工作区，
     * 其余不起 git（窗口获得焦点时用）。
     */
    async refreshVcs(id?: string, { force = false, onlyPlain = false } = {}): Promise<void> {
      const at = now();
      const due = settings
        .read()
        .workspaces.filter(
          (workspace) =>
            !workspace.hidden &&
            (id === undefined || workspace.id === id) &&
            (!onlyPlain ||
              (workspace.vcs === 'none' && existsSync(join(workspace.repoPath, '.git')))) &&
            (force || at - (lastChecked.get(workspace.id) ?? -Infinity) >= VCS_RECHECK_MS)
        );
      for (const workspace of due) lastChecked.set(workspace.id, at);
      const changes = (
        await Promise.all(
          due.map(async (workspace) => {
            const inspection = await inspect(workspace.repoPath, { plain: false });
            if (!inspection.ok || !samePath(inspection.root, workspace.repoPath, platform)) return;
            if (inspection.vcs === workspace.vcs) return;
            return {
              id: workspace.id,
              vcs: inspection.vcs,
              ...(inspection.vcs === 'git' ? { defaultBranch: inspection.defaultBranch } : {}),
            };
          })
        )
      ).filter((change) => change !== undefined);
      if (changes.length === 0) return;
      const byId = new Map(changes.map((change) => [change.id, change]));
      // 只把检测结果合进写入时的最新记录：inspect 期间别处写入的字段（如 autoCommit）不被旧对象冲掉
      settings.update((current) => ({
        ...current,
        workspaces: current.workspaces.map((workspace): Workspace => {
          const change = byId.get(workspace.id);
          if (!change) return workspace;
          const { defaultBranch: _branch, ...rest } = workspace;
          return { ...rest, ...change };
        }),
      }));
      syncWatchers();
      onChanged?.();
    },

    /**
     * 一键把普通目录工作区初始化为 git 仓库（见 gitInit.ts），成功后记 `autoCommit: true` 并转为 git 工作区。
     * 目录本来就是仓库根目录时只刷新 vcs、不打标记（那是用户自己的仓库）。
     */
    async initGit(id: string): Promise<GitInitResult> {
      const workspace = service.get(id);
      if (!workspace) return { ok: false, error: translate('common.workspaceNotFound') };
      if (workspace.vcs !== 'none') {
        return { ok: false, error: translate('workspaces.gitInitNotPlain') };
      }
      const result = await initGitRepository(workspace.repoPath, {
        run,
        platform,
        ...(gitUserName ? { userName: gitUserName } : {}),
      });
      if (!result.ok) return result;
      if (!result.alreadyRepo) {
        settings.update((current) => ({
          ...current,
          workspaces: current.workspaces.map((item) =>
            item.id === id ? { ...item, autoCommit: true } : item
          ),
        }));
      }
      await service.refreshVcs(id, { force: true });
      return result;
    },

    /** 只从列表移除，不触碰磁盘上的仓库；id 不存在时返回 false。 */
    remove(id: string): boolean {
      const { changed } = settings.update((current) => ({
        ...current,
        workspaces: current.workspaces.filter((workspace) => workspace.id !== id),
      }));
      syncWatchers();
      return changed;
    },

    /** 关闭 `.git` 监视器（应用退出时）。 */
    dispose(): void {
      gitInit?.close();
    },

    /** 测试用：当前被监视的工作区 id。 */
    watchedIds(): string[] {
      return gitInit?.watching() ?? [];
    },
  };
  syncWatchers();
  return service;
}

export type WorkspaceService = ReturnType<typeof createWorkspaceService>;

/** 展示用路径：非 Windows 下把 home 前缀缩写为 `~`（与 VS Code 的约定一致）。 */
export function toDisplayPath(path: string, home: string, platform: NodeJS.Platform): string {
  if (platform === 'win32' || !home) return path;
  if (path === home) return '~';
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}
