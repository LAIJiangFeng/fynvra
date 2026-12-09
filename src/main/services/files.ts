import { createHash, randomUUID } from 'node:crypto';
import { type BigIntStats, constants } from 'node:fs';
import { copyFile, lstat, mkdir, open, opendir, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  type CreateEntryRequest,
  type DirectoryRequest,
  type DirectoryResult,
  type EntryRefRequest,
  type EntryResult,
  type FileError,
  type FileGitLineStat,
  type FileGitStatus,
  type FilePreview,
  type FileRequest,
  type FileResult,
  type FileWriteRequest,
  type FileWriteResult,
  type MutationResult,
  parseCreateEntryRequest,
  parseDirectoryRequest,
  parseEntryRefRequest,
  parseFileRequest,
  parseRenameEntryRequest,
  parseWorkspaceGitStatusRequest,
  parseWriteRequest,
  type RenameEntryRequest,
  type ResolveResult,
  type WorkspaceFileEntry,
  type WorkspaceGitStatusRequest,
  type WorkspaceGitStatusResult,
} from '@shared/types/files';
import type { Workspace } from '@shared/types/workspace';
import WordExtractor from 'word-extractor';
import { runGit as defaultRunGit, type GitRunner } from './gitRepository';

export const MAX_TEXT_BYTES = 256 * 1024;
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
/** 超过 MAX_TEXT_BYTES 的文本以只读方式预览，上限如下。 */
export const MAX_READONLY_TEXT_BYTES = 10 * 1024 * 1024;
/** PDF / Word 只读预览的上限；仅在扩展名匹配时放宽有界读取。 */
export const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;
export const MAX_DIRECTORY_ENTRIES = 2000;
const MAX_GIT_STATUS_ENTRIES = 10_000;
const MAX_UNTRACKED_STAT_FILES = 200;

const GIT_STATUS_ARGS = [
  '--no-optional-locks',
  '-c',
  'core.quotepath=false',
  '-c',
  'core.fsmonitor=false',
  'status',
  '--porcelain=v1',
  '-z',
  '-uall',
];

const GIT_DIFF_NUMSTAT_HEAD_ARGS = [
  '--no-optional-locks',
  '-c',
  'core.quotepath=false',
  'diff',
  '--numstat',
  '-z',
  'HEAD',
];

const GIT_DIFF_NUMSTAT_CACHED_ARGS = [
  '--no-optional-locks',
  '-c',
  'core.quotepath=false',
  'diff',
  '--numstat',
  '-z',
  '--cached',
];

function isValidRelativeStatusPath(path: string): boolean {
  if (!path || path.startsWith('/') || path.includes('\0')) return false;
  return !path.split('/').some((part) => !part || part === '.' || part === '..');
}

function classifyPorcelainXY(x: string, y: string): FileGitStatus | null {
  if (x === '!' && y === '!') return null;
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
    return 'conflicted';
  }
  if (y === 'D' || (x === 'D' && y === ' ')) return 'deleted';
  if (y === 'M' || y === 'T') return 'modified';
  if (x === 'R') return 'renamed';
  if (x === 'C') return 'copied';
  if (x === 'A' || y === 'A') return 'added';
  if (x === 'M' || x === 'T') return 'modified';
  return 'modified';
}

/** 解析 `git status --porcelain=v1 -z -unormal` 输出，分离文件路径状态与未跟踪目录前缀 */
export function parsePorcelainGitStatus(stdout: string): {
  files: Record<string, FileGitStatus>;
  untrackedDirs: string[];
} {
  const files: Record<string, FileGitStatus> = {};
  const untrackedDirs: string[] = [];
  if (!stdout) return { files, untrackedDirs };

  const tokens = stdout.split('\0');
  let count = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4 || token[2] !== ' ') continue;
    const x = token[0];
    const y = token[1];
    const rawPath = token.slice(3);
    // R / C 在 -z 输出中紧跟一条旧路径，消费掉以免被误解析为状态行
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1;
    }
    if (count >= MAX_GIT_STATUS_ENTRIES) break;

    const normPath = rawPath.replace(/\\/g, '/');
    if (x === '?' && y === '?') {
      if (normPath.endsWith('/')) {
        const dirPath = normPath.slice(0, -1);
        if (isValidRelativeStatusPath(dirPath)) {
          untrackedDirs.push(dirPath);
          count += 1;
        }
      } else if (isValidRelativeStatusPath(normPath)) {
        files[normPath] = 'untracked';
        count += 1;
      }
      continue;
    }

    const status = classifyPorcelainXY(x, y);
    if (status && isValidRelativeStatusPath(normPath)) {
      files[normPath] = status;
      count += 1;
    }
  }

  return { files, untrackedDirs };
}

