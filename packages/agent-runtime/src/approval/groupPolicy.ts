import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchesSensitiveName } from '@fynvra/core';
import { asRecord } from '../tools/args';
import { CONFIG_TOOL_NAME } from '../tools/configTool';
import { type ApprovalKind, commandOf, fileTargetsOf } from './policy';
import { confinedPath, insideReadonlyRoot, realpathOfNearest } from './profilePolicy';
import { groupForbiddenAction, type ShellStep, shellSteps } from './protectedCommand';

/** group 档位（小助理群会话及其派出的 worker）的执行兜底参数，由宿主按 Main 下发的 spec 组装 */
export interface GroupGuard {
  /** 禁止读写的绝对路径（目录或文件）：Fynvra userData、pi agentDir、家目录下的凭据目录与文件 */
  sensitivePaths: readonly string[];
  /** 敏感根里仍可读的目录：角色引用的技能、本会话的附件副本 */
  readableRoots: readonly string[];
}

/** 家目录下的凭据目录 / 文件名：路径的任意一段是它们就算敏感 */
const HOME_SECRET_NAMES = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.git-credentials',
  '.netrc',
  '.npmrc',
  '.pypirc',
]);
/** `.config/<名>` 形式的凭据目录 */
const CONFIG_SECRET_NAMES = new Set(['gh', 'gcloud']);
const READ_TOOLS = new Set(['read', 'grep', 'find', 'ls']);
/** 参数里带命令或 git 参数的工具：检查破坏性命令与命令文本里提到的敏感路径 */
const COMMAND_TOOLS = new Set(['bash', 'powershell', 'run_checks', 'git', 'git_readonly']);
const MEMORY_TOOL_PREFIX = 'project_memory_';
const LABEL = 'group session';

/**
 * group 档位的确定性检查（在审批档位之前执行，只拒绝、不问人）。放行返回 undefined，
 * 拒绝返回给模型看的英文原因。放行后调用照常按审批档位走。
 */
export async function groupRefusal(
  guard: GroupGuard,
  cwd: string | undefined,
  toolName: string,
  input: unknown,
  kind: ApprovalKind | null
): Promise<string | undefined> {
  if (toolName === CONFIG_TOOL_NAME || toolName.startsWith(MEMORY_TOOL_PREFIX)) {
    return `${LABEL}: Fynvra configuration and project memory are not available here; tell the requester that the owner has to do this on their computer`;
  }
  if (cwd === undefined) return `${LABEL}: the working directory is unknown`;
  if (kind === 'file-write' || kind === 'file-edit') {
    const targets = fileTargetsOf(toolName, input);
    if (targets.length === 0) {
      return `${LABEL}: the target file of ${toolName} could not be determined; name one file inside the working directory`;
    }
    for (const target of targets) {
      const confined = await confinedPath(cwd, target);
      if (confined === 'outside' || confined === 'malformed') {
        return `${LABEL}: ${toolName} can only write plain paths inside the working directory (${target} was refused)`;
      }
      const refused = await readRefusal(guard, cwd, target);
      if (refused) return refused;
    }
    return undefined;
  }
  if (READ_TOOLS.has(toolName)) {
    const raw = asRecord(input).path;
    const target = typeof raw === 'string' && raw !== '' ? raw : undefined;
    if (toolName !== 'read') {
      // grep / find / ls 不跟随目录里的链接；搜索根是敏感根的上级时结果会带出里面的文件，整次拒绝
      const refused = await searchRootRefusal(guard, cwd, target ?? '.');
      if (refused) return refused;
    }
    return target === undefined ? undefined : readRefusal(guard, cwd, target);
  }
  const record = asRecord(input);
  const command = commandOf(input, toolName);
  if (COMMAND_TOOLS.has(toolName) || command !== undefined) {
    const forbidden = command === undefined ? undefined : groupForbiddenAction(command);
    if (forbidden) {
      return `${LABEL}: destructive commands (${forbidden}) are not allowed in group chats and were not run; use a safer alternative or ask the owner to do it`;
    }
    if (mentionsSensitive(guard, cwd, stringsOf(input).join('\n'))) {
      return SENSITIVE_COMMAND;
    }
    return commandPathRefusal(guard, cwd, record);
  }
  return undefined;
}

