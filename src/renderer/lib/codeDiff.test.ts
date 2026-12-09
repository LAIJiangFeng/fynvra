import type { ThemedToken } from 'shiki/core';
import { describe, expect, it } from 'vitest';
import {
  computeEditDiffLines,
  computeWriteDiffLines,
  mergeTokensWithRanges,
  pairAndComputeInlineRanges,
} from './codeDiff';

function makeTokens(parts: Array<[string, string?]>): ThemedToken[] {
  let offset = 0;
  return parts.map(([content, color]) => {
    const token: ThemedToken = {
      content,
      offset,
      htmlStyle: color ? { '--shiki-light': color, '--shiki-dark': color } : undefined,
    };
    offset += content.length;
    return token;
  });
}

describe('computeEditDiffLines', () => {
  it('用行级 LCS 保留中间未改动上下文并准确统计增删行', () => {
    const result = computeEditDiffLines([
      {
        oldText: ['const a = 1;', 'const keep = true;', 'const b = 2;'].join('\n'),
        newText: ['const a = 10;', 'const keep = true;', 'const b = 20;'].join('\n'),
      },
    ]);

    expect(result.added).toBe(2);
    expect(result.removed).toBe(2);
    expect(result.lines.map((l) => [l.kind, l.text, l.oldLine, l.newLine])).toEqual([
      ['del', 'const a = 1;', 1, undefined],
      ['add', 'const a = 10;', undefined, 1],
      ['context', 'const keep = true;', 2, 2],
      ['del', 'const b = 2;', 3, undefined],
      ['add', 'const b = 20;', undefined, 3],
    ]);
  });

  it('在长上下文之间插入省略分割线，并支持多段 edit', () => {
    const filler = Array.from({ length: 10 }, (_, idx) => `// line ${idx}`);
    const result = computeEditDiffLines([
      {
        oldText: ['const x = 1;', ...filler, 'const y = 2;'].join('\n'),
        newText: ['const x = 10;', ...filler, 'const y = 20;'].join('\n'),
      },
      {
        oldText: 'return oldVal;',
        newText: 'return newVal;',
      },
    ]);

    expect(result.added).toBe(3);
    expect(result.removed).toBe(3);
    expect(result.lines.filter((l) => l.kind === 'note').length).toBe(2);
  });

  it('处理空内容与 CRLF 换行', () => {
    const inserted = computeEditDiffLines([{ oldText: '', newText: 'first\r\nsecond' }]);
    expect(inserted.added).toBe(2);
    expect(inserted.removed).toBe(0);
    expect(inserted.lines.map((l) => l.text)).toEqual(['first', 'second']);
  });
});

describe('computeWriteDiffLines', () => {
  it('统计写入行数并去除末尾尾随换行产生的空行', () => {
    const result = computeWriteDiffLines('line 1\nline 2\n');
    expect(result.added).toBe(2);
    expect(result.removed).toBe(0);
    expect(result.lines).toEqual([
      { kind: 'add', text: 'line 1', newLine: 1 },
      { kind: 'add', text: 'line 2', newLine: 2 },
    ]);
    expect(computeWriteDiffLines('')).toEqual({ lines: [], added: 0, removed: 0 });
  });
});

describe('pairAndComputeInlineRanges', () => {
  it('为相似的删改行配对并标出精确词级差异区间', () => {
    const lines = pairAndComputeInlineRanges([
      { kind: 'del', text: '  cwd: options.cwd,' },
      { kind: 'del', text: '  detached: !isWin,' },
      { kind: 'add', text: '  const isBatchScript = isWin;' },
      { kind: 'add', text: '    cwd: options.cwd,' },
    ]);

    // 第一行删去缩进仅 2 空格，应跳过不相似的 const isBatchScript，匹配第四行 4 空格的 cwd
    expect(lines[0].changedRanges).toEqual([{ start: 0, end: 2 }]);
    expect(lines[3].changedRanges).toEqual([{ start: 0, end: 4 }]);
    // 不相似的两行不做行内局部高亮
    expect(lines[1].changedRanges).toBeUndefined();
    expect(lines[2].changedRanges).toBeUndefined();
  });

  it('精确切分被修改的标识符而不拆碎单词', () => {
    const lines = pairAndComputeInlineRanges([
      { kind: 'del', text: 'const timeout = 5000;' },
      { kind: 'add', text: 'const timeout = 10000;' },
    ]);

    expect(lines[0].changedRanges).toEqual([{ start: 16, end: 20 }]);
    expect(lines[1].changedRanges).toEqual([{ start: 16, end: 21 }]);
  });
});

describe('mergeTokensWithRanges', () => {
  it('将 Shiki token 边界与 changedRanges 精确切分并保留语法色', () => {
    const text = 'const timeout = 10000;';
    const tokens = makeTokens([
      ['const', '#ff7b72'],
      [' timeout = ', '#c9d1d9'],
      ['10000', '#79c0ff'],
      [';', '#c9d1d9'],
    ]);

    // 跨过第二个 token 的 "= " 部分一直到第三个 token 的 "10000"
    const segments = mergeTokensWithRanges(tokens, text, [{ start: 14, end: 21 }]);
    expect(segments).toEqual([
      {
        text: 'const',
        changed: false,
        htmlStyle: { '--shiki-light': '#ff7b72', '--shiki-dark': '#ff7b72' },
        offset: 0,
      },
      {
        text: ' timeout ',
        changed: false,
        htmlStyle: { '--shiki-light': '#c9d1d9', '--shiki-dark': '#c9d1d9' },
        offset: 5,
      },
      {
        text: '= ',
        changed: true,
        htmlStyle: { '--shiki-light': '#c9d1d9', '--shiki-dark': '#c9d1d9' },
        offset: 14,
      },
      {
        text: '10000',
        changed: true,
        htmlStyle: { '--shiki-light': '#79c0ff', '--shiki-dark': '#79c0ff' },
        offset: 16,
      },
      {
        text: ';',
        changed: false,
        htmlStyle: { '--shiki-light': '#c9d1d9', '--shiki-dark': '#c9d1d9' },
        offset: 21,
      },
    ]);
  });

  it('无 Shiki token 时也能回退切分纯文本的变动区间', () => {
    const segments = mergeTokensWithRanges(undefined, 'hello world!', [{ start: 6, end: 11 }]);
    expect(segments).toEqual([
      { text: 'hello ', changed: false, offset: 0 },
      { text: 'world', changed: true, offset: 6 },
      { text: '!', changed: false, offset: 11 },
    ]);
  });
});
