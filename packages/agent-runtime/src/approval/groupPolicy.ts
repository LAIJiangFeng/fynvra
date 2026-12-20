import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchesSensitiveName } from '@fynvra/core';
import { asRecord } from '../tools/args';
import { CONFIG_TOOL_NAME } from '../tools/configTool';
import { type ApprovalKind, commandOf, fileTargetsOf } from './policy';
import { confinedPath, insideReadonlyRoot, realpathOfNearest } from './profilePolicy';
import { groupForbiddenAction } from './protectedCommand';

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
    return typeof raw === 'string' && raw !== '' ? readRefusal(guard, cwd, raw) : undefined;
  }
  const command = commandOf(input, toolName);
  if (COMMAND_TOOLS.has(toolName) || command !== undefined) {
    const forbidden = command === undefined ? undefined : groupForbiddenAction(command);
    if (forbidden) {
      return `${LABEL}: destructive commands (${forbidden}) are not allowed in group chats and were not run; use a safer alternative or ask the owner to do it`;
    }
    if (mentionsSensitive(guard, cwd, stringsOf(input).join('\n'))) {
      return `${LABEL}: the command refers to keys, credentials or local Fynvra/agent settings and was not run; leave those files alone`;
    }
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
  let real: string;
  let realCwd: string;
  try {
    real = await realpathOfNearest(absolute);
    realCwd = await fs.realpath(cwd);
  } catch {
    return refused;
  }
  if (isGroupSensitivePath(real) || sensitiveName(absolute, false)) return refused;
  // 工作目录本身可能在 userData 里（默认的 worktrees 根）：其中的文件只看名字
  if (isInside(realCwd, real)) return undefined;
  for (const root of guard.sensitivePaths) {
    const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
    if (!isInside(path.resolve(root), absolute) && !isInside(realRoot, real)) continue;
    const roots = guard.readableRoots.map((dir) => (/\.md$/i.test(dir) ? path.dirname(dir) : dir));
    if (await insideReadonlyRoot(roots, cwd, absolute, false)) return undefined;
    return refused;
  }
  return undefined;
}

/** 像 pi 一样解析路径参数：去 `@` 前缀、展开 `~`、解析 file:// ；解析不了返回 undefined */
function resolveLikePi(cwd: string, target: string): string | undefined {
  let resolved = target.replace(/^@/, '');
  if (resolved === '~' || /^~[\\/]/.test(resolved)) {
    resolved = path.join(os.homedir(), resolved.slice(1));
  } else if (/^file:/i.test(resolved)) {
    try {
      resolved = fileURLToPath(resolved);
    } catch {
      return undefined;
    }
  }
  return path.resolve(cwd, resolved);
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