const SENSITIVE_COMMAND = `${LABEL}: the command refers to keys, credentials or local Fynvra/agent settings and was not run; leave those files alone`;
const OUTSIDE_COMMAND = `${LABEL}: the command deletes, moves or overwrites files outside the working directory (or a path that cannot be resolved) and was not run; only change files inside the working directory`;
/** 空设备：重定向到这些不算写文件 */
const NULL_DEVICES = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', 'nul', 'nul:', '$null']);

/**
 * 命令里的路径（启发式）：按 pi 的规则归一化、按有效 cwd（跟踪 cd / Set-Location）解析后，
 * 1. 删除 / 移动 / 覆盖的目标不在工作区真实路径内、或解析不了（变量、切到未知目录后的相对路径）时拒绝；
 * 2. 像路径的词（及 cd 的去处）落在敏感根里、又不在工作目录或可读根里时拒绝。
 * shell 命令（command）按 shell 解析；git / git_readonly 等的其他参数只按普通词查敏感路径。
 */
async function commandPathRefusal(
  guard: GroupGuard,
  cwd: string,
  record: Record<string, unknown>
): Promise<string | undefined> {
  const realCwd = await fs.realpath(cwd);
  const base =
    typeof record.cwd === 'string' && record.cwd !== '' ? resolveLikePi(cwd, record.cwd) : cwd;
  if (base === undefined) return SENSITIVE_COMMAND;
  if (await inSensitiveRoot(guard, cwd, realCwd, base)) return SENSITIVE_COMMAND;
  const { command, cwd: _cwd, ...rest } = record;
  const steps: ShellStep[] = typeof command === 'string' ? shellSteps(command) : [];
  for (const text of stringsOf(rest)) {
    for (const word of text.split(/\s+/)) if (word) steps.push({ kind: 'word', word });
  }
  let current: string | undefined = base;
  for (const step of steps) {
    if (step.kind === 'write') {
      if (step.target !== undefined && NULL_DEVICES.has(step.target.toLowerCase())) continue;
      const target = step.target === undefined ? undefined : resolveShellPath(current, step.target);
      if (target === undefined) return OUTSIDE_COMMAND;
      // 最后一段带通配符等取不到 realpath 时，按上级目录的真实路径拼回
      const real = await realpathOfNearest(target).catch(() =>
        realpathOfNearest(path.dirname(target)).then(
          (dir) => path.join(dir, path.basename(target)),
          () => undefined
        )
      );
      if (real === undefined || !isInside(realCwd, real)) return OUTSIDE_COMMAND;
    } else if (step.kind === 'cd') {
      current = step.target === undefined ? os.homedir() : resolveShellPath(current, step.target);
      if (current !== undefined && (await inSensitiveRoot(guard, cwd, realCwd, current))) {
        return SENSITIVE_COMMAND;
      }
    } else if (current !== undefined) {
      for (const part of step.word.split(/[=,<>]/)) {
        if (!looksLikePath(part)) continue;
        const target = resolveShellPath(current, part);
        if (target !== undefined && (await inSensitiveRoot(guard, cwd, realCwd, target))) {
          return SENSITIVE_COMMAND;
        }
      }
    }
  }
  return undefined;
}

/** 像路径的词：带分隔符、以 `~` / `.` 开头或带盘符；URL 与选项不算 */
function looksLikePath(word: string): boolean {
  if (word === '' || word.startsWith('-') || word.includes('://')) return false;
  return /[\\/]/.test(word) || /^[~.]/.test(word) || /^[a-z]:/i.test(word);
}

/** 命令里的路径：有变量（`$x`、`%X%`）、`~user`、或相对路径而有效 cwd 未知时解析不了，返回 undefined */
function resolveShellPath(current: string | undefined, target: string): string | undefined {
  if (/\$|%[^%\s]*%/.test(target) || /^~[^\\/]/.test(target)) return undefined;
  const normalized = normalizeLikePi(target);
  if (normalized === undefined) return undefined;
  if (path.isAbsolute(normalized)) return path.resolve(normalized);
  return current === undefined ? undefined : path.resolve(current, normalized);
}

