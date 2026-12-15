import { languages } from '@codemirror/language-data';
import CodeMirror, {
  Decoration,
  type DecorationSet,
  EditorSelection,
  EditorView,
  type Extension,
  Prec,
  RangeSetBuilder,
  type ReactCodeMirrorRef,
  StateEffect,
  StateField,
  type ViewUpdate,
} from '@uiw/react-codemirror';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useT } from '@/i18n/I18nProvider';
import type { TextMatch } from '@/lib/editorFind';
import {
  dotenvHighlightExtension,
  findCodeMirrorLanguage,
  isDotenvFileName,
} from './dotenvHighlight';
import { EditorFindBar, type EditorSnapshot } from './EditorFindBar';
import { editorText, fileText } from './editorText';

const BASIC_SETUP = { searchKeymap: false } as const;
const MAX_FIND_SEED_LENGTH = 120;

interface EditorFindHighlights {
  matches: readonly TextMatch[];
  activeIndex: number;
}

const setFindHighlightsEffect = StateEffect.define<EditorFindHighlights | null>();

const matchDecoration = Decoration.mark({ class: 'cm-searchMatch' });
const selectedMatchDecoration = Decoration.mark({
  class: 'cm-searchMatch cm-searchMatch-selected',
});

function buildFindDecorations(
  payload: EditorFindHighlights | null,
  docLength: number
): DecorationSet {
  if (!payload || payload.matches.length === 0) return Decoration.none;
  const builder = new RangeSetBuilder<Decoration>();
  for (let i = 0; i < payload.matches.length; i += 1) {
    const match = payload.matches[i];
    if (!match || match.from >= match.to || match.to > docLength) continue;
    builder.add(
      match.from,
      match.to,
      i === payload.activeIndex ? selectedMatchDecoration : matchDecoration
    );
  }
  return builder.finish();
}

/** 文档内查找高亮状态字段：随事务同步更新，并在文档编辑后自动重映射区间 */
const findHighlightField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decorations, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setFindHighlightsEffect)) {
        return buildFindDecorations(effect.value, transaction.state.doc.length);
      }
    }
    return transaction.docChanged ? decorations.map(transaction.changes) : decorations;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** 提取当前编辑器单行选区作为查找初始词；多行或超长选区不带入 */
function getSelectedFindSeed(view: EditorView): string | null {
  const { from, to } = view.state.selection.main;
  if (from === to || to - from > MAX_FIND_SEED_LENGTH) return null;
  const selected = view.state.doc.sliceString(from, to);
  if (!selected || selected.includes('\n') || selected.includes('\r')) return null;
  return selected;
}

/**
 * 编辑器主体与交互高亮主题（导出供单测校验明暗选区及当前行透明度规则）：
 * - `.cm-activeLine` 位于 `.cm-selectionLayer` 上方，使用低透明度背景以免遮挡底层选区高亮；
 * - `.cm-activeLineGutter` 下方无选区层，保持不透明 `var(--accent)` 防止横向滚动穿透；
 * - 显式定制明暗主题聚焦/失焦 `.cm-selectionBackground` 与 `.cm-selectionMatch`，不覆盖原生 `::selection` 隐藏规则。
 */
