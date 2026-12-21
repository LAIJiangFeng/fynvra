// Bot 工作文件夹通用路径校验与目录检测：不包含具体功能文案耦合，供工作文件夹及未来目录选择复用。
import * as nodeFs from 'node:fs/promises';
import { join, posix, win32 } from 'node:path';
import { isValidBotId } from '@fynvra/core';
import { translate } from '../../i18n';

const MAX_BOT_FOLDER_PATH_CHARS = 1024;

/** 目录校验与存在性检测用到的文件系统接口（便于测试注入假实现） */
export interface BotFolderFs {
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<{ isDirectory(): boolean }>;
}

/** 校验失败提示文案（未传入时默认使用工作文件夹提示） */
export interface ValidateBotFolderMessages {
  invalidPath: string;
  notDirectory: string;
  rootForbidden: string;
  sensitiveForbidden: string;
}

export interface ValidateBotFolderOptions {
  sensitivePaths: readonly string[];
  fs?: BotFolderFs;
  platform?: NodeJS.Platform;
  messages?: ValidateBotFolderMessages;
}

export type ValidateBotFolderResult = { ok: true; path: string } | { ok: false; error: string };

/** 构造 Bot 默认私有工作文件夹的绝对路径；非法 botId 直接抛错防路径穿越 */
export function botWorkDir(botsDir: string, botId: string): string {
  if (!isValidBotId(botId)) throw new Error(`invalid bot id: ${botId}`);
  return join(botsDir, botId);
}

/** 判断路径是否指向已存在的普通目录 */
export async function isExistingDirectory(
  dir: string,
  fs: Pick<BotFolderFs, 'stat'> = nodeFs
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

function isValidFolderPath(value: unknown, pathApi: typeof posix | typeof win32): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_BOT_FOLDER_PATH_CHARS &&
    !/[\0\r\n]/.test(value) &&
    pathApi.isAbsolute(value)
  );
}

/** 取目标或最近已存在祖先的真实路径（即使末级敏感目录尚未创建，也能还原家目录等软链接） */
async function realpathOfNearest(
  target: string,
  fs: Pick<BotFolderFs, 'realpath'>,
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

function defaultFolderMessages(): ValidateBotFolderMessages {
  return {
    invalidPath: translate('bots.workDirInvalidPath'),
    notDirectory: translate('bots.workDirNotDirectory'),
    rootForbidden: translate('bots.workDirRootForbidden'),
    sensitiveForbidden: translate('bots.workDirSensitiveForbidden'),
  };
}

/**
 * 校验 Bot 自选文件夹：
 * 1. 非空、绝对路径、不含控制字符且长度不超过 1024；
 * 2. 取 realpath，必须是已存在的目录；
 * 3. 不能是驱动器根目录或 `/`；
 * 4. 不能与任意群敏感路径重叠（相同、上级或下级）。
 */
export async function validateBotFolder(
  candidate: string,
  options: ValidateBotFolderOptions
): Promise<ValidateBotFolderResult> {
  const fs = options.fs ?? nodeFs;
  const platform = options.platform ?? process.platform;
  const pathApi = platform === 'win32' ? win32 : posix;
  const messages = options.messages ?? defaultFolderMessages();

  if (!isValidFolderPath(candidate, pathApi)) {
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
  if (!isValidFolderPath(real, pathApi)) {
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
