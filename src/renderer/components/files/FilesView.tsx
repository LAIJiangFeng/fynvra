import type { FileError, WorkspaceFileEntry } from '@shared/types/files';
import { ChevronDown, ChevronRight, File, Folder, FolderOpen, Link, Loader2 } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import {
  ConfirmDeleteDialog,
  MENU_ICONS,
  type MenuItem,
  NameDialog,
  TreeContextMenu,
} from '@/components/files/FileTreeContextMenu';
import { Button } from '@/components/ui/button';
import { useT } from '@/i18n/I18nProvider';
import {
  FILE_GIT_STATUS_MARK,
  resolveEntryGitLineStat,
  resolveEntryGitStatus,
} from '@/lib/fileGitStatus';
import { openEntryInWorkspaceBrowser } from '@/lib/openHtmlPreview';
import { cn } from '@/lib/utils';
import { type FilesStore, isHtmlFile, ROOT_DIRECTORY_ID } from '@/stores/files';
import { FileTypeIcon } from './FileTypeIcon';

/** 右键菜单的目标：条目为 null 时是目录空白处（在根目录新建）。 */
interface MenuTarget {
  x: number;
  y: number;
  entry: WorkspaceFileEntry | null;
  parentId: string | undefined;
}

/** 新建行 / 重命名对话框的目标。 */
interface NameTarget {
  kind: 'create' | 'rename';
  entryKind: 'file' | 'directory';
  parentId: string | undefined;
  entry?: WorkspaceFileEntry;
}

