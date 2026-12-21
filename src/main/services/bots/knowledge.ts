// Bot 资料文件夹（默认为 `<userData>/bots/<botId>/knowledge/`，也支持用户自选目录）：
// 路径解析、安全校验、按需建目录、扫描清单与拼提示词。
import type { Dirent } from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import { lstat, mkdir, readdir } from 'node:fs/promises';
import { join, posix, win32 } from 'node:path';
import { type Bot, isValidBotId, isValidBotKnowledgeDir } from '@fynvra/core';
import { translate } from '../../i18n';

/** 提示词里最多列出的资料文件数 */
export const MAX_KNOWLEDGE_FILES = 50;
/** 资料文件夹最多遍历的目录层数（根目录下的文件为第 1 层） */
export const MAX_KNOWLEDGE_DEPTH = 3;

export interface KnowledgeListing {
  files: string[];
  truncated: boolean;
}

export interface ResolvedBotKnowledgeDir {
  /** 当前生效的资料文件夹绝对路径 */
  path: string;
  /** 是否为用户自定义位置 */
  custom: boolean;
}

/** 资料文件夹校验与存在性检测用到的文件系统接口（便于测试注入假实现） */
export interface KnowledgeFs {
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<{ isDirectory(): boolean }>;
}

export interface ValidateKnowledgeDirOptions {
  sensitivePaths: readonly string[];
  fs?: KnowledgeFs;
  platform?: NodeJS.Platform;
}

export interface ValidateDirMessages {
  invalidPath: string;
  notDirectory: string;
  rootForbidden: string;
  sensitiveForbidden: string;
}

export type ValidateKnowledgeDirResult = { ok: true; path: string } | { ok: false; error: string };

/** 构造 Bot 默认私有工作文件夹的绝对路径；非法 botId 直接抛错防路径穿越 */
export function botWorkDir(botsDir: string, botId: string): string {
  if (!isValidBotId(botId)) throw new Error(`invalid bot id: ${botId}`);
  return join(botsDir, botId);
}

/** 构造 Bot 默认资料文件夹的绝对路径；非法 botId 直接抛错防路径穿越 */
export function botKnowledgeDir(botsDir: string, botId: string): string {
  if (!isValidBotId(botId)) throw new Error(`invalid bot id: ${botId}`);
  return join(botsDir, botId, 'knowledge');
}

/** 返回 Bot 当前生效的资料文件夹：设了自定义目录就用它，否则用默认目录 */
export function resolveBotKnowledgeDir(
  botsDir: string,
  bot: Pick<Bot, 'id' | 'knowledgeDir'>
): ResolvedBotKnowledgeDir {
  if (!isValidBotId(bot.id)) throw new Error(`invalid bot id: ${bot.id}`);
  return bot.knowledgeDir !== undefined
    ? { path: bot.knowledgeDir, custom: true }
    : { path: botKnowledgeDir(botsDir, bot.id), custom: false };
}

/** 判断路径是否指向已存在的普通目录 */
export async function isExistingDirectory(
  dir: string,
  fs: Pick<KnowledgeFs, 'stat'> = nodeFs
): Promise<boolean> {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

function isInsideDir(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const pathApi = platform === 'win32' ? win32 : posix;
  const fold = (value: string) => (platform === 'win32' ? value.toLowerCase() : value);
  const relative = pathApi.relative(fold(pathApi.resolve(parent)), fold(pathApi.resolve(child)));
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative))
  );
}

/** 两个路径是否重叠（相同、其中一方是另一方的上级或下级） */
export function pathsOverlap(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  return isInsideDir(a, b, platform) || isInsideDir(b, a, platform);
}

function isRootDirectory(dir: string, pathApi: typeof posix | typeof win32): boolean {
  const resolved = pathApi.resolve(dir);
  return resolved === '/' || pathApi.dirname(resolved) === resolved;
}

/** 取目标或最近已存在祖先的真实路径（即使末级敏感目录尚未创建，也能还原家目录等软链接） */
async function realpathOfNearest(
  target: string,
  fs: Pick<KnowledgeFs, 'realpath'>,
  pathApi: typeof posix | typeof win32
): Promise<string> {
  const tail: string[] = [];
  let current = target;
  for (;;) {
    try {
      return pathApi.join(await fs.realpath(current), ...tail);
    } catch {
      const parent = pathApi.dirname(current);
      if (parent === current) return target;
      tail.unshift(pathApi.basename(current));
      current = parent;
    }
  }
}

/**
 * 校验 Bot 自选目录（工作文件夹 / 资料文件夹共用）：
 * 1. 非空、绝对路径、长度不超过 1024；
 * 2. 取 realpath，必须是已存在的目录；
 * 3. 不能是驱动器根目录或 `/`；
 * 4. 不能与任意群敏感路径重叠（相同、上级或下级）。
 */
