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
  const context = await contextOf(guard, cwd);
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
      if (await inGitDir(context, resolveLikePi(cwd, target))) return GIT_DIR_WRITE;
      const readonlyRefused = await readableRootWriteRefusal(context, target);
      if (readonlyRefused) return readonlyRefused;
      const refused = await readRefusal(context, target);
      if (refused) return refused;
    }
    return undefined;
  }
  if (READ_TOOLS.has(toolName)) {
    const raw = asRecord(input).path;
    const target = typeof raw === 'string' && raw !== '' ? raw : undefined;
    if (toolName !== 'read') {
      // grep / find / ls 不跟随目录里的链接；搜索根是敏感根的上级时结果会带出里面的文件，整次拒绝
      const refused = await searchRootRefusal(context, target ?? '.');
      if (refused) return refused;
    }
    return target === undefined ? undefined : readRefusal(context, target);
  }
  const record = asRecord(input);
  const command = commandOf(input, toolName);
  if (COMMAND_TOOLS.has(toolName) || command !== undefined) {
    const forbidden = command === undefined ? undefined : groupForbiddenAction(command);
    if (forbidden) {
      return `${LABEL}: destructive commands (${forbidden}) are not allowed in group chats and were not run; use a safer alternative or ask the owner to do it.${HEURISTIC_HINT}`;
    }
    if (mentionsSensitive(context, stringsOf(input).join('\n'))) {
      return SENSITIVE_COMMAND;
    }
    return commandPathRefusal(context, record);
  }
  return undefined;
}

/** 一次检查里共用的路径信息：敏感根的真实路径只算一次 */
interface GuardContext {
  guard: GroupGuard;
  cwd: string;
  realCwd: string;
  roots: Array<{ lexical: string; real: string; holdsCwd: boolean }>;
}

async function contextOf(guard: GroupGuard, cwd: string): Promise<GuardContext> {
  const realCwd = await fs.realpath(cwd);
  const roots = await Promise.all(
    guard.sensitivePaths.map(async (root) => {
      const lexical = path.resolve(root);
      const real = await fs.realpath(root).catch(() => lexical);
      // 只有工作目录本身在敏感根里（如 worker 的 worktree 在 userData 下）时，工作目录内才对这个根豁免
      return { lexical, real, holdsCwd: isInside(real, realCwd) || isInside(lexical, cwd) };
    })
  );
  return { guard, cwd, realCwd, roots };
}

/** 启发式检查会误伤提交说明等文字：提示模型去掉像路径的词重写 */
const HEURISTIC_HINT =
  ' This is a heuristic check: if the match is only in a commit message or other descriptive text, rewrite that text without path-like words and try again.';
const SENSITIVE_COMMAND = `${LABEL}: the command refers to keys, credentials or local Fynvra/agent settings (or a directory containing them) and was not run; leave those files alone.${HEURISTIC_HINT}`;
const OUTSIDE_COMMAND = `${LABEL}: the command deletes, moves or overwrites files outside the working directory (or a path that cannot be resolved, e.g. targets piped in) and was not run; only change files inside the working directory, naming them explicitly.${HEURISTIC_HINT}`;
const UNRESOLVED_COMMAND = `${LABEL}: the command uses a path that cannot be checked (a variable, or a relative path after changing to an unknown directory or inside a subshell / pipeline) and was not run; use plain paths inside the working directory.${HEURISTIC_HINT}`;
const GIT_DIR_WRITE = `${LABEL}: files inside .git cannot be changed directly in group chats; use normal git commands instead`;
/** 空设备：重定向到这些不算写文件 */
const NULL_DEVICES = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', 'nul', 'nul:', '$null']);
/** cmd 风格的开关与单独的斜杠（`cmd /c`、`taskkill /f`、提交说明里的 ` / `）：不在搜索类程序的参数里时不按路径算 */
const SLASH_SWITCH = /^(?:[\\/]|\/[a-z])$/i;

