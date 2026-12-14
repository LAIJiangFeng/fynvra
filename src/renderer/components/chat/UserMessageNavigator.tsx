import { Bot, Search, Workflow, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { buildNavTicks, filterUserNavEntries, type UserNavEntry } from './userMessageNav';

/** 对话时间线右侧的用户消息刻度导航栏：悬停弹出筛选列表，点击直达对应消息 */
export function UserMessageNavigator({
  entries,
  activeMessageId,
  onSelect,
  showWorkerNav = false,
  onShowWorkerNavChange,
  ownCount = entries.length,
  totalCount = entries.length,
  hasWorkerEntries = false,
  hasOwnEntries = entries.length > 0,
}: {
  entries: readonly UserNavEntry[];
  activeMessageId: string | undefined;
  onSelect: (entry: UserNavEntry) => void;
  showWorkerNav?: boolean;
  onShowWorkerNavChange?: (next: boolean) => void;
  ownCount?: number;
  totalCount?: number;
  hasWorkerEntries?: boolean;
  hasOwnEntries?: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const activeItemRef = useRef<HTMLButtonElement>(null);

  const ticks = useMemo(() => buildNavTicks(entries, activeMessageId), [entries, activeMessageId]);
  const filtered = useMemo(() => filterUserNavEntries(entries, query), [entries, query]);
  const canToggleScope = hasWorkerEntries && hasOwnEntries && onShowWorkerNavChange !== undefined;
  const searchPlaceholder =
    showWorkerNav && hasWorkerEntries ? t('chat.filterAllMessages') : t('chat.filterYourMessages');

  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      activeItemRef.current?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  if (entries.length === 0) return null;

  const handleSelect = (entry: UserNavEntry) => {
    setOpen(false);
    setQuery('');
    onSelect(entry);
  };

  return (
    <div className="pointer-events-auto absolute top-1/2 right-5 z-20 -translate-y-1/2">
      <Popover
        open={open}
        onOpenChange={(nextOpen, details) => {
          if (
            !nextOpen &&
            details.reason === 'trigger-hover' &&
            inputRef.current &&
            document.activeElement === inputRef.current
          ) {
            details.cancel();
            return;
          }
          setOpen(nextOpen);
          if (!nextOpen) setQuery('');
        }}
      >
        <PopoverTrigger
          nativeButton={false}
          render={<nav aria-label={t('chat.messageNav')} />}
          openOnHover
          delay={60}
          closeDelay={220}
          className="group/rail flex flex-col items-end gap-0.5 rounded-lg py-2 pr-1 pl-2 outline-none"
        >
          {ticks.map((tick) => (
            <button
              key={tick.entry.messageId}
              type="button"
              aria-label={`${tick.entry.ordinal}. ${tick.entry.preview}`}
              onClick={(event) => {
                event.stopPropagation();
                onSelect(tick.entry);
              }}
              className="flex h-2.5 w-4 cursor-pointer items-center justify-end outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <span
                aria-hidden="true"
                className={cn(
                  'block rounded-full transition-all duration-150',
                  tick.active
                    ? 'h-[2px] w-3.5 bg-foreground'
                    : tick.entry.fromWorker
                      ? 'h-[1.5px] w-2 bg-sky-500/45 group-hover/rail:w-2.5 group-hover/rail:bg-sky-500/75'
                      : 'h-[1.5px] w-2 bg-muted-foreground/45 group-hover/rail:w-2.5 group-hover/rail:bg-muted-foreground/75'
                )}
              />
            </button>
          ))}
        </PopoverTrigger>
        <PopoverContent
          side="left"
          align="center"
          sideOffset={8}
          className="w-80 rounded-xl border border-border/80 bg-popover p-2 text-popover-foreground shadow-2xl dark:border-white/10 dark:bg-[#141518]"
        >
          {canToggleScope && (
            <fieldset
              aria-label={t('chat.navScopeLabel')}
              className="mb-1.5 grid grid-cols-2 gap-1 rounded-lg bg-muted/60 p-0.5 dark:bg-white/[0.06]"
            >
              <button
                type="button"
                aria-pressed={!showWorkerNav}
                onClick={() => onShowWorkerNavChange(false)}
                className={cn(
                  'flex items-center justify-center gap-1 rounded-md px-2 py-1 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                  !showWorkerNav
                    ? 'bg-background font-medium text-foreground shadow-xs dark:bg-white/12'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                <span>{t('chat.navMyMessages')}</span>
                <span className="font-mono text-[10px] opacity-75 tabular-nums">{ownCount}</span>
              </button>
              <button
                type="button"
                aria-pressed={showWorkerNav}
                onClick={() => onShowWorkerNavChange(true)}
                className={cn(
                  'flex items-center justify-center gap-1 rounded-md px-2 py-1 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                  showWorkerNav
                    ? 'bg-background font-medium text-foreground shadow-xs dark:bg-white/12'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                <span>{t('chat.navWithWorker')}</span>
                <span className="font-mono text-[10px] opacity-75 tabular-nums">{totalCount}</span>
              </button>
            </fieldset>
          )}

          <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1.5 dark:border-white/10 dark:bg-white/[0.04]">
            <Search aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && filtered[0]) {
                  event.preventDefault();
                  handleSelect(filtered[0]);
                }
              }}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
            />
            {query && (
              <button
                type="button"
                aria-label={t('sessions.clearSearch')}
                onClick={() => {
                  setQuery('');
                  inputRef.current?.focus();
                }}
                className="inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground"
              >
                <X aria-hidden="true" className="size-3" />
              </button>
            )}
          </div>

          <div className="mt-1.5 max-h-80 overflow-y-auto overscroll-contain">
            {filtered.length === 0 ? (
              <p className="px-2 py-6 text-center text-muted-foreground text-xs">
                {t('chat.noMatchingMessages')}
              </p>
            ) : (
              <ul className="space-y-0.5">
                {filtered.map((entry) => {
                  const isActive = entry.messageId === activeMessageId;
                  const hasWorkerIdentity = Boolean(entry.fromWorker && entry.workerLabel);
                  const WorkerIcon = entry.isWorkflow ? Workflow : Bot;
                  return (
                    <li key={entry.messageId}>
                      <button
                        ref={isActive ? activeItemRef : undefined}
                        type="button"
                        onClick={() => handleSelect(entry)}
                        className={cn(
                          'relative flex w-full gap-2 rounded-lg py-1.5 pr-2.5 pl-3 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                          hasWorkerIdentity ? 'items-start' : 'items-center',
                          isActive
                            ? 'bg-accent/70 font-medium text-foreground dark:bg-white/[0.08]'
                            : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground dark:hover:bg-white/[0.05]'
                        )}
                      >
                        {isActive && (
                          <span
                            aria-hidden="true"
                            className="absolute top-1.5 bottom-1.5 left-0.5 w-[3px] rounded-full bg-sky-500 dark:bg-sky-400"
                          />
                        )}
                        <span
                          className={cn(
                            'min-w-5 shrink-0 text-right font-mono text-[11px] tabular-nums',
                            hasWorkerIdentity && 'pt-0.5',
                            isActive ? 'text-foreground' : 'text-muted-foreground/75'
                          )}
                        >
                          {entry.ordinal}
                        </span>
                        {hasWorkerIdentity ? (
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span
                                title={entry.workerLabel}
                                className="inline-flex min-w-0 max-w-full items-center gap-1 rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-px font-medium text-[10px] text-sky-700 dark:text-sky-300"
                              >
                                <WorkerIcon aria-hidden="true" className="size-2.5 shrink-0" />
                                <span className="truncate">{entry.workerLabel}</span>
                              </span>
                              {entry.timeText && (
                                <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground/70 tabular-nums">
                                  {entry.timeText}
                                </span>
                              )}
                            </span>
                            <span
                              className="truncate font-normal text-[11px] text-muted-foreground"
                              title={entry.preview}
                            >
                              {entry.detailPreview ?? entry.preview}
                            </span>
                          </span>
                        ) : (
                          <>
                            {entry.fromWorker && (
                              <span className="inline-flex shrink-0 items-center gap-0.5 rounded border border-sky-500/30 bg-sky-500/10 px-1 py-px font-medium text-[10px] text-sky-700 dark:text-sky-300">
                                <Bot aria-hidden="true" className="size-2.5" />
                                {t('chat.navWorkerTag')}
                              </span>
                            )}
                            <span className="min-w-0 flex-1 truncate" title={entry.preview}>
                              {entry.preview}
                            </span>
                            {entry.timeText && (
                              <span className="shrink-0 font-mono text-[11px] text-muted-foreground/70 tabular-nums">
                                {entry.timeText}
                              </span>
                            )}
                          </>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
