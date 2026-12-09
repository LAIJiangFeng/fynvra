import {
  hasControl,
  isAbsoluteChatPath,
  nativeChatPath,
  parseChatFilePath,
} from '@shared/chatFilePath';
import type { SessionSummary } from '@shared/types/chat';
import type { DirectoryResult, OutsideFileError, WorkspaceFileEntry } from '@shared/types/files';
import type { FilesApi } from '../../preload/domains/files';

export type ChatFileContext = Pick<SessionSummary, 'id' | 'workspaceId' | 'cwd' | 'worktreeId'>;
export type ChatLinkError =
  | OutsideFileError
  | 'unsupportedRoot'
  | 'truncated'
  | 'tabLimit'
  | 'restartRequired';

/** outsidePath：工作区外文件的本机路径，错误文案里展示给用户。 */
export class ChatFileLinkError extends Error {
  constructor(
    readonly code: ChatLinkError,
    readonly outsidePath?: string
  ) {
    super(code);
  }
}

const fail = (code: ChatLinkError): never => {
  throw new ChatFileLinkError(code);
};

/** 只有显式 http(s) 能成为 DOM href；本地及被拒绝的链接都走按钮。 */
export function externalChatLink(reference: string): string | null {
  if (!/^https?:\/\//i.test(reference) || hasControl(reference)) return null;
  try {
    const url = new URL(reference);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** 规则见 `@shared/chatFilePath`（Main 的 files:open-outside 用同一规则重新解析）。 */
export function chatFilePath(reference: string): string {
  const parsed = parseChatFilePath(reference);
  return parsed.ok ? parsed.path : fail(parsed.error);
}

interface AbsolutePath {
  volume: string;
  parts: string[];
}

function absolutePath(path: string): AbsolutePath | null {
  path = path.replace(/\\/g, '/');
  if (path.startsWith('//') || hasControl(path)) return null;
  const volume = /^[a-z]:\//i.test(path)
    ? path.slice(0, 2).toLowerCase()
    : path[0] === '/'
      ? '/'
      : '';
  if (!volume) return null;
  const parts: string[] = [];
  for (const part of path.slice(volume === '/' ? 1 : 3).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else {
      if (part.includes(':')) return null;
      parts.push(part);
    }
  }
  return { volume, parts };
}

function sameName(a: string, b: string, windows: boolean): boolean {
  return windows ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function within(root: AbsolutePath, path: AbsolutePath): boolean {
  return (
    root.volume === path.volume &&
    root.parts.length <= path.parts.length &&
    root.parts.every((part, index) => sameName(part, path.parts[index], root.volume !== '/'))
  );
}

/** 仅在 Renderer 做名称匹配，结果从不作为路径参数回传 Main。 */
export function chatFileParts(
  rootPath: string,
  context: ChatFileContext,
  path: string
): { parts: string[]; windows: boolean } {
  const root = absolutePath(rootPath);
  if (!root) return fail('unsupportedRoot');
  const target = absolutePath(path);
  let parts: string[];
  if (target) {
    if (!within(root, target))
      return fail(context.worktreeId ? 'unsupportedRoot' : 'outsideWorkspace');
    parts = target.parts.slice(root.parts.length);
  } else {
    // 绝对但无法规范化的路径不能退化为相对引用。
    if (path.startsWith('/') || /^[a-z]:/i.test(path)) return fail('invalidLink');
    const cwd = absolutePath(context.cwd);
    if (!cwd || !within(root, cwd)) return fail('unsupportedRoot');
    parts = cwd.parts.slice(root.parts.length);
    for (const part of path.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!parts.length) return fail('outsideWorkspace');
        parts.pop();
      } else parts.push(part);
    }
  }
  if (!parts.length || parts.length > 64) return fail('invalidLink');
  return { parts, windows: root.volume !== '/' };
}

const BARE_FILE_EXTENSIONS = new Set([
  'html',
  'htm',
  'css',
  'scss',
  'sass',
  'less',
  'vue',
  'svelte',
  'astro',
  'ts',
  'tsx',
  'mts',
  'cts',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'md',
  'markdown',
  'mdx',
  'json',
  'jsonc',
  'json5',
  'yaml',
  'yml',
  'toml',
  'ini',
  'xml',
  'csv',
  'tsv',
  'py',
  'pyi',
  'rs',
  'go',
  'java',
  'kt',
  'kts',
  'c',
  'h',
  'cpp',
  'hpp',
  'cc',
  'cs',
  'rb',
  'php',
  'swift',
  'dart',
  'lua',
  'zig',
  'sql',
  'graphql',
  'gql',
  'proto',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'psm1',
  'bat',
  'cmd',
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'ico',
  'bmp',
  'avif',
  'mp3',
  'wav',
  'ogg',
  'mp4',
  'webm',
  'mov',
]);

const PATH_ONLY_FILE_EXTENSIONS = new Set([
  'txt',
  'log',
  'env',
  'lock',
  'cfg',
  'conf',
  'properties',
  'gradle',
  'patch',
  'diff',
  'wasm',
  'map',
]);

const KNOWN_EXTENSIONLESS_FILES = new Set(['dockerfile', 'makefile']);

const BARE_TOKEN_DENYLIST = new Set([
  'node.js',
  'next.js',
  'nuxt.js',
  'vue.js',
  'react.js',
  'angular.js',
  'ember.js',
  'backbone.js',
  'express.js',
  'nest.js',
  'three.js',
  'chart.js',
  'd3.js',
  'pdf.js',
  'highlight.js',
  'prism.js',
  'mermaid.js',
  'electron.js',
  'nw.js',
  'bun.js',
  'deno.js',
  'zone.js',
  'console.log',
  'docs.rs',
  'crates.rs',
  'lib.rs',
  'bun.sh',
  'esm.sh',
  'brew.sh',
  'volta.sh',
  'cursor.sh',
  'obsidian.md',
]);

const UNSAFE_CODE_TOKEN_RE = /[*?<>"'|;`()[\]{}=!$&~@]|(?:\.\.\.|…)/;
const PLACEHOLDER_URL_RE = /[<>*{}]|(?:\.\.\.|…)/;
const BARE_STEM_LETTER_RE = /[A-Za-z\u4e00-\u9fff]/;

export type InlineChatReference =
  | { kind: 'external'; url: string }
  | { kind: 'file'; reference: string };

/** 识别行内代码或正文片段中真正可打开的工作区文件或完整 http(s) URL，严防误伤命令行、代码表达式或扩展名讨论。 */
export function extractInlineChatReference(raw: string): InlineChatReference | null {
  if (!raw || raw.length > 512 || raw.trim() !== raw || hasControl(raw) || /[\r\n]/.test(raw)) {
    return null;
  }
  if (/^https?:\/\//i.test(raw)) {
    if (/\s/.test(raw) || PLACEHOLDER_URL_RE.test(raw)) return null;
    const url = externalChatLink(raw);
    return url ? { kind: 'external', url } : null;
  }
  if (
    UNSAFE_CODE_TOKEN_RE.test(raw) ||
    raw.startsWith('//') ||
    raw.startsWith('\\\\') ||
    raw.startsWith('-')
  ) {
    return null;
  }
  const slashIdx = raw.indexOf('/');
  const bslashIdx = raw.indexOf('\\');
  const firstSep =
    slashIdx < 0 ? bslashIdx : bslashIdx < 0 ? slashIdx : Math.min(slashIdx, bslashIdx);
  if (firstSep < 0) {
    if (/\s/.test(raw)) return null;
  } else {
    if (/^file:/i.test(raw) && /\s/.test(raw)) return null;
    const firstSpace = raw.search(/\s/);
    if (firstSpace >= 0 && firstSpace < firstSep) return null;
    if (/(?:^|\s)--?[A-Za-z0-9]/.test(raw)) return null;
  }
  const parsed = parseChatFilePath(raw);
  if (!parsed.ok || parsed.path.endsWith('/')) return null;
  const segments = parsed.path.split('/').filter(Boolean);
  const baseName = segments[segments.length - 1];
  if (!baseName) return null;
  const hasDirectory = /^file:/i.test(raw) || firstSep >= 0;
  if (!hasDirectory && baseName.startsWith('.')) return null;
  const dot = baseName.lastIndexOf('.');
  const ext = dot > 0 ? baseName.slice(dot + 1).toLowerCase() : '';
  if (!ext) {
    if (
      KNOWN_EXTENSIONLESS_FILES.has(baseName.toLowerCase()) &&
      (hasDirectory || baseName === 'Dockerfile' || baseName === 'Makefile')
    ) {
      return { kind: 'file', reference: raw };
    }
    return null;
  }
  if (!hasDirectory) {
    if (BARE_TOKEN_DENYLIST.has(baseName.toLowerCase())) return null;
    if (!BARE_FILE_EXTENSIONS.has(ext)) return null;
    const stem = baseName.slice(0, dot);
    if (!BARE_STEM_LETTER_RE.test(stem)) return null;
  } else if (!BARE_FILE_EXTENSIONS.has(ext) && !PATH_ONLY_FILE_EXTENSIONS.has(ext)) {
    return null;
  }
  return { kind: 'file', reference: raw };
}

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdastNode[];
}

const SKIP_AST_TYPES = new Set([
  'link',
  'linkReference',
  'code',
  'inlineCode',
  'html',
  'definition',
]);
const PROSE_CHUNK_RE = /[^\s"'`<>()[\]{}，。：；！？、（）「」【】《》]+/g;
const PROSE_PREV_SKIP_RE = /["'`=<>@]/;
const MIXED_ASCII_FILE_RE =
  /[A-Za-z0-9_.][A-Za-z0-9_./\\:-]*\.[A-Za-z][A-Za-z0-9]*(?::\d+(?::\d+)?)?(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)?/g;

function fileLinkNode(reference: string): MdastNode {
  return {
    type: 'link',
    url: reference,
    children: [{ type: 'text', value: reference }],
  };
}

function splitProseFileLinks(text: string): MdastNode[] | null {
  const out: MdastNode[] = [];
  let cursor = 0;
  let changed = false;

  const pushText = (slice: string) => {
    if (!slice) return;
    const prev = out[out.length - 1];
    if (prev && prev.type === 'text') prev.value = `${prev.value ?? ''}${slice}`;
    else out.push({ type: 'text', value: slice });
  };

  for (const match of text.matchAll(PROSE_CHUNK_RE)) {
    const chunk = match[0];
    const start = match.index ?? 0;
    if (start > 0 && PROSE_PREV_SKIP_RE.test(text[start - 1] ?? '')) continue;
    const trimmedCore = chunk.replace(/[.,;:!]+$/, '');
    const direct = trimmedCore ? extractInlineChatReference(trimmedCore) : null;
    if (direct?.kind === 'file') {
      pushText(text.slice(cursor, start));
      out.push(fileLinkNode(direct.reference));
      cursor = start + direct.reference.length;
      changed = true;
      continue;
    }
    if (/[\u4e00-\u9fff]/.test(chunk) && /[A-Za-z0-9]/.test(chunk)) {
      for (const subMatch of chunk.matchAll(MIXED_ASCII_FILE_RE)) {
        const sub = subMatch[0];
        const subIndex = subMatch.index ?? 0;
        const absStart = start + subIndex;
        if (absStart < cursor) continue;
        if (!sub.includes('/') && !sub.includes('\\') && !/^[A-Z]/.test(sub)) continue;
        const inner = extractInlineChatReference(sub);
        if (inner?.kind === 'file') {
          pushText(text.slice(cursor, absStart));
          out.push(fileLinkNode(inner.reference));
          cursor = absStart + inner.reference.length;
          changed = true;
        }
      }
    }
  }

  if (!changed) return null;
  pushText(text.slice(cursor));
  return out;
}

function visitProseTree(node: MdastNode): void {
  if (!node.children || SKIP_AST_TYPES.has(node.type)) return;
  const nextChildren: MdastNode[] = [];
  let mutated = false;
  for (const child of node.children) {
    if (child.type === 'text' && typeof child.value === 'string') {
      const replaced = splitProseFileLinks(child.value);
      if (replaced) {
        nextChildren.push(...replaced);
        mutated = true;
        continue;
      }
    } else {
      visitProseTree(child);
    }
    nextChildren.push(child);
  }
  if (mutated) node.children = nextChildren;
}

/** 轻量 remark 插件：将正文中未加反引号的明确文件路径（跳过已有链接与代码节点）转换为链接节点。 */
export function remarkChatFileLinks() {
  return (tree: MdastNode) => {
    visitProseTree(tree);
  };
}

const IGNORED_SEARCH_DIRS = new Set([
  '.git',
  'node_modules',
  'out',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
]);
const MAX_FILENAME_SEARCH_DIRS = 80;
const MAX_FILENAME_SEARCH_DEPTH = 6;

async function findUniqueWorkspaceFileByName(
  api: Pick<FilesApi, 'list'>,
  workspaceId: string,
  top: DirectoryResult & { ok: true },
  targetName: string,
  windows: boolean
): Promise<WorkspaceFileEntry | null> {
  const exactMatches: WorkspaceFileEntry[] = [];
  const ciMatches: WorkspaceFileEntry[] = [];
  const queue: Array<{
    directoryId?: string;
    depth: number;
    preloaded?: DirectoryResult & { ok: true };
  }> = [{ depth: 0, preloaded: top }];
  let visited = 0;

  while (queue.length > 0 && visited < MAX_FILENAME_SEARCH_DIRS) {
    const current = queue.shift();
    if (!current) break;
    visited += 1;

    const listed =
      current.preloaded ?? (await api.list({ workspaceId, directoryId: current.directoryId }));
    if (!listed.ok) continue;

    for (const item of listed.entries) {
      if (item.kind === 'file') {
        if (item.name === targetName) {
          exactMatches.push(item);
          if (exactMatches.length > 1) return null;
        } else if (windows && sameName(item.name, targetName, true)) {
          ciMatches.push(item);
        }
      } else if (
        item.kind === 'directory' &&
        current.depth < MAX_FILENAME_SEARCH_DEPTH &&
        !IGNORED_SEARCH_DIRS.has(item.name.toLowerCase())
      ) {
        queue.push({ directoryId: item.id, depth: current.depth + 1 });
      }
    }
  }

  if (exactMatches.length === 1) return exactMatches[0] ?? null;
  if (exactMatches.length === 0 && ciMatches.length === 1) return ciMatches[0] ?? null;
  return null;
}

/** 只在点击时列目录。通过已签发 id 获取实际 root，不依赖缩写的 displayPath。 */
export async function resolveChatFile(
  api: Pick<FilesApi, 'list' | 'resolve'>,
  context: ChatFileContext,
  reference: string
): Promise<WorkspaceFileEntry> {
  const path = chatFilePath(reference);
  const { workspaceId } = context;
  const top = await api.list({ workspaceId });
  if (!top.ok) return fail(top.error);
  const first = top.entries[0];
  if (!first) return fail('entryNotFound');
  const resolved = await api.resolve({ workspaceId, entryId: first.id });
  if (!resolved.ok) return fail(resolved.error);
  const fullPath = resolved.path.replace(/\\/g, '/');
  if (!fullPath.endsWith(`/${first.name}`)) return fail('unsupportedRoot');
  const root = fullPath.slice(0, -first.name.length);
  const { parts, windows } = chatFileParts(root, context, path);
  const isBareSingleName = !isAbsoluteChatPath(path) && !path.includes('/');
  let directory = top;
  for (const [index, name] of parts.entries()) {
    const exact = directory.entries.find((entry) => entry.name === name);
    const matches = directory.entries.filter((entry) => sameName(entry.name, name, windows));
    const entry = exact ?? (matches.length === 1 ? matches[0] : undefined);
    if (!entry) {
      if (index === parts.length - 1 && isBareSingleName) {
        const unique = await findUniqueWorkspaceFileByName(api, workspaceId, top, name, windows);
        if (unique) return unique;
      }
      return fail(directory.truncated ? 'truncated' : 'entryNotFound');
    }
    if (index === parts.length - 1) {
      if (entry.kind !== 'file') return fail('notFile');
      return entry;
    }
    if (entry.kind !== 'directory') return fail('notDirectory');
    const next = await api.list({ workspaceId, directoryId: entry.id });
    if (!next.ok) return fail(next.error);
    directory = next;
  }
  return fail('entryNotFound');
}

export type ChatLinkTarget =
  | { kind: 'inside'; entry: WorkspaceFileEntry }
  /** path：本机写法的绝对路径，只用于展示 / 复制，打开时 Main 由原始 reference 重新解析 */
  | { kind: 'outside'; path: string };

/** 工作区内解析为签发条目；指向工作区（或 worktree root）之外的绝对路径归为 outside，其余错误不变。 */
export async function locateChatFile(
  api: Pick<FilesApi, 'list' | 'resolve'>,
  context: ChatFileContext,
  reference: string
): Promise<ChatLinkTarget> {
  const path = chatFilePath(reference);
  try {
    return { kind: 'inside', entry: await resolveChatFile(api, context, reference) };
  } catch (error) {
    if (
      error instanceof ChatFileLinkError &&
      (error.code === 'outsideWorkspace' || error.code === 'unsupportedRoot') &&
      isAbsoluteChatPath(path)
    )
      return { kind: 'outside', path: nativeChatPath(path) };
    throw error;
  }
}

/** 工作区外的文件只传会话 id 与原始 reference，由 Main 重新解析校验后打开或在文件夹中显示。 */
export async function openOutsideChatFile(
  api: Partial<Pick<FilesApi, 'openOutside'>>,
  context: ChatFileContext,
  reference: string,
  path: string,
  action: 'open' | 'reveal'
): Promise<{ revealed: boolean }> {
  if (!api.openOutside) return fail('restartRequired');
  const result = await api.openOutside({ sessionId: context.id, reference, action });
  if (!result.ok) throw new ChatFileLinkError(result.error, path);
  return { revealed: !!result.revealed };
}

/** 工作区在点击时绑定；异步期间切换工作区不会改变任何请求的归属。 */
export async function openChatFileLink(
  api: Pick<FilesApi, 'list' | 'resolve' | 'openHtml'> & Partial<Pick<FilesApi, 'openOutside'>>,
  context: ChatFileContext,
  reference: string,
  openFile: (workspaceId: string, entry: WorkspaceFileEntry) => Promise<void>,
  isCurrent: () => boolean = () => true,
  onHtmlOpened?: (workspaceId: string, entry: WorkspaceFileEntry) => Promise<void>
): Promise<{ revealed: boolean }> {
  const target = await locateChatFile(api, context, reference);
  if (!isCurrent()) return { revealed: false };
  if (target.kind === 'outside')
    return openOutsideChatFile(api, context, reference, target.path, 'open');
  const { entry } = target;
  if (/\.html?$/i.test(entry.name)) {
    const result = await api.openHtml({ workspaceId: context.workspaceId, entryId: entry.id });
    if (!result.ok) fail(result.error);
    if (isCurrent() && onHtmlOpened) await onHtmlOpened(context.workspaceId, entry);
  } else await openFile(context.workspaceId, entry);
  return { revealed: false };
}
