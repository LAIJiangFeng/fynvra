import { ChevronDown, ChevronRight, ChevronUp, X } from 'lucide-react';
import {
  type KeyboardEvent,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';
import { Button } from '@/components/ui/button';
import { useT } from '@/i18n/I18nProvider';
import type { FindMatchOptions } from '@/lib/editorFind';
import {
  clearFindHighlights,
  FIND_IGNORE_ATTR,
  findRanges,
  scrollRangeIntoView,
  setFindHighlights,
} from '@/lib/previewFind';
import { cn } from '@/lib/utils';

export const FIND_SEARCH_DELAY = 150;

/** 序列化查找条件，用于判断防抖队列里是否已有未执行的最新条件 */
export function buildFindSearchKey(query: string, options: FindMatchOptions): string {
  return `${query}\0${options.caseSensitive ? '1' : '0'}${options.wholeWord ? '1' : '0'}${options.regexp ? '1' : '0'}`;
}

export interface FindBarShellProps {
  barRef?: Ref<HTMLElement>;
  inputRef: RefObject<HTMLInputElement | null>;
  replaceInputRef?: RefObject<HTMLInputElement | null>;
  query: string;
  onQueryChange(value: string): void;
  onCompositionStart?(): void;
  onCompositionEnd?(value: string): void;
  expanded: boolean;
  onExpandedChange(expanded: boolean): void;
  caseSensitive: boolean;
  onCaseSensitiveChange(next: boolean): void;
  wholeWord: boolean;
  onWholeWordChange(next: boolean): void;
  regexp: boolean;
  onRegexpChange(next: boolean): void;
  total: number;
  currentIndex: number;
  invalidRegexp?: boolean;
  onStep(delta: -1 | 1): void;
  onClose(): void;
  canReplace?: boolean;
  replaceText?: string;
  onReplaceTextChange?(value: string): void;
  onReplace?(): void;
  onReplaceAll?(): void;
  className?: string;
}

/**
 * 统一的右上角悬浮查找/替换面板骨架：
 * 默认仅显示简洁单行，点击左侧箭头（或按替换快捷键）可展开下方的替换行与高级匹配选项。
 */
export function FindBarShell({
  barRef,
  inputRef,
  replaceInputRef,
  query,
  onQueryChange,
  onCompositionStart,
  onCompositionEnd,
  expanded,
  onExpandedChange,
  caseSensitive,
  onCaseSensitiveChange,
  wholeWord,
  onWholeWordChange,
  regexp,
  onRegexpChange,
  total,
  currentIndex,
  invalidRegexp = false,
  onStep,
  onClose,
  canReplace = false,
  replaceText = '',
  onReplaceTextChange,
  onReplace,
  onReplaceAll,
  className,
}: FindBarShellProps) {
  const t = useT();
  const hasActiveOptions = caseSensitive || wholeWord || regexp;
  const actionsDisabled = total === 0 || invalidRegexp;

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === 'Enter' && event.target === inputRef.current) {
      event.preventDefault();
      onStep(event.shiftKey ? -1 : 1);
    } else if (
      canReplace &&
      event.key === 'Enter' &&
      !event.shiftKey &&
      event.target === replaceInputRef?.current
    ) {
      event.preventDefault();
      if (!actionsDisabled) onReplace?.();
    }
  };

  return (
    <search
      ref={barRef}
      {...{ [FIND_IGNORE_ATTR]: '' }}
      aria-label={t('files.find.label')}
      className={cn(
        'absolute top-2 right-4 z-20 max-w-[calc(100%-2rem)] rounded-lg border bg-popover p-1.5 text-popover-foreground text-xs shadow-lg',
        className
      )}
      onKeyDown={onKeyDown}
    >
      <div className="flex items-center gap-1">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-expanded={expanded}
          aria-label={t(expanded ? 'files.find.collapseMore' : 'files.find.expandMore')}
          title={t(expanded ? 'files.find.collapseMore' : 'files.find.expandMore')}
          className={cn('relative shrink-0', !expanded && hasActiveOptions && 'text-primary')}
          onClick={() => onExpandedChange(!expanded)}
        >
          <ChevronRight
            className={cn('size-3.5 transition-transform duration-150', expanded && 'rotate-90')}
          />
          {!expanded && hasActiveOptions && (
            <span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full bg-primary" />
          )}
        </Button>
        <input
          ref={inputRef}
          type="text"
          value={query}
          placeholder={t('files.find.placeholder')}
          aria-label={t('files.find.placeholder')}
          aria-invalid={invalidRegexp || undefined}
          className={cn(
            'h-6 w-44 min-w-0 shrink rounded-sm bg-transparent px-1.5 outline-none placeholder:text-muted-foreground',
            invalidRegexp && 'text-destructive'
          )}
          onChange={(event) => onQueryChange(event.target.value)}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={(event) => onCompositionEnd?.(event.currentTarget.value)}
        />
        <span
          role="status"
          className={cn(
            'min-w-12 shrink-0 whitespace-nowrap px-0.5 text-center tabular-nums',
            invalidRegexp ? 'text-destructive' : 'text-muted-foreground'
          )}
        >
          {query
            ? invalidRegexp
              ? t('files.find.invalidRegexp')
              : total === 0
                ? t('files.find.noResults')
                : t('files.find.count', { current: currentIndex + 1, total })
            : ''}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t('files.find.previous')}
          title={t('files.find.previous')}
          disabled={actionsDisabled}
          onClick={() => onStep(-1)}
        >
          <ChevronUp className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t('files.find.next')}
          title={t('files.find.next')}
          disabled={actionsDisabled}
          onClick={() => onStep(1)}
        >
          <ChevronDown className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t('files.find.close')}
          title={t('files.find.close')}
          onClick={onClose}
        >
          <X className="size-3.5" />
        </Button>
      </div>
      {expanded && (
        <div className="mt-1.5 flex flex-col gap-1.5 border-t pt-1.5">
          {canReplace && (
            <div className="flex items-center gap-1">
              <input
                ref={replaceInputRef}
                type="text"
                value={replaceText}
                placeholder={t('files.find.replacePlaceholder')}
                aria-label={t('files.find.replacePlaceholder')}
                className="h-6 min-w-0 flex-1 rounded-sm border bg-background px-1.5 outline-none placeholder:text-muted-foreground focus-visible:border-ring"
                onChange={(event) => onReplaceTextChange?.(event.target.value)}
              />
              <Button
                variant="outline"
                size="sm"
                className="h-6 shrink-0 px-2 text-xs"
                title={t('files.find.replaceHint')}
                disabled={actionsDisabled}
                onClick={onReplace}
              >
                {t('files.find.replace')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-6 shrink-0 px-2 text-xs"
                title={t('files.find.replaceAllHint')}
                disabled={actionsDisabled}
                onClick={onReplaceAll}
              >
                {t('files.find.replaceAll')}
              </Button>
            </div>
          )}
          <fieldset
            aria-label={t('files.find.optionsLabel')}
            className="flex flex-wrap items-center gap-1"
          >
            <OptionPill
              active={caseSensitive}
              label={t('files.find.caseSensitive')}
              prefix="Aa"
              onClick={() => onCaseSensitiveChange(!caseSensitive)}
            />
            <OptionPill
              active={wholeWord}
              label={t('files.find.wholeWord')}
              onClick={() => onWholeWordChange(!wholeWord)}
            />
            <OptionPill
              active={regexp}
              label={t('files.find.regexp')}
              title={t('files.find.regexpTitle')}
              prefix=".*"
              onClick={() => onRegexpChange(!regexp)}
            />
          </fieldset>
        </div>
      )}
    </search>
  );
}

