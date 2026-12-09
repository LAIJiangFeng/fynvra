import type { FileGitLineStat, FileGitStatus, WorkspaceFileEntry } from '@shared/types/files';
import type { DiffFileStatus } from '../components/orchestration/diff';
import type { FileTreeNode } from '../components/orchestration/fileTree';

export interface GitStatusMark {
  letter: string;
  className: string;
}

/** Git 状态字母与着色；语义上复用并扩展变更树 STATUS_MARK 的色板 */
export const FILE_GIT_STATUS_MARK: Record<FileGitStatus, GitStatusMark> = {
  added: { letter: 'A', className: 'text-emerald-600 dark:text-emerald-400' },
  untracked: { letter: 'U', className: 'text-emerald-600 dark:text-emerald-400' },
  modified: { letter: 'M', className: 'text-amber-600 dark:text-amber-400' },
  deleted: { letter: 'D', className: 'text-red-600 dark:text-red-400' },
  conflicted: { letter: '!', className: 'text-red-600 dark:text-red-400' },
  renamed: { letter: 'R', className: 'text-sky-600 dark:text-sky-400' },
  copied: { letter: 'C', className: 'text-sky-600 dark:text-sky-400' },
};

export interface GitStatusIndex {
  direct: ReadonlyMap<string, FileGitStatus>;
  folders: ReadonlyMap<string, FileGitStatus>;
  untrackedDirs: ReadonlySet<string>;
  stats: ReadonlyMap<string, FileGitLineStat>;
}

export const EMPTY_GIT_STATUS_INDEX: GitStatusIndex = {
  direct: new Map(),
  folders: new Map(),
  untrackedDirs: new Set(),
  stats: new Map(),
};

function folderContribution(status: FileGitStatus): FileGitStatus {
  if (status === 'conflicted' || status === 'untracked' || status === 'added') return status;
  return 'modified';
}

function mergeFolderStatus(prev: FileGitStatus | undefined, next: FileGitStatus): FileGitStatus {
  if (!prev) return next;
  if (prev === 'conflicted' || next === 'conflicted') return 'conflicted';
  if (prev === next) return prev;
  return 'modified';
}

function propagateToAncestors(
  folders: Map<string, FileGitStatus>,
  path: string,
  contribution: FileGitStatus
): void {
  let slash = path.lastIndexOf('/');
  while (slash > 0) {
    const dir = path.slice(0, slash);
    folders.set(dir, mergeFolderStatus(folders.get(dir), contribution));
    slash = dir.lastIndexOf('/');
  }
}

/** 根据后端返回的工作区 Git 状态构建路径查找与目录聚合索引 */
export function buildGitStatusIndex(input: {
  files: Record<string, FileGitStatus>;
  untrackedDirs: readonly string[];
  stats?: Record<string, FileGitLineStat>;
}): GitStatusIndex {
  const direct = new Map<string, FileGitStatus>();
  const folders = new Map<string, FileGitStatus>();
  const untrackedDirs = new Set<string>();
  const stats = new Map<string, FileGitLineStat>();

  for (const [rawPath, status] of Object.entries(input.files)) {
    const path = rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!path) continue;
    direct.set(path, status);
    propagateToAncestors(folders, path, folderContribution(status));
  }

  for (const rawDir of input.untrackedDirs) {
    const dir = rawDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!dir) continue;
    untrackedDirs.add(dir);
    direct.set(dir, 'untracked');
    propagateToAncestors(folders, dir, 'untracked');
  }

  if (input.stats) {
    for (const [rawPath, stat] of Object.entries(input.stats)) {
      const path = rawPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      if (!path) continue;
      stats.set(path, stat);
    }
  }

  return { direct, folders, untrackedDirs, stats };
}

/** 查询文件相对路径的 Git 增删行数统计 */
export function resolveEntryGitLineStat(
  index: GitStatusIndex,
  relativePath: string
): FileGitLineStat | undefined {
  const path = relativePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  return path ? index.stats.get(path) : undefined;
}

/** 解析文件树某一行条目应展示的 Git 状态 */
export function resolveEntryGitStatus(
  index: GitStatusIndex,
  relativePath: string,
  kind: WorkspaceFileEntry['kind']
): FileGitStatus | undefined {
  const directStatus = index.direct.get(relativePath);
  if (directStatus) return directStatus;

  if (kind === 'directory') {
    const folderStatus = index.folders.get(relativePath);
    if (folderStatus) return folderStatus;
  }

  if (index.untrackedDirs.size === 0) return undefined;
  let slash = relativePath.lastIndexOf('/');
  while (slash > 0) {
    const ancestor = relativePath.slice(0, slash);
    if (index.untrackedDirs.has(ancestor)) return 'untracked';
    slash = ancestor.lastIndexOf('/');
  }
  return undefined;
}

/** 汇总 ChangesView 变更目录子树的状态：全新增显示 added（绿），其余显示 modified（琥珀） */
export function aggregateDiffTreeFolderStatus(nodes: readonly FileTreeNode[]): DiffFileStatus {
  let hasFile = false;
  let allAdded = true;
  const visit = (list: readonly FileTreeNode[]) => {
    for (const node of list) {
      if (node.kind === 'file') {
        hasFile = true;
        if (node.file.status !== 'added') allAdded = false;
      } else {
        visit(node.children);
      }
      if (!allAdded) return;
    }
  };
  visit(nodes);
  return hasFile && allAdded ? 'added' : 'modified';
}
