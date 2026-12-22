import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSensitivePath, normalizeRepoPath } from '@fynvra/core';

// 档位会话（group）共用的路径判定：路径须在 cwd 之内、只读根判定、搜索结果去掉敏感文件
// pi 会把这些空白规整成普通空格（`.env\u00a0` 在 Windows 上就是 .env），直接拒绝
const UNICODE_SPACES = /[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]/;

export type ConfinedPath = { requested: string; real: string } | 'outside' | 'malformed';

/**
 * 路径检查顺序：
 * 1. 相对 cwd 解析，得到的相对路径必须能被 normalizeRepoPath 规范化（拒绝 ADS、末尾点或空格、通配符等）；
 * 2. 用原生 realpath 取真实路径（Windows 上还原 8.3 短名与大小写）；目标不存在时取最近已存在祖先的真实路径再拼接；
 * 3. 真实路径必须在 cwd 的真实路径之内。
 * 返回请求得到的相对路径与真实相对路径（cwd 本身为 `.`），两者都要交给敏感 / 保护判定。
 */
export async function confinedPath(cwd: string, target: string): Promise<ConfinedPath> {
  // pi 会展开 `~`、去掉 `@` 前缀、解析 file:// 与（Windows 上）`/c/...`：与这里的解析不同，一律拒绝
  if (/^[~@]/.test(target) || /^file:/i.test(target) || UNICODE_SPACES.test(target)) {
    return 'malformed';
  }
  if (process.platform === 'win32' && /^[\\/]/.test(target)) return 'malformed';
  const absolute = path.resolve(cwd, target);
  const requested = path.relative(path.resolve(cwd), absolute);
  if (isOutside(requested)) return 'outside';
  if (requested !== '' && normalizeRepoPath(requested) === null) return 'malformed';
  try {
    const root = await fs.realpath(cwd);
    const real = path.relative(root, await realpathOfNearest(absolute));
    if (isOutside(real)) return 'outside';
    return { requested: requested || '.', real: real || '.' };
  } catch {
    return 'outside';
  }
}

/**
 * target 是否落在某个只读根之内（按解析后的路径与真实路径各比一次，任一命中即是）。
 * `lenient` 为 true（判断要不要拦写入）时像 pi 一样去掉 `@` 前缀、展开 `~`、解析 file:// ，宁可多拦；
 * 为 false（判断能不能放行读取）时这些写法一律不算，宁可少放。永不抛异常
 */
export async function insideReadonlyRoot(
  roots: readonly string[],
  cwd: string | undefined,
  target: string,
  lenient: boolean
): Promise<boolean> {
  if (roots.length === 0 || target === '') return false;
  let resolved = target;
  if (lenient) {
    resolved = resolved.replace(/^@/, '');
    if (resolved === '~' || /^~[\\/]/.test(resolved)) {
      resolved = path.join(os.homedir(), resolved.slice(1));
    } else if (/^file:/i.test(resolved)) {
      try {
        resolved = fileURLToPath(resolved);
      } catch {
        return false;
      }
    }
  } else if (/^[~@]/.test(target) || /^file:/i.test(target) || UNICODE_SPACES.test(target)) {
    return false;
  }
  const absolute = path.resolve(cwd ?? process.cwd(), resolved);
  let real: string | undefined;
  try {
    real = await realpathOfNearest(absolute);
  } catch {
    real = undefined;
  }
  for (const root of roots) {
    const base = path.resolve(root);
    const lexical = !isOutside(path.relative(base, absolute));
    if (lexical && lenient) return true;
    if (real === undefined) continue;
    let realBase = base;
    try {
      realBase = await fs.realpath(base);
    } catch {
      // 根目录还不存在：只按解析后的路径比
    }
    const realInside = !isOutside(path.relative(realBase, real));
    // 放行读取要求两者都在根内（链接指向根外的不算）；拦写入任一命中即拦
    if (lenient ? realInside : lexical && realInside) return true;
  }
  return false;
}

function isOutside(relative: string): boolean {
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

/** fs/promises 的 realpath 是原生实现（不是 JS 版 fs.realpathSync），会还原 8.3 短名 */
export async function realpathOfNearest(absolute: string): Promise<string> {
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      return path.join(await fs.realpath(current), ...missing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const parent = path.dirname(current);
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === current) throw error;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

const SEARCH_TOOLS = new Set(['grep', 'find', 'ls']);
// grep 的行形如 `path:12: text`（匹配行）或 `path-12- text`（上下文行）；路径里也可能有这些字符，逐个候选前缀都查
const GREP_LINE_MARK = /:\d+: |-\d+- /g;

/** 一行搜索结果是否指向敏感文件；grep 行按所有可能的路径前缀判定（宁可多删） */
function sensitiveLine(
  toolName: string,
  line: string,
  sensitive: (path: string) => boolean
): boolean {
  if (toolName !== 'grep') return sensitive(line.trim());
  for (const match of line.matchAll(GREP_LINE_MARK)) {
    if (sensitive(line.slice(0, match.index))) return true;
  }
  return false;
}

/**
 * 档位会话的 grep / find / ls：从结果里删掉指向敏感文件的条目（例如仓库里提交了的 .env 的内容）。
 * 有条目被删时一并去掉 details（其中的截断信息可能带原文）。其他工具原样返回。
 * `sensitive` 是单个路径的判定，缺省为 isSensitivePath（group 档位传自己的）。
 */
export function filterSensitiveResults<T extends { content: unknown; details?: unknown }>(
  toolName: string,
  result: T,
  sensitive: (path: string) => boolean = isSensitivePath
): T {
  if (!SEARCH_TOOLS.has(toolName) || !Array.isArray(result.content)) return result;
  let removed = false;
  const content = result.content.map((part: unknown) => {
    const block = part as { type?: unknown; text?: unknown };
    if (block?.type !== 'text' || typeof block.text !== 'string') return part;
    const lines = block.text.split('\n');
    const kept = lines.filter((line) => !sensitiveLine(toolName, line, sensitive));
    if (kept.length === lines.length) return part;
    removed = true;
    const text = kept.join('\n').trim();
    return { ...block, text: text === '' ? 'No results (sensitive files are hidden)' : text };
  });
  return removed ? { ...result, content, details: undefined } : result;
}
