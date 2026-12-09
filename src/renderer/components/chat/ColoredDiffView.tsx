import { type CSSProperties, memo, useEffect, useMemo, useState } from 'react';
import type { ThemedToken } from 'shiki/core';
import { useT } from '@/i18n/I18nProvider';
import {
  type CharRange,
  type CodeDiffKind,
  type CodeDiffLine,
  type ComputedFileDiff,
  computeEditDiffLines,
  computeWriteDiffLines,
  mergeTokensWithRanges,
} from '@/lib/codeDiff';
import { cn } from '@/lib/utils';
import type { FileChange } from '@/stores/sessions/timeline';
import { highlight, languageFromPath, peekHighlighted } from './highlighter';

export const DIFF_PREVIEW_LINES = 400;

export const DIFF_SYNTAX_CONTAINER_CLASS =
  '[&_[data-shiki]]:text-(--shiki-light) dark:[&_[data-shiki]]:text-(--shiki-dark)';

export const DIFF_ROW_TONE: Record<CodeDiffKind, string> = {
  add: 'bg-emerald-500/[0.11] dark:bg-[#162d20]',
  del: 'bg-red-500/[0.11] dark:bg-[#3d1719]',
  context: '',
  note: 'bg-muted/35 text-muted-foreground',
};

export const DIFF_GUTTER_TONE: Record<CodeDiffKind, string> = {
  add: 'text-emerald-700/80 dark:text-[#6ebd86]',
  del: 'text-red-600/80 dark:text-[#d87c7c]',
  context: 'text-muted-foreground/55',
  note: 'text-muted-foreground/55',
};

export const DIFF_SIGN: Record<CodeDiffKind, string> = {
  add: '+',
  del: '-',
  context: ' ',
  note: '',
};

const DIFF_FALLBACK_TEXT: Record<CodeDiffKind, string> = {
  add: 'text-emerald-950 dark:text-emerald-100',
  del: 'text-red-950 dark:text-red-100',
  context: 'text-foreground',
  note: 'text-muted-foreground italic',
};

const DIFF_INLINE_HIGHLIGHT: Partial<Record<CodeDiffKind, string>> = {
  add: 'rounded-[3px] bg-emerald-500/25 dark:bg-[#2a5438]',
  del: 'rounded-[3px] bg-red-500/25 dark:bg-[#6e292b]',
};

export function computeFileChangeDiff(change: FileChange): ComputedFileDiff {
  if (change.kind === 'write') {
    return computeWriteDiffLines(change.content);
  }
  return computeEditDiffLines(change.edits);
}

export function fileChangeCopyText(change: FileChange): string {
  if (change.kind === 'write') return change.content;
  return change.edits.map((edit) => edit.newText).join('\n\n');
}

interface SyntaxTokenStream {
  lang: string | null;
  oldCode: string;
  newCode: string;
  oldLineIndices: number[];
  newLineIndices: number[];
  cacheKey: string;
}

function buildSyntaxStreams(
  lines: readonly Pick<CodeDiffLine, 'kind' | 'text'>[],
  filePath: string
): SyntaxTokenStream {
  const lang = filePath ? languageFromPath(filePath) : null;
  const oldTexts: string[] = [];
  const newTexts: string[] = [];
  const oldLineIndices: number[] = [];
  const newLineIndices: number[] = [];

  if (lang !== null) {
    for (const [idx, line] of lines.entries()) {
      if (line.kind === 'note') continue;
      if (line.kind === 'context' || line.kind === 'del') {
        oldTexts.push(line.text);
        oldLineIndices.push(idx);
      }
      if (line.kind === 'context' || line.kind === 'add') {
        newTexts.push(line.text);
        newLineIndices.push(idx);
      }
    }
  }

  const oldCode = oldTexts.join('\n');
  const newCode = newTexts.join('\n');
  const cacheKey = lang ? `${lang}\0${oldCode}\0${newCode}` : '';
  return { lang, oldCode, newCode, oldLineIndices, newLineIndices, cacheKey };
}

