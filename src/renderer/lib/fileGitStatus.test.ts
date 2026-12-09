import { describe, expect, it } from 'vitest';
import { buildFileTree } from '../components/orchestration/fileTree';
import {
  aggregateDiffTreeFolderStatus,
  buildGitStatusIndex,
  resolveEntryGitLineStat,
  resolveEntryGitStatus,
} from './fileGitStatus';

describe('fileGitStatus', () => {
  it('解析文件自身状态与父目录单状态/混合状态聚合', () => {
    const index = buildGitStatusIndex({
      files: {
        'src/main/supervisor.ts': 'modified',
        'src/main/newFile.ts': 'added',
        'src/shared/onlyNew.ts': 'added',
        'src/utils/a.ts': 'untracked',
        'src/utils/b.ts': 'untracked',
        'src/broken/bad.ts': 'conflicted',
        'src/broken/ok.ts': 'modified',
      },
      untrackedDirs: [],
    });

    expect(resolveEntryGitStatus(index, 'src/main/supervisor.ts', 'file')).toBe('modified');
    // added + modified 混合 -> modified
    expect(resolveEntryGitStatus(index, 'src/main', 'directory')).toBe('modified');
    // 全 added -> added
    expect(resolveEntryGitStatus(index, 'src/shared', 'directory')).toBe('added');
    // 全 untracked -> untracked
    expect(resolveEntryGitStatus(index, 'src/utils', 'directory')).toBe('untracked');
    // 任一冲突 -> conflicted
    expect(resolveEntryGitStatus(index, 'src/broken', 'directory')).toBe('conflicted');
    // 根下 src 汇总含 conflicted -> conflicted
    expect(resolveEntryGitStatus(index, 'src', 'directory')).toBe('conflicted');
    // 未改动目录返回 undefined
    expect(resolveEntryGitStatus(index, 'docs', 'directory')).toBeUndefined();
    expect(resolveEntryGitStatus(index, 'README.md', 'file')).toBeUndefined();
  });

  it('整目录未跟踪时，展开后的任意深度子文件与子目录自动继承 untracked', () => {
    const index = buildGitStatusIndex({
      files: {
        'src/shared/constants.ts': 'modified',
      },
      untrackedDirs: ['src/shared/agy'],
    });

    expect(resolveEntryGitStatus(index, 'src/shared/agy', 'directory')).toBe('untracked');
    expect(resolveEntryGitStatus(index, 'src/shared/agy/catalog.ts', 'file')).toBe('untracked');
    expect(resolveEntryGitStatus(index, 'src/shared/agy/sub', 'directory')).toBe('untracked');
    expect(resolveEntryGitStatus(index, 'src/shared/agy/sub/deep.ts', 'file')).toBe('untracked');
    // 父级 src/shared 同时有 modified 和 untracked -> modified
    expect(resolveEntryGitStatus(index, 'src/shared', 'directory')).toBe('modified');
  });

  it('汇总 ChangesView 目录节点状态：全 added 时返回 added，其余返回 modified', () => {
    const addedTree = buildFileTree([
      {
        path: 'src/agy/a.ts',
        status: 'added',
        binary: false,
        meta: [],
        hunks: [],
        additions: 1,
        deletions: 0,
      },
      {
        path: 'src/agy/sub/b.ts',
        status: 'added',
        binary: false,
        meta: [],
        hunks: [],
        additions: 2,
        deletions: 0,
      },
    ]);
    const mixedTree = buildFileTree([
      {
        path: 'src/agy/a.ts',
        status: 'added',
        binary: false,
        meta: [],
        hunks: [],
        additions: 1,
        deletions: 0,
      },
      {
        path: 'src/agy/b.ts',
        status: 'modified',
        binary: false,
        meta: [],
        hunks: [],
        additions: 1,
        deletions: 1,
      },
    ]);

    expect(aggregateDiffTreeFolderStatus(addedTree)).toBe('added');
    expect(aggregateDiffTreeFolderStatus(mixedTree)).toBe('modified');
  });

  it('解析文件的 Git 行数统计并规范化路径', () => {
    const index = buildGitStatusIndex({
      files: { 'src/a.ts': 'modified' },
      untrackedDirs: [],
      stats: {
        'src\\a.ts': { added: 13, removed: 2 },
        'src/new.ts': { added: 42, removed: 0 },
      },
    });
    expect(resolveEntryGitLineStat(index, 'src/a.ts')).toEqual({ added: 13, removed: 2 });
    expect(resolveEntryGitLineStat(index, 'src/new.ts')).toEqual({ added: 42, removed: 0 });
    expect(resolveEntryGitLineStat(index, 'src/other.ts')).toBeUndefined();
  });
});
