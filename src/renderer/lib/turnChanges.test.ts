import type { ChatToolCall } from '@shared/types/chat';
import { describe, expect, it } from 'vitest';
import {
  aggregateDirectFileChanges,
  extractTurnChanges,
  fileLanguageBadge,
  isTurnChangesEmpty,
  mergeWorkerDiffFiles,
  sameTurnChanges,
  splitDisplayPath,
} from './turnChanges';

function toolCall(id: string, name: string, patch: Partial<ChatToolCall> = {}): ChatToolCall {
  return { id, name, args: {}, status: 'done', ...patch };
}

describe('aggregateDirectFileChanges', () => {
  it('同一轮对同一文件的多次 edit 合并为一个条目并累加增删行数', () => {
    const result = aggregateDirectFileChanges([
      {
        kind: 'edit',
        path: 'src\\a.ts',
        edits: [{ oldText: 'const a = 1;', newText: 'const a = 2;\nconst b = 3;' }],
      },
      {
        kind: 'edit',
        path: 'src/a.ts',
        edits: [{ oldText: 'const c = 4;', newText: 'const c = 5;' }],
      },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]?.path).toBe('src\\a.ts');
    expect(result[0]?.diff.added).toBe(3);
    expect(result[0]?.diff.removed).toBe(2);
    expect(result[0]?.diff.lines.some((line) => line.kind === 'note')).toBe(true);
  });

  it('先 write 后 edit 同一文件且内容匹配时，直接折叠为最终全文', () => {
    const result = aggregateDirectFileChanges([
      { kind: 'write', path: 'src/b.ts', content: 'const a = 1;\nconst b = 2;\n' },
      {
        kind: 'edit',
        path: 'src/b.ts',
        edits: [{ oldText: 'const b = 2;', newText: 'const b = 20;\nconst c = 30;' }],
      },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]?.diff.added).toBe(3);
    expect(result[0]?.diff.removed).toBe(0);
    expect(result[0]?.diff.lines.map((line) => line.text)).toEqual([
      'const a = 1;',
      'const b = 20;',
      'const c = 30;',
    ]);
  });

  it('先 edit 后 write 或后续 edit 无法匹配全文时，按分段拼接', () => {
    const result = aggregateDirectFileChanges([
      { kind: 'edit', path: 'src/c.ts', edits: [{ oldText: 'old1', newText: 'new1' }] },
      { kind: 'write', path: 'src/c.ts', content: 'line1\nline2\n' },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]?.diff.added).toBe(3);
    expect(result[0]?.diff.removed).toBe(1);
    expect(result[0]?.diff.lines.some((line) => line.kind === 'note')).toBe(true);
  });
});

describe('extractTurnChanges', () => {
  it('提取已验收的 merge_worktree / open_pull_request，并忽略冲突未合并或被退回/放弃的 dispatch', () => {
    const merged = toolCall('m1', 'merge_worktree', {
      args: { dispatch_id: 'd1' },
      output: '## Merged\n- dispatch `d1` merged',
    });
    const pr = toolCall('p1', 'open_pull_request', {
      args: { dispatch_id: 'd2' },
      output: '## Pull request opened',
    });
    const conflicted = toolCall('m2', 'merge_worktree', {
      args: { dispatch_id: 'd3' },
      output: '## Not merged — conflicts, merge aborted',
    });
    const rejectedMerge = toolCall('m3', 'merge_worktree', {
      args: { dispatch_id: 'd4' },
      output: '## Merged',
    });
    const reject = toolCall('r1', 'reject_work', {
      args: { dispatch_id: 'd4', feedback: 'fix tests' },
    });
    const runningEdit = toolCall('e-run', 'edit', {
      status: 'running',
      args: { path: 'src/ignored.ts', oldText: 'a', newText: 'b' },
    });
    const errorWrite = toolCall('w-err', 'write', {
      status: 'error',
      args: { path: 'src/failed.ts', content: 'oops' },
    });

    const descriptor = extractTurnChanges([
      { toolCalls: [merged, pr, conflicted, rejectedMerge, reject, runningEdit, errorWrite] },
    ]);
    expect(descriptor.directFiles).toEqual([]);
    expect(descriptor.dispatchIds).toEqual(['d1', 'd2']);
    expect(isTurnChangesEmpty(descriptor)).toBe(false);
    expect(
      sameTurnChanges(
        descriptor,
        extractTurnChanges([{ toolCalls: [merged, pr, conflicted, rejectedMerge, reject] }])
      )
    ).toBe(true);
  });

  it('仅有未退回的 review_diff 时回退显示它，并从非 git 输出解析文件路径', () => {
    const rev1 = toolCall('rv1', 'review_diff', {
      args: { dispatch_id: 'd1' },
      output: [
        '## Diff · dispatch `d1`',
        'No git: this workspace is not a git repository, so there is no diff to show.',
        '- files reported by the worker (2): `src/a.ts`, `src/b.ts`',
      ].join('\n'),
    });
    const rev2 = toolCall('rv2', 'review_diff', {
      args: { dispatch_id: 'd2' },
      output: '## Diff · dispatch `d2`\n- files reported by the worker (1): `src/c.ts`',
    });
    const abandon = toolCall('cl1', 'cleanup_worktree', {
      args: { dispatch_id: 'd2', abandon: true },
    });

    const descriptor = extractTurnChanges([{ toolCalls: [rev1, rev2, abandon] }]);
    expect(descriptor.dispatchIds).toEqual(['d1']);
    expect(descriptor.reportedFilesByDispatch).toEqual({
      d1: ['src/a.ts', 'src/b.ts'],
    });
  });
});

describe('mergeWorkerDiffFiles', () => {
  it('按路径合并多个 dispatch patch 并保留首个出现顺序', () => {
    const patch1 = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 111..222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
    ].join('\n');
    const patch2 = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 222..333 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -5,2 +5,3 @@',
      ' const x = 1;',
      '+const y = 2;',
      ' const z = 3;',
      'diff --git a/src/b.ts b/src/b.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/b.ts',
      '@@ -0,0 +1,1 @@',
      '+export const hello = 1;',
    ].join('\n');

    const files = mergeWorkerDiffFiles([patch1, patch2]);
    expect(files.map((file) => file.path)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(files[0]?.hunks).toHaveLength(2);
    expect(files[0]?.additions).toBe(2);
    expect(files[0]?.deletions).toBe(1);
    expect(files[1]?.additions).toBe(1);
    expect(files[1]?.deletions).toBe(0);
  });
});

describe('splitDisplayPath & fileLanguageBadge', () => {
  it('兼容 Windows 路径与根目录文件', () => {
    expect(splitDisplayPath('D:\\project\\fynvra\\src\\renderer\\i18n\\zh-CN.ts')).toEqual({
      name: 'zh-CN.ts',
      dir: 'D:/project/fynvra/src/renderer/i18n/',
    });
    expect(splitDisplayPath('README.md')).toEqual({
      name: 'README.md',
      dir: '',
    });
  });

  it('识别常见语言简写标签', () => {
    expect(fileLanguageBadge('src/i18n/zh-CN.ts')).toBe('TS');
    expect(fileLanguageBadge('src/settings/AgyCliCard.tsx')).toBe('TSX');
    expect(fileLanguageBadge('package.json')).toBe('JSON');
    expect(fileLanguageBadge('Dockerfile')).toBe('DOCKER');
    expect(fileLanguageBadge('Makefile')).toBe('MAKE');
    expect(fileLanguageBadge('README')).toBeNull();
  });
});