/** 解析 `git diff --numstat -z` 输出，跳过二进制条目并保留有效相对路径 */
export function parseGitNumstatZ(stdout: string): Record<string, FileGitLineStat> {
  const stats: Record<string, FileGitLineStat> = {};
  if (!stdout) return stats;

  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const firstTab = token.indexOf('\t');
    if (firstTab < 0) continue;
    const secondTab = token.indexOf('\t', firstTab + 1);
    if (secondTab < 0) continue;

    const addedStr = token.slice(0, firstTab);
    const removedStr = token.slice(firstTab + 1, secondTab);
    const rest = token.slice(secondTab + 1);
    let rawPath = rest;
    if (rest === '') {
      const newPath = tokens[i + 2];
      i += 2;
      rawPath = newPath ?? '';
    }
    if (addedStr === '-' || removedStr === '-') continue;
    const added = Number.parseInt(addedStr, 10);
    const removed = Number.parseInt(removedStr, 10);
    if (!Number.isFinite(added) || !Number.isFinite(removed) || added < 0 || removed < 0) {
      continue;
    }
    const normPath = rawPath.replace(/\\/g, '/');
    if (isValidRelativeStatusPath(normPath)) {
      stats[normPath] = { added, removed };
    }
  }
  return stats;
}

async function countUntrackedTextLines(root: string, relPath: string): Promise<number | null> {
  try {
    const full = await checkedPath(root, relPath);
    const handle = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_TEXT_BYTES) return null;
      if (info.size === 0) return 0;
      const buf = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < buf.length) {
        const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const slice = offset === buf.length ? buf : buf.subarray(0, offset);
      if (slice.length === 0) return 0;
      if (slice.includes(0)) return null;
      let newlines = 0;
      for (let i = 0; i < slice.length; i += 1) {
        if (slice[i] === 0x0a) newlines += 1;
      }
      return newlines + (slice[slice.length - 1] === 0x0a ? 0 : 1);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

interface WorkspaceFiles {
  root: string;
  entries: Map<string, WorkspaceFileEntry>;
  ids: Map<string, string>;
}

class FileAccessError extends Error {
  constructor(readonly code: FileError) {
    super(code);
  }
}

function failure(error: unknown): { ok: false; error: FileError } {
  if (error instanceof FileAccessError) return { ok: false, error: error.code };
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return {
    ok: false,
    error: code === 'ENOENT' || code === 'ENOTDIR' ? 'entryNotFound' : 'unavailable',
  };
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** 先校验真实路径，再拒绝链接本身；旧条目的父目录被换成外部链接时同样不可读。 */
async function checkedPath(root: string, rel: string): Promise<string> {
  const path = join(root, rel);
  const target = await realpath(path);
  if (!isWithin(root, target)) throw new FileAccessError('outsideWorkspace');
  if ((await lstat(path)).isSymbolicLink()) throw new FileAccessError('notFile');
  return target;
}

function imageMime(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
    return 'image/webp';
  return null;
}

type DocumentFormat = 'pdf' | 'docx' | 'doc';

const DOCUMENT_MAGIC: Record<DocumentFormat, Buffer> = {
  pdf: Buffer.from('%PDF-', 'ascii'),
  docx: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  doc: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
};

function documentFormatOf(path: string): DocumentFormat | null {
  const ext = extname(path).toLowerCase();
  return ext === '.pdf' ? 'pdf' : ext === '.docx' ? 'docx' : ext === '.doc' ? 'doc' : null;
}

/** 扩展名与魔数必须同时匹配，否则按原有二进制逻辑处理。 */
function isDocument(format: DocumentFormat | null, bytes: Buffer): format is DocumentFormat {
  if (!format) return false;
  const magic = DOCUMENT_MAGIC[format];
  return bytes.length >= magic.length && bytes.subarray(0, magic.length).equals(magic);
}

/** 旧版 .doc 转 .docx（Main 注入）；失败原因只区分不可用与失败。 */
export type ConvertDoc = (
  bytes: Buffer
) => Promise<
  | { ok: true; docx: Buffer }
  | { ok: false; reason: 'unavailable' | 'failed' | 'timeout' | 'tooLarge' }
>;

async function documentPreview(
  format: DocumentFormat,
  bytes: Buffer,
  size: number,
  convertDoc?: ConvertDoc
): Promise<FilePreview> {
  // 复制到独立的 ArrayBuffer：结构化克隆会带上视图背后的整个缓冲区。
  if (format === 'pdf') return { kind: 'pdf', data: new Uint8Array(bytes), size };
  if (format === 'docx') return { kind: 'docx', data: new Uint8Array(bytes), size };
  let conversion: 'unavailable' | 'failed' | undefined;
  if (convertDoc) {
    const converted = await convertDoc(bytes).catch(
      () => ({ ok: false, reason: 'failed' }) as const
    );
    if (converted.ok)
      return { kind: 'docx', data: new Uint8Array(converted.docx), size, convertedFrom: 'doc' };
    conversion = converted.reason === 'unavailable' ? 'unavailable' : 'failed';
  }
  try {
    const document = await new WordExtractor().extract(bytes);
    return {
      kind: 'document-text',
      format: 'doc',
      text: document.getBody(),
      size,
      ...(conversion ? { conversion } : {}),
    };
  } catch {
    return { kind: 'unsupported', reason: 'unreadable', size };
  }
}

function versionOf(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function previewOf(
  bytes: Buffer,
  size: number,
  format: DocumentFormat | null,
  convertDoc?: ConvertDoc
): Promise<FilePreview> {
  if (format && size > MAX_DOCUMENT_BYTES) return { kind: 'unsupported', reason: 'tooLarge', size };
  if (isDocument(format, bytes)) return documentPreview(format, bytes, size, convertDoc);
  const mime = imageMime(bytes);
  if ((mime && size > MAX_IMAGE_BYTES) || size > MAX_READONLY_TEXT_BYTES)
    return { kind: 'unsupported', reason: 'tooLarge', size };
  if (mime)
    return { kind: 'image', dataUrl: `data:${mime};base64,${bytes.toString('base64')}`, size };
  try {
    if (bytes.includes(0)) throw new Error('二进制文件');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return {
      kind: 'text',
      text,
      size,
      version: versionOf(bytes),
      ...(size > MAX_TEXT_BYTES ? { readOnly: true as const } : {}),
    };
  } catch {
    return { kind: 'unsupported', reason: 'binary', size };
  }
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  // Windows 的路径 stat 返回 dev=0，句柄 stat 则返回卷号，不能直接比较。
  return a.ino === b.ino && (process.platform === 'win32' || a.dev === b.dev);
}

/** convertDoc 只由 files:read 的预览路径传入；保存前的冲突检查不会启动 Word。 */
async function snapshot(files: WorkspaceFiles, entry: WorkspaceFileEntry, convertDoc?: ConvertDoc) {
  if (entry.kind !== 'file') throw new FileAccessError('notFile');
  const path = await checkedPath(files.root, entry.relativePath);
  if (!(await lstat(path)).isFile()) throw new FileAccessError('notFile');
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  );
  let read: { info: BigIntStats; bytes: Buffer; format: DocumentFormat | null };
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) throw new FileAccessError('notFile');
    const checked = await checkedPath(files.root, entry.relativePath);
    if (checked !== path || !sameFile(await lstat(checked, { bigint: true }), info))
      throw new FileAccessError('conflict');
    const format = documentFormatOf(path);
    const limit = format ? MAX_DOCUMENT_BYTES : Math.max(MAX_IMAGE_BYTES, MAX_READONLY_TEXT_BYTES);
    let bytes = Buffer.alloc(0);
    if (info.size <= BigInt(limit)) {
      // 有界读取，即便文件同时增长也不把无限内容带进 IPC。
      const buffer = Buffer.alloc(Math.min(Number(info.size), limit) + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      bytes = buffer.subarray(0, offset);
    }
    const after = await handle.stat({ bigint: true });
    if (
      info.mtimeNs !== after.mtimeNs ||
      info.ctimeNs !== after.ctimeNs ||
      info.size !== after.size
    )
      throw new FileAccessError('conflict');
    read = { info, bytes, format };
  } finally {
    await handle.close();
  }
  // 先关闭句柄再解析，.doc 正文提取期间不占用文件。
  const { info, bytes, format } = read;
  return {
    path,
    info,
    bytes,
    preview: await previewOf(bytes, Math.max(Number(info.size), bytes.length), format, convertDoc),
  };
}

/** 文件权限来自 Main 签发的条目 id，不接受 Renderer 提供的路径。所有访问仅限已登记工作区。 */
export interface FilesHtmlTarget {
  workspaceId: string;
  rootPath: string;
  relativePath: string;
}

export interface FilesShell {
  /** 在系统资源管理器中选中显示。 */
  reveal(path: string): void;
  /** 把文件写进系统剪贴板（Windows 为文件本体，其他平台由实现退回路径文本）。 */
  copyFiles(paths: string[]): void;
  /** 移到系统回收站；不直接抹除。 */
  trash(path: string): Promise<void>;
  /** 仅供 openHtml 在真实路径、文件类型及扩展名校验后调用。 */
  openHtml(target: FilesHtmlTarget): Promise<void>;
}

const noopShell: FilesShell = {
  reveal: () => undefined,
  copyFiles: () => undefined,
  trash: async () => undefined,
  openHtml: async () => {
    throw new FileAccessError('unavailable');
  },
};

export function createFilesService({
  getWorkspace,
  shell = noopShell,
  convertDoc,
  runGit = defaultRunGit,
}: {
  getWorkspace(id: string): Workspace | undefined;
  shell?: FilesShell;
  /** 可选：.doc 预览先转换为 .docx；不传时只提取文字。 */
  convertDoc?: ConvertDoc;
  /** 可选：测试注入用 */
  runGit?: GitRunner;
}) {
  const workspaces = new Map<string, WorkspaceFiles>();
  const writes = new Map<string, Promise<unknown>>();
  const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

  async function workspace(id: string): Promise<WorkspaceFiles> {
    const registered = getWorkspace(id);
    if (!registered) {
      workspaces.delete(id);
      throw new FileAccessError('workspaceNotFound');
    }
    const root = await realpath(registered.repoPath);
    let cached = workspaces.get(id);
    if (!cached || cached.root !== root) {
      cached = { root, entries: new Map(), ids: new Map() };
      workspaces.set(id, cached);
    }
    return cached;
  }

  function find(files: WorkspaceFiles, id: string): WorkspaceFileEntry {
    const entry = files.entries.get(id);
    if (!entry) throw new FileAccessError('entryNotFound');
    return entry;
  }

  async function save(input: FileWriteRequest): Promise<FileWriteResult> {
    const files = await workspace(input.workspaceId);
    const entry = find(files, input.fileId);
    const current = await snapshot(files, entry);
    if (current.preview.kind !== 'text')
      throw new FileAccessError(
        current.preview.kind === 'unsupported' && current.preview.reason === 'tooLarge'
          ? 'tooLarge'
          : 'notText'
      );
    if (current.preview.readOnly) throw new FileAccessError('tooLarge');
    if (current.preview.version !== input.version) throw new FileAccessError('conflict');
    if (input.text.includes('\0')) throw new FileAccessError('notText');
    const bom = current.bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
    const bytes = Buffer.from(`${bom ? '\ufeff' : ''}${input.text}`, 'utf8');
    if (bytes.length > MAX_TEXT_BYTES) throw new FileAccessError('tooLarge');
    const temporary = join(dirname(current.path), `.fynvra-${randomUUID()}.tmp`);
    let created = false;
    try {
      const handle = await open(temporary, 'wx', Number(current.info.mode) & 0o777);
      created = true;
      try {
        await handle.chmod(Number(current.info.mode) & 0o777);
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      // 替换前再次核对路径、身份和内容，拒绝保存过程中已被外部更新的文件。
      const latest = await snapshot(await workspace(input.workspaceId), entry);
      if (
        latest.path !== current.path ||
        !sameFile(latest.info, current.info) ||
        latest.preview.kind !== 'text' ||
        latest.preview.version !== input.version
      )
        throw new FileAccessError('conflict');
      await rename(temporary, current.path);
      created = false;
      return {
        ok: true,
        preview: { kind: 'text', text: input.text, version: versionOf(bytes), size: bytes.length },
      };
    } finally {
      if (created) await unlink(temporary).catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------------
  // 条目变更（右键菜单）：新建 / 重命名 / 副本 / 删除 / 显示 / 复制 / 解析路径

  const NAME_MAX_CHARS = 120;

  function normalizedName(raw: string): string | null {
    const name = raw.trim();
    const control = Array.from(name).some(
      (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127
    );
    if (
      !name ||
      name === '.' ||
      name === '..' ||
      name.length > NAME_MAX_CHARS ||
      name.includes('/') ||
      name.includes('\\') ||
      control
    )
      return null;
    return name;
  }

  /** 条目所在目录（根目录时 relativePath 为空串）：目录本身经 realpath 校验，拒绝符号链接目录。 */
  async function parentOf(
    files: WorkspaceFiles,
    parentDirectoryId?: string
  ): Promise<{ path: string; relativePath: string }> {
    const parent = parentDirectoryId ? find(files, parentDirectoryId) : null;
    if (parent && parent.kind !== 'directory') throw new FileAccessError('notDirectory');
    const relativePath = parent?.relativePath ?? '';
    return { path: await checkedPath(files.root, relativePath), relativePath };
  }

  function register(
    files: WorkspaceFiles,
    relativePath: string,
    kind: WorkspaceFileEntry['kind']
  ): WorkspaceFileEntry {
    const id = files.ids.get(relativePath) ?? randomUUID();
    const entry = { id, name: basename(relativePath), relativePath, kind };
    files.ids.set(relativePath, id);
    files.entries.set(id, entry);
    return entry;
  }

  /** 重命名 / 删除后的缓存改写：条目本身与所有子条目（id 不变），newRel 为 null 时只清除。 */
  function rewritePrefix(files: WorkspaceFiles, oldRel: string, newRel: string | null): void {
    for (const [id, entry] of [...files.entries]) {
      if (entry.relativePath !== oldRel && !entry.relativePath.startsWith(`${oldRel}/`)) continue;
      files.entries.delete(id);
      files.ids.delete(entry.relativePath);
      if (newRel !== null) {
        const next = `${newRel}${entry.relativePath.slice(oldRel.length)}`;
        files.ids.set(next, id);
        files.entries.set(id, { ...entry, name: basename(next), relativePath: next });
      }
    }
  }

  async function exists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch {
      return false;
    }
  }

  /** dirname 的无点版本：顶层条目的父目录相对路径为空串。 */
  const parentRelOf = (relativePath: string): string => {
    const parent = dirname(relativePath);
    return parent === '.' ? '' : parent;
  };

  /** 条目自身的绝对路径：父目录经校验后拼名字，符号链接也只指向链接本身（删除 / 显示 / 复制安全）。 */
  async function pathOf(files: WorkspaceFiles, entry: WorkspaceFileEntry): Promise<string> {
    const parentPath = await checkedPath(files.root, parentRelOf(entry.relativePath));
    return join(parentPath, entry.name);
  }

  async function create(raw: CreateEntryRequest): Promise<EntryResult> {
    const input = parseCreateEntryRequest(raw);
    if (!input) return { ok: false, error: 'invalidRequest' };
    try {
      const files = await workspace(input.workspaceId);
      const name = normalizedName(input.name);
      if (!name) throw new FileAccessError('invalidName');
      const parent = await parentOf(files, input.parentDirectoryId);
      const target = join(parent.path, name);
      if (await exists(target)) throw new FileAccessError('exists');
      try {
        if (input.kind === 'file') {
          const handle = await open(target, 'wx');
          await handle.close();
        } else {
          await mkdir(target);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST')
          throw new FileAccessError('exists');
        throw error;
      }
      const relativePath = parent.relativePath ? `${parent.relativePath}/${name}` : name;
      return { ok: true, entry: register(files, relativePath, input.kind) };
    } catch (error) {
      return failure(error);
    }
  }

  async function renameEntry(raw: RenameEntryRequest): Promise<EntryResult> {
    const input = parseRenameEntryRequest(raw);
    if (!input) return { ok: false, error: 'invalidRequest' };
    try {
      const files = await workspace(input.workspaceId);
      const entry = find(files, input.entryId);
      const name = normalizedName(input.name);
      if (!name) throw new FileAccessError('invalidName');
      if (name === entry.name) return { ok: true, entry };
      const parentRel = parentRelOf(entry.relativePath);
      const parentPath = await checkedPath(files.root, parentRel);
      const target = join(parentPath, name);
      if (await exists(target)) throw new FileAccessError('exists');
      const source =
        entry.kind === 'symlink'
          ? join(parentPath, entry.name)
          : await checkedPath(files.root, entry.relativePath);
      await rename(source, target);
      const newRel = parentRel ? `${parentRel}/${name}` : name;
      rewritePrefix(files, entry.relativePath, newRel);
      return {
        ok: true,
        entry: files.entries.get(entry.id) ?? { ...entry, name, relativePath: newRel },
      };
    } catch (error) {
      return failure(error);
    }
  }

  async function duplicate(raw: EntryRefRequest): Promise<EntryResult> {
    const input = parseEntryRefRequest(raw);
    if (!input) return { ok: false, error: 'invalidRequest' };
    try {
      const files = await workspace(input.workspaceId);
      const entry = find(files, input.entryId);
      if (entry.kind !== 'file') throw new FileAccessError('notFile');
      const source = await checkedPath(files.root, entry.relativePath);
      const parentRel = parentRelOf(entry.relativePath);
      const parentPath = await checkedPath(files.root, parentRel);
      const ext = extname(entry.name);
      const stem = ext ? entry.name.slice(0, -ext.length) : entry.name;
      let name = `${stem} copy${ext}`;
      for (let n = 2; await exists(join(parentPath, name)); n++) {
        if (n > 99) throw new FileAccessError('exists');
        name = `${stem} copy ${n}${ext}`;
      }
      await copyFile(source, join(parentPath, name));
      const relativePath = parentRel ? `${parentRel}/${name}` : name;
      return { ok: true, entry: register(files, relativePath, 'file') };
    } catch (error) {
      return failure(error);
    }
  }

  async function remove(raw: EntryRefRequest): Promise<MutationResult> {
    const input = parseEntryRefRequest(raw);
    if (!input) return { ok: false, error: 'invalidRequest' };
    try {
      const files = await workspace(input.workspaceId);
      const entry = find(files, input.entryId);
      const target = await pathOf(files, entry);
      await shell.trash(target);
      rewritePrefix(files, entry.relativePath, null);
      return { ok: true };
    } catch (error) {
      return failure(error);
    }
  }

  async function reveal(raw: EntryRefRequest): Promise<MutationResult> {
    const input = parseEntryRefRequest(raw);
    if (!input) return { ok: false, error: 'invalidRequest' };
    try {
      const files = await workspace(input.workspaceId);
      shell.reveal(await pathOf(files, await find(files, input.entryId)));
      return { ok: true };
    } catch (error) {
      return failure(error);
    }
  }

  async function copy(raw: EntryRefRequest): Promise<MutationResult> {
    const input = parseEntryRefRequest(raw);
    if (!input) return { ok: false, error: 'invalidRequest' };
    try {
      const files = await workspace(input.workspaceId);
      shell.copyFiles([await pathOf(files, await find(files, input.entryId))]);
      return { ok: true };
    } catch (error) {
      return failure(error);
    }
  }

  async function resolve(raw: EntryRefRequest): Promise<ResolveResult> {
    const input = parseEntryRefRequest(raw);
    if (!input) return { ok: false, error: 'invalidRequest' };
    try {
      const files = await workspace(input.workspaceId);
      return { ok: true, path: await pathOf(files, await find(files, input.entryId)) };
    } catch (error) {
      return failure(error);
    }
  }

  async function openHtml(raw: unknown): Promise<MutationResult> {
    const input = parseEntryRefRequest(raw);
    if (!input) return { ok: false, error: 'invalidRequest' };
    try {
      const files = await workspace(input.workspaceId);
      const entry = find(files, input.entryId);
      if (entry.kind !== 'file') throw new FileAccessError('notFile');
      if (!/\.html?$/i.test(entry.name)) throw new FileAccessError('notHtml');
      const path = await checkedPath(files.root, entry.relativePath);
      if (!(await lstat(path)).isFile()) throw new FileAccessError('notFile');
      if (!/\.html?$/i.test(path)) throw new FileAccessError('notHtml');
      const url = pathToFileURL(path);
      // 不把网络共享路径或 Renderer 提供的 URL 交给系统协议处理器。
      if (url.hostname) throw new FileAccessError('outsideWorkspace');
      if ((await checkedPath(files.root, entry.relativePath)) !== path)
        throw new FileAccessError('conflict');
      const rel = relative(files.root, path);
      if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new FileAccessError('outsideWorkspace');
      }
      await shell.openHtml({
        workspaceId: input.workspaceId,
        rootPath: files.root,
        relativePath: rel.split(sep).join('/'),
      });
      return { ok: true };
    } catch (error) {
      return failure(error);
    }
  }

  return {
    /** Main-only persistence adapter. Renderer cannot submit a relative path here. */
    async describeEntry(workspaceId: string, fileId: string): Promise<WorkspaceFileEntry> {
      return { ...find(await workspace(workspaceId), fileId) };
    },
    async restoreEntry(workspaceId: string, relativePath: string): Promise<WorkspaceFileEntry> {
      if (
        !relativePath ||
        relativePath.length > 4096 ||
        relativePath.includes('\\') ||
        relativePath.includes(':') ||
        relativePath.includes('\0') ||
        isAbsolute(relativePath) ||
        relativePath.split('/').some((part) => !part || part === '.' || part === '..')
      )
        throw new FileAccessError('outsideWorkspace');
      // Registration does not read the file. Every later read/write rechecks realpath,
      // including missing files and parents replaced by links while the app was closed.
      return register(await workspace(workspaceId), relativePath, 'file');
    },
    async list(raw: DirectoryRequest): Promise<DirectoryResult> {
      const input = parseDirectoryRequest(raw);
      if (!input) return { ok: false, error: 'invalidRequest' };
      try {
        const files = await workspace(input.workspaceId);
        const parent = input.directoryId ? find(files, input.directoryId) : null;
        if (parent && parent.kind !== 'directory') throw new FileAccessError('notDirectory');
        const path = await checkedPath(files.root, parent?.relativePath ?? '');
        const entries: WorkspaceFileEntry[] = [];
        let truncated = false;
        for await (const entry of await opendir(path)) {
          if (!entry.isDirectory() && !entry.isFile() && !entry.isSymbolicLink()) continue;
          if (entries.length === MAX_DIRECTORY_ENTRIES) {
            truncated = true;
            break;
          }
          const relativePath = parent ? `${parent.relativePath}/${entry.name}` : entry.name;
          const id = files.ids.get(relativePath) ?? randomUUID();
          const view: WorkspaceFileEntry = {
            id,
            name: entry.name,
            relativePath,
            kind: entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'directory' : 'file',
          };
          files.ids.set(relativePath, id);
          files.entries.set(id, view);
          entries.push(view);
        }
        entries.sort(
          (a, b) =>
            Number(b.kind === 'directory') - Number(a.kind === 'directory') ||
            collator.compare(a.name, b.name)
        );
        return { ok: true, entries, truncated };
      } catch (error) {
        return failure(error);
      }
    },

    async read(raw: FileRequest): Promise<FileResult> {
      const input = parseFileRequest(raw);
      if (!input) return { ok: false, error: 'invalidRequest' };
      try {
        const files = await workspace(input.workspaceId);
        const entry = find(files, input.fileId);
        return { ok: true, preview: (await snapshot(files, entry, convertDoc)).preview };
      } catch (error) {
        return failure(error);
      }
    },

    async write(raw: FileWriteRequest): Promise<FileWriteResult> {
      const input = parseWriteRequest(raw);
      if (!input) return { ok: false, error: 'invalidRequest' };
      try {
        const files = await workspace(input.workspaceId);
        const path = await checkedPath(files.root, find(files, input.fileId).relativePath);
        // 同一路径即使被两个工作区引用，也使用同一条保存队列。
        const key = process.platform === 'win32' ? path.toLowerCase() : path;
        const previous = writes.get(key) ?? Promise.resolve();
        const pending = previous.catch(() => undefined).then(() => save(input));
        writes.set(key, pending);
        try {
          return await pending;
        } finally {
          if (writes.get(key) === pending) writes.delete(key);
        }
      } catch (error) {
        return failure(error);
      }
    },

    async gitStatus(raw: WorkspaceGitStatusRequest): Promise<WorkspaceGitStatusResult> {
      const input = parseWorkspaceGitStatusRequest(raw);
      if (!input) return { ok: false, error: 'invalidRequest' };
      try {
        const registered = getWorkspace(input.workspaceId);
        if (!registered) throw new FileAccessError('workspaceNotFound');
        if (registered.vcs === 'none') return { ok: true, files: {}, untrackedDirs: [] };
        const files = await workspace(input.workspaceId);
        const res = await runGit(GIT_STATUS_ARGS, files.root, { maxBuffer: 8 * 1024 * 1024 });
        if (!res.ok) return { ok: true, files: {}, untrackedDirs: [] };
        const parsed = parsePorcelainGitStatus(res.stdout);
        const entries = Object.entries(parsed.files);
        if (entries.length === 0) return { ok: true, ...parsed };

        const stats: Record<string, FileGitLineStat> = {};
        if (entries.some(([, status]) => status !== 'untracked')) {
          let diffRes = await runGit(GIT_DIFF_NUMSTAT_HEAD_ARGS, files.root, {
            maxBuffer: 8 * 1024 * 1024,
          });
          if (!diffRes.ok) {
            diffRes = await runGit(GIT_DIFF_NUMSTAT_CACHED_ARGS, files.root, {
              maxBuffer: 8 * 1024 * 1024,
            });
          }
          if (diffRes.ok) {
            Object.assign(stats, parseGitNumstatZ(diffRes.stdout));
          }
        }

        const untrackedPaths = entries
          .filter(([, status]) => status === 'untracked')
          .map(([path]) => path)
          .slice(0, MAX_UNTRACKED_STAT_FILES);
        for (const relPath of untrackedPaths) {
          const lines = await countUntrackedTextLines(files.root, relPath);
          if (lines !== null) stats[relPath] = { added: lines, removed: 0 };
        }

        return {
          ok: true,
          ...parsed,
          ...(Object.keys(stats).length > 0 ? { stats } : {}),
        };
      } catch (error) {
        return failure(error);
      }
    },

    create,
    rename: renameEntry,
    duplicate,
    remove,
    reveal,
    copy,
    resolve,
    openHtml,
  };
}