/** 绝对路径（按真实路径再比一次）是否落在敏感根里，且不在工作目录与可读根里 */
async function inSensitiveRoot(
  guard: GroupGuard,
  cwd: string,
  realCwd: string,
  absolute: string
): Promise<boolean> {
  // realpath 失败（如 Windows 上带 `:` 的 `HEAD:src/a.ts`）时只按字面路径比
  const real = await realpathOfNearest(absolute).catch(() => absolute);
  // 工作目录本身可能在 userData 里（默认的 worktrees 根）
  if (isInside(realCwd, real)) return false;
  for (const root of guard.sensitivePaths) {
    const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
    if (!isInside(path.resolve(root), absolute) && !isInside(realRoot, real)) continue;
    const roots = guard.readableRoots.map((dir) => (/\.md$/i.test(dir) ? path.dirname(dir) : dir));
    return !(await insideReadonlyRoot(roots, cwd, absolute, false));
  }
  return false;
}

/** grep / find / ls 的搜索根（按真实路径）等于敏感根或是它的上级时拒绝 */
async function searchRootRefusal(
  guard: GroupGuard,
  cwd: string,
  target: string
): Promise<string | undefined> {
  const refused = `${LABEL}: ${target} contains sensitive files (keys, credentials or local settings), so it cannot be searched or listed as a whole; search a narrower directory`;
  const absolute = resolveLikePi(cwd, target);
  if (absolute === undefined) return refused;
  const real = await realpathOfNearest(absolute).catch(() => undefined);
  if (real === undefined) return refused;
  for (const root of guard.sensitivePaths) {
    const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
    if (isInside(absolute, path.resolve(root)) || isInside(real, realRoot)) return refused;
  }
  return undefined;
}