/** 右栏浏览目录（支持右键菜单变更条目）；文件内容由中央工作区承载。 */
export function FilesView({ store, workspaceName }: { store: FilesStore; workspaceName: string }) {
  const t = useT();
  const [menu, setMenu] = useState<MenuTarget | null>(null);
  const [nameTarget, setNameTarget] = useState<NameTarget | null>(null);
  const [deleting, setDeleting] = useState<WorkspaceFileEntry | null>(null);
  const [actionError, setActionError] = useState<FileError | 'restartRequired' | null>(null);

  useEffect(() => {
    void store.getState().refresh();
  }, [store]);

  const startCreate = (parentId: string | undefined, entryKind: 'file' | 'directory') => {
    const state = store.getState();
    if (parentId && !state.expanded.includes(parentId)) void state.toggleDirectory(parentId);
    setNameTarget({ kind: 'create', entryKind, parentId });
  };

  const runAction = async (
    action: () => Promise<{ ok: true } | { ok: false; error: FileError | 'restartRequired' }>
  ) => {
    setActionError(null);
    try {
      const result = await action();
      if (!result.ok) setActionError(result.error);
    } catch {
      setActionError('unavailable');
    }
  };

  const clipboardCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 剪贴板被占用（如另一个应用持锁）：静默失败，复制路径另有按钮途径
    }
  };

  const menuItems = (target: MenuTarget): MenuItem[] => {
    const { entry, parentId } = target;
    if (!entry) {
      return [
        {
          id: 'new-file',
          label: t('files.menu.newFile'),
          icon: MENU_ICONS.newFile,
          onSelect: () => startCreate(parentId, 'file'),
        },
        {
          id: 'new-folder',
          label: t('files.menu.newFolder'),
          icon: MENU_ICONS.newFolder,
          onSelect: () => startCreate(parentId, 'directory'),
        },
      ];
    }
    const items: MenuItem[] = [];
    if (entry.kind === 'directory') {
      items.push(
        {
          id: 'new-file',
          label: t('files.menu.newFile'),
          icon: MENU_ICONS.newFile,
          onSelect: () => startCreate(entry.id, 'file'),
        },
        {
          id: 'new-folder',
          label: t('files.menu.newFolder'),
          icon: MENU_ICONS.newFolder,
          onSelect: () => startCreate(entry.id, 'directory'),
        },
        { id: 'sep-create' }
      );
    } else if (entry.kind === 'file') {
      if (isHtmlFile(entry.name)) {
        items.push(
          {
            id: 'open-in-browser',
            label: t('files.menu.openInBrowser'),
            icon: MENU_ICONS.openInBrowser,
            onSelect: () => void runAction(() => openEntryInWorkspaceBrowser(store, entry)),
          },
          {
            id: 'view-source',
            label: t('files.menu.viewSource'),
            icon: MENU_ICONS.viewSource,
            onSelect: () => void store.getState().openFile(entry),
          },
          { id: 'sep-view' }
        );
      } else {
        items.push(
          {
            id: 'view',
            label: t('files.menu.view'),
            icon: MENU_ICONS.view,
            onSelect: () => void store.getState().openFile(entry),
          },
          { id: 'sep-view' }
        );
      }
    }
    items.push({
      id: 'copy',
      label: t('files.menu.copy'),
      icon: MENU_ICONS.copy,
      onSelect: () => void runAction(() => store.getState().copyEntry(entry)),
    });
    items.push(
      {
        id: 'copy-path',
        label: t('files.menu.copyPath'),
        icon: MENU_ICONS.copyPath,
        onSelect: () =>
          void runAction(async () => {
            const result = await store.getState().resolvePath(entry);
            if (result.ok) await clipboardCopy(result.path);
            return result;
          }),
      },
      {
        id: 'copy-relative-path',
        label: t('files.menu.copyRelativePath'),
        icon: MENU_ICONS.copyPath,
        onSelect: () => void clipboardCopy(entry.relativePath),
      }
    );
    if (entry.kind === 'file') {
      items.push({
        id: 'duplicate',
        label: t('files.menu.duplicate'),
        icon: MENU_ICONS.duplicate,
        onSelect: () => void runAction(() => store.getState().duplicateFile(parentId, entry)),
      });
    }
    items.push(
      { id: 'sep-actions' },
      {
        id: 'reveal',
        label: t('files.menu.reveal'),
        icon: MENU_ICONS.reveal,
        onSelect: () => void runAction(() => store.getState().revealEntry(entry)),
      },
      {
        id: 'rename',
        label: t('files.menu.rename'),
        icon: MENU_ICONS.rename,
        onSelect: () =>
          setNameTarget({
            kind: 'rename',
            entryKind: entry.kind as 'file' | 'directory',
            parentId,
            entry,
          }),
      },
      {
        id: 'remove',
        label: t('files.menu.remove'),
        icon: MENU_ICONS.remove,
        danger: true,
        onSelect: () => setDeleting(entry),
      }
    );
    return items;
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <section
        aria-label={t('files.explorer')}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <div className="flex h-8 shrink-0 items-center gap-2 px-3 font-medium text-xs">
          <FolderOpen className="size-3.5 text-muted-foreground" />
          <span className="truncate" title={workspaceName}>
            {workspaceName}
          </span>
          <span className="ml-auto shrink-0 font-normal text-muted-foreground">
            {t('files.explorer')}
          </span>
        </div>
        <nav
          aria-label={t('files.explorer')}
          className="min-h-0 flex-1 overflow-auto pb-2"
          onContextMenu={(event) => {
            if ((event.target as HTMLElement).closest('[data-entry-id]')) return;
            event.preventDefault();
            setMenu({ x: event.clientX, y: event.clientY, entry: null, parentId: undefined });
          }}
        >
          <DirectoryEntries
            store={store}
            depth={0}
            onContextMenu={setMenu}
            onOpenHtml={(entry) => void runAction(() => openEntryInWorkspaceBrowser(store, entry))}
            creating={nameTarget?.kind === 'create' ? nameTarget : null}
            onCancelCreate={() =>
              setNameTarget((current) => (current === nameTarget ? null : current))
            }
          />
        </nav>
        {actionError && (
          <p role="alert" className="shrink-0 px-3 py-2 text-destructive text-xs">
            {t(`files.errors.${actionError}`)}
          </p>
        )}
      </section>

      {menu && (
        <TreeContextMenu
          x={menu.x}
          y={menu.y}
          items={menuItems(menu)}
          onClose={() => setMenu(null)}
        />
      )}
      {nameTarget?.kind === 'rename' && nameTarget.entry && (
        <NameDialog
          title={t('files.renameTitle', { name: nameTarget.entry.name })}
          initial={nameTarget.entry.name}
          confirmLabel={t('common.save')}
          busyLabel={t('common.working')}
          onConfirm={async (name) => {
            if (!nameTarget.entry) return null;
            const result = await store
              .getState()
              .renameEntry(nameTarget.parentId, nameTarget.entry, name);
            if (result.ok) return null;
            return result.error === 'restartRequired' ? 'unavailable' : result.error;
          }}
          onClose={() => setNameTarget(null)}
        />
      )}
      {deleting && (
        <ConfirmDeleteDialog
          name={deleting.name}
          onDelete={async () => {
            const result = await store
              .getState()
              .deleteEntry(parentIdOf(store, deleting), deleting);
            if (result.ok) return null;
            return result.error === 'restartRequired' ? 'unavailable' : result.error;
          }}
          onClose={() => setDeleting(null)}
        />
      )}
    </div>
  );
}

