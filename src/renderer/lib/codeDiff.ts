import type { ThemedToken } from 'shiki/core';

export type CodeDiffKind = 'context' | 'del' | 'add' | 'note';

export interface CharRange {
  /** 半开区间起点（含） */
  start: number;
  /** 半开区间终点（不含） */
  end: number;
}

export interface CodeDiffLine {
  kind: CodeDiffKind;
  text: string;
  oldLine?: number;
  newLine?: number;
  changedRanges?: CharRange[];
}

export interface ComputedFileDiff {
  lines: CodeDiffLine[];
  added: number;
  removed: number;
}

export interface DiffTokenSegment {
  text: string;
  changed: boolean;
  htmlStyle?: ThemedToken['htmlStyle'];
  offset: number;
}

const LINE_LCS_MAX_CELLS = 40_000;
const PAIR_DP_MAX_CELLS = 2_500;
const MIN_PAIR_SIMILARITY = 0.25;
const DEFAULT_CONTEXT_LINES = 3;

// 词级分词：空白段、Unicode 标识符/数字段、单个符号各成 token，避免把单个单词切碎成字母碎片
const LINE_TOKEN_RE = /[ \t]+|[\p{L}\p{N}_$]+|./gu;
const PURE_SPACE_RE = /^[ \t]+$/;

interface TextToken {
  text: string;
  start: number;
  end: number;
  isSpace: boolean;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

function splitEditLines(text: string): string[] {
  if (text === '') return [];
  return normalizeNewlines(text).split('\n');
}

function tokenizeLine(line: string): TextToken[] {
  const tokens: TextToken[] = [];
  if (line.length === 0) return tokens;
  LINE_TOKEN_RE.lastIndex = 0;
  let match = LINE_TOKEN_RE.exec(line);
  while (match !== null) {
    const value = match[0];
    const start = match.index;
    tokens.push({
      text: value,
      start,
      end: start + value.length,
      isSpace: PURE_SPACE_RE.test(value),
    });
    match = LINE_TOKEN_RE.exec(line);
  }
  return tokens;
}

function lcsOps<T>(
  a: readonly T[],
  b: readonly T[],
  equals: (x: T, y: T) => boolean
): Array<0 | -1 | 1> {
  const n = a.length;
  const m = b.length;
  if (n === 0) return new Array<1>(m).fill(1);
  if (m === 0) return new Array<-1>(n).fill(-1);

  const width = m + 1;
  const dp = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = i * width;
    const nextRow = (i + 1) * width;
    for (let j = m - 1; j >= 0; j -= 1) {
      if (equals(a[i], b[j])) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = Math.max(down, right);
      }
    }
  }

  const ops: Array<0 | -1 | 1> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (equals(a[i], b[j])) {
      ops.push(0);
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      ops.push(-1);
      i += 1;
    } else {
      ops.push(1);
      j += 1;
    }
  }
  while (i < n) {
    ops.push(-1);
    i += 1;
  }
  while (j < m) {
    ops.push(1);
    j += 1;
  }
  return ops;
}

function lineTokenSimilarity(aTokens: readonly TextToken[], bTokens: readonly TextToken[]): number {
  let aTotal = 0;
  let bTotal = 0;
  const counts = new Map<string, number>();

  for (const tok of aTokens) {
    if (tok.isSpace) continue;
    aTotal += tok.text.length;
    counts.set(tok.text, (counts.get(tok.text) ?? 0) + 1);
  }
  for (const tok of bTokens) {
    if (tok.isSpace) continue;
    bTotal += tok.text.length;
  }
  if (aTotal === 0 || bTotal === 0) return 0;

  let matched = 0;
  for (const tok of bTokens) {
    if (tok.isSpace) continue;
    const avail = counts.get(tok.text) ?? 0;
    if (avail > 0) {
      counts.set(tok.text, avail - 1);
      matched += tok.text.length;
    }
  }
  return (2 * matched) / (aTotal + bTotal);
}

function buildRangesFromFlags(
  tokens: readonly TextToken[],
  line: string,
  matched: readonly boolean[]
): CharRange[] {
  const ranges: CharRange[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (matched[i]) continue;
    const tok = tokens[i];
    const prev = ranges[ranges.length - 1];
    if (!prev) {
      ranges.push({ start: tok.start, end: tok.end });
      continue;
    }
    if (tok.start <= prev.end) {
      prev.end = Math.max(prev.end, tok.end);
      continue;
    }
    // 两段改动之间如果只隔了一段纯空白，并成一个连续高亮条，视觉更连贯
    const gap = line.slice(prev.end, tok.start);
    if (PURE_SPACE_RE.test(gap)) {
      prev.end = tok.end;
    } else {
      ranges.push({ start: tok.start, end: tok.end });
    }
  }
  return ranges;
}