async function validateBotDir(
  candidate: string,
  options: ValidateKnowledgeDirOptions,
  messages: ValidateDirMessages
): Promise<ValidateKnowledgeDirResult> {
  const fs = options.fs ?? nodeFs;
  const platform = options.platform ?? process.platform;
  const pathApi = platform === 'win32' ? win32 : posix;

  if (!isValidBotKnowledgeDir(candidate) || !pathApi.isAbsolute(candidate)) {
    return { ok: false, error: messages.invalidPath };
  }
  if (isRootDirectory(candidate, pathApi)) {
    return { ok: false, error: messages.rootForbidden };
  }

  let real: string;
  try {
    real = await fs.realpath(candidate);
  } catch {
    return { ok: false, error: messages.notDirectory };
  }
  if (!isValidBotKnowledgeDir(real) || !pathApi.isAbsolute(real)) {
    return { ok: false, error: messages.invalidPath };
  }
  if (!(await isExistingDirectory(real, fs))) {
    return { ok: false, error: messages.notDirectory };
  }
  if (isRootDirectory(real, pathApi)) {
    return { ok: false, error: messages.rootForbidden };
  }

  const candidateVariants = [pathApi.resolve(candidate), pathApi.resolve(real)];
  for (const sensitive of options.sensitivePaths) {
    const lexicalSensitive = pathApi.resolve(sensitive);
    const realSensitive = await realpathOfNearest(lexicalSensitive, fs, pathApi);
    for (const candidatePath of candidateVariants) {
      if (
        pathsOverlap(candidatePath, lexicalSensitive, platform) ||
        pathsOverlap(candidatePath, realSensitive, platform)
      ) {
        return { ok: false, error: messages.sensitiveForbidden };
      }
    }
  }

  return { ok: true, path: pathApi.resolve(real) };
}

/** 校验自定义资料文件夹 */
export async function validateBotKnowledgeDir(
  candidate: string,
  options: ValidateKnowledgeDirOptions
): Promise<ValidateKnowledgeDirResult> {
  return validateBotDir(candidate, options, {
    invalidPath: translate('bots.knowledgeInvalidPath'),
    notDirectory: translate('bots.knowledgeNotDirectory'),
    rootForbidden: translate('bots.knowledgeRootForbidden'),
    sensitiveForbidden: translate('bots.knowledgeSensitiveForbidden'),
  });
}

/** 校验自定义工作文件夹 */
export async function validateBotWorkDir(
  candidate: string,
  options: ValidateKnowledgeDirOptions
): Promise<ValidateKnowledgeDirResult> {
  return validateBotDir(candidate, options, {
    invalidPath: translate('bots.workDirInvalidPath'),
    notDirectory: translate('bots.workDirNotDirectory'),
    rootForbidden: translate('bots.workDirRootForbidden'),
    sensitiveForbidden: translate('bots.workDirSensitiveForbidden'),
  });
}

/** 懒创建 Bot 资料文件夹，并确认目标不是符号链接或非目录 */
export async function ensureBotKnowledgeDir(botsDir: string, botId: string): Promise<string> {
  const dir = botKnowledgeDir(botsDir, botId);
  await mkdir(dir, { recursive: true });
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('knowledge folder path is not a regular directory');
  }
  return dir;
}

/**
 * 列出资料文件夹内 3 层以内的非隐藏普通文件（跳过符号链接），按层级广度优先最多取 50 个。
 * 目录不存在、不可读或非普通目录时按空清单返回，不抛异常。
 */
export async function listBotKnowledgeFiles(dir: string): Promise<KnowledgeListing> {
  try {
    const rootInfo = await lstat(dir);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      return { files: [], truncated: false };
    }
  } catch {
    return { files: [], truncated: false };
  }

  const files: string[] = [];
  let truncated = false;
  let queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: dir, rel: '', depth: 1 }];

  while (queue.length > 0 && !truncated) {
    const nextQueue: typeof queue = [];
    for (const current of queue) {
      let entries: Dirent[];
      try {
        entries = await readdir(current.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        // 跳过隐藏文件 / 目录与符号链接
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const relPath = current.rel ? `${current.rel}/${entry.name}` : entry.name;
        if (entry.isFile()) {
          if (files.length >= MAX_KNOWLEDGE_FILES) {
            truncated = true;
            break;
          }
          files.push(relPath);
        } else if (entry.isDirectory() && current.depth < MAX_KNOWLEDGE_DEPTH) {
          nextQueue.push({
            abs: join(current.abs, entry.name),
            rel: relPath,
            depth: current.depth + 1,
          });
        }
      }
      if (truncated) break;
    }
    queue = nextQueue;
  }

  return { files, truncated };
}

/** 生成拼接在会话系统提示词末尾的资料说明；目录不存在或为空时返回 undefined */
export function formatBotKnowledgePrompt(
  dir: string,
  listing: KnowledgeListing
): string | undefined {
  if (listing.files.length === 0) return undefined;
  return [
    '# Knowledge folder',
    `Folder: ${dir}`,
    'Read relevant files from this folder as needed before answering.',
    ...listing.files.map((file) => `- ${file}`),
    ...(listing.truncated ? [`- … (showing first ${MAX_KNOWLEDGE_FILES} files)`] : []),
  ].join('\n');
}

/** 扫描资料文件夹并生成提示词片段；目录不存在或没有可见文件时返回 undefined */
export async function readBotKnowledgePrompt(dir: string): Promise<string | undefined> {
  return formatBotKnowledgePrompt(dir, await listBotKnowledgeFiles(dir));
}
