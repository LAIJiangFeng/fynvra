import { asRecord } from '@shared/guards';
import type { ChatMessage, ChatToolCall } from '@shared/types/chat';
import { type DiffFile, parseUnifiedDiff } from '../components/orchestration/diff';
import {
  type CodeDiffLine,
  type ComputedFileDiff,
  computeEditDiffLines,
  computeWriteDiffLines,
} from './codeDiff';

export interface TextEdit {
  oldText: string;
  newText: string;
}

/** 文件修改工具要展示的内容：edit 的改动，write 写入的全文 */
export type FileChange =
  | { kind: 'edit'; path: string; edits: TextEdit[] }
  | { kind: 'write'; path: string; content: string };

function textEditOf(raw: unknown): TextEdit | null {
  const record = asRecord(raw);
  const { oldText, newText } = record ?? {};
  return typeof oldText === 'string' && typeof newText === 'string' ? { oldText, newText } : null;
}

/**
 * pi 的 edit 参数是 `{ path, edits: [{ oldText, newText }] }`；有的模型把 edits 写成单个对象或 JSON 字符串，
 * 旧格式是顶层 oldText / newText（pi 执行前同样会规整）。读不懂时返回 null，卡片照常显示参数。
 * write_doc（计划模式写 Markdown 文档）参数同 write，按 write 展示。
 */
export function fileChangeOf(name: string, args: unknown): FileChange | null {
  const record = asRecord(args);
  const path = typeof record?.path === 'string' ? record.path : '';
  if (name === 'write' || name === 'write_doc') {
    return typeof record?.content === 'string'
      ? { kind: 'write', path, content: record.content }
      : null;
  }
  if (name !== 'edit' || !record) return null;
  let raw: unknown = record.edits;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const entries = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  const edits = [...entries, record].map(textEditOf);
  // 顶层的 oldText / newText 排在 edits 之后；edits 里有读不懂的一条就整体按读不懂处理
  if (edits.slice(0, entries.length).some((edit) => edit === null)) return null;
  const valid = edits.filter((edit): edit is TextEdit => edit !== null);
  return valid.length > 0 ? { kind: 'edit', path, edits: valid } : null;
}

export interface DirectTurnFileChange {
  path: string;
  diff: ComputedFileDiff;
}

export interface TurnChangesDescriptor {
  directFiles: DirectTurnFileChange[];
  dispatchIds: string[];
  reportedFilesByDispatch: Record<string, string[]>;
  sourceCalls: ChatToolCall[];
}

function normalizePathKey(rawPath: string): string {
  return rawPath.trim().replace(/\\/g, '/');
}

function tryFoldWriteChain(changes: readonly FileChange[]): ComputedFileDiff | null {
  const first = changes[0];
  if (first?.kind !== 'write') return null;

  let content = first.content;
  for (let i = 1; i < changes.length; i += 1) {
    const change = changes[i];
    if (change.kind === 'write') {
      content = change.content;
      continue;
    }
    for (const edit of change.edits) {
      if (edit.oldText === '' || !content.includes(edit.oldText)) {
        return null;
      }
      content = content.replace(edit.oldText, () => edit.newText);
    }
  }
  return computeWriteDiffLines(content);
}

function computeCombinedFileDiff(changes: readonly FileChange[]): ComputedFileDiff {
  if (
    changes.every(
      (change): change is Extract<FileChange, { kind: 'edit' }> => change.kind === 'edit'
    )
  ) {
    const allEdits = changes.flatMap((change) => change.edits);
    return computeEditDiffLines(allEdits);
  }

  const foldedWrite = tryFoldWriteChain(changes);
  if (foldedWrite !== null) {
    return foldedWrite;
  }

  const lines: CodeDiffLine[] = [];
  let added = 0;
  let removed = 0;
  for (const change of changes) {
    const part =
      change.kind === 'write'
        ? computeWriteDiffLines(change.content)
        : computeEditDiffLines(change.edits);
    if (part.lines.length === 0 && part.added === 0 && part.removed === 0) continue;
    if (lines.length > 0) {
      lines.push({ kind: 'note', text: '···' });
    }
    lines.push(...part.lines);
    added += part.added;
    removed += part.removed;
  }
  return { lines, added, removed };
}

