import { FoldVertical, Loader2 } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { isBusy, statusOf, useSessionsStore } from '@/stores/sessions';
import { compactionActive } from '@/stores/sessions/reducer';
import { contextMeter, strategyLabel } from './contextDisplay';
import { formatCost, formatTokens } from './format';

const RING_RADIUS = 8.75;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/** 输入框右下角上下文占用圆环，悬停或点击展示容量、立即压缩入口与非零历史累计 */
export function ContextUsageRing({ sessionId }: { sessionId: string }) {
  const snapshot = useSessionsStore((state) => state.runtimeBySession[sessionId]?.contextRuntime);
  const usage = useSessionsStore((state) => state.runtimeBySession[sessionId]?.usage);
  const compactContext = useSessionsStore((state) => state.compactContext);
  const compacting = useSessionsStore(
    (state) =>
      compactionActive(state.runtimeBySession[sessionId]?.compaction) ||
      state.compactRequests[sessionId] === true
  );
  const compactDisabled = useSessionsStore((state) => {
    const runtime = state.runtimeBySession[sessionId];
    return (
      isBusy(statusOf(state, sessionId)) ||
      compactionActive(runtime?.compaction) ||
      runtime?.recoveryRequired === true ||
      state.compactRequests[sessionId] === true ||
      state.recoveringCompaction[sessionId] === true ||
      state.stopping[sessionId] === true
    );
  });

  const t = useT();
  const meter = contextMeter(snapshot, t);
  const dashOffset = RING_CIRCUMFERENCE * (1 - meter.ratio);

  const compactLabel = t(compacting ? 'chat.compacting' : 'chat.compactNow');
  const compactTitle = snapshot?.effectiveStrategy
    ? `${compactLabel} · ${strategyLabel(snapshot.effectiveStrategy, t)}`
    : compactLabel;

  const inputTokens = usage?.inputTokens ?? 0;
  const outputTokens = usage?.outputTokens ?? 0;
  const costUsd = usage?.costUsd ?? 0;
  const hasUsage = inputTokens > 0 || outputTokens > 0 || costUsd > 0;

  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={100}
        closeDelay={180}
        aria-label={meter.ariaLabel}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 data-[popup-open]:text-foreground"
      >
        {compacting ? (
          <Loader2 aria-hidden="true" className="size-[18px] animate-spin text-foreground/85" />
        ) : (
          <svg viewBox="0 0 24 24" aria-hidden="true" className="size-[22px]">
            <circle
              cx="12"
              cy="12"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="2.4"
              className="stroke-muted-foreground/30"
            />
            {meter.ratio > 0 && (
              <circle
                cx="12"
                cy="12"
                r={RING_RADIUS}
                fill="none"
                strokeWidth="2.4"
                strokeLinecap="round"
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={dashOffset}
                transform="rotate(-90 12 12)"
                className={cn(
                  'transition-[stroke-dashoffset] duration-200',
                  meter.nearThreshold
                    ? 'stroke-amber-500 dark:stroke-amber-400'
                    : 'stroke-foreground/90'
                )}
              />
            )}
          </svg>
        )}
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        className="w-64 rounded-xl border border-border/80 bg-popover p-3.5 text-left text-popover-foreground shadow-xl dark:border-white/10 dark:bg-[#141518]"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-sm">{t('chat.contextTitle')}</span>
          <div className="flex items-center gap-1.5">
            <span className="font-mono text-muted-foreground text-sm tabular-nums">
              {meter.valueText}
            </span>
            <button
              type="button"
              disabled={compactDisabled}
              aria-label={compactLabel}
              title={compactTitle}
              onClick={() => void compactContext(sessionId)}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/40 text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[2px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40 dark:border-white/10 dark:bg-white/[0.06] dark:hover:bg-white/[0.14]"
            >
              {compacting ? (
                <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
              ) : (
                <FoldVertical aria-hidden="true" className="size-3.5" />
              )}
            </button>
          </div>
        </div>
        <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-muted dark:bg-white/15">
          <div
            style={{ width: `${(meter.ratio * 100).toFixed(2)}%` }}
            className={cn(
              'h-full rounded-full transition-[width] duration-200',
              meter.ratio > 0 && 'min-w-1',
              meter.nearThreshold
                ? 'bg-amber-500 dark:bg-amber-400'
                : 'bg-foreground/90 dark:bg-white/90'
            )}
          />
        </div>
        {meter.capacity && <p className="mt-2 text-xs tabular-nums">{meter.capacity}</p>}
        <p className="mt-2 text-muted-foreground text-xs leading-relaxed">{meter.caption}</p>
        {hasUsage && (
          <div
            title={`${t('chat.tokensHint')} · ${t('chat.costHint')}`}
            className="mt-2.5 flex items-center justify-between gap-2 border-border/60 border-t pt-2 text-[11px] text-muted-foreground dark:border-white/10"
          >
            <span>{t('chat.usageTotal')}</span>
            <span className="font-mono tabular-nums">
              ↑{formatTokens(inputTokens)} ↓{formatTokens(outputTokens)}
              {costUsd > 0 ? ` · ${formatCost(costUsd)}` : ''}
            </span>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
