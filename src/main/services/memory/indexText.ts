import { lastTouched, type MemoryRow } from './store';

// 注入用的索引文本（ARCHITECTURE §7.15「注入」）：纯函数，行里不放会变的信息，保住提示缓存。

export const INDEX_MAX_ENTRIES = 8;
export const INDEX_MAX_CHARS = 1000;
const LINE_CONTENT_CHARS = 150;

type IndexRow = Pick<
  MemoryRow,
  'id' | 'category' | 'content' | 'status' | 'pinned' | 'flagged_at' | 'last_used_at' | 'updated_at'
>;

/** 只注入少量仍有效的固定约定，其余内容按需检索。 */
export function buildIndexText(rows: readonly IndexRow[]): string {
  const active = rows
    .filter((row) => row.status === 'active' && row.pinned === 1 && row.category === 'rule')
    .sort((a, b) => lastTouched(b) - lastTouched(a) || b.id - a.id);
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
