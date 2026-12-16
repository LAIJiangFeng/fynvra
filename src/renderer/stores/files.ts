import type { SessionEventEnvelope } from '@shared/types/chat';
import type {
  EntryResult,
  FileError,
  FilePreview,
  MutationResult,
  ResolveResult,
  WorkspaceFileEntry,
} from '@shared/types/files';
import type { SavedFileTab } from '@shared/types/workspaceUi';
import { create } from 'zustand';
import type { FilesApi } from '../../preload/domains/files';
import {
  buildGitStatusIndex,
  EMPTY_GIT_STATUS_INDEX,
  type GitStatusIndex,
} from '../lib/fileGitStatus';
import { createMarkdownReferences, type MarkdownReferences } from '../lib/markdownPreview';
import { diffTabsStoreFor } from './diffTabs';
import { canOpenWorkspaceTab } from './workspaceTabPolicy';

export const ROOT_DIRECTORY_ID = 'root';
type FilesViewError = FileError | 'restartRequired';
type MutateResult<T> = T | { ok: false; error: 'restartRequired' };

export interface DirectoryState {
  entries: WorkspaceFileEntry[];
  loading: boolean;
  error: FilesViewError | null;
  truncated: boolean;
}

export type FileMode = 'edit' | 'preview' | 'split';

export interface PreviewState {
  preview: FilePreview | null;
  loading: boolean;
  error: FilesViewError | null;
  draft: string;
  saving: boolean;
  saveError: FilesViewError | null;
  mode: FileMode;
}

export function isFileDirty(state: PreviewState | undefined): boolean {
  return state?.preview?.kind === 'text' && state.draft !== state.preview.text;
}

export function isMarkdown(name: string): boolean {
  return /\.(md|markdown|mdown|mkd)$/i.test(name);
}

export function isHtmlFile(name: string): boolean {
  return /\.html?$/i.test(name);
}

