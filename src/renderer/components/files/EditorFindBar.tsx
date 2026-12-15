import { useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  buildReplacementText,
  type FindMatchOptions,
  findTextMatches,
  pickNearestMatchIndex,
  type TextMatch,
} from '@/lib/editorFind';
import { buildFindSearchKey, FIND_SEARCH_DELAY, FindBarShell } from './PreviewFindBar';

export interface EditorSnapshot {
  text: string;
  cursorOffset: number;
  selectedSeed: string | null;
}

export interface EditorFindBarProps {
  open: boolean;
  readOnly: boolean;
  focusSignal?: number;
  replaceSignal?: number;
  /** 编辑器文档发生改动时递增，用于在打开期间防抖刷新匹配结果 */
  docVersion: number;
  getSnapshot(): EditorSnapshot | null;
  onSyncHighlights(matches: readonly TextMatch[], activeIndex: number): void;
  onScrollToMatch(match: TextMatch): void;
  onReplaceMatch(match: TextMatch, insert: string): void;
  onReplaceAllMatches(changes: ReadonlyArray<{ from: number; to: number; insert: string }>): void;
  onFocusEditor(): void;
  onClose(): void;
  className?: string;
}

/**
 * 源码/文本编辑器右上角悬浮查找与替换条。
 * 复用与预览区一致的 FindBarShell 外观，支持选区自动带入、单步替换与整批事务替换。
 */