/**
 * 为 diff 视图计算每行对应的 Shiki 语法 token：
 * 将「保留 + 删除」与「保留 + 新增」拆成两段独立代码各自高亮，避免 -/+ 交错破坏多行语法状态。
 */
export function useDiffSyntaxTokens(
  lines: readonly Pick<CodeDiffLine, 'kind' | 'text'>[],
  filePath: string
): Array<ThemedToken[] | undefined> {
  const streams = useMemo(() => buildSyntaxStreams(lines, filePath), [lines, filePath]);
  const [asyncTokens, setAsyncTokens] = useState<{
    key: string;
    oldTokens: ThemedToken[][] | null;
    newTokens: ThemedToken[][] | null;
  } | null>(null);

  const syncOld = useMemo(
    () =>
      streams.lang && streams.oldLineIndices.length > 0
        ? peekHighlighted(streams.oldCode, streams.lang)
        : [],
    [streams]
  );
  const syncNew = useMemo(
    () =>
      streams.lang && streams.newLineIndices.length > 0
        ? peekHighlighted(streams.newCode, streams.lang)
        : [],
    [streams]
  );

  const matchedAsync = asyncTokens?.key === streams.cacheKey ? asyncTokens : null;
  const resolvedOld = syncOld ?? matchedAsync?.oldTokens ?? null;
  const resolvedNew = syncNew ?? matchedAsync?.newTokens ?? null;

  useEffect(() => {
    if (!streams.lang) return;
    const needOld = streams.oldLineIndices.length > 0 && resolvedOld === null;
    const needNew = streams.newLineIndices.length > 0 && resolvedNew === null;
    if (!needOld && !needNew) return;

    const controller = new AbortController();
    const { lang, oldCode, newCode, cacheKey } = streams;

    void Promise.all([
      needOld ? highlight(oldCode, lang, controller.signal) : Promise.resolve(resolvedOld),
      needNew ? highlight(newCode, lang, controller.signal) : Promise.resolve(resolvedNew),
    ]).then(([oldTokens, newTokens]) => {
      if (controller.signal.aborted) return;
      if (oldTokens === null && newTokens === null) return;
      setAsyncTokens({ key: cacheKey, oldTokens, newTokens });
    });

    return () => controller.abort();
  }, [streams, resolvedOld, resolvedNew]);

  return useMemo(() => {
    const byLine: Array<ThemedToken[] | undefined> = new Array(lines.length).fill(undefined);
    if (resolvedOld) {
      for (const [k, lineIdx] of streams.oldLineIndices.entries()) {
        if (k < resolvedOld.length) byLine[lineIdx] = resolvedOld[k];
      }
    }
    if (resolvedNew) {
      for (const [k, lineIdx] of streams.newLineIndices.entries()) {
        if (k < resolvedNew.length) byLine[lineIdx] = resolvedNew[k];
      }
    }
    return byLine;
  }, [lines.length, streams, resolvedOld, resolvedNew]);
}

export const DiffCodeLineContent = memo(function DiffCodeLineContent({
  kind,
  text,
  tokens,
  changedRanges,
}: {
  kind: CodeDiffKind;
  text: string;
  tokens: readonly ThemedToken[] | undefined;
  changedRanges: readonly CharRange[] | undefined;
}) {
  if (text === '') {
    return <span> </span>;
  }

  const segments = mergeTokensWithRanges(tokens, text, changedRanges);
  const inlineClass = DIFF_INLINE_HIGHLIGHT[kind];
  const hasSyntax = Boolean(tokens && tokens.length > 0);

  return (
    <span className={hasSyntax ? 'text-foreground' : DIFF_FALLBACK_TEXT[kind]}>
      {segments.map((seg) => {
        const highlightCls = seg.changed ? inlineClass : undefined;
        if (seg.htmlStyle) {
          return (
            <span
              key={seg.offset}
              data-shiki=""
              className={highlightCls}
              style={seg.htmlStyle as CSSProperties}
            >
              {seg.text}
            </span>
          );
        }
        if (highlightCls) {
          return (
            <span key={seg.offset} className={highlightCls}>
              {seg.text}
            </span>
          );
        }
        return seg.text;
      })}
    </span>
  );
});