export const EDITOR_THEME: Extension = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--background)',
    color: 'var(--foreground)',
    fontSize: '0.8125rem',
  },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', overflow: 'auto' },
  '.cm-content': { padding: '12px 0' },
  '.cm-gutters': {
    backgroundColor: 'var(--sidebar)',
    color: 'var(--muted-foreground)',
    borderRight: '1px solid var(--border)',
  },
  // 行号栏下方无选区层，保持不透明底色避免滚动穿透
  '.cm-activeLineGutter': { backgroundColor: 'var(--accent)' },
  // 当前行位于 .cm-content 内且绘制在 .cm-selectionLayer 上方，低透明度确保底层选区高亮清晰透出
  '.cm-activeLine': { backgroundColor: 'rgba(113, 113, 122, 0.08)' },
  '.dark & .cm-activeLine': { backgroundColor: 'rgba(161, 161, 170, 0.10)' },
  // 显式配置明暗双主题高对比度选区背景（不触碰 drawSelection 用于隐藏原生双影的 .cm-line ::selection）
  '.cm-selectionBackground': { backgroundColor: 'rgba(9, 105, 218, 0.16)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
    backgroundColor: 'rgba(9, 105, 218, 0.26)',
  },
  '.dark & .cm-selectionBackground': { backgroundColor: 'rgba(56, 139, 253, 0.22)' },
  '.dark &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
    backgroundColor: 'rgba(56, 139, 253, 0.36)',
  },
  // 同词自动高亮采用浅蓝半透明，与蓝色选区和琥珀色查找高亮层次分明
  '.cm-selectionMatch': {
    backgroundColor: 'rgba(9, 105, 218, 0.12)',
    borderRadius: '2px',
  },
  '.dark & .cm-selectionMatch': {
    backgroundColor: 'rgba(56, 139, 253, 0.18)',
  },
  // 暗色模式下防止 .dark & .cm-selectionMatch 覆盖查找命中词原有的琥珀色高亮
  '.cm-searchMatch .cm-selectionMatch, .dark & .cm-searchMatch .cm-selectionMatch': {
    backgroundColor: 'transparent',
  },
  '.cm-cursor': { borderLeftColor: 'var(--foreground)' },
  '&.cm-focused': { outline: 'none' },
  // 匹配高亮与 globals.css 中 ::highlight(fynvra-find*) 保持统一的明暗琥珀配色
  '.cm-searchMatch': {
    backgroundColor: 'oklch(0.905 0.182 98.111 / 55%)',
    outline: '1px solid oklch(0.852 0.199 91.936 / 55%)',
    borderRadius: '2px',
  },
  '.dark & .cm-searchMatch': {
    backgroundColor: 'oklch(0.795 0.184 86.047 / 35%)',
    outline: '1px solid oklch(0.795 0.184 86.047 / 50%)',
  },
  '.cm-searchMatch.cm-searchMatch-selected, .dark & .cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'oklch(0.769 0.188 70.08)',
    color: 'oklch(0.141 0.005 285.823)',
    outline: '1px solid oklch(0.666 0.179 58.318)',
  },
  '.cm-searchMatch.cm-searchMatch-selected *, .dark & .cm-searchMatch.cm-searchMatch-selected *': {
    color: 'oklch(0.141 0.005 285.823)',
  },
});

export interface FileEditorProps {
  name: string;
  value: string;
  source: string;
  readOnly?: boolean;
  findOpen?: boolean;
  findFocusSignal?: number;
  replaceFocusSignal?: number;
  onCloseFind?(): void;
  onChange(text: string): void;
}

