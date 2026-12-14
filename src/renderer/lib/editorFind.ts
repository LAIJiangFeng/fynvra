/**
 * 编辑器与预览区共用的纯文本/正则查找与替换计算（无 DOM 依赖，可在 node 下单测）。
 */

export interface FindMatchOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regexp?: boolean;
}

export interface TextMatch {
  from: number;
  to: number;
}

export interface FindMatchesResult {
  matches: TextMatch[];
  invalidRegexp?: boolean;
}

/** 默认单次查找上限，避免超长文件或高频通配符产生过多高亮节点 */
export const DEFAULT_MAX_FIND_MATCHES = 5000;

/** 单词字符判定：覆盖 Unicode 字母、数字与下划线，支持中文与常见编程语言标识符 */
const WORD_CHAR_RE = /^[\p{L}\p{N}_]$/u;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR_RE.test(ch);
}

/** 取 offset 之前的一个完整字符（兼容 UTF-16 代理对） */
function charBefore(text: string, offset: number): string | undefined {
  if (offset <= 0) return undefined;
  const low = text.charCodeAt(offset - 1);
  if (offset >= 2 && low >= 0xdc00 && low <= 0xdfff) {
    const high = text.charCodeAt(offset - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(offset - 2, offset);
  }
  return text.slice(offset - 1, offset);
}

/** 取 offset 处的一个完整字符（兼容 UTF-16 代理对） */
function charAt(text: string, offset: number): string | undefined {
  if (offset < 0 || offset >= text.length) return undefined;
  const cp = text.codePointAt(offset);
  return cp === undefined ? undefined : String.fromCodePoint(cp);
}

/** 判断 [from, to) 是否满足整词边界：首尾相邻两侧字符不能同时为单词字符 */
function isWholeWordMatch(text: string, from: number, to: number): boolean {
  if (isWordChar(charBefore(text, from)) && isWordChar(charAt(text, from))) return false;
  if (isWordChar(charBefore(text, to)) && isWordChar(charAt(text, to))) return false;
  return true;
}

function buildFindFlags(options?: FindMatchOptions): string {
  const caseFlag = options?.caseSensitive ? '' : 'i';
  return options?.regexp ? `gm${caseFlag}u` : `g${caseFlag}u`;
}

/**
 * 在 text 中查找所有匹配区间。
 * 捕获非法正则错误并返回 invalidRegexp；对零宽匹配推进一个码点并忽略空长匹配，防止死循环。
 */
export function findTextMatches(
  text: string,
  query: string,
  options?: FindMatchOptions,
  maxMatches = DEFAULT_MAX_FIND_MATCHES
): FindMatchesResult {
  if (!query || maxMatches <= 0) return { matches: [] };

  const pattern = options?.regexp ? query : escapeRegExp(query);
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, buildFindFlags(options));
  } catch {
    return { matches: [], invalidRegexp: true };
  }

  if (!text) return { matches: [] };

  const matches: TextMatch[] = [];
  const wholeWord = options?.wholeWord === true;

  while (matches.length < maxMatches) {
    const match = regex.exec(text);
    if (!match) break;

    if (match[0].length === 0) {
      // 零宽正则（如 ^、$、a*）必须前进 1 个码点且不收集，避免死循环
      const cp = text.codePointAt(regex.lastIndex);
      if (cp === undefined) break;
      regex.lastIndex += cp > 0xffff ? 2 : 1;
      continue;
    }

    const from = match.index;
    const to = from + match[0].length;
    if (!wholeWord || isWholeWordMatch(text, from, to)) {
      matches.push({ from, to });
    }
  }

  return { matches };
}

/**
 * 计算单条匹配对应的替换文本：
 * 普通模式下原样返回 replaceWith；正则模式下支持 $1、$&、$$ 等捕获组替换。
 */
export function buildReplacementText(
  matchedText: string,
  query: string,
  replaceWith: string,
  options?: FindMatchOptions
): string {
  if (!options?.regexp || !query) return replaceWith;
  try {
    const flags = options.caseSensitive ? 'mu' : 'imu';
    const regex = new RegExp(query, flags);
    if (!regex.exec(matchedText)) {
      // 若正则依赖匹配外部上下文的环视断言，退化为展开 $& 与 $$
      return replaceWith.replace(/\$\$|\$&/g, (token) => (token === '$$' ? '$' : matchedText));
    }
    return matchedText.replace(regex, replaceWith);
  } catch {
    return replaceWith;
  }
}

/**
 * 根据当前光标偏移选出最近的匹配索引：
 * 优先取 from >= cursorOffset 的第一项；若超出末尾则回绕到 0；无匹配时返回 -1。
 */
export function pickNearestMatchIndex(matches: readonly TextMatch[], cursorOffset: number): number {
  if (matches.length === 0) return -1;
  const index = matches.findIndex((match) => match.from >= cursorOffset);
  return Math.max(index, 0);
}