/** 合并同一轮内对同一文件的多次 write / edit / write_doc 修改 */
export function aggregateDirectFileChanges(changes: readonly FileChange[]): DirectTurnFileChange[] {
  const grouped = new Map<string, { path: string; changes: FileChange[] }>();
  for (const change of changes) {
    const trimmed = change.path.trim();
    const key = normalizePathKey(trimmed);
    if (!key) continue;
    const existing = grouped.get(key);
    if (existing) {
      existing.changes.push(change);
    } else {
      grouped.set(key, { path: trimmed, changes: [change] });
    }
  }

  const out: DirectTurnFileChange[] = [];
  for (const entry of grouped.values()) {
    const diff = computeCombinedFileDiff(entry.changes);
    if (diff.lines.length === 0 && diff.added === 0 && diff.removed === 0) continue;
    out.push({ path: entry.path, diff });
  }
  return out;
}

function dispatchIdOf(args: unknown): string {
  const record = asRecord(args);
  const raw = record?.dispatch_id ?? record?.dispatchId;
  return typeof raw === 'string' ? raw.trim() : '';
}

const IN_PLACE_REPORTED_FILES_RE = /^- files reported by the worker \(\d+\): (.+)$/m;
const BACKTICK_PATH_RE = /`([^`]+)`/g;

function parseReportedFiles(output: string | undefined): string[] {
  if (!output) return [];
  const lineMatch = IN_PLACE_REPORTED_FILES_RE.exec(output);
  if (!lineMatch?.[1]) return [];
  const files: string[] = [];
  BACKTICK_PATH_RE.lastIndex = 0;
  let match = BACKTICK_PATH_RE.exec(lineMatch[1]);
  while (match !== null) {
    const filePath = match[1].trim();
    if (filePath) files.push(filePath);
    match = BACKTICK_PATH_RE.exec(lineMatch[1]);
  }
  return files;
}

function appendDispatchCall(
  map: Map<string, ChatToolCall[]>,
  dispatchId: string,
  call: ChatToolCall
): void {
  const list = map.get(dispatchId);
  if (list) list.push(call);
  else map.set(dispatchId, [call]);
}

/** 从一轮回复里提取直接改动的文件与编排已验收/待验收的 worker dispatch */
export function extractTurnChanges(
  replies: readonly Pick<ChatMessage, 'toolCalls'>[]
): TurnChangesDescriptor {
  const directChanges: FileChange[] = [];
  const directSourceCalls: ChatToolCall[] = [];
  const acceptedCalls = new Map<string, ChatToolCall[]>();
  const reviewedCalls = new Map<string, ChatToolCall[]>();
  const rejectionCalls: ChatToolCall[] = [];
  const rejectedIds = new Set<string>();
  const reportedFilesByDispatch: Record<string, string[]> = {};

  for (const message of replies) {
    for (const call of message.toolCalls) {
      if (call.status !== 'done') continue;

      const change = fileChangeOf(call.name, call.args);
      if (change && change.path.trim() !== '') {
        directChanges.push(change);
        directSourceCalls.push(call);
        continue;
      }

      const dispatchId = dispatchIdOf(call.args);
      if (!dispatchId) continue;

      switch (call.name) {
        case 'reject_work':
          rejectedIds.add(dispatchId);
          rejectionCalls.push(call);
          break;
        case 'cleanup_worktree':
          if (asRecord(call.args)?.abandon === true) {
            rejectedIds.add(dispatchId);
            rejectionCalls.push(call);
          }
          break;
        case 'merge_worktree':
          if (call.output?.startsWith('## Not merged')) {
            rejectionCalls.push(call);
          } else {
            appendDispatchCall(acceptedCalls, dispatchId, call);
          }
          break;
        case 'open_pull_request':
          appendDispatchCall(acceptedCalls, dispatchId, call);
          break;
        case 'review_diff': {
          appendDispatchCall(reviewedCalls, dispatchId, call);
          const reported = parseReportedFiles(call.output);
          if (reported.length > 0) {
            reportedFilesByDispatch[dispatchId] = reported;
          }
          break;
        }
        default:
          break;
      }
    }
  }

  const acceptedIds = [...acceptedCalls.keys()].filter((id) => !rejectedIds.has(id));
  const dispatchIds =
    acceptedIds.length > 0
      ? acceptedIds
      : [...reviewedCalls.keys()].filter((id) => !rejectedIds.has(id));

  const orchSourceSet = new Set<ChatToolCall>(rejectionCalls);
  for (const id of dispatchIds) {
    for (const call of acceptedCalls.get(id) ?? []) orchSourceSet.add(call);
    for (const call of reviewedCalls.get(id) ?? []) orchSourceSet.add(call);
  }

  const selectedReported: Record<string, string[]> = {};
  for (const id of dispatchIds) {
    const files = reportedFilesByDispatch[id];
    if (files && files.length > 0) selectedReported[id] = files;
  }

  return {
    directFiles: aggregateDirectFileChanges(directChanges),
    dispatchIds,
    reportedFilesByDispatch: selectedReported,
    sourceCalls: [...directSourceCalls, ...orchSourceSet],
  };
}

export function isTurnChangesEmpty(changes: TurnChangesDescriptor): boolean {
  return changes.directFiles.length === 0 && changes.dispatchIds.length === 0;
}

export function sameTurnChanges(a: TurnChangesDescriptor, b: TurnChangesDescriptor): boolean {
  return (
    a.sourceCalls.length === b.sourceCalls.length &&
    a.sourceCalls.every((call, index) => call === b.sourceCalls[index])
  );
}

/** 解析并按文件路径合并多个 worker dispatch 的统一 diff */
export function mergeWorkerDiffFiles(patches: readonly string[]): DiffFile[] {
  const byPath = new Map<string, DiffFile>();
  for (const patch of patches) {
    if (patch.trim() === '') continue;
    for (const file of parseUnifiedDiff(patch)) {
      const key = normalizePathKey(file.path);
      const existing = byPath.get(key);
      if (!existing) {
        byPath.set(key, {
          ...file,
          meta: [...file.meta],
          hunks: [...file.hunks],
        });
        continue;
      }
      existing.hunks.push(...file.hunks);
      existing.additions += file.additions;
      existing.deletions += file.deletions;
      existing.binary = existing.binary || file.binary;
      for (const item of file.meta) {
        if (!existing.meta.includes(item)) existing.meta.push(item);
      }
    }
  }
  return [...byPath.values()];
}

export function splitDisplayPath(rawPath: string): { name: string; dir: string } {
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  if (idx < 0) return { name: normalized, dir: '' };
  return {
    name: normalized.slice(idx + 1),
    dir: normalized.slice(0, idx + 1),
  };
}

const KNOWN_EXT_BADGES: Readonly<Record<string, string>> = {
  ts: 'TS',
  tsx: 'TSX',
  mts: 'TS',
  cts: 'TS',
  js: 'JS',
  jsx: 'JSX',
  mjs: 'JS',
  cjs: 'JS',
  json: 'JSON',
  md: 'MD',
  mdx: 'MD',
  markdown: 'MD',
  css: 'CSS',
  scss: 'SCSS',
  html: 'HTML',
  htm: 'HTML',
  py: 'PY',
  rs: 'RS',
  go: 'GO',
  java: 'JAVA',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  sh: 'SH',
  bash: 'SH',
  zsh: 'SH',
  ps1: 'PS1',
  sql: 'SQL',
  svg: 'SVG',
  xml: 'XML',
  vue: 'VUE',
  svelte: 'SVELTE',
  dockerfile: 'DOCKER',
};

const KNOWN_BASENAME_BADGES: Readonly<Record<string, string>> = {
  dockerfile: 'DOCKER',
  makefile: 'MAKE',
};

export function fileLanguageBadge(filePath: string): string | null {
  const { name } = splitDisplayPath(filePath);
  if (!name) return null;
  const lowerName = name.toLowerCase();
  const baseBadge = KNOWN_BASENAME_BADGES[lowerName];
  if (baseBadge) return baseBadge;

  const dot = lowerName.lastIndexOf('.');
  if (dot <= 0 || dot === lowerName.length - 1) return null;
  const ext = lowerName.slice(dot + 1);
  if (KNOWN_EXT_BADGES[ext]) return KNOWN_EXT_BADGES[ext];
  return /^[a-z0-9]{1,6}$/.test(ext) ? ext.toUpperCase() : null;
}