/**
 * 命令里的路径（启发式，解析不了就拒绝）：按有效 cwd（跟踪 cd / Set-Location / Push-Location）解析后，
 * 1. 写入目标（删除 / 移动 / 复制 / 写文件 / 重定向）不在工作区真实路径内、或解析不了时拒绝；
 * 2. cd 的去处、搜索类程序的参数、像路径的词：等于敏感根、是它的上级或落在它里面时拒绝；
 * 3. 有效 cwd 未知后（popd、`cd -` 等），相对路径一律拒绝，绝对路径照常检查；
 * 4. 写入目标、cd 去处、搜索参数里有家目录 / AppData 以外的变量时拒绝。
 * shell 命令（command）按 shell 解析；git / git_readonly 等的其他参数只按普通词检查。
 */
async function commandPathRefusal(
  context: GuardContext,
  record: Record<string, unknown>
): Promise<string | undefined> {
  let current: string | undefined = context.cwd;
  if (typeof record.cwd === 'string' && record.cwd !== '') {
    current = resolveLikePi(context.cwd, record.cwd);
    if (current === undefined || (await touchesSensitive(context, current, true))) {
      return SENSITIVE_COMMAND;
    }
  }
  const { command, cwd: _cwd, ...rest } = record;
  const steps: ShellStep[] = typeof command === 'string' ? shellSteps(command) : [];
  for (const text of stringsOf(rest)) {
    for (const word of text.split(/\s+/)) if (word) steps.push({ kind: 'word', word });
  }
  if (steps.some(escapingBraces)) return UNRESOLVED_COMMAND;
  for (const step of steps.flatMap(withFragments)) {
    if (step.kind === 'write') {
      if (step.target !== undefined && NULL_DEVICES.has(step.target.toLowerCase())) continue;
      const target = step.target === undefined ? undefined : resolveShellWord(current, step.target);
      if (target?.absolute === undefined || target.variable) return OUTSIDE_COMMAND;
      const real = await realpathOfNearest(target.absolute).catch(() => undefined);
      if (real === undefined || !isInside(context.realCwd, real)) return OUTSIDE_COMMAND;
      if (await inGitDir(context, real)) return GIT_DIR_WRITE;
      if (await readableRootWriteRefusal(context, target.absolute)) return OUTSIDE_COMMAND;
      if (namedSensitive(step.target as string)) return SENSITIVE_COMMAND;
    } else if (step.kind === 'cd') {
      if (step.unknown) {
        current = undefined;
        continue;
      }
      const target: ShellPath =
        step.target === undefined
          ? { absolute: os.homedir(), partial: false, variable: false }
          : resolveShellWord(current, step.target);
      if (target.absolute === undefined || target.variable) return UNRESOLVED_COMMAND;
      if (await touchesSensitive(context, target.absolute, true)) return SENSITIVE_COMMAND;
      current = target.partial ? undefined : target.absolute;
    } else if (step.kind === 'search') {
      const target = resolveShellWord(current, step.word);
      if (target.absolute === undefined || target.variable) return UNRESOLVED_COMMAND;
      if (await touchesSensitive(context, target.absolute, true)) return SENSITIVE_COMMAND;
      if (namedSensitive(step.word)) return SENSITIVE_COMMAND;
    } else {
      // `-Path:值` 取值部分；短选项紧跟的取值（`-T$USERPROFILE/…`）也当作可能的路径
      const parts = step.word.split(/[=,<>]/).map((raw) => raw.replace(/^-[\w-]+:/, ''));
      if (/^-[^-]/.test(step.word)) parts.push(step.word.slice(2));
      for (const part of parts) {
        if (SLASH_SWITCH.test(part)) continue;
        // 所有词都过文件名规则（`cat id_rsa`、`curl -F f=@server.key`），含说明文字与搜索模式（已知误拦）
        if (namedSensitive(part.replace(/^@/, ''))) return SENSITIVE_COMMAND;
        if (!looksLikePath(expandVariables(part))) continue;
        // 普通词里的其他变量按通配符处理：只检查变量之前的字面前缀
        const target = resolveShellWord(current, part);
        if (target.absolute === undefined) return UNRESOLVED_COMMAND;
        if (await touchesSensitive(context, target.absolute, true)) return SENSITIVE_COMMAND;
      }
    }
  }
  return undefined;
}

