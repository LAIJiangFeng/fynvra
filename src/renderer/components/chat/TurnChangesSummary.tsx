import { ChevronRight, Eye, EyeOff, FileCode } from 'lucide-react';
import { memo, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { type DiffFile, diffLineCount } from '@/components/orchestration/diff';
import { DiffLines } from '@/components/orchestration/diffView';
import { Button } from '@/components/ui/button';
import { useT } from '@/i18n/I18nProvider';
import type { ComputedFileDiff } from '@/lib/codeDiff';
import {
  fileLanguageBadge,
  mergeWorkerDiffFiles,
  splitDisplayPath,
  type TurnChangesDescriptor,
} from '@/lib/turnChanges';
import { cn } from '@/lib/utils';
import { useOrchestrationStore } from '@/stores/orchestration';
import { useSessionsStore } from '@/stores/sessions';
import { ColoredFileChangeDiff, DIFF_PREVIEW_LINES } from './ColoredDiffView';

type ResolvedFileItem =
  | {
      key: string;
      kind: 'direct';
      path: string;
      diff: ComputedFileDiff;
      added: number;
      removed: number;
      binary: false;
    }
  | {
      key: string;
      kind: 'git';
      path: string;
      file: DiffFile;
      added: number;
      removed: number;
      binary: boolean;
    }
  | {
      key: string;
      kind: 'path-only';
      path: string;
      added: 0;
      removed: 0;
      binary: false;
    };

function InlineGitFileDiff({ file }: { file: DiffFile }) {
  const t = useT();
  const [limit, setLimit] = useState(DIFF_PREVIEW_LINES);
  const total = diffLineCount(file);

  if (file.binary) {
    return (
      <p className="px-3 py-2 text-muted-foreground text-xs">{t('orchestration.binaryFile')}</p>
    );
  }
  if (total === 0) {
    const detail =
      file.meta.length > 0
        ? file.meta.join(' · ')
        : file.status === 'renamed'
          ? t('orchestration.renameOnly')
          : t('orchestration.noTextChanges');
    return <p className="px-3 py-2 text-muted-foreground text-xs">{detail}</p>;
  }

  const rest = total - limit;
  return (
    <div>
      {file.meta.length > 0 && (
        <p className="border-b px-3 py-1 font-mono text-[11px] text-muted-foreground">
          {file.meta.join(' · ')}
        </p>
      )}
      <DiffLines file={file} limit={limit} />
      {rest > 0 && (
        <div className="border-t px-2 py-1.5 text-center">
          <Button
            size="sm"
            variant="ghost"
            className="h-7 text-xs"
            onClick={() => setLimit((current) => current + DIFF_PREVIEW_LINES)}
          >
            {t('orchestration.showMore', {
              count: Math.min(DIFF_PREVIEW_LINES, rest),
              rest,
            })}
          </Button>
        </div>
      )}
    </div>
  );
}

/** 轮次末尾的已更改文件汇总卡：支持直接改文件与编排者合并/审阅的 worker 改动 */
export const TurnChangesSummary = memo(function TurnChangesSummary({
  changes,
}: {
  changes: TurnChangesDescriptor;
}) {
  const t = useT();
  const workspaceId = useSessionsStore((state) => state.workspaceId);
  const diffEntries = useOrchestrationStore(
    useShallow((state) => changes.dispatchIds.map((id) => state.diffs[id]))
  );
  const snapshotDispatches = useOrchestrationStore((state) =>
    workspaceId ? state.snapshots[workspaceId]?.view?.dispatches : undefined
  );

  const [listOpen, setListOpen] = useState(true);
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    const store = useOrchestrationStore.getState();
    for (const id of changes.dispatchIds) {
      if (store.diffs[id] === undefined) {
        void store.loadDiff(id);
      }
    }
  }, [changes.dispatchIds]);

  const items = useMemo<ResolvedFileItem[]>(() => {
    const out: ResolvedFileItem[] = [];
    const seenPaths = new Set<string>();
    const normalizeKey = (raw: string) => raw.trim().replace(/\\/g, '/');

    for (const entry of changes.directFiles) {
      const norm = normalizeKey(entry.path);
      if (seenPaths.has(norm)) continue;
      seenPaths.add(norm);
      out.push({
        key: `direct:${norm}`,
        kind: 'direct',
        path: entry.path,
        diff: entry.diff,
        added: entry.diff.added,
        removed: entry.diff.removed,
        binary: false,
      });
    }

    const patches: string[] = [];
    const fallbackPaths: string[] = [];

    changes.dispatchIds.forEach((id, index) => {
      const entry = diffEntries[index];
      if (!entry) return;
      if (entry.status === 'ready') {
        if (entry.data.diff.trim() !== '') {
          patches.push(entry.data.diff);
        } else if (entry.data.uncommitted.available && entry.data.uncommitted.diff.trim() !== '') {
          patches.push(entry.data.uncommitted.diff);
        }
        return;
      }
      if (entry.status === 'error') {
        const reported = changes.reportedFilesByDispatch[id];
        if (reported && reported.length > 0) {
          fallbackPaths.push(...reported);
        } else {
          const matched = snapshotDispatches?.find((dispatch) => dispatch.id === id);
          if (matched?.filesModified && matched.filesModified.length > 0) {
            fallbackPaths.push(...matched.filesModified);
          }
        }
      }
    });

    for (const file of mergeWorkerDiffFiles(patches)) {
      const norm = normalizeKey(file.path);
      if (seenPaths.has(norm)) continue;
      seenPaths.add(norm);
      out.push({
        key: `git:${norm}`,
        kind: 'git',
        path: file.path,
        file,
        added: file.additions,
        removed: file.deletions,
        binary: file.binary,
      });
    }

    for (const rawPath of fallbackPaths) {
      const trimmed = rawPath.trim();
      const norm = normalizeKey(trimmed);
      if (!norm || seenPaths.has(norm)) continue;
      seenPaths.add(norm);
      out.push({
        key: `path:${norm}`,
        kind: 'path-only',
        path: trimmed,
        added: 0,
        removed: 0,
        binary: false,
      });
    }

    return out;
  }, [
    changes.directFiles,
    changes.dispatchIds,
    changes.reportedFilesByDispatch,
    diffEntries,
    snapshotDispatches,
  ]);

  if (items.length === 0) return null;

  let totalAdded = 0;
  let totalRemoved = 0;
  let hasLineCounts = false;
  for (const item of items) {
    if (item.kind === 'direct' || (item.kind === 'git' && !item.binary)) {
      totalAdded += item.added;
      totalRemoved += item.removed;
      hasLineCounts = true;
    }
  }

  const toggleItem = (key: string) => {
    setExpandedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <div className="overflow-hidden rounded-xl border border-border/80 bg-card/70 dark:bg-[#14161a]">
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2 text-sm">
          <span className="truncate text-muted-foreground">
            {t('chat.turnChangedFiles', { count: items.length })}
          </span>
          {hasLineCounts && (
            <span className="shrink-0 font-mono text-xs tabular-nums">
              <span className="text-emerald-600 dark:text-emerald-400">+{totalAdded}</span>{' '}
              <span className="text-red-600 dark:text-red-400">-{totalRemoved}</span>
            </span>
          )}
        </div>
        <button
          type="button"
          aria-expanded={listOpen}
          aria-label={t(listOpen ? 'chat.hideChangedFiles' : 'chat.showChangedFiles')}
          onClick={() => setListOpen((open) => !open)}
          className="shrink-0 rounded-md p-1 text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          {listOpen ? (
            <EyeOff className="size-4" aria-hidden="true" />
          ) : (
            <Eye className="size-4" aria-hidden="true" />
          )}
        </button>
      </div>

      {listOpen && (
        <div className="space-y-0.5 px-2 pb-2">
          {items.map((item) => {
            const expanded = expandedKeys.has(item.key);
            const { name, dir } = splitDisplayPath(item.path);
            const lang = fileLanguageBadge(item.path);
            const showCounts = item.kind === 'direct' || (item.kind === 'git' && !item.binary);

            return (
              <div key={item.key}>
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => toggleItem(item.key)}
                  className={cn(
                    'flex w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs outline-none transition-colors hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/50',
                    expanded && 'bg-accent/50'
                  )}
                >
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted/80 text-muted-foreground dark:bg-white/[0.06]">
                    <FileCode className="size-3.5" aria-hidden="true" />
                  </span>
                  <span className="max-w-[45%] shrink-0 truncate font-mono font-medium text-foreground">
                    {name || item.path}
                  </span>
                  <span className="ml-auto flex min-w-0 items-center gap-2 text-xs">
                    {dir && (
                      <span className="min-w-0 truncate font-mono text-muted-foreground">
                        {dir}
                      </span>
                    )}
                    {item.kind === 'git' && item.binary && (
                      <span className="shrink-0 text-muted-foreground">
                        {t('orchestration.binary')}
                      </span>
                    )}
                    {showCounts && (
                      <span className="shrink-0 font-mono tabular-nums">
                        <span className="text-emerald-600 dark:text-emerald-400">
                          +{item.added}
                        </span>{' '}
                        <span className="text-red-600 dark:text-red-400">-{item.removed}</span>
                      </span>
                    )}
                    {lang && (
                      <span className="shrink-0 font-mono text-muted-foreground">· {lang}</span>
                    )}
                    <ChevronRight
                      className={cn(
                        'size-3.5 shrink-0 text-muted-foreground transition-transform',
                        expanded && 'rotate-90'
                      )}
                      aria-hidden="true"
                    />
                  </span>
                </button>
                {expanded && (
                  <div className="mt-1 mb-1.5 px-1">
                    {item.kind === 'direct' ? (
                      <ColoredFileChangeDiff diff={item.diff} filePath={item.path} />
                    ) : item.kind === 'git' ? (
                      <div className="max-h-96 overflow-auto rounded-lg border border-border/70 bg-background/70 dark:bg-[#17191e]">
                        <InlineGitFileDiff file={item.file} />
                      </div>
                    ) : (
                      <div className="max-h-96 overflow-auto rounded-lg border border-border/70 bg-background/70 dark:bg-[#17191e]">
                        <p className="px-3 py-2 text-muted-foreground text-xs">
                          {t('chat.turnFileNoDiff')}
                        </p>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
