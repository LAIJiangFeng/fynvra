import {
  Decoration,
  type DecorationSet,
  EditorView,
  type Extension,
  RangeSetBuilder,
  ViewPlugin,
  type ViewUpdate,
} from '@uiw/react-codemirror';
import { isDotenvFileName, stripBackupOrTemplateSuffix } from '../../lib/fileTypeIcon';

export { isDotenvFileName, stripBackupOrTemplateSuffix };

/** Dotenv 单行高亮 Token 类别 */
export type DotenvTokenKind =
  | 'comment'
  | 'keyword'
  | 'key'
  | 'operator'
  | 'string'
  | 'interpolation'
  | 'boolean'
  | 'number'
  | 'value';

/** Dotenv 单行分词结果区间（前闭后开 `[from, to)`） */
export interface DotenvToken {
  from: number;
  to: number;
  kind: DotenvTokenKind;
}

/** 适配 `@codemirror/language-data` 语言目录条目的最小结构约束 */
export interface CodeMirrorLanguageEntry {
  readonly name: string;
  readonly alias?: readonly string[];
  readonly extensions: readonly string[];
  readonly filename?: RegExp;
}

const EXTRA_FILENAME_LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  '.babelrc': 'JSON',
  '.eslintrc': 'JSON',
  '.prettierrc': 'JSON',
  '.npmrc': 'Properties files',
  '.editorconfig': 'Properties files',
  '.gitconfig': 'Properties files',
  '.bashrc': 'Shell',
  '.zshrc': 'Shell',
  '.bash_profile': 'Shell',
  '.profile': 'Shell',
  zsh: 'Shell',
  containerfile: 'Dockerfile',
};

const EXTRA_EXTENSION_LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  jsonc: 'JSON',
  json5: 'JSON',
  'code-workspace': 'JSON',
  conf: 'Properties files',
  cfg: 'Properties files',
  zsh: 'Shell',
  dockerfile: 'Dockerfile',
  containerfile: 'Dockerfile',
};