/**
 * 带花括号的词：除了原步骤（取 `{` 之前的字面前缀），再把按 `{` `}` `,` 拆出的每个片段当作独立的词检查
 * （`cat {~/.ssh/id_rsa,x}`、`cp a {../outside/b,c}`）。cd 的片段只检查不切换目录，按搜索参数处理
 */
function withFragments(step: ShellStep): ShellStep[] {
  const word = step.kind === 'write' || step.kind === 'cd' ? step.target : step.word;
  if (word === undefined || !word.includes('{')) return [step];
  const fragments = word.split(/[{},]/).filter(Boolean);
  const extra: ShellStep[] = fragments.map((fragment) =>
    step.kind === 'write'
      ? { kind: 'write', target: fragment }
      : step.kind === 'cd'
        ? { kind: 'search', word: fragment }
        : { ...step, word: fragment }
  );
  return step.kind === 'cd' ? [...extra, step] : [step, ...extra];
}

/**
 * 花括号里的片段以 `/` / `\` 开头或含 `..` 路径段（`}` 之后的后缀要求 `..` 紧跟分隔符）：真实展开是「前缀＋片段」，逐片段单独解析会算错去处，直接拒绝。
 * shortcut: 没做完整的花括号展开：`src/{a,b}/../x` 会被误拦，`{a..z}` 序列不展开，
 * `{x,.}./file` 这类片段与前后缀拼出 `..` 的写法拦不住；误拦或绕过多了再做真实展开
 */
function escapingBraces(step: ShellStep): boolean {
  const word = step.kind === 'write' || step.kind === 'cd' ? step.target : step.word;
  if (word === undefined || !word.includes('{')) return false;
  for (const [, delimiter, piece = ''] of word
    .slice(word.indexOf('{'))
    .matchAll(/([{},])([^{},]*)/g)) {
    // `@{u}..HEAD`、`f{1..3}.txt` 里的 `..` 不是路径段
    const parent =
      delimiter === '}' ? /\.\.[\\/]/.test(piece) : /(^|[\\/])\.\.([\\/]|$)/.test(piece);
    if (parent || (delimiter !== '}' && /^[\\/]/.test(piece))) return true;
  }
  return false;
}

/** 像路径的词（变量已展开）：带分隔符、以 `~` / `.` 开头或带盘符；URL 与选项不算 */
function looksLikePath(word: string): boolean {
  if (word === '' || word.startsWith('-') || word.includes('://')) return false;
  return /[\\/]/.test(word) || /^[~.]/.test(word) || /^[a-z]:/i.test(word);
}