function computeTokenPairRanges(
  oldLine: string,
  newLine: string
): { oldRanges: CharRange[]; newRanges: CharRange[] } {
  const aTokens = tokenizeLine(oldLine);
  const bTokens = tokenizeLine(newLine);
  if (aTokens.length === 0 || bTokens.length === 0) {
    return {
      oldRanges: oldLine.length > 0 ? [{ start: 0, end: oldLine.length }] : [],
      newRanges: newLine.length > 0 ? [{ start: 0, end: newLine.length }] : [],
    };
  }
  const ops = lcsOps(aTokens, bTokens, (x, y) => x.text === y.text);
  const aMatched = new Array<boolean>(aTokens.length).fill(false);
  const bMatched = new Array<boolean>(bTokens.length).fill(false);
  let ia = 0;
  let ib = 0;
  for (const op of ops) {
    if (op === 0) {
      aMatched[ia] = true;
      bMatched[ib] = true;
      ia += 1;
      ib += 1;
    } else if (op === -1) {
      ia += 1;
    } else {
      ib += 1;
    }
  }
  return {
    oldRanges: buildRangesFromFlags(aTokens, oldLine, aMatched),
    newRanges: buildRangesFromFlags(bTokens, newLine, bMatched),
  };
}

function findMonotonePairs(
  delTexts: readonly string[],
  addTexts: readonly string[]
): Array<[number, number]> {
  const d = delTexts.length;
  const a = addTexts.length;
  if (d === 0 || a === 0) return [];

  const delTokens = delTexts.map(tokenizeLine);
  const addTokens = addTexts.map(tokenizeLine);

  if (d * a > PAIR_DP_MAX_CELLS) {
    const pairs: Array<[number, number]> = [];
    const limit = Math.min(d, a);
    for (let i = 0; i < limit; i += 1) {
      if (lineTokenSimilarity(delTokens[i], addTokens[i]) >= MIN_PAIR_SIMILARITY) {
        pairs.push([i, i]);
      }
    }
    return pairs;
  }

  const width = a + 1;
  const sim = new Float64Array(d * a);
  for (let i = 0; i < d; i += 1) {
    for (let j = 0; j < a; j += 1) {
      const score = lineTokenSimilarity(delTokens[i], addTokens[j]);
      sim[i * a + j] = score >= MIN_PAIR_SIMILARITY ? score : 0;
    }
  }

  const dp = new Float64Array((d + 1) * width);
  for (let i = d - 1; i >= 0; i -= 1) {
    const row = i * width;
    const nextRow = (i + 1) * width;
    for (let j = a - 1; j >= 0; j -= 1) {
      let best = Math.max(dp[nextRow + j], dp[row + j + 1]);
      const pairScore = sim[i * a + j];
      if (pairScore > 0) {
        const take = pairScore + dp[nextRow + j + 1];
        if (take > best) best = take;
      }
      dp[row + j] = best;
    }
  }

  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < d && j < a) {
    const cur = dp[i * width + j];
    const pairScore = sim[i * a + j];
    if (pairScore > 0 && Math.abs(cur - (pairScore + dp[(i + 1) * width + j + 1])) < 1e-9) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

/**
 * 为连续出现的 del/add 块做单调相似度配对，并计算每行的行内差异区间（不修改输入数组，返回带 changedRanges 的新数组）。
 */
export function pairAndComputeInlineRanges<T extends { kind: CodeDiffKind; text: string }>(
  lines: readonly T[]
): Array<T & { changedRanges?: CharRange[] }> {
  const result: Array<T & { changedRanges?: CharRange[] }> = lines.map((line) => ({ ...line }));
  let idx = 0;
  while (idx < result.length) {
    if (result[idx].kind !== 'del') {
      idx += 1;
      continue;
    }
    const delStart = idx;
    while (idx < result.length && result[idx].kind === 'del') idx += 1;
    const delEnd = idx;
    const addStart = idx;
    while (idx < result.length && result[idx].kind === 'add') idx += 1;
    const addEnd = idx;
    if (addStart === addEnd) continue;

    const delSlice = result.slice(delStart, delEnd).map((l) => l.text);
    const addSlice = result.slice(addStart, addEnd).map((l) => l.text);
    const pairs = findMonotonePairs(delSlice, addSlice);
    for (const [di, ai] of pairs) {
      const delLine = result[delStart + di];
      const addLine = result[addStart + ai];
      const { oldRanges, newRanges } = computeTokenPairRanges(delLine.text, addLine.text);
      if (oldRanges.length > 0) delLine.changedRanges = oldRanges;
      if (newRanges.length > 0) addLine.changedRanges = newRanges;
    }
  }
  return result;
}

function collapseLongContext(lines: CodeDiffLine[], contextLines: number): CodeDiffLine[] {
  if (contextLines < 0) return lines;
  const out: CodeDiffLine[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== 'context') {
      out.push(lines[i]);
      i += 1;
      continue;
    }
    const start = i;
    while (i < lines.length && lines[i].kind === 'context') i += 1;
    const run = lines.slice(start, i);
    const hasPrevChange = start > 0;
    const hasNextChange = i < lines.length;

    if (hasPrevChange && hasNextChange) {
      if (run.length > contextLines * 2 + 1) {
        out.push(...run.slice(0, contextLines));
        out.push({ kind: 'note', text: '···' });
        out.push(...run.slice(run.length - contextLines));
      } else {
        out.push(...run);
      }
    } else if (!hasPrevChange && hasNextChange) {
      if (run.length > contextLines + 1) {
        out.push({ kind: 'note', text: '···' });
        out.push(...run.slice(run.length - contextLines));
      } else {
        out.push(...run);
      }
    } else if (hasPrevChange && !hasNextChange) {
      if (run.length > contextLines + 1) {
        out.push(...run.slice(0, contextLines));
        out.push({ kind: 'note', text: '···' });
      } else {
        out.push(...run);
      }
    } else {
      out.push(...run.slice(0, contextLines + 1));
    }
  }
  return out;
}