/** 删除确认时反查条目所在目录 id：树是按层渲染的，从展开的目录里找到包含它的那层。 */
function parentIdOf(store: FilesStore, entry: WorkspaceFileEntry): string | undefined {
  const state = store.getState();
  const prefix = entry.relativePath.includes('/')
    ? entry.relativePath.slice(0, entry.relativePath.lastIndexOf('/'))
    : '';
  if (!prefix) return undefined;
  const parent = Object.values(state.directories)
    .flatMap((directory) => directory.entries)
    .find((candidate) => candidate.kind === 'directory' && candidate.relativePath === prefix);
  return parent?.id;
}

function DirectoryEntries({
  store,
  directoryId,
  depth,
  onContextMenu,
  onOpenHtml,
  creating,
  onCancelCreate,
}: {
  store: FilesStore;
  directoryId?: string;
  depth: number;
  onContextMenu(target: MenuTarget): void;
  onOpenHtml(entry: WorkspaceFileEntry): void;
  creating: NameTarget | null;
  onCancelCreate(): void;
}) {
  const t = useT();
  const directory = store((state) => state.directories[directoryId ?? ROOT_DIRECTORY_ID]);
  const creatingHere = creating && creating.parentId === directoryId;
  if (!directory || (directory.loading && directory.entries.length === 0))
    return (
      <div
        role="status"
        className="flex items-center gap-2 px-4 py-2 text-muted-foreground text-xs"
      >
        <Loader2 className="size-3 animate-spin" />
        {t('common.loading')}
      </div>
    );
  if (directory.error)
    return (
      <div role="alert" className="space-y-1 px-4 py-2 text-muted-foreground text-xs">
        <p>{t(`files.errors.${directory.error}`)}</p>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => void store.getState().loadDirectory(directoryId, true)}
        >
          {t('common.retry')}
        </Button>
      </div>
    );
  return (
    <ul className="min-w-fit">
      {creatingHere && (
        <NewEntryRow
          key={creating.entryKind}
          store={store}
          target={creating}
          depth={depth}
          onClose={onCancelCreate}
        />
      )}
      {directory.entries.map((entry) => (
        <FileRow
          key={entry.id}
          entry={entry}
          store={store}
          depth={depth}
          parentDirectoryId={directoryId}
          onContextMenu={onContextMenu}
          onOpenHtml={onOpenHtml}
          creating={creating}
          onCancelCreate={onCancelCreate}
        />
      ))}
      {directory.entries.length === 0 && !creatingHere && (
        <li className="px-4 py-2 text-muted-foreground text-xs">{t('files.emptyDirectory')}</li>
      )}
      {directory.truncated && (
        <li className="px-4 py-2 text-amber-600 text-xs dark:text-amber-400">
          {t('files.truncated')}
        </li>
      )}
    </ul>
  );
}

/** 新建条目直接占据目标目录的一行，失败不丢名称，未确认时不写磁盘。 */
function NewEntryRow({
  store,
  target,
  depth,
  onClose,
}: {
  store: FilesStore;
  target: NameTarget;
  depth: number;
  onClose(): void;
}) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const errorId = useId();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FileError | 'restartRequired' | null>(null);
  const directory = target.entryKind === 'directory';
  const Icon = directory ? Folder : File;
  const label = t(directory ? 'files.menu.newFolder' : 'files.menu.newFile');

  useEffect(() => {
    input.current?.focus();
    input.current?.scrollIntoView({ block: 'nearest' });
  }, []);

  const submit = async () => {
    if (pending.current || !name.trim()) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await store
        .getState()
        .createEntry(target.parentId, name.trim(), target.entryKind);
      if (result.ok) onClose();
      else setError(result.error);
    } catch {
      setError('unavailable');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <li>
      <div
        className="flex h-7 items-center gap-1.5 pr-3 text-xs"
        style={{ paddingLeft: 10 + depth * 14 }}
      >
        <span className="w-3 shrink-0" />
        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
        <input
          ref={input}
          aria-label={label}
          aria-invalid={!!error}
          aria-describedby={error ? errorId : undefined}
          aria-busy={busy}
          placeholder={label}
          value={name}
          readOnly={busy}
          className="h-6 min-w-0 flex-1 rounded-sm border border-ring bg-background px-1 text-xs outline-none aria-invalid:border-destructive"
          onChange={(event) => {
            setName(event.target.value);
            setError(null);
          }}
          onBlur={() => {
            if (pending.current) return;
            if (name.trim()) void submit();
            else onClose();
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape' && !pending.current) {
              event.preventDefault();
              event.stopPropagation();
              pending.current = true; // 取消导致的失焦不能再次创建。
              onClose();
            } else if (event.key === 'Enter') {
              event.preventDefault();
              void submit();
            }
          }}
        />
        {busy && <Loader2 aria-hidden="true" className="size-3 shrink-0 animate-spin" />}
      </div>
      {error && (
        <p
          id={errorId}
          role="alert"
          className="pr-3 pb-1 text-destructive text-xs"
          style={{ paddingLeft: 44 + depth * 14 }}
        >
          {t(`files.errors.${error}`)}
        </p>
      )}
    </li>
  );
}

