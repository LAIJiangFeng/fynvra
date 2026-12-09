import type { UsageDay } from '@shared/types/usage';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useLocale, useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import {
  buildIntensityGrid,
  formatCompact,
  formatCost,
  formatShortCalendarDate,
  INTENSITY_DAYS,
  type IntensityLevel,
} from './usageFormat';

const LEVEL_STYLES: Record<IntensityLevel, string> = {
  0: 'border-border/70 bg-muted/45 dark:border-white/[0.07] dark:bg-white/[0.025]',
  1: 'border-emerald-600/25 bg-emerald-500/20 dark:border-emerald-400/25 dark:bg-emerald-400/20',
  2: 'border-emerald-600/40 bg-emerald-500/45 dark:border-emerald-400/40 dark:bg-emerald-400/42',
  3: 'border-emerald-600/60 bg-emerald-500/72 dark:border-emerald-400/65 dark:bg-emerald-400/70',
  4: 'border-emerald-600 bg-emerald-600 dark:border-emerald-300 dark:bg-emerald-400 dark:shadow-[0_0_8px_rgba(52,211,153,0.28)]',
};

const LEGEND_LEVELS: readonly IntensityLevel[] = [0, 1, 2, 3, 4];

/** 每日工作强度暗表（类似 GitHub 贡献矩阵），展示近 84 天每天的活动强弱 */
export function UsageIntensityCard({ days }: { days: readonly UsageDay[] }) {
  const t = useT();
  const locale = useLocale();
  const { cells, bestDay } = buildIntensityGrid(days, INTENSITY_DAYS);
  const firstDate = cells[0]?.day.date ?? '';
  const lastDate = cells.at(-1)?.day.date ?? '';

  return (
    <section className="flex h-full min-w-0 flex-col justify-between rounded-xl border bg-card p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-medium text-sm">{t('settings.usage.dailyIntensity')}</h3>
          <p className="mt-1 text-muted-foreground text-xs">
            {t('settings.usage.dailyIntensityHint')}
          </p>
        </div>
        <span className="shrink-0 rounded-full border border-border/80 bg-muted/40 px-2.5 py-0.5 text-[11px] text-muted-foreground tabular-nums">
          {bestDay
            ? t('settings.usage.bestDay', { date: formatShortCalendarDate(bestDay.date, locale) })
            : t('settings.usage.noPeakYet')}
        </span>
      </div>

      {cells.length === 0 ? (
        <p className="py-10 text-center text-muted-foreground text-xs">
          {t('settings.usage.empty')}
        </p>
      ) : (
        <div className="my-4 grid grid-cols-[repeat(21,minmax(0,1fr))] gap-1.5">
          {cells.map((cell) => {
            const { day, level } = cell;
            const summary = `${day.date}\n${t('settings.usage.totalTokens')}: ${formatCompact(day.totalTokens)} (${day.totalTokens.toLocaleString()})\n${t('settings.usage.cost')}: ${formatCost(day.cost)}\n${t('settings.usage.sessions')}: ${day.sessions} · ${t('settings.usage.messages')}: ${day.messages}`;
            return (
              <Tooltip key={day.date}>
                <TooltipTrigger
                  aria-label={summary}
                  className={cn(
                    'block aspect-square w-full rounded-[3px] border outline-none transition-colors hover:brightness-110 focus-visible:ring-2 focus-visible:ring-ring',
                    LEVEL_STYLES[level]
                  )}
                />
                <TooltipContent className="whitespace-pre-line tabular-nums">
                  {summary}
                </TooltipContent>
              </Tooltip>
            );
          })}
        </div>
      )}

      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
        <span>{firstDate ? formatShortCalendarDate(firstDate, locale) : ''}</span>
        <div className="flex items-center gap-1.5">
          <span>{t('settings.usage.less')}</span>
          <span className="flex items-center gap-1" aria-hidden="true">
            {LEGEND_LEVELS.map((level) => (
              <span
                key={level}
                className={cn('size-2.5 rounded-[2px] border', LEVEL_STYLES[level])}
              />
            ))}
          </span>
          <span>{t('settings.usage.more')}</span>
        </div>
        <span>{lastDate ? formatShortCalendarDate(lastDate, locale) : ''}</span>
      </div>
    </section>
  );
}