/** 参数里的全部字符串（命令、git 参数、cwd 等），层数有限 */
function stringsOf(value: unknown, depth = 0): string[] {
  if (typeof value === 'string') return [value];
  if (depth > 4 || value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap((item) => stringsOf(item, depth + 1));
}

/** 读一个路径（写也先过它）：名字敏感、或落在敏感根里且不在工作目录与可读根里时拒绝 */
async function readRefusal(
  guard: GroupGuard,
  cwd: string,
  target: string
): Promise<string | undefined> {
  const refused = `${LABEL}: ${target} is a sensitive file or directory (keys, credentials or local settings) and cannot be read or written; leave it alone`;
  const absolute = resolveLikePi(cwd, target);
  if (absolute === undefined) return refused;
  let realCwd: string;
  try {
    realCwd = await fs.realpath(cwd);
  } catch {
    return refused;
  }
  // pi 的 read 在原路径不存在时会改试这几种变体，一并检查
  const candidates = new Set([
    absolute,
    absolute.replace(/ (AM|PM)\./gi, '\u202f$1.'),
    absolute.normalize('NFD'),
    absolute.replace(/'/g, '\u2019'),
  ]);
  for (const candidate of candidates) {
    let real: string;
    try {
      real = await realpathOfNearest(candidate);
    } catch {
      return refused;
    }
    if (isGroupSensitivePath(real) || sensitiveName(candidate, false)) return refused;
    if (await inSensitiveRoot(guard, cwd, realCwd, candidate)) return refused;
  }
  return undefined;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** pi 的 normalizeWindowsShellPath：Windows 上 `/c/x`、`/mnt/c/x`、`/cygdrive/c/x` → `C:\x` */
function normalizeWindowsShellPath(target: string): string {
  if (!target.startsWith('/') || target.startsWith('//') || target.includes('\\')) return target;
  const match = target.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return target;
  return `${(match[1] as string).toUpperCase()}:\\${match[2]?.replaceAll('/', '\\') ?? ''}`;
}

/**
 * 逐条复刻 pi 的 normalizePath（resolveToCwd 的选项：Unicode 空格换成普通空格、去 `@` 前缀、
 * Windows shell 路径转盘符、展开 `~`、解析 file://）。pi 的这些函数不在包的导出里，只能复刻；
 * 解析不了返回 undefined（调用方一律拒绝）
 */
export function normalizeLikePi(target: string): string | undefined {
  let normalized = target.replace(UNICODE_SPACES, ' ');
  if (normalized.startsWith('@')) normalized = normalized.slice(1);
  if (process.platform === 'win32') normalized = normalizeWindowsShellPath(normalized);
  const home = os.homedir();
  if (normalized === '~') return home;
  if (
    normalized.startsWith('~/') ||
    (process.platform === 'win32' && normalized.startsWith('~\\'))
  ) {
    return path.join(home, normalized.slice(2));
  }
  if (!/^file:\/\//.test(normalized)) return normalized;
  try {
    return fileURLToPath(normalized);
  } catch {
    return undefined;
  }
}

/** 像 pi 的 resolveToCwd 一样解析路径参数；解析不了返回 undefined */
export function resolveLikePi(cwd: string, target: string): string | undefined {
  const normalized = normalizeLikePi(target);
  return normalized === undefined ? undefined : path.resolve(cwd, normalized);
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * 路径（相对或绝对）的某一段是不是敏感名字：家目录凭据名、`.config/gh|gcloud`，或 isSensitivePath 的模式
 * （`.env`、`*.pem`、`id_rsa` 等）。`shortNames` 为 false 时不把 8.3 短名当敏感（未经 realpath 的路径用）
 */
function sensitiveName(target: string, shortNames: boolean): boolean {
  const segments = target
    .replace(/\\/g, '/')
    .replace(/^[A-Za-z]:/, '')
    .split('/')
    .filter(Boolean);
  for (const [index, raw] of segments.entries()) {
    const segment = raw.toLowerCase().replace(/[. ]+$/, '');
    if (HOME_SECRET_NAMES.has(segment)) return true;
    if (
      segment === '.config' &&
      CONFIG_SECRET_NAMES.has(segments[index + 1]?.toLowerCase() ?? '')
    ) {
      return true;
    }
  }
  return matchesSensitiveName(segments.join('/'), shortNames);
}

/** group 档位的敏感路径名判定（grep / find / ls 结果过滤也用它） */
export function isGroupSensitivePath(target: string): boolean {
  return sensitiveName(target, true);
}

const normalize = (text: string) =>
  text
    .toLowerCase()
    .replace(/["'`]/g, '')
    .replace(/\\+/g, '/')
    .replace(/\/{2,}/g, '/');

/**
 * 启发式：命令文本（含工具参数）里是否提到敏感根或敏感文件。认绝对路径，以及家目录 / AppData 的
 * `~`、`$HOME`、`%USERPROFILE%`、`%APPDATA%`、`$env:USERPROFILE`、`$env:APPDATA` 写法；挡不住所有写法
 * （变量拼接、编码等），真正的边界是工作目录外不可写与审批档位。
 */
function mentionsSensitive(guard: GroupGuard, cwd: string, raw: string): boolean {
  let text = normalize(raw);
  // 工作目录与可读根（可能在 userData 之下）先去掉，免得命中它们的上级目录
  for (const allowed of [cwd, ...guard.readableRoots]
    .map(normalize)
    .sort((a, b) => b.length - a.length)) {
    if (allowed) text = text.split(allowed).join(' ');
  }
  // `${HOME}`、`${env:APPDATA}` 先去掉花括号
  text = text.replace(/\$\{(env:)?(\w+)\}/g, (_match, env = '', name: string) => `$${env}${name}`);
  const bases: Array<[dir: string | undefined, tokens: string[]]> = [
    [os.homedir(), ['~', '$home', '%userprofile%', '$env:userprofile']],
    [process.env.APPDATA, ['%appdata%', '$env:appdata']],
    [process.env.LOCALAPPDATA, ['%localappdata%', '$env:localappdata']],
  ];
  for (const target of guard.sensitivePaths) {
    const variants = [normalize(target)];
    for (const [dir, tokens] of bases) {
      if (!dir || !isInside(dir, target)) continue;
      const relative = normalize(path.relative(dir, target));
      variants.push(...tokens.map((token) => (relative ? `${token}/${relative}` : token)));
    }
    if (variants.some((variant) => variant !== '' && variant !== '~' && text.includes(variant))) {
      return true;
    }
  }
  return text
    .split(/[\s;&|<>()=,{}[\]]+/)
    .filter(Boolean)
    .some((word) =>
      // 带 `:` 的段（`$env:x`、`HEAD:main`、URL）与 `HEAD~1` 不按文件名判
      sensitiveName(
        word
          .split('/')
          .filter((segment) => !segment.includes(':') && !/~\d/.test(segment))
          .join('/'),
        false
      )
    );
}