export function EditorFindBar({
  open,
  readOnly,
  focusSignal,
  replaceSignal,
  docVersion,
  getSnapshot,
  onSyncHighlights,
  onScrollToMatch,
  onReplaceMatch,
  onReplaceAllMatches,
  onFocusEditor,
  onClose,
  className,
}: EditorFindBarProps) {
  const barRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const wasOpenRef = useRef(false);
  const lastFocusSignalRef = useRef(0);
  const lastReplaceSignalRef = useRef(0);
  const pendingFocusRef = useRef<'find' | 'replace' | null>(null);
  const pendingSeedRef = useRef<string | null>(null);

  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regexp, setRegexp] = useState(false);
  const [matches, setMatches] = useState<TextMatch[]>([]);
  const [invalidRegexp, setInvalidRegexp] = useState(false);
  const [index, setIndex] = useState(0);
  const [compositionTick, setCompositionTick] = useState(0);

  const searchedKeyRef = useRef<string | null>(null);
  const searchedDocRef = useRef<string | null>(null);
  const prevOptionsRef = useRef({ caseSensitive, wholeWord, regexp });

  const options: FindMatchOptions = { caseSensitive, wholeWord, regexp };
  const currentSearchKey = buildFindSearchKey(query, options);

  /** 执行查找并同步高亮与当前命中序号 */
  const executeSearch = (
    targetQuery: string,
    opts: FindMatchOptions,
    behavior: { reset: boolean; scroll: boolean; snapshot?: EditorSnapshot | null }
  ): { matches: TextMatch[]; index: number; invalidRegexp: boolean } => {
    const snapshot = behavior.snapshot ?? getSnapshot();
    const docText = snapshot?.text ?? '';
    searchedKeyRef.current = buildFindSearchKey(targetQuery, opts);
    searchedDocRef.current = docText;

    const result = findTextMatches(docText, targetQuery, opts);
    const nextMatches = result.matches;
    const invalid = Boolean(result.invalidRegexp);
    let nextIndex = 0;

    if (nextMatches.length > 0) {
      if (behavior.reset) {
        const nearest = pickNearestMatchIndex(nextMatches, snapshot?.cursorOffset ?? 0);
        nextIndex = Math.max(nearest, 0);
      } else {
        nextIndex = Math.max(0, Math.min(index, nextMatches.length - 1));
      }
    }

    setMatches(nextMatches);
    setInvalidRegexp(invalid);
    setIndex(nextIndex);
    onSyncHighlights(nextMatches, nextIndex);
    if (behavior.scroll && nextMatches[nextIndex]) {
      onScrollToMatch(nextMatches[nextIndex]);
    }
    return { matches: nextMatches, index: nextIndex, invalidRegexp: invalid };
  };

  const runSearch = useEffectEvent(
    (reset: boolean, targetQuery = query, scroll = reset, snapshot?: EditorSnapshot | null) =>
      executeSearch(targetQuery, { caseSensitive, wholeWord, regexp }, { reset, scroll, snapshot })
  );

  const clearOnClose = useEffectEvent(() => {
    searchedKeyRef.current = null;
    searchedDocRef.current = null;
    pendingFocusRef.current = null;
    pendingSeedRef.current = null;
    setMatches([]);
    setInvalidRegexp(false);
    setIndex(0);
    setExpanded(false);
    onSyncHighlights([], 0);
  });

  // 处理打开/关闭、重复按 Ctrl+F 聚焦以及 Ctrl+H / Cmd+Alt+F 展开替换
  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅响应开关状态与外部聚焦/替换信号
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      if (focusSignal !== undefined) lastFocusSignalRef.current = focusSignal;
      if (replaceSignal !== undefined) lastReplaceSignalRef.current = replaceSignal;
      clearOnClose();
      return;
    }

    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;

    const replaceTriggered =
      !readOnly && replaceSignal !== undefined && replaceSignal !== lastReplaceSignalRef.current;
    const focusTriggered = focusSignal !== undefined && focusSignal !== lastFocusSignalRef.current;

    if (focusSignal !== undefined) lastFocusSignalRef.current = focusSignal;
    if (replaceSignal !== undefined) lastReplaceSignalRef.current = replaceSignal;

    if (!justOpened && !focusTriggered && !replaceTriggered) return;

    const snapshot = getSnapshot();
    const focusedInsideBar = Boolean(barRef.current?.contains(document.activeElement));
    let nextQuery = query;
    if (!focusedInsideBar && snapshot?.selectedSeed) {
      nextQuery = snapshot.selectedSeed;
      if (nextQuery !== query) {
        pendingSeedRef.current = nextQuery;
        setQuery(nextQuery);
      }
    }

    runSearch(true, nextQuery, true, snapshot);

    if (replaceTriggered) {
      setExpanded(true);
      pendingFocusRef.current = nextQuery ? 'replace' : 'find';
    } else {
      pendingFocusRef.current = 'find';
    }
  }, [open, readOnly, focusSignal, replaceSignal]);

  // 切换大小写/全词/正则选项时立即重新匹配并居中当前项
  useEffect(() => {
    const prev = prevOptionsRef.current;
    const changed =
      prev.caseSensitive !== caseSensitive ||
      prev.wholeWord !== wholeWord ||
      prev.regexp !== regexp;
    prevOptionsRef.current = { caseSensitive, wholeWord, regexp };
    if (!open || !changed || composingRef.current) return;
    runSearch(true, query, true);
  }, [open, caseSensitive, wholeWord, regexp, query]);

  // 等待带入的选中词或展开的替换输入框提交到 DOM 后再聚焦全选
  // biome-ignore lint/correctness/useExhaustiveDependencies: 依赖信号与查询变更完成精确聚焦
  useEffect(() => {
    if (!open || !pendingFocusRef.current) return;
    if (pendingSeedRef.current !== null && query !== pendingSeedRef.current) return;
    pendingSeedRef.current = null;

    if (pendingFocusRef.current === 'replace') {
      if (!expanded || !replaceInputRef.current) return;
      pendingFocusRef.current = null;
      replaceInputRef.current.focus();
      replaceInputRef.current.select();
      return;
    }

    if (!inputRef.current) return;
    pendingFocusRef.current = null;
    inputRef.current.focus();
    inputRef.current.select();
  }, [open, expanded, focusSignal, replaceSignal, query]);

  // 输入查找关键词后防抖搜索；输入法组合期间不触发，compositionend 后由 compositionTick 补触发
  // biome-ignore lint/correctness/useExhaustiveDependencies: compositionTick 仅作组合结束触发器
  useEffect(() => {
    if (!open || composingRef.current || searchedKeyRef.current === currentSearchKey) return;
    const timer = window.setTimeout(() => {
      if (searchedKeyRef.current !== currentSearchKey) runSearch(true, query, true);
    }, FIND_SEARCH_DELAY);
    return () => window.clearTimeout(timer);
  }, [open, currentSearchKey, compositionTick]);

  // 编辑器正文改动（手动编辑、撤销/重做、重载）后防抖刷新匹配，但不抢走当前滚动位置
  // biome-ignore lint/correctness/useExhaustiveDependencies: docVersion 仅作文档变动信号
  useEffect(() => {
    if (!open || composingRef.current || docVersion === 0) return;
    const snapshot = getSnapshot();
    if (!snapshot || snapshot.text === searchedDocRef.current) return;
    const timer = window.setTimeout(() => {
      if (!composingRef.current) runSearch(false, query, false);
    }, FIND_SEARCH_DELAY);
    return () => window.clearTimeout(timer);
  }, [open, docVersion]);

  const total = matches.length;

  const step = (delta: -1 | 1) => {
    if (searchedKeyRef.current !== currentSearchKey) {
      executeSearch(query, options, { reset: true, scroll: true });
      return;
    }
    if (total === 0) return;
    const next = (index + delta + total) % total;
    setIndex(next);
    onSyncHighlights(matches, next);
    if (matches[next]) onScrollToMatch(matches[next]);
  };

  const handleReplace = () => {
    if (readOnly || !query) return;
    const before = getSnapshot();
    if (!before) return;

    let activeMatches = matches;
    let activeIndex = index;
    if (searchedKeyRef.current !== currentSearchKey || searchedDocRef.current !== before.text) {
      const synced = executeSearch(query, options, {
        reset: true,
        scroll: false,
        snapshot: before,
      });
      activeMatches = synced.matches;
      activeIndex = synced.index;
    }

    const target = activeMatches[activeIndex];
    if (!target) return;

    const matchedText = before.text.slice(target.from, target.to);
    const insert = buildReplacementText(matchedText, query, replaceText, options);
    onReplaceMatch(target, insert);

    // 替换后基于新文档重算匹配，并自动定位到紧随替换结果之后的下一处匹配
    const after = getSnapshot();
    if (!after) return;
    searchedKeyRef.current = currentSearchKey;
    searchedDocRef.current = after.text;
    const nextResult = findTextMatches(after.text, query, options);
    const nextMatches = nextResult.matches;
    const nextIndex =
      nextMatches.length > 0
        ? Math.max(0, pickNearestMatchIndex(nextMatches, target.from + insert.length))
        : 0;

    setMatches(nextMatches);
    setInvalidRegexp(Boolean(nextResult.invalidRegexp));
    setIndex(nextIndex);
    onSyncHighlights(nextMatches, nextIndex);
    if (nextMatches[nextIndex]) onScrollToMatch(nextMatches[nextIndex]);
  };

  const handleReplaceAll = () => {
    if (readOnly || !query) return;
    const before = getSnapshot();
    if (!before) return;

    const current = findTextMatches(before.text, query, options);
    if (current.invalidRegexp || current.matches.length === 0) {
      setMatches(current.matches);
      setInvalidRegexp(Boolean(current.invalidRegexp));
      setIndex(0);
      onSyncHighlights(current.matches, 0);
      return;
    }

    const changes = current.matches.map((match) => ({
      from: match.from,
      to: match.to,
      insert: buildReplacementText(
        before.text.slice(match.from, match.to),
        query,
        replaceText,
        options
      ),
    }));
    onReplaceAllMatches(changes);

    const after = getSnapshot();
    if (!after) return;
    searchedKeyRef.current = currentSearchKey;
    searchedDocRef.current = after.text;
    const nextResult = findTextMatches(after.text, query, options);
    setMatches(nextResult.matches);
    setInvalidRegexp(Boolean(nextResult.invalidRegexp));
    setIndex(0);
    onSyncHighlights(nextResult.matches, 0);
  };

  const close = () => {
    onSyncHighlights([], 0);
    onFocusEditor();
    onClose();
  };

  if (!open) return null;

  return (
    <FindBarShell
      barRef={barRef}
      inputRef={inputRef}
      replaceInputRef={replaceInputRef}
      query={query}
      onQueryChange={setQuery}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={(value) => {
        composingRef.current = false;
        setQuery(value);
        setCompositionTick((tick) => tick + 1);
      }}
      expanded={expanded}
      onExpandedChange={setExpanded}
      caseSensitive={caseSensitive}
      onCaseSensitiveChange={setCaseSensitive}
      wholeWord={wholeWord}
      onWholeWordChange={setWholeWord}
      regexp={regexp}
      onRegexpChange={setRegexp}
      total={total}
      currentIndex={index}
      invalidRegexp={invalidRegexp}
      onStep={step}
      onClose={close}
      canReplace={!readOnly}
      replaceText={replaceText}
      onReplaceTextChange={setReplaceText}
      onReplace={handleReplace}
      onReplaceAll={handleReplaceAll}
      className={className}
    />
  );
}