export const ColoredFileChangeDiff = memo(function ColoredFileChangeDiff({
  diff,
  filePath,
  previewLimit = DIFF_PREVIEW_LINES,
}: {
  diff: ComputedFileDiff;
  filePath: string;
  previewLimit?: number;
}) {
  const t = useT();
  const visibleLines = useMemo(() => diff.lines.slice(0, previewLimit), [diff.lines, previewLimit]);
  const hiddenCount = Math.max(0, diff.lines.length - visibleLines.length);
  const tokenLines = useDiffSyntaxTokens(visibleLines, filePath);

  const keyedLines = useMemo(() => {
    let noteCount = 0;
    let hunk = 0;
    return visibleLines.map((line, idx) => {
      if (line.kind === 'note') {
        noteCount += 1;
        hunk += 1;
        return { key: `n:${noteCount}`, line, idx };
      }
      return {
        key: `${hunk}:${line.kind}:${line.oldLine ?? 'x'}:${line.newLine ?? 'x'}`,
        line,
        idx,
      };
    });
  }, [visibleLines]);

  const maxLineNumber = useMemo(() => {
    let max = 1;
    for (const line of visibleLines) {
      if (line.oldLine !== undefined && line.oldLine > max) max = line.oldLine;
      if (line.newLine !== undefined && line.newLine > max) max = line.newLine;
    }
    return max;
  }, [visibleLines]);
  const lineColStyle = useMemo(
    () => ({ width: `calc(${String(maxLineNumber).length}ch + 0.75rem)` }),
    [maxLineNumber]
  );

  if (visibleLines.length === 0) {
    return (
      <div className="rounded-md border border-border/70 bg-muted/20 px-3 py-2 font-mono text-xs text-muted-foreground dark:bg-[#17191e]">
        {t('tools.noOutput')}
      </div>
    );
  }

  return (
    <div
      className={cn(
        'overflow-hidden rounded-md border border-border/70 bg-muted/20 dark:bg-[#17191e]',
        DIFF_SYNTAX_CONTAINER_CLASS
      )}
    >
      <div className="max-h-96 overflow-auto py-1 font-mono text-[12px] leading-[20px]">
        {keyedLines.map(({ key, line, idx }) => {
          const lineNumber = line.kind === 'del' ? line.oldLine : (line.newLine ?? line.oldLine);
          if (line.kind === 'note') {
            return (
              <div
                key={key}
                className={cn('flex items-center px-2 py-0.5 text-[11px]', DIFF_ROW_TONE.note)}
              >
                <span style={lineColStyle} className="shrink-0 select-none pr-2 text-right">
                  ···
                </span>
                <span className="min-w-0 flex-1 select-none" />
              </div>
            );
          }

          return (
            <div key={key} className={cn('flex', DIFF_ROW_TONE[line.kind])}>
              <span
                style={lineColStyle}
                className={cn(
                  'shrink-0 select-none pr-1.5 text-right tabular-nums',
                  DIFF_GUTTER_TONE[line.kind]
                )}
              >
                {lineNumber}
              </span>
              <span
                className={cn('w-5 shrink-0 select-none text-center', DIFF_GUTTER_TONE[line.kind])}
              >
                {DIFF_SIGN[line.kind]}
              </span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-all pr-3">
                <DiffCodeLineContent
                  kind={line.kind}
                  text={line.text}
                  tokens={tokenLines[idx]}
                  changedRanges={line.changedRanges}
                />
              </span>
            </div>
          );
        })}
      </div>
      {hiddenCount > 0 && (
        <div className="border-t border-border/50 bg-muted/25 px-3 py-1 text-xs text-muted-foreground dark:bg-black/20">
          {t('tools.moreLines', { count: hiddenCount })}
        </div>
      )}
    </div>
  );
});
