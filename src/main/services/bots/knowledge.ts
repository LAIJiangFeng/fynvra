// Bot 资料文件夹（默认为 `<userData>/bots/<botId>/knowledge/`，也支持用户自选目录）：
// 路径解析、安全校验、按需建目录、扫描清单与拼提示词。
import type { Dirent } from 'node:fs';
import { lstat, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { type Bot, isValidBotId } from '@fynvra/core';
import { translate } from '../../i18n';
import {
  type BotFolderFs,
  type ValidateBotFolderOptions,
  type ValidateBotFolderResult,
  validateBotFolder,
} from './folder';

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

export type KnowledgeFs = BotFolderFs;
export type ValidateKnowledgeDirOptions = Omit<ValidateBotFolderOptions, 'messages'>;
export type ValidateKnowledgeDirResult = ValidateBotFolderResult;

export { isExistingDirectory, pathsOverlap } from './folder';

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

/** 校验自定义资料文件夹 */
export async function validateBotKnowledgeDir(
  candidate: string,
  options: ValidateKnowledgeDirOptions
): Promise<ValidateKnowledgeDirResult> {
  return validateBotFolder(candidate, {
    ...options,
    messages: {
      invalidPath: translate('bots.knowledgeInvalidPath'),
      notDirectory: translate('bots.knowledgeNotDirectory'),
      rootForbidden: translate('bots.knowledgeRootForbidden'),
      sensitiveForbidden: translate('bots.knowledgeSensitiveForbidden'),
    },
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
