import { describe, expect, it } from 'vitest';
import { buildIndexText } from './indexText';
import { jaccard, rankDocs, tokenize } from './search';
import type { MemoryRow } from './store';

describe('tokenize', () => {
  it('英文数字按单词转小写，中日韩按二元组，单字取单字', () => {
    expect(tokenize('Run pnpm Test-2 now')).toEqual(['run', 'pnpm', 'test', '2', 'now']);
    expect(tokenize('先跑测试')).toEqual(['先跑', '跑测', '测试']);
    expect(tokenize('用 pnpm 跑')).toEqual(['用', 'pnpm', '跑']);
    expect(tokenize('ＡＢＣ')).toEqual(['abc']);
  });
});

describe('jaccard', () => {
  it('token 集合相似度', () => {
    expect(jaccard('run pnpm test', 'run pnpm test')).toBe(1);
    expect(jaccard('a b', 'c d')).toBe(0);
    expect(jaccard('提交前跑测试', '提交前先跑测试')).toBeGreaterThanOrEqual(0.5);
    expect(jaccard('', '')).toBe(0);
  });
});

describe('rankDocs', () => {
  const docs = [
    { id: 1, content: '提交前必须跑 pnpm test', category: 'rule', files: [] },
    {
      id: 2,
      content: 'The build output lives in dist',
      category: 'architecture',
      files: ['vite.config.ts'],
    },
    { id: 3, content: '数据库迁移脚本在 migrations 目录', category: 'architecture', files: [] },
  ];

  it('中英文关键词都能命中，按得分排序，没命中不返回', () => {
    expect(rankDocs(docs, '测试').map((hit) => hit.id)).toEqual([]);
    expect(rankDocs(docs, '跑 pnpm').map((hit) => hit.id)).toEqual([1]);
    expect(rankDocs(docs, '迁移脚本').map((hit) => hit.id)).toEqual([3]);
    expect(rankDocs(docs, 'BUILD dist').map((hit) => hit.id)).toEqual([2]);
    expect(rankDocs(docs, 'vite').map((hit) => hit.id)).toEqual([2]);
    expect(
      rankDocs(docs, 'architecture')
        .map((hit) => hit.id)
        .sort()
    ).toEqual([2, 3]);
    expect(rankDocs(docs, '   ')).toEqual([]);
  });
});

function row(id: number, extra: Partial<MemoryRow> = {}): MemoryRow {
  return {
    id,
    project_key: 'k',
    category: 'rule',
    content: `entry ${id}`,
    content_hash: `h${id}`,
    status: 'active',
    pinned: 0,
    source_kind: 'agent',
    source_session_id: null,
    source_task_id: null,
    source_workspace_id: null,
    source_title: null,
    evidence: null,
    files: '[]',
    created_at: 0,
    updated_at: id,
    last_used_at: null,
    use_count: 0,
    flagged_at: null,
    flag_note: null,
    flagged_by_session: null,
    disabled_reason: null,
    status_changed_at: null,
    promoted_at: null,
    consolidated_into: null,
    ...extra,
  };
}

describe('buildIndexText', () => {
  it('仅列 active 的固定规则，按最近时间排序，换行转为空格', () => {
    const text = buildIndexText([
      row(1, { category: 'pitfall', pinned: 1 }),
      row(2, { category: 'rule', pinned: 1, updated_at: 5 }),
      row(3, {
        category: 'rule',
        pinned: 1,
        updated_at: 1,
        last_used_at: 50,
        content: 'line1\nline2',
        flagged_at: 7,
      }),
      row(4, { category: 'reference', pinned: 1 }),
      row(5, { status: 'disabled', pinned: 1 }),
      row(6, { category: 'rule' }),
    ]);
    expect(text.split('\n')).toEqual([
      '- #3 [rule] line1 line2 (reported outdated)',
      '- #2 [rule] entry 2',
    ]);
  });

  it('每行最多 150 字正文，总索引不超过 8 行、1000 字', () => {
    const long = buildIndexText([row(1, { pinned: 1, content: '长'.repeat(300) })]);
    expect(long).toBe(`- #1 [rule] ${'长'.repeat(150)}`);

    const many = buildIndexText(Array.from({ length: 70 }, (_, i) => row(i + 1, { pinned: 1 })));
    expect(many.split('\n')).toHaveLength(8);

    const big = buildIndexText(
      Array.from({ length: 50 }, (_, i) => row(i + 1, { pinned: 1, content: 'x'.repeat(150) }))
    );
    expect(big.length).toBeLessThanOrEqual(1000);
  });
});