/** 比较两个字节数组的内容是否完全一致；先检查引用与长度，对齐后按 32 位块高效比对。 */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true;
  const len = a.byteLength;
  if (len !== b.byteLength) return false;
  if (len === 0) return true;

  // 若两者相对底层缓冲区的 4 字节对齐偏差一致，先比对头部对齐字节，再按 Uint32 块批量比对。
  if ((a.byteOffset & 3) === (b.byteOffset & 3)) {
    const head = Math.min(len, (4 - (a.byteOffset & 3)) & 3);
    for (let i = 0; i < head; i++) {
      if (a[i] !== b[i]) return false;
    }
    const blocks = (len - head) >>> 2;
    if (blocks > 0) {
      const viewA = new Uint32Array(a.buffer, a.byteOffset + head, blocks);
      const viewB = new Uint32Array(b.buffer, b.byteOffset + head, blocks);
      for (let i = 0; i < blocks; i++) {
        if (viewA[i] !== viewB[i]) return false;
      }
    }
    for (let i = head + blocks * 4; i < len; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** 判断两次文件读取返回的预览数据是否完全一致，用于复用原引用并跳过无意义重渲染。 */
export function isSameFilePreview(a: FilePreview | null, b: FilePreview): boolean {
  if (!a) return false;
  if (a === b) return true;
  if (a.kind !== b.kind || a.size !== b.size) return false;
  switch (a.kind) {
    case 'text':
      return (
        b.kind === 'text' &&
        a.version === b.version &&
        a.readOnly === b.readOnly &&
        a.text === b.text
      );
    case 'image':
      return b.kind === 'image' && a.dataUrl === b.dataUrl;
    case 'pdf':
      return b.kind === 'pdf' && sameBytes(a.data, b.data);
    case 'docx':
      return b.kind === 'docx' && a.convertedFrom === b.convertedFrom && sameBytes(a.data, b.data);
    case 'document-text':
      return (
        b.kind === 'document-text' &&
        a.format === b.format &&
        a.conversion === b.conversion &&
        a.text === b.text
      );
    case 'unsupported':
      return b.kind === 'unsupported' && a.reason === b.reason;
  }
}

export interface FilesState {
  readonly workspaceId: string;
  directories: Record<string, DirectoryState>;
  expanded: string[];
  opened: WorkspaceFileEntry[];
  selectedId: string | null;
  previews: Record<string, PreviewState>;
  gitStatusIndex: GitStatusIndex;
  loadDirectory(directoryId?: string, force?: boolean): Promise<void>;
  loadGitStatus(): Promise<void>;
  toggleDirectory(directoryId: string): Promise<void>;
  openFile(entry: WorkspaceFileEntry): Promise<void>;
  restoreFile(tab: SavedFileTab): Promise<void>;
  discardDrafts(): void;
  /** 只读引用解析器；缓存限定到调用方的 Markdown 预览生命周期。 */
  markdownReferences(fileId: string): MarkdownReferences;
  closeFile(fileId: string, discard?: boolean): boolean;
  showChat(): void;
  editFile(fileId: string, text: string): void;
  saveFile(fileId: string): Promise<boolean>;
  reloadFile(fileId: string, discard?: boolean): Promise<void>;
  setMode(fileId: string, mode: FileMode): void;
  refresh(): Promise<void>;
  // 右键菜单背后的条目变更：parentId 是条目所在目录的 id（根目录为 undefined），操作后刷新该目录
  createEntry(
    parentId: string | undefined,
    name: string,
    kind: 'file' | 'directory'
  ): Promise<MutateResult<EntryResult>>;
  renameEntry(
    parentId: string | undefined,
    entry: WorkspaceFileEntry,
    name: string
  ): Promise<MutateResult<EntryResult>>;
  duplicateFile(
    parentId: string | undefined,
    entry: WorkspaceFileEntry
  ): Promise<MutateResult<EntryResult>>;
  deleteEntry(
    parentId: string | undefined,
    entry: WorkspaceFileEntry
  ): Promise<MutateResult<MutationResult>>;
  copyEntry(entry: WorkspaceFileEntry): Promise<MutateResult<MutationResult>>;
  revealEntry(entry: WorkspaceFileEntry): Promise<MutateResult<MutationResult>>;
  openHtml(entry: WorkspaceFileEntry): Promise<MutateResult<MutationResult>>;
  resolvePath(entry: WorkspaceFileEntry): Promise<MutateResult<ResolveResult>>;
}

export function createFilesStore(api: FilesApi | undefined, workspaceId: string) {
  const directoryRequests = new Map<string, symbol>();
  const fileRequests = new Map<string, symbol>();
  let gitStatusRequest: symbol | undefined;

  return create<FilesState>()((set, get) => {
    async function read(fileId: string) {
      const current = get().previews[fileId];
      const name = get().opened.find((file) => file.id === fileId)?.name ?? '';
      const base: PreviewState = current ?? {
        preview: null,
        loading: false,
        error: null,
        draft: '',
        saving: false,
        saveError: null,
        mode: isMarkdown(name) ? 'preview' : 'edit',
      };
      const request = Symbol();
      fileRequests.set(fileId, request);
      const update = (entry: PreviewState) =>
        set((state) => ({ previews: { ...state.previews, [fileId]: entry } }));
      update({ ...base, loading: true, error: null });
      try {
        const result = api
          ? await api.read({ workspaceId, fileId })
          : ({ ok: false, error: 'restartRequired' } as const);
        if (fileRequests.get(fileId) !== request) return;
        const latest = get().previews[fileId] ?? base;
        // 读取途中用户开始编辑：保留草稿，不让后台刷新吞掉输入
        if (result.ok && isFileDirty(latest)) return update({ ...latest, loading: false });
        if (result.ok) {
          // 磁盘内容未变更时直接复用原 preview 与字节引用，防止只读文档重复解析与滚动复位。
          const preview =
            latest.preview && isSameFilePreview(latest.preview, result.preview)
              ? latest.preview
              : result.preview;
          update({
            ...latest,
            preview,
            draft: preview.kind === 'text' ? preview.text : '',
            loading: false,
            error: null,
            saveError: null,
          });
        } else {
          update({ ...latest, preview: null, draft: '', loading: false, error: result.error });
        }
      } catch {
        if (fileRequests.get(fileId) === request)
          update({
            ...(get().previews[fileId] ?? base),
            preview: null,
            draft: '',
            loading: false,
            error: 'unavailable',
          });
      }
    }

    return {
      workspaceId,
      directories: {},
      expanded: [],
      opened: [],
      selectedId: null,
      previews: {},
      gitStatusIndex: EMPTY_GIT_STATUS_INDEX,

      async loadGitStatus() {
        if (!api?.gitStatus) return;
        const request = Symbol();
        gitStatusRequest = request;
        try {
          const result = await api.gitStatus({ workspaceId });
          if (gitStatusRequest !== request || !result.ok) return;
          set({
            gitStatusIndex: buildGitStatusIndex({
              files: result.files,
              untrackedDirs: result.untrackedDirs,
              stats: result.stats,
            }),
          });
        } catch {
          // Git 状态辅助显示失败时不打断目录浏览
        }
      },

      async loadDirectory(directoryId, force = false) {
        const key = directoryId ?? ROOT_DIRECTORY_ID;
        const current = get().directories[key];
        if (!force && current && !current.error) return;
        if (!directoryId && !current) void get().loadGitStatus();
        const request = Symbol();
        directoryRequests.set(key, request);
        const update = (entry: DirectoryState) =>
          set((state) => ({ directories: { ...state.directories, [key]: entry } }));
        update({ entries: current?.entries ?? [], loading: true, error: null, truncated: false });
        try {
          const result = api
            ? await api.list({ workspaceId, ...(directoryId ? { directoryId } : {}) })
            : ({ ok: false, error: 'restartRequired' } as const);
          if (directoryRequests.get(key) !== request) return;
          update(
            result.ok
              ? {
                  entries: result.entries,
                  loading: false,
                  error: null,
                  truncated: result.truncated,
                }
              : { entries: [], loading: false, error: result.error, truncated: false }
          );
        } catch {
          if (directoryRequests.get(key) === request)
            update({ entries: [], loading: false, error: 'unavailable', truncated: false });
        }
      },

      async toggleDirectory(directoryId) {
        if (get().expanded.includes(directoryId)) {
          set((state) => ({ expanded: state.expanded.filter((id) => id !== directoryId) }));
        } else {
          set((state) => ({ expanded: [...state.expanded, directoryId] }));
          await get().loadDirectory(directoryId);
        }
      },

      async openFile(entry) {
        if (entry.kind !== 'file') return;
        if (!get().opened.some((file) => file.id === entry.id)) {
          if (!canOpenWorkspaceTab(workspaceId)) return;
          set((state) => ({ opened: [...state.opened, entry] }));
        }
        set({ selectedId: entry.id });
        const preview = get().previews[entry.id];
        if (!preview || (preview.error && !isFileDirty(preview))) await read(entry.id);
      },

      async restoreFile(tab) {
        const entry = tab.entry;
        if (!entry) return;
        const existing = get().previews[entry.id];
        if (existing?.saving || isFileDirty(existing)) return;
        // A tree click can open the same id while the workspace snapshot is loading.
        // Its disk read must not replace the restored draft when it resolves later.
        fileRequests.delete(entry.id);
        if (!get().opened.some((file) => file.id === entry.id)) {
          set((state) => ({ opened: [...state.opened, entry] }));
        }
        if (!tab.draft) {
          set((state) => ({
            previews: {
              ...state.previews,
              [entry.id]: {
                preview: null,
                draft: '',
                mode: tab.mode,
                loading: true,
                saving: false,
                error: null,
                saveError: null,
              },
            },
          }));
          await read(entry.id);
          return;
        }
        const base: PreviewState = {
          preview: tab.draft.base,
          draft: tab.draft.text,
          mode: tab.mode,
          loading: false,
          saving: false,
          error: null,
          saveError: null,
        };
        set((state) => ({ previews: { ...state.previews, [entry.id]: base } }));
        // Never replace a restored draft/baseline with disk contents. The original hash
        // must remain the write precondition when the file changed outside the app.
        try {
          const result = await api?.read({ workspaceId, fileId: entry.id });
          if (get().previews[entry.id] !== base) return;
          const saveError = !result
            ? 'unavailable'
            : !result.ok
              ? result.error
              : result.preview.kind !== 'text' || result.preview.version !== tab.draft.base.version
                ? 'conflict'
                : null;
          set((state) => ({ previews: { ...state.previews, [entry.id]: { ...base, saveError } } }));
        } catch {
          if (get().previews[entry.id] === base)
            set((state) => ({
              previews: { ...state.previews, [entry.id]: { ...base, saveError: 'unavailable' } },
            }));
        }
      },

      discardDrafts() {
        set((state) => ({
          previews: Object.fromEntries(
            Object.entries(state.previews).map(([id, preview]) => [
              id,
              {
                ...preview,
                draft: preview.preview?.kind === 'text' ? preview.preview.text : '',
                saveError: null,
              },
            ])
          ),
        }));
      },

      markdownReferences(fileId) {
        const source = get().opened.find((file) => file.id === fileId);
        return createMarkdownReferences(api, workspaceId, source?.relativePath ?? '');
      },

      closeFile(fileId, discard = false) {
        const current = get().previews[fileId];
        if (current?.saving || (isFileDirty(current) && !discard)) return false;
        fileRequests.delete(fileId);
        set((state) => {
          const index = state.opened.findIndex((file) => file.id === fileId);
          const opened = state.opened.filter((file) => file.id !== fileId);
          const previews = { ...state.previews };
          delete previews[fileId];
          return {
            opened,
            previews,
            selectedId:
              state.selectedId === fileId
                ? (opened[Math.min(index, opened.length - 1)]?.id ?? null)
                : state.selectedId,
          };
        });
        return true;
      },

      showChat() {
        diffTabsStoreFor(workspaceId).getState().select(null);
        set({ selectedId: null });
      },

      editFile(fileId, text) {
        const current = get().previews[fileId];
        // 只读大文件不能变脏：草稿持久化有 256 KiB 上限。
        if (current?.preview?.kind !== 'text' || current.preview.readOnly) return;
        fileRequests.delete(fileId);
        set((state) => ({
          previews: { ...state.previews, [fileId]: { ...current, draft: text, loading: false } },
        }));
      },

      setMode(fileId, mode) {
        const current = get().previews[fileId];
        if (current)
          set((state) => ({ previews: { ...state.previews, [fileId]: { ...current, mode } } }));
      },

      async reloadFile(fileId, discard = false) {
        const current = get().previews[fileId];
        if (!current || current.saving || (isFileDirty(current) && !discard)) return;
        if (discard && current.preview?.kind === 'text') {
          const draft = current.preview.text;
          set((state) => ({
            previews: {
              ...state.previews,
              [fileId]: {
                ...current,
                draft,
                saveError: null,
              },
            },
          }));
        }
        await read(fileId);
      },

      async saveFile(fileId) {
        const current = get().previews[fileId];
        if (current?.preview?.kind !== 'text' || current.saving) return false;
        if (!isFileDirty(current)) return true;
        if (new TextEncoder().encode(current.draft).byteLength > 256 * 1024) {
          set((state) => ({
            previews: { ...state.previews, [fileId]: { ...current, saveError: 'tooLarge' } },
          }));
          return false;
        }
        fileRequests.delete(fileId);
        const update = (changes: Partial<PreviewState>) =>
          set((state) => ({
            previews: { ...state.previews, [fileId]: { ...state.previews[fileId], ...changes } },
          }));
        update({ saving: true, saveError: null, loading: false });
        try {
          const result = api?.write
            ? await api.write({
                workspaceId,
                fileId,
                version: current.preview.version,
                text: current.draft,
              })
            : ({ ok: false, error: 'restartRequired' } as const);
          // 保存中仍可编辑：只推进磁盘基线，不覆盖用户后续输入。
          update(
            result.ok
              ? { preview: result.preview, saving: false, saveError: null }
              : { saving: false, saveError: result.error }
          );
          if (result.ok) void get().loadGitStatus();
          return result.ok;
        } catch {
          update({ saving: false, saveError: 'unavailable' });
          return false;
        }
      },

      async refresh() {
        await Promise.all([
          get().loadDirectory(undefined, true),
          get().loadGitStatus(),
          ...get().expanded.map((id) => get().loadDirectory(id, true)),
          ...get().opened.map((file) => get().reloadFile(file.id)),
        ]);
      },

      async createEntry(parentId, name, kind) {
        if (!api) return { ok: false, error: 'restartRequired' };
        const result = await api.create({
          workspaceId,
          ...(parentId !== undefined ? { parentDirectoryId: parentId } : {}),
          name,
          kind,
        });
        if (result.ok) {
          void get().loadGitStatus();
          await get().loadDirectory(parentId, true);
          if (kind === 'file') await get().openFile(result.entry);
          else await get().toggleDirectory(result.entry.id);
        }
        return result;
      },

      async renameEntry(parentId, entry, name) {
        if (!api) return { ok: false, error: 'restartRequired' };
        const result = await api.rename({ workspaceId, entryId: entry.id, name });
        if (result.ok) {
          void get().loadGitStatus();
          const prefix = `${entry.relativePath}/`;
          const renamed = (path: string) =>
            path === entry.relativePath
              ? result.entry.relativePath
              : path.startsWith(prefix)
                ? `${result.entry.relativePath}${path.slice(entry.relativePath.length)}`
                : path;
          set((state) => ({
            opened: state.opened.map((file) =>
              file.id === entry.id || file.relativePath.startsWith(prefix)
                ? {
                    ...file,
                    name: file.id === entry.id ? result.entry.name : file.name,
                    relativePath: renamed(file.relativePath),
                  }
                : file
            ),
          }));
          await get().loadDirectory(parentId, true);
        }
        return result;
      },

      async duplicateFile(parentId, entry) {
        if (!api) return { ok: false, error: 'restartRequired' };
        const result = await api.duplicate({ workspaceId, entryId: entry.id });
        if (result.ok) {
          void get().loadGitStatus();
          await get().loadDirectory(parentId, true);
        }
        return result;
      },

      async deleteEntry(parentId, entry) {
        if (!api) return { ok: false, error: 'restartRequired' };
        const result = await api.remove({ workspaceId, entryId: entry.id });
        if (result.ok) {
          void get().loadGitStatus();
          const prefix = `${entry.relativePath}/`;
          const removed = get().opened.filter(
            (file) => file.id === entry.id || file.relativePath.startsWith(prefix)
          );
          const removedIds = new Set(removed.map((file) => file.id));
          set((state) => ({
            opened: state.opened.filter((file) => !removedIds.has(file.id)),
            previews: Object.fromEntries(
              Object.entries(state.previews).filter(([id]) => !removedIds.has(id))
            ),
            expanded: state.expanded.filter((id) => id !== entry.id),
            selectedId:
              state.selectedId !== null && removedIds.has(state.selectedId)
                ? null
                : state.selectedId,
          }));
          for (const file of removed) fileRequests.delete(file.id);
          await get().loadDirectory(parentId, true);
        }
        return result;
      },

      copyEntry(entry) {
        return api
          ? api.copy({ workspaceId, entryId: entry.id })
          : Promise.resolve({ ok: false as const, error: 'restartRequired' as const });
      },

      revealEntry(entry) {
        return api
          ? api.reveal({ workspaceId, entryId: entry.id })
          : Promise.resolve({ ok: false as const, error: 'restartRequired' as const });
      },

      openHtml(entry) {
        return api?.openHtml
          ? api.openHtml({ workspaceId, entryId: entry.id })
          : Promise.resolve({ ok: false as const, error: 'restartRequired' as const });
      },

      resolvePath(entry) {
        return api
          ? api.resolve({ workspaceId, entryId: entry.id })
          : Promise.resolve({ ok: false as const, error: 'restartRequired' as const });
      },
    };
  });
}

export type FilesStore = ReturnType<typeof createFilesStore>;
const stores = new Map<string, FilesStore>();

/** 各工作区的视图缓存；持久化恢复由 workspaceTabs 协调。 */
export function filesStoreFor(workspaceId: string, api: FilesApi | undefined): FilesStore {
  let store = stores.get(workspaceId);
  if (!store) {
    store = createFilesStore(api, workspaceId);
    stores.set(workspaceId, store);
  }
  return store;
}

/**
 * Agent 改文件时自动刷新：工具调用结束、会话收尾或窗口获得焦点后，防抖刷新当前工作区的文件视图。
 * 只刷新已加载过根目录的 store，不为没打开过的工作区创建 store 或发请求。
 */
export function connectFilesAutoRefresh(
  onEvent: (cb: (envelope: SessionEventEnvelope) => void) => () => void,
  target: EventTarget,
  selectedWorkspace: () => string | null,
  delay = 600
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const id = selectedWorkspace();
      const store = id ? stores.get(id) : undefined;
      if (store?.getState().directories[ROOT_DIRECTORY_ID]) void store.getState().refresh();
    }, delay);
  };
  const unsubscribe = onEvent(({ event }) => {
    if (event.type === 'tool_end' || event.type === 'agent_settled') schedule();
  });
  target.addEventListener('focus', schedule);
  return () => {
    clearTimeout(timer);
    unsubscribe();
    target.removeEventListener('focus', schedule);
  };
}

/** 所有工作区的草稿都参与退出保护，不只检查当前可见文件。 */
export function hasUnsavedFiles(): boolean {
  return [...stores.values()].some((store) =>
    Object.values(store.getState().previews).some(
      (preview) => preview.saving || isFileDirty(preview)
    )
  );
}

export function bindFileUnloadGuard(target: EventTarget): () => void {
  const beforeUnload = (event: Event) => {
    if (!hasUnsavedFiles()) return;
    event.preventDefault();
    Object.assign(event, { returnValue: '' });
  };
  target.addEventListener('beforeunload', beforeUnload);
  return () => target.removeEventListener('beforeunload', beforeUnload);
}