function computeSingleEditRaw(oldText: string, newText: string): CodeDiffLine[] {
  const before = splitEditLines(oldText);
  const after = splitEditLines(newText);

  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) {
    head += 1;
  }
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }

  const lines: CodeDiffLine[] = [];
  let oldLine = 1;
  let newLine = 1;

  for (let i = 0; i < head; i += 1) {
    lines.push({ kind: 'context', text: before[i], oldLine, newLine });
    oldLine += 1;
    newLine += 1;
  }

  const midOld = before.slice(head, before.length - tail);
  const midNew = after.slice(head, after.length - tail);
  if (
    midOld.length * midNew.length <= LINE_LCS_MAX_CELLS &&
    (midOld.length > 0 || midNew.length > 0)
  ) {
    const ops = lcsOps(midOld, midNew, (a, b) => a === b);
    let oi = 0;
    let ni = 0;
    for (const op of ops) {
      if (op === 0) {
        lines.push({ kind: 'context', text: midOld[oi], oldLine, newLine });
        oldLine += 1;
        newLine += 1;
        oi += 1;
        ni += 1;
      } else if (op === -1) {
        lines.push({ kind: 'del', text: midOld[oi], oldLine });
        oldLine += 1;
        oi += 1;
      } else {
        lines.push({ kind: 'add', text: midNew[ni], newLine });
        newLine += 1;
        ni += 1;
      }
    }
  } else {
    for (const text of midOld) {
      lines.push({ kind: 'del', text, oldLine });
      oldLine += 1;
    }
    for (const text of midNew) {
      lines.push({ kind: 'add', text, newLine });
      newLine += 1;
    }
  }

  for (let i = before.length - tail; i < before.length; i += 1) {
    lines.push({ kind: 'context', text: before[i], oldLine, newLine });
    oldLine += 1;
    newLine += 1;
  }

  return lines;
}