function FileRow({
  entry,
  store,
  depth,
  parentDirectoryId,
  onContextMenu,
  onOpenHtml,
  creating,
  onCancelCreate,
}: {
  entry: WorkspaceFileEntry;
  store: FilesStore;
  depth: number;
  parentDirectoryId: string | undefined;
  onContextMenu(target: MenuTarget): void;
  onOpenHtml(entry: WorkspaceFileEntry): void;
  creating: NameTarget | null;
  onCancelCreate(): void;
}) {
  const t = useT();
  const expanded = store((state) => state.expanded.includes(entry.id));
  const selected = store((state) => state.selectedId === entry.id);
  const gitStatus = store((state) =>
    resolveEntryGitStatus(state.gitStatusIndex, entry.relativePath, entry.kind)
  );
  const lineStat = store((state) =>
    entry.kind === 'file'
      ? resolveEntryGitLineStat(state.gitStatusIndex, entry.relativePath)
      : undefined
  );
  const gitMark = gitStatus ? FILE_GIT_STATUS_MARK[gitStatus] : undefined;
  const hasLineStat = Boolean(lineStat && (lineStat.added > 0 || lineStat.removed > 0));
  const directory = entry.kind === 'directory';
  const linked = entry.kind === 'symlink';
  return (
    <li>
      <button
        type="button"
        disabled={linked}
        data-entry-id={entry.id}
        aria-expanded={directory ? expanded : undefined}
        aria-current={selected ? 'true' : undefined}
        title={
          linked
            ? t('files.symlink')
            : gitStatus
              ? `${entry.relativePath} • ${t(`orchestration.fileStatus.${gitStatus}`)}`
              : entry.relativePath
        }
        style={{ paddingLeft: 10 + depth * 14 }}
        className={cn(
          'flex h-7 w-full items-center gap-1.5 pr-3 text-left text-xs outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50',
          selected && 'bg-sidebar-accent text-sidebar-accent-foreground'
        )}
        onClick={() =>
          void (directory
            ? store.getState().toggleDirectory(entry.id)
            : isHtmlFile(entry.name)
              ? onOpenHtml(entry)
              : store.getState().openFile(entry))
        }
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onContextMenu({
            x: event.clientX,
            y: event.clientY,
            entry,
            parentId: parentDirectoryId,
          });
        }}
      >
        {directory ? (
          expanded ? (
            <ChevronDown className="size-3 shrink-0" />
          ) : (
            <ChevronRight className="size-3 shrink-0" />
          )
        ) : (
          <span className="w-3 shrink-0" />
        )}
        {directory ? (
          expanded ? (
            <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <Folder className="size-3.5 shrink-0 text-muted-foreground" />
          )
        ) : linked ? (
          <Link className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <FileTypeIcon name={entry.name} />
        )}
        <span
          className={cn(
            'min-w-0 flex-1 truncate',
            gitMark?.className,
            gitStatus === 'deleted' && 'line-through'
          )}
        >
          {entry.name}
        </span>
        {hasLineStat && lineStat && (
          <span className="ml-auto inline-flex shrink-0 items-center gap-1 pl-1 font-mono text-[11px] tabular-nums">
            {lineStat.added > 0 && (
              <span className="text-emerald-600 dark:text-emerald-400">+{lineStat.added}</span>
            )}
            {lineStat.removed > 0 && (
              <span className="text-red-600 dark:text-red-400">-{lineStat.removed}</span>
            )}
          </span>
        )}
        {gitMark && gitStatus && (
          <span
            className={cn(
              'w-3 shrink-0 text-center font-mono text-[11px] font-semibold',
              !hasLineStat && 'ml-auto pl-1',
              gitMark.className
            )}
          >
            <span aria-hidden>{gitMark.letter}</span>
            <span className="sr-only">{t(`orchestration.fileStatus.${gitStatus}`)}</span>
          </span>
        )}
      </button>
      {directory && expanded && (
        <DirectoryEntries
          store={store}
          directoryId={entry.id}
          depth={depth + 1}
          onContextMenu={onContextMenu}
          onOpenHtml={onOpenHtml}
          creating={creating}
          onCancelCreate={onCancelCreate}
        />
      )}
    </li>
  );
}