function OptionPill({
  active,
  label,
  title,
  prefix,
  onClick,
}: {
  active: boolean;
  label: string;
  title?: string;
  prefix?: string;
  onClick(): void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      title={title ?? label}
      onClick={onClick}
      className={cn(
        'inline-flex h-6 items-center gap-1 rounded-full border px-2 font-medium text-[11px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
        active
          ? 'border-primary/40 bg-primary/12 text-foreground dark:bg-primary/20'
          : 'border-transparent bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground'
      )}
    >
      {prefix && <span className="font-mono font-semibold text-[10px]">{prefix}</span>}
      <span>{label}</span>
    </button>
  );
}

export interface PreviewFindBarProps {
  /** 可滚动的预览容器；查找在其中进行，关闭后焦点还给它（建议设 tabIndex={-1}） */
  containerRef: RefObject<HTMLElement | null>;
  open: boolean;
  onClose(): void;
  /** 已打开时再次请求聚焦（如重复按 Ctrl+F），变化即重新聚焦并全选 */
  focusSignal?: number;
  className?: string;
}

/**
 * 预览区查找条。渲染在预览滚动容器之外、相对定位的父元素内（absolute 右上角），
 * 用 CSS Custom Highlight API 高亮，不改动预览 DOM。
 */
export function PreviewFindBar({
  containerRef,
  open,
  onClose,
  focusSignal,
  className,
}: PreviewFindBarProps) {
  const [owner] = useState(() => Symbol('preview-find'));
  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regexp, setRegexp] = useState(false);
  const [matches, setMatches] = useState<Range[]>([]);
  const [invalidRegexp, setInvalidRegexp] = useState(false);
  const [index, setIndex] = useState(0);
  const [compositionTick, setCompositionTick] = useState(0);
  // 已执行查找的条件键；与当前条件不同说明防抖中尚未搜索
  const searchedKeyRef = useRef<string | null>(null);

  const currentSearchKey = buildFindSearchKey(query, { caseSensitive, wholeWord, regexp });

  const scrollTo = useCallback(
    (range: Range | undefined) => {
      const container = containerRef.current;
      if (range && container) scrollRangeIntoView(container, range);
    },
    [containerRef]
  );

  /** 执行查找；reset 时回到第一项并滚动，否则（内容变化）钳住当前序号且不滚动 */
  const runSearch = useEffectEvent(
    (reset: boolean, options: FindMatchOptions = { caseSensitive, wholeWord, regexp }) => {
      const container = containerRef.current;
      searchedKeyRef.current = buildFindSearchKey(query, options);
      const result = container ? findRanges(container, query, options) : { ranges: [] };
      setMatches(result.ranges);
      setInvalidRegexp(Boolean(result.invalidRegexp));
      if (reset) {
        setIndex(0);
        scrollTo(result.ranges[0]);
      } else {
        setIndex((current) => Math.max(0, Math.min(current, result.ranges.length - 1)));
      }
    }
  );

  // 打开或切换匹配选项时立即查找；关闭时清空匹配并收起扩展栏
  useEffect(() => {
    if (open) {
      if (!composingRef.current) runSearch(true, { caseSensitive, wholeWord, regexp });
      return;
    }
    searchedKeyRef.current = null;
    setMatches([]);
    setInvalidRegexp(false);
    setIndex(0);
    setExpanded(false);
  }, [open, caseSensitive, wholeWord, regexp]);

  // 输入后防抖查找；输入法组合期间不查找，compositionend 后由 compositionTick 重新触发
  // biome-ignore lint/correctness/useExhaustiveDependencies: compositionTick 仅作为重新触发器
  useEffect(() => {
    if (!open || composingRef.current || searchedKeyRef.current === currentSearchKey) return;
    const timer = window.setTimeout(() => {
      if (searchedKeyRef.current !== currentSearchKey) runSearch(true);
    }, FIND_SEARCH_DELAY);
    return () => window.clearTimeout(timer);
  }, [open, currentSearchKey, compositionTick]);

  // 打开或再次请求时聚焦输入框并全选
  // biome-ignore lint/correctness/useExhaustiveDependencies: focusSignal 仅作为重新聚焦的触发器
  useEffect(() => {
    if (!open) return;
    const input = inputRef.current;
    input?.focus();
    input?.select();
  }, [open, focusSignal]);

  // 预览内容变化（如双栏编辑或 Diff 懒渲染）时防抖后重新匹配
  useEffect(() => {
    const container = containerRef.current;
    if (!open || !container) return;
    let timer: number | undefined;
    const observer = new MutationObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!composingRef.current) runSearch(false);
      }, FIND_SEARCH_DELAY);
    });
    observer.observe(container, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [open, containerRef]);

  // 同步高亮；关闭、卸载时清除
  useEffect(() => {
    if (!open) return;
    setFindHighlights(owner, matches, matches[index] ?? null);
    return () => clearFindHighlights(owner);
  }, [open, matches, index, owner]);

  const total = matches.length;
  const step = (delta: -1 | 1) => {
    if (searchedKeyRef.current !== currentSearchKey) {
      runSearch(true);
      return;
    }
    if (total === 0) return;
    const next = (index + delta + total) % total;
    setIndex(next);
    scrollTo(matches[next]);
  };

  const close = () => {
    clearFindHighlights(owner);
    containerRef.current?.focus({ preventScroll: true });
    onClose();
  };

  if (!open) return null;

  return (
    <FindBarShell
      inputRef={inputRef}
      query={query}
      onQueryChange={setQuery}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={(value) => {
        composingRef.current = false;
        // compositionend 可能晚于最后一次 change，以最终文字重新触发查找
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
      className={className}
    />
  );
}