export default function FileEditor({
  name,
  value,
  source,
  readOnly = false,
  findOpen = false,
  findFocusSignal,
  replaceFocusSignal,
  onCloseFind,
  onChange,
}: FileEditorProps) {
  const [language, setLanguage] = useState<Extension[]>([]);
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  const [docVersion, setDocVersion] = useState(0);
  const editorRef = useRef<ReactCodeMirrorRef>(null);
  const viewRef = useRef<EditorView | null>(null);
  const sourceRef = useRef(source);
  const onChangeRef = useRef(onChange);
  sourceRef.current = source;
  onChangeRef.current = onChange;

  const t = useT();

  const getView = useCallback(() => editorRef.current?.view ?? viewRef.current, []);

  useEffect(() => {
    const observer = new MutationObserver(() =>
      setDark(document.documentElement.classList.contains('dark'))
    );
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      viewRef.current = null;
    };
  }, []);

  const isDotenv = useMemo(() => isDotenvFileName(name), [name]);

  useEffect(() => {
    if (isDotenv) {
      setLanguage([]);
      return;
    }
    let canceled = false;
    setLanguage([]);
    const match = findCodeMirrorLanguage(name, languages);
    if (match) {
      void match
        .load()
        .then((support) => {
          if (!canceled) setLanguage([support]);
        })
        .catch(() => {
          if (!canceled) setLanguage([]);
        });
    }
    return () => {
      canceled = true;
    };
  }, [isDotenv, name]);

  useEffect(() => {
    if (!findOpen) {
      getView()?.dispatch({ effects: setFindHighlightsEffect.of(null) });
    }
  }, [findOpen, getView]);

  const contentAttributes = useMemo(
    () => EditorView.contentAttributes.of({ 'aria-label': t('files.editor', { name }) }),
    [t, name]
  );

  const extensions = useMemo(
    () => [
      Prec.highest(EDITOR_THEME),
      contentAttributes,
      findHighlightField,
      ...(isDotenv ? [dotenvHighlightExtension] : language),
    ],
    [contentAttributes, isDotenv, language]
  );

  const handleChange = useCallback((text: string) => {
    onChangeRef.current(fileText(text, sourceRef.current));
  }, []);

  const handleUpdate = useCallback((viewUpdate: ViewUpdate) => {
    if (viewUpdate.docChanged) setDocVersion((version) => version + 1);
  }, []);

  const handleCreateEditor = useCallback((view: EditorView) => {
    viewRef.current = view;
  }, []);

  const getSnapshot = useCallback((): EditorSnapshot | null => {
    const view = getView();
    if (!view) return null;
    return {
      text: view.state.doc.toString(),
      cursorOffset: view.state.selection.main.from,
      selectedSeed: getSelectedFindSeed(view),
    };
  }, [getView]);

  const handleSyncHighlights = useCallback(
    (matches: readonly TextMatch[], activeIndex: number) => {
      const view = getView();
      if (!view) return;
      view.dispatch({
        effects: setFindHighlightsEffect.of(matches.length > 0 ? { matches, activeIndex } : null),
      });
    },
    [getView]
  );

  const handleScrollToMatch = useCallback(
    (match: TextMatch) => {
      const view = getView();
      if (!view) return;
      view.dispatch({
        effects: EditorView.scrollIntoView(EditorSelection.range(match.from, match.to), {
          y: 'center',
        }),
      });
    },
    [getView]
  );

  const handleReplaceMatch = useCallback(
    (match: TextMatch, insert: string) => {
      const view = getView();
      if (!view || readOnly) return;
      view.dispatch({
        changes: { from: match.from, to: match.to, insert },
        selection: { anchor: match.from + insert.length },
        scrollIntoView: true,
      });
    },
    [getView, readOnly]
  );

  const handleReplaceAllMatches = useCallback(
    (changes: ReadonlyArray<{ from: number; to: number; insert: string }>) => {
      const view = getView();
      if (!view || readOnly || changes.length === 0) return;
      view.dispatch({ changes });
    },
    [getView, readOnly]
  );

  const handleFocusEditor = useCallback(() => {
    getView()?.focus();
  }, [getView]);

  return (
    <div className="relative h-full">
      <CodeMirror
        ref={editorRef}
        value={editorText(value)}
        height="100%"
        className="h-full"
        theme={dark ? 'dark' : 'light'}
        basicSetup={BASIC_SETUP}
        // 只用 EditorState.readOnly：编辑器仍可聚焦，选中复制和右上角查找照常可用。
        readOnly={readOnly}
        extensions={extensions}
        onCreateEditor={handleCreateEditor}
        onUpdate={handleUpdate}
        onChange={handleChange}
      />
      <EditorFindBar
        open={findOpen}
        readOnly={readOnly}
        focusSignal={findFocusSignal}
        replaceSignal={replaceFocusSignal}
        docVersion={docVersion}
        getSnapshot={getSnapshot}
        onSyncHighlights={handleSyncHighlights}
        onScrollToMatch={handleScrollToMatch}
        onReplaceMatch={handleReplaceMatch}
        onReplaceAllMatches={handleReplaceAllMatches}
        onFocusEditor={handleFocusEditor}
        onClose={() => onCloseFind?.()}
      />
    </div>
  );
}
