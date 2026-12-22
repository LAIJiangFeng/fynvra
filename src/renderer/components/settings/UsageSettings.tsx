import { USAGE_RANGES, type UsageRange, type UsageSummary } from '@shared/types/usage';
import { RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useT } from '@/i18n/I18nProvider';
import { getUsageApi } from '@/lib/api/usage';
import { cn } from '@/lib/utils';
import { useWorkspacesStore } from '@/stores/workspaces';
import { InlineMessage } from './common';
import { UsageActivityStrip } from './UsageActivityStrip';
import {
  UsageCache,
  UsageModels,
  UsageOrchestrationCard,
  UsageRoles,
  UsageWorkspaces,
} from './UsageBreakdowns';
import { UsageDailyChart } from './UsageDailyChart';
import { UsageIntensityCard } from './UsageIntensityCard';
import {
  filterUsageWorkspaces,
  formatChange,
  formatCompact,
  formatCost,
  formatDuration,
} from './usageFormat';

function UsageKpiGrid({ summary }: { summary: UsageSummary }) {
  const t = useT();
  const { current, previous } = summary;
  return (
    <div className="grid grid-cols-2 gap-3.5 @min-[48rem]:grid-cols-4">
      {(['cost', 'totalTokens'] as const).map((key) => {
        const format = key === 'cost' ? formatCost : formatCompact;
        return (
          <section
            key={key}
            className="flex h-full min-w-0 flex-col justify-between rounded-xl border bg-card p-4"
          >
            <p className="text-muted-foreground text-xs">{t(`settings.usage.${key}`)}</p>
            <p
              className={cn(
                'mt-2 font-semibold text-3xl tabular-nums tracking-tight',
                key === 'cost' && 'text-emerald-600 dark:text-emerald-400'
              )}
              title={String(current.totals[key])}
            >
              {format(current.totals[key])}
            </p>
            <p
              className="mt-2.5 truncate text-[11px] text-muted-foreground"
              title={t('settings.usage.previousValue', { value: format(previous.totals[key]) })}
            >
              <span className="font-medium text-foreground tabular-nums">
                {formatChange(current.totals[key], previous.totals[key])}
              </span>{' '}
              {t('settings.usage.vsPrevious')}
            </p>
          </section>
        );
      })}

      <section className="flex h-full min-w-0 flex-col justify-between rounded-xl border bg-card p-4">
        <p className="text-muted-foreground text-xs">{t('settings.usage.sessions')}</p>
        <p className="mt-2 font-semibold text-3xl tabular-nums tracking-tight">
          {formatCompact(current.totals.sessions)}
        </p>
        <p className="mt-2.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-muted-foreground tabular-nums">
          <span>
            {t('settings.usage.activeMs')} {formatDuration(current.totals.activeMs)}
          </span>
          <span aria-hidden="true">·</span>
          <span>
            {t('settings.usage.messages')} {formatCompact(current.totals.messages)}
          </span>
        </p>
      </section>

      <UsageCache rate={summary.cacheHitRate} />
    </div>
  );
}

export function UsageSettings() {
  const t = useT();
  const [request, setRequest] = useState<{ range: UsageRange }>({ range: 'today' });
  const { range } = request;
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [historySummary, setHistorySummary] = useState<UsageSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let canceled = false;
    setLoading(true);
    setError(null);
    const api = getUsageApi();
    const fetchCurrent = api.summary(request);
    const fetchHistory =
      request.range === '90d' ? Promise.resolve(null) : api.summary({ range: '90d' });
    void Promise.all([fetchCurrent, fetchHistory])
      .then(([currentResult, historyResult]) => {
        if (canceled) return;
        if (currentResult.ok) {
          setSummary(currentResult.summary);
          if (request.range === '90d') setHistorySummary(currentResult.summary);
          else if (historyResult?.ok) setHistorySummary(historyResult.summary);
        } else {
          setError(currentResult.error);
        }
      })
      .catch(() => {
        if (!canceled) setError(t('common.loadFailed'));
      })
      .finally(() => {
        if (!canceled) setLoading(false);
      });
    return () => {
      canceled = true;
    };
  }, [request, t]);

  const visible = summary?.range === range ? summary : null;
  const historyDays = visible ? (historySummary ?? visible).current.daily : [];
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  // 过滤独立 Bot 的私有隐藏工作区，避免在用量统计按工作区列表里露出来
  const visibleWorkspaces = useMemo(
    () => (visible ? filterUsageWorkspaces(visible.byWorkspace, workspaces) : []),
    [visible, workspaces]
  );

  return (
    <div className="@container grid gap-4" aria-busy={loading}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-muted-foreground text-xs">{t('settings.usage.subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <fieldset
            className="flex rounded-full border bg-muted/40 p-0.5"
            aria-label={t('settings.usage.range')}
          >
            {USAGE_RANGES.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={range === value}
                onClick={() => setRequest({ range: value })}
                className={cn(
                  'rounded-full px-3 py-1 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
                  range === value
                    ? 'bg-foreground font-medium text-background'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {t(`settings.usage.ranges.${value}`)}
              </button>
            ))}
          </fieldset>
          <Button
            variant="outline"
            size="sm"
            disabled={loading}
            onClick={() => setRequest({ range })}
          >
            <RefreshCw className={cn(loading && 'animate-spin')} />
            {t('settings.usage.refresh')}
          </Button>
        </div>
      </div>

      {error && <InlineMessage tone="error">{error}</InlineMessage>}
      {!visible && loading && (
        <p role="status" className="text-muted-foreground text-sm">
          {t('common.loading')}
        </p>
      )}
      {visible && (
        <>
          <UsageKpiGrid summary={visible} />
          <div className="grid gap-3.5 @min-[48rem]:grid-cols-2">
            <UsageDailyChart
              days={visible.current.daily}
              today={visible.current.daily.at(-1)?.date ?? ''}
            />
            <UsageIntensityCard days={historyDays} />
          </div>
          <UsageActivityStrip hourly={visible.hourly} />
          <div className="grid gap-3.5 @min-[48rem]:grid-cols-2">
            <UsageModels models={visible.byModel} />
            <UsageRoles roles={visible.byRole} />
            <UsageOrchestrationCard stats={visible.orchestration} />
            <UsageWorkspaces workspaces={visibleWorkspaces} />
          </div>
        </>
      )}
    </div>
  );
}
