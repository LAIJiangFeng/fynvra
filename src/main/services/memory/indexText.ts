import { lastTouched, type MemoryRow } from './store';

// 注入用的索引文本（ARCHITECTURE §7.15「注入」）：纯函数，行里不放会变的信息，保住提示缓存。

export const INDEX_MAX_ENTRIES = 20;
export const INDEX_MAX_CHARS = 2800;
const LINE_CONTENT_CHARS = 200;

type IndexRow = Pick<
  MemoryRow,
  'id' | 'category' | 'content' | 'status' | 'pinned' | 'flagged_at' | 'last_used_at' | 'updated_at'
>;

/** 类别梯队：画像、架构、外部资源、流程与约定优先于细节踩坑 */
const categoryRank = (category: MemoryRow['category']): number => (category === 'pitfall' ? 1 : 0);

/** 注入当前项目的高优先级有效记忆（置顶优先，核心类别优先，按最近触达与 ID 倒序）。 */
export function buildIndexText(rows: readonly IndexRow[]): string {
  const active = rows
    .filter((row) => row.status === 'active')
    .sort(
      (a, b) =>
        b.pinned - a.pinned ||
        categoryRank(a.category) - categoryRank(b.category) ||
        lastTouched(b) - lastTouched(a) ||
        b.id - a.id
    );
  const lines: string[] = [];
  let chars = 0;
  for (const row of active) {
    if (lines.length >= INDEX_MAX_ENTRIES) break;
    const content = [...row.content.replace(/\r?\n|\r/g, ' ')]
      .slice(0, LINE_CONTENT_CHARS)
      .join('');
    const line = `- #${row.id} [${row.category}] ${content}${row.flagged_at ? ' (reported outdated)' : ''}`;
    if (chars + line.length + (lines.length ? 1 : 0) > INDEX_MAX_CHARS) break;
    chars += line.length + (lines.length ? 1 : 0);
    lines.push(line);
  }
  return lines.join('\n');
}