const ASSIGNMENT_HEAD_RE = /^(?:(export)([ \t]+))?([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*(=)/;
const BOOLEAN_LITERAL_RE = /^(?:true|false|null)$/i;
const NUMBER_LITERAL_RE = /^-?\d+(?:\.\d+)?$/;

function extractRawBaseName(fileName: string): string {
  const normalized = fileName.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const slashIndex = normalized.lastIndexOf('/');
  return slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized;
}

function resolveExtraLanguageName(lowerBase: string, ext: string): string | undefined {
  if (lowerBase in EXTRA_FILENAME_LANGUAGE_NAMES) {
    return EXTRA_FILENAME_LANGUAGE_NAMES[lowerBase];
  }
  if (lowerBase.startsWith('dockerfile.') || lowerBase.startsWith('containerfile.')) {
    return 'Dockerfile';
  }
  return ext ? EXTRA_EXTENSION_LANGUAGE_NAMES[ext] : undefined;
}

function findLanguageForBaseName<T extends CodeMirrorLanguageEntry>(
  baseName: string,
  languageCatalog: readonly T[]
): T | undefined {
  if (!baseName) return undefined;

  const byFilename = languageCatalog.find((item) => item.filename?.test(baseName));
  if (byFilename) return byFilename;

  const lower = baseName.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot > 0 && dot < lower.length - 1 ? lower.slice(dot + 1) : '';

  const extraName = resolveExtraLanguageName(lower, ext);
  if (extraName) {
    const lowerTarget = extraName.toLowerCase();
    const matched = languageCatalog.find((item) => item.name.toLowerCase() === lowerTarget);
    if (matched) return matched;
  }

  return ext ? languageCatalog.find((item) => item.extensions.includes(ext)) : undefined;
}

/**
 * 为非 Dotenv 文件匹配 CodeMirror 语言定义：
 * 依次尝试原始 basename、补充开发配置映射，以及剥离备份/模板后缀后的底层文件名。
 */
export function findCodeMirrorLanguage<T extends CodeMirrorLanguageEntry>(
  fileName: string,
  languageCatalog: readonly T[]
): T | undefined {
  if (isDotenvFileName(fileName)) return undefined;
  const rawBase = extractRawBaseName(fileName);
  if (!rawBase) return undefined;

  const direct = findLanguageForBaseName(rawBase, languageCatalog);
  if (direct) return direct;

  const stripped = stripBackupOrTemplateSuffix(rawBase);
  if (stripped && stripped !== rawBase) {
    return findLanguageForBaseName(stripped, languageCatalog);
  }
  return undefined;
}

function isHorizontalSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t';
}

function trimTrailingCr(line: string, end: number): number {
  return end > 0 && line[end - 1] === '\r' ? end - 1 : end;
}

/** 查找非引号区域中“前导空白 + #”起始的行内注释位置 */
function findInlineCommentStart(line: string, fromIndex: number, limit: number): number {
  for (let i = fromIndex; i < limit; i += 1) {
    if (line[i] === '#' && i > 0 && isHorizontalSpace(line[i - 1])) {
      return i;
    }
  }
  return -1;
}

function findInterpolationEnd(line: string, dollarIndex: number, limit: number): number {
  const next = line[dollarIndex + 1];
  if (next === '{') {
    let depth = 1;
    let i = dollarIndex + 2;
    while (i < limit && depth > 0) {
      if (line[i] === '\\' && i + 1 < limit) {
        i += 2;
        continue;
      }
      if (line[i] === '{') depth += 1;
      else if (line[i] === '}') depth -= 1;
      i += 1;
    }
    // 要求花括号闭合且内部至少有一个字符，排除 `${}` 空占位
    return depth === 0 && i > dollarIndex + 3 ? i : -1;
  }

  if (next && /[A-Za-z_]/.test(next)) {
    let i = dollarIndex + 2;
    while (i < limit && /[A-Za-z0-9_]/.test(line[i])) {
      i += 1;
    }
    return i;
  }

  return -1;
}

/** 将包含 `${VAR}` / `$VAR` 插值的字符串或普通值切分为递增且不重叠的 Token 区间 */
function emitInterpolatedTokens(
  line: string,
  start: number,
  end: number,
  baseKind: 'string' | 'value',
  isDoubleQuoted: boolean,
  tokens: DotenvToken[]
): void {
  const contentLimit = isDoubleQuoted && end - 1 > start && line[end - 1] === '"' ? end - 1 : end;
  let cursor = start;
  let i = isDoubleQuoted ? start + 1 : start;

  while (i < contentLimit) {
    if (line[i] === '\\' && i + 1 < contentLimit) {
      if (isDoubleQuoted || line[i + 1] === '$' || line[i + 1] === '\\') {
        i += 2;
        continue;
      }
    }

    if (line[i] === '$') {
      const interpEnd = findInterpolationEnd(line, i, contentLimit);
      if (interpEnd > i) {
        if (i > cursor) {
          tokens.push({ from: cursor, to: i, kind: baseKind });
        }
        tokens.push({ from: i, to: interpEnd, kind: 'interpolation' });
        cursor = interpEnd;
        i = interpEnd;
        continue;
      }
    }

    i += 1;
  }

  if (cursor < end) {
    tokens.push({ from: cursor, to: end, kind: baseKind });
  }
}

/**
 * 对单行 Dotenv 文本执行词法切分，返回严格按 `from` 升序排列、互不重叠的高亮区间列表。
 */
export function tokenizeDotenvLine(line: string): DotenvToken[] {
  let pos = 0;
  while (pos < line.length && isHorizontalSpace(line[pos])) {
    pos += 1;
  }
  const lineEnd = trimTrailingCr(line, line.length);
  if (pos >= lineEnd) return [];

  if (line[pos] === '#') {
    return [{ from: pos, to: lineEnd, kind: 'comment' }];
  }

  const headMatch = ASSIGNMENT_HEAD_RE.exec(line.slice(pos, lineEnd));
  if (!headMatch) return [];

  const tokens: DotenvToken[] = [];
  if (headMatch[1]) {
    tokens.push({ from: pos, to: pos + headMatch[1].length, kind: 'keyword' });
    pos += headMatch[1].length + headMatch[2].length;
  }

  const keyLen = headMatch[3].length;
  tokens.push({ from: pos, to: pos + keyLen, kind: 'key' });

  const eqIndex = line.indexOf('=', pos + keyLen);
  tokens.push({ from: eqIndex, to: eqIndex + 1, kind: 'operator' });

  let valStart = eqIndex + 1;
  while (valStart < lineEnd && isHorizontalSpace(line[valStart])) {
    valStart += 1;
  }
  if (valStart >= lineEnd) return tokens;

  if (line[valStart] === '#' && isHorizontalSpace(line[valStart - 1])) {
    tokens.push({ from: valStart, to: lineEnd, kind: 'comment' });
    return tokens;
  }

  const firstChar = line[valStart];
  if (firstChar === "'") {
    const closeIdx = line.indexOf("'", valStart + 1);
    if (closeIdx >= 0 && closeIdx < lineEnd) {
      tokens.push({ from: valStart, to: closeIdx + 1, kind: 'string' });
      const commentStart = findInlineCommentStart(line, closeIdx + 1, lineEnd);
      if (commentStart >= 0) {
        tokens.push({ from: commentStart, to: lineEnd, kind: 'comment' });
      }
    } else {
      tokens.push({ from: valStart, to: lineEnd, kind: 'string' });
    }
    return tokens;
  }

  if (firstChar === '"') {
    let closeIdx = -1;
    for (let i = valStart + 1; i < lineEnd; i += 1) {
      if (line[i] === '\\') {
        i += 1;
        continue;
      }
      if (line[i] === '"') {
        closeIdx = i;
        break;
      }
    }

    if (closeIdx >= 0) {
      emitInterpolatedTokens(line, valStart, closeIdx + 1, 'string', true, tokens);
      const commentStart = findInlineCommentStart(line, closeIdx + 1, lineEnd);
      if (commentStart >= 0) {
        tokens.push({ from: commentStart, to: lineEnd, kind: 'comment' });
      }
    } else {
      emitInterpolatedTokens(line, valStart, lineEnd, 'string', true, tokens);
    }
    return tokens;
  }

  const commentStart = findInlineCommentStart(line, valStart, lineEnd);
  let valEnd = commentStart >= 0 ? commentStart : lineEnd;
  while (valEnd > valStart && isHorizontalSpace(line[valEnd - 1])) {
    valEnd -= 1;
  }

  if (valEnd > valStart) {
    const rawVal = line.slice(valStart, valEnd);
    if (BOOLEAN_LITERAL_RE.test(rawVal)) {
      tokens.push({ from: valStart, to: valEnd, kind: 'boolean' });
    } else if (NUMBER_LITERAL_RE.test(rawVal)) {
      tokens.push({ from: valStart, to: valEnd, kind: 'number' });
    } else {
      emitInterpolatedTokens(line, valStart, valEnd, 'value', false, tokens);
    }
  }

  if (commentStart >= 0) {
    tokens.push({ from: commentStart, to: lineEnd, kind: 'comment' });
  }
  return tokens;
}

const DOTENV_MARKS: Record<DotenvTokenKind, Decoration> = {
  comment: Decoration.mark({ class: 'cm-dotenv-comment' }),
  keyword: Decoration.mark({ class: 'cm-dotenv-keyword' }),
  key: Decoration.mark({ class: 'cm-dotenv-key' }),
  operator: Decoration.mark({ class: 'cm-dotenv-operator' }),
  string: Decoration.mark({ class: 'cm-dotenv-string' }),
  interpolation: Decoration.mark({ class: 'cm-dotenv-interpolation' }),
  boolean: Decoration.mark({ class: 'cm-dotenv-boolean' }),
  number: Decoration.mark({ class: 'cm-dotenv-number' }),
  value: Decoration.mark({ class: 'cm-dotenv-value' }),
};

function buildDotenvDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const { doc } = view.state;
  let lastLineNumber = 0;

  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = doc.lineAt(pos);
      if (line.number > lastLineNumber) {
        lastLineNumber = line.number;
        const tokens = tokenizeDotenvLine(line.text);
        for (const token of tokens) {
          if (token.from < token.to) {
            builder.add(line.from + token.from, line.from + token.to, DOTENV_MARKS[token.kind]);
          }
        }
      }
      if (line.to >= to || line.to >= doc.length) break;
      pos = line.to + 1;
    }
  }

  return builder.finish();
}

const dotenvHighlightPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildDotenvDecorations(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = buildDotenvDecorations(update.view);
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
  }
);

/** Dotenv 语法明暗双主题配色（浅色默认 + `.dark &` 暗色覆盖） */
export const dotenvHighlightTheme: Extension = EditorView.theme({
  '.cm-dotenv-comment': {
    color: '#5d7267',
    fontStyle: 'italic',
  },
  '.dark & .cm-dotenv-comment': {
    color: '#6b8278',
  },
  '.cm-dotenv-keyword': {
    color: '#a626a4',
    fontWeight: '500',
  },
  '.dark & .cm-dotenv-keyword': {
    color: '#e28cff',
  },
  '.cm-dotenv-key': {
    color: '#0550ae',
    fontWeight: '500',
  },
  '.dark & .cm-dotenv-key': {
    color: '#79c0ff',
  },
  '.cm-dotenv-operator': {
    color: '#6e7781',
  },
  '.dark & .cm-dotenv-operator': {
    color: '#8b949e',
  },
  '.cm-dotenv-string': {
    color: '#116329',
  },
  '.dark & .cm-dotenv-string': {
    color: '#7ee787',
  },
  '.cm-dotenv-value': {
    color: '#0a6c58',
  },
  '.dark & .cm-dotenv-value': {
    color: '#80cbc4',
  },
  '.cm-dotenv-boolean': {
    color: '#b45309',
    fontWeight: '500',
  },
  '.dark & .cm-dotenv-boolean': {
    color: '#ffa657',
  },
  '.cm-dotenv-number': {
    color: '#7c3aed',
  },
  '.dark & .cm-dotenv-number': {
    color: '#c4b5fd',
  },
  '.cm-dotenv-interpolation': {
    color: '#c2410c',
    fontWeight: '500',
  },
  '.dark & .cm-dotenv-interpolation': {
    color: '#fbbf24',
  },
});

/** CodeMirror 可视区 Dotenv 语法高亮扩展 */
export const dotenvHighlightExtension: Extension = [dotenvHighlightTheme, dotenvHighlightPlugin];
