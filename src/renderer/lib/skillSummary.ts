const ABBREVIATION_END_RE = /\b(?:e\.g|i\.e|etc|vs)$/i;

function findCjkBoundary(text: string): number {
  const periodIdx = text.indexOf('。', 4);
  const semiIdx = text.indexOf('；', 4);
  if (periodIdx < 0) return semiIdx;
  if (semiIdx < 0) return periodIdx;
  return Math.min(periodIdx, semiIdx);
}

function findEnglishSentenceEnd(text: string): number {
  let cursor = 8;
  while (cursor < text.length) {
    const idx = text.indexOf('. ', cursor);
    if (idx < 0) return -1;
    const prefix = text.slice(0, idx);
    if (!ABBREVIATION_END_RE.test(prefix)) {
      return idx;
    }
    cursor = idx + 2;
  }
  return -1;
}

/**
 * 将长篇给模型路由用的技能 description 提炼为列表里的一行简短说明：
 * 去掉行内反引号与多余空白，并按首个句号 / 分号截断。
 */
export function summarizeSkillDescription(description: string | undefined): string {
  if (!description) return '';
  const cleaned = description
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';

  const cjkIdx = findCjkBoundary(cleaned);
  const enIdx = findEnglishSentenceEnd(cleaned);
  let cut = -1;
  if (cjkIdx >= 0 && enIdx >= 0) cut = Math.min(cjkIdx, enIdx);
  else if (cjkIdx >= 0) cut = cjkIdx;
  else if (enIdx >= 0) cut = enIdx;

  const slice = cut >= 0 ? cleaned.slice(0, cut) : cleaned;
  return slice.replace(/[。；;.]+$/, '').trim();
}