/** 展开为真实值的家目录 / AppData 变量（不区分大小写） */
const KNOWN_VARIABLES: Record<string, () => string> = {
  home: () => os.homedir(),
  userprofile: () => os.homedir(),
  appdata: () => process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'),
  localappdata: () => process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'),
  homedrive: () => path.parse(os.homedir()).root.replace(/[\\/]$/, ''),
  homepath: () => os.homedir().slice(path.parse(os.homedir()).root.replace(/[\\/]$/, '').length),
};
/** 展开后仍剩下的变量（`$x`、`${x}`、`%X%`）与 `~user` */
const UNKNOWN_VARIABLE = /\$[\w{]|%[^%\s]+%|^~[^\\/]/;

/** `$HOME`、`${HOME}`、`$env:USERPROFILE`、`%APPDATA%` 等展开成真实值；其他变量原样保留 */
export function expandVariables(word: string): string {
  return word.replace(
    /\$\{(?:env:)?(\w+)\}|\$(?:env:)?(\w+)|%(\w+)%/gi,
    (match, braced?: string, plain?: string, percent?: string) => {
      const name = (braced ?? plain ?? percent ?? '').toLowerCase();
      return KNOWN_VARIABLES[name]?.() ?? match;
    }
  );
}

/**
 * 解析命令里的一个路径词：展开家目录 / AppData 变量，取第一个带通配符（`*` `?` `[`）或其他变量的段之前的字面前缀，
 * 按 pi 的规则归一化后相对有效 cwd 解析。`partial` 表示只取了前缀，`variable` 表示有展开不了的变量；
 * 相对路径而有效 cwd 未知、或归一化失败时 absolute 为 undefined
 */
interface ShellPath {
  absolute: string | undefined;
  partial: boolean;
  variable: boolean;
}

function resolveShellWord(current: string | undefined, word: string): ShellPath {
  const expanded = expandVariables(word);
  let prefix = '';
  let partial = false;
  let variable = false;
  for (const segment of expanded.split(/(?<=[\\/])/)) {
    const unknown = UNKNOWN_VARIABLE.test(prefix === '' ? segment : segment.replace(/^~/, ''));
    // 花括号展开（`~/.cod{e,}x`）和通配符一样只取字面前缀
    if (unknown || /[*?[{]/.test(segment)) {
      partial = true;
      variable = unknown;
      break;
    }
    prefix += segment;
  }
  const normalized = normalizeLikePi(prefix);
  if (normalized === undefined) return { absolute: undefined, partial, variable };
  // 不带盘符的根路径（`\Users…`、`/Users/…`）按有效 cwd 所在的盘解析，不用 agent 进程的当前目录；cwd 未知时解析不了
  const rootless = process.platform === 'win32' && /^[\\/](?![\\/])/.test(normalized);
  const absolute =
    current !== undefined
      ? path.resolve(current, normalized)
      : path.isAbsolute(normalized) && !rootless
        ? path.resolve(normalized)
        : undefined;
  return { absolute, partial, variable };
}

/** 真实路径是工作区的 `.git` 或在它里面：直接改 `.git/config` 能设 mirror / push refspec，绕过强推规则 */
async function inGitDir(context: GuardContext, absolute: string | undefined): Promise<boolean> {
  if (absolute === undefined) return false;
  const real = await realpathOfNearest(absolute).catch(() => absolute);
  return isInside(path.join(context.realCwd, '.git'), real);
}

/** 文件名规则（`*.key`、`id_*`、`.env` 等），用在命令里的所有词上；带 `:` 的段与 `HEAD~1` 不按文件名判 */
function namedSensitive(word: string): boolean {
  return sensitiveName(
    word
      .toLowerCase()
      .replace(/\\+/g, '/')
      .split('/')
      .filter((segment) => !segment.includes(':') && !/~\d/.test(segment))
      .join('/'),
    false
  );
}

/**
 * 绝对路径（按真实路径再比一次）是否落在敏感根里（`ancestors` 时也算等于或是敏感根的上级），且不属于豁免：
 * 落在可读根里；或在工作目录内、而工作目录本身就在这个敏感根里
 */
async function touchesSensitive(
  context: GuardContext,
  absolute: string,
  ancestors: boolean
): Promise<boolean> {
  // realpath 失败（如 Windows 上带 `:` 的 `HEAD:src/a.ts`）时只按字面路径比
  const real = await realpathOfNearest(absolute).catch(() => absolute);
  const inCwd = isInside(context.realCwd, real);
  for (const root of context.roots) {
    const inside = isInside(root.lexical, absolute) || isInside(root.real, real);
    const above = ancestors && (isInside(absolute, root.lexical) || isInside(real, root.real));
    if (!inside && !above) continue;
    if (inCwd && root.holdsCwd) continue;
    if (inside && (await readableRoot(context, absolute))) continue;
    return true;
  }
  return false;
}

function readableRootDirs(context: GuardContext): string[] {
  return context.guard.readableRoots.map((dir) => (/\.md$/i.test(dir) ? path.dirname(dir) : dir));
}

function readableRoot(context: GuardContext, absolute: string): Promise<boolean> {
  return insideReadonlyRoot(readableRootDirs(context), context.cwd, absolute, false);
}

/**
 * 敏感根里放行的只读目录（技能、附件、资料文件夹）在群会话里一律不可写；
 * 即使工作目录恰好包含它们（如独立 Bot 工作区包含 knowledge/），也禁止写入。
 */
async function readableRootWriteRefusal(
  context: GuardContext,
  target: string
): Promise<string | undefined> {
  const dirs = readableRootDirs(context);
  if (dirs.length === 0) return undefined;
  const writableExcluded: string[] = [];
  const lexicalCwd = path.resolve(context.cwd);
  for (const dir of dirs) {
    const resolved = path.resolve(dir);
    const real = await fs.realpath(resolved).catch(() => resolved);
    if (isInside(resolved, lexicalCwd) || isInside(real, context.realCwd)) continue;
    writableExcluded.push(dir);
  }
  if (writableExcluded.length === 0) return undefined;
  if (await insideReadonlyRoot(writableExcluded, context.cwd, target, true).catch(() => true)) {
    return `${LABEL}: ${target} is inside a read-only folder and cannot be written`;
  }
  return undefined;
}

/** grep / find / ls 的搜索根（按真实路径）等于敏感根或是它的上级时拒绝 */
async function searchRootRefusal(
  context: GuardContext,
  target: string
): Promise<string | undefined> {
  const refused = `${LABEL}: ${target} contains sensitive files (keys, credentials or local settings), so it cannot be searched or listed as a whole; search a narrower directory`;
  const absolute = resolveLikePi(context.cwd, target);
  if (absolute === undefined) return refused;
  const real = await realpathOfNearest(absolute).catch(() => undefined);
  if (real === undefined) return refused;
  for (const root of context.roots) {
    if (isInside(absolute, root.lexical) || isInside(real, root.real)) return refused;
  }
  return undefined;
}

/** 参数里的全部字符串（命令、git 参数、cwd 等），层数有限 */
function stringsOf(value: unknown, depth = 0): string[] {
  if (typeof value === 'string') return [value];
  if (depth > 4 || value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap((item) => stringsOf(item, depth + 1));
}

/** 读一个路径（写也先过它）：名字敏感、或落在敏感根里且不属于豁免时拒绝 */
async function readRefusal(context: GuardContext, target: string): Promise<string | undefined> {
  const refused = `${LABEL}: ${target} is a sensitive file or directory (keys, credentials or local settings) and cannot be read or written; leave it alone`;
  const absolute = resolveLikePi(context.cwd, target);
  if (absolute === undefined) return refused;
  // pi 的 read（resolveReadPathAsync）在原路径不存在时依次改试这几种：AM/PM 前的窄空格、NFD、弯引号、NFD 加弯引号
  const candidates = new Set([
    absolute,
    absolute.replace(/ (AM|PM)\./gi, '\u202f$1.'),
    absolute.normalize('NFD'),
    absolute.replace(/'/g, '\u2019'),
    absolute.normalize('NFD').replace(/'/g, '\u2019'),
  ]);
  for (const candidate of candidates) {
    let real: string;
    try {
      real = await realpathOfNearest(candidate);
    } catch {
      return refused;
    }
    if (isGroupSensitivePath(real) || sensitiveName(candidate, false)) return refused;
    if (await touchesSensitive(context, candidate, false)) return refused;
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
 * 启发式：命令文本（含工具参数）里是否提到敏感根。认绝对路径、`~`，以及 {@link KNOWN_VARIABLES} 里的变量
 * （与路径展开共用一份清单）；挡不住所有写法（变量拼接、编码等），真正的边界是工作目录外不可写与审批档位。
 */
function mentionsSensitive(context: GuardContext, raw: string): boolean {
  const { guard, cwd } = context;
  let text = normalize(expandVariables(raw.replace(/["'`]/g, '')));
  // 可读根与（本身在敏感根里的）工作目录先去掉，免得命中它们的上级目录；工作目录包含敏感根时不去掉
  const holdsCwd = context.roots.some((root) => root.holdsCwd);
  for (const allowed of [...(holdsCwd ? [cwd] : []), ...guard.readableRoots]
    .map(normalize)
    .sort((a, b) => b.length - a.length)) {
    if (allowed) text = text.split(allowed).join(' ');
  }
  const home = os.homedir();
  return guard.sensitivePaths.some((target) => {
    const variants = [normalize(target)];
    const relative = isInside(home, target) ? normalize(path.relative(home, target)) : '';
    if (relative) variants.push(`~/${relative}`);
    return variants.some((variant) => variant !== '' && text.includes(variant));
  });
}