/** 计算 edit 工具多段替换的行级 + 行内 diff 与增删行统计 */
export function computeEditDiffLines(
  edits: readonly { oldText: string; newText: string }[],
  options: { contextLines?: number } = {}
): ComputedFileDiff {
  const contextLines = options.contextLines ?? DEFAULT_CONTEXT_LINES;
  const allLines: CodeDiffLine[] = [];
  let added = 0;
  let removed = 0;

  for (const [index, edit] of edits.entries()) {
    if (index > 0 && allLines.length > 0) {
      allLines.push({ kind: 'note', text: '···' });
    }
    const raw = computeSingleEditRaw(edit.oldText, edit.newText);
    for (const line of raw) {
      if (line.kind === 'add') added += 1;
      else if (line.kind === 'del') removed += 1;
    }
    const collapsed = collapseLongContext(raw, contextLines);
    allLines.push(...pairAndComputeInlineRanges(collapsed));
  }

  return { lines: allLines, added, removed };
}

/** 计算 write 工具整文件写入的 diff 视图数据与行数 */
export function computeWriteDiffLines(content: string): ComputedFileDiff {
  if (content === '') {
    return { lines: [], added: 0, removed: 0 };
  }
  const normalized = normalizeNewlines(content);
  const raw = normalized.split('\n');
  const textLines = normalized.endsWith('\n') ? raw.slice(0, -1) : raw;
  const lines: CodeDiffLine[] = textLines.map((text, idx) => ({
    kind: 'add',
    text,
    newLine: idx + 1,
  }));
  return { lines, added: lines.length, removed: 0 };
}

/**
 * 将 Shiki 的 ThemedToken 列表与行内变动区间切分合并，保证每个片段既有语法色也能单独高亮变动区间。
 */
export function mergeTokensWithRanges(
  tokens: readonly ThemedToken[] | undefined,
  lineText: string,
  changedRanges: readonly CharRange[] | undefined
): DiffTokenSegment[] {
  const ranges = changedRanges ?? [];
  if (!tokens || tokens.length === 0) {
    return slicePlainText(lineText, ranges, 0);
  }

  const segments: DiffTokenSegment[] = [];
  let rangeIdx = 0;
  let lineOffset = 0;

  for (const token of tokens) {
    const content = token.content;
    if (content.length === 0) continue;
    const tokStart = lineOffset;
    const tokEnd = tokStart + content.length;
    lineOffset = tokEnd;

    let pos = tokStart;
    while (rangeIdx < ranges.length && ranges[rangeIdx].end <= pos) {
      rangeIdx += 1;
    }

    while (pos < tokEnd) {
      if (rangeIdx >= ranges.length || ranges[rangeIdx].start >= tokEnd) {
        segments.push({
          text: content.slice(pos - tokStart),
          changed: false,
          htmlStyle: token.htmlStyle,
          offset: pos,
        });
        pos = tokEnd;
      } else if (pos < ranges[rangeIdx].start) {
        const end = Math.min(tokEnd, ranges[rangeIdx].start);
        segments.push({
          text: content.slice(pos - tokStart, end - tokStart),
          changed: false,
          htmlStyle: token.htmlStyle,
          offset: pos,
        });
        pos = end;
      } else {
        const end = Math.min(tokEnd, ranges[rangeIdx].end);
        segments.push({
          text: content.slice(pos - tokStart, end - tokStart),
          changed: true,
          htmlStyle: token.htmlStyle,
          offset: pos,
        });
        pos = end;
        if (pos >= ranges[rangeIdx].end) {
          rangeIdx += 1;
        }
      }
    }
  }

  if (lineOffset < lineText.length) {
    segments.push(...slicePlainText(lineText.slice(lineOffset), ranges, lineOffset));
  }

  return segments;
}

function slicePlainText(
  text: string,
  ranges: readonly CharRange[],
  baseOffset: number
): DiffTokenSegment[] {
  if (text.length === 0) return [];
  const endLimit = baseOffset + text.length;
  const segments: DiffTokenSegment[] = [];
  let pos = baseOffset;

  for (const range of ranges) {
    if (range.end <= pos) continue;
    if (range.start >= endLimit) break;
    if (pos < range.start) {
      segments.push({
        text: text.slice(pos - baseOffset, range.start - baseOffset),
        changed: false,
        offset: pos,
      });
      pos = range.start;
    }
    const segEnd = Math.min(endLimit, range.end);
    if (segEnd > pos) {
      segments.push({
        text: text.slice(pos - baseOffset, segEnd - baseOffset),
        changed: true,
        offset: pos,
      });
      pos = segEnd;
    }
  }

  if (pos < endLimit) {
    segments.push({
      text: text.slice(pos - baseOffset),
      changed: false,
      offset: pos,
    });
  }

  return segments;
}
