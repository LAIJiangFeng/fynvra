import type { CompactionState, ContextRuntimeSnapshot } from '@fynvra/core';
import type { CompactionStrategy } from '@shared/types/settings';
import type { T } from '../../i18n';
import { formatTokens } from './format';

export function compactionFailure(state: CompactionState | undefined, t: T): string | undefined {
  if (
    (state?.phase === 'cancelled' || state?.phase === 'failed') &&
    state.cancelSource === 'timeout'
  )
    return t('chat.compactionTimeout');
  if (state?.phase === 'cancelled') {
    if (state.cancelSource === 'user') return t('chat.compactionCancelled');
    return t('chat.compactionInterrupted');
  }
  if (state?.phase === 'failed') return state.errorMessage || t('chat.compactionFailed');
  return undefined;
}

export function strategyLabel(strategy: CompactionStrategy | undefined, t: T): string {
  if (strategy === 'native') return t('chat.engineNative');
  if (strategy === 'magic-context') return 'Magic Context';
  if (strategy === 'off') return t('chat.engineOff');
  return t('chat.engineUnknown');
}

export function strategyNotice(
  snapshot: ContextRuntimeSnapshot | undefined,
  selected: CompactionStrategy,
  t: T
): string | undefined {
  if (!snapshot) return undefined;
  if (snapshot.configuredStrategy !== selected) return t('chat.strategyPending');
  if (snapshot.configuredStrategy === 'magic-context' && snapshot.recoveryRequired)
    return t('chat.magicContextFallback');
  return undefined;
}

/** 临时估算不代表压缩引擎的实际判断。 */
function thresholdReached({ context, effectiveStrategy }: ContextRuntimeSnapshot): boolean {
  return (
    context.source === 'sdk' &&
    context.tokens !== null &&
    effectiveStrategy !== 'off' &&
    context.compactionThresholdTokens !== undefined &&
    context.tokens >= context.compactionThresholdTokens
  );
}

export function contextLabel(
  snapshot: ContextRuntimeSnapshot | undefined,
  t: T
): { label: string; nearThreshold: boolean; hint?: string } {
  const context = snapshot?.context;
  if (!context || context.contextWindow <= 0)
    return { label: t('chat.contextUnknown'), nearThreshold: false };
  const window = formatTokens(context.contextWindow);
  const estimated = context.windowSource === 'estimated';
  const hint = estimated ? { hint: t('chat.contextWindowEstimatedHint', { window }) } : {};
  if (context.tokens === null || context.source === 'unknown')
    return {
      label: estimated
        ? t('chat.contextReestimatingUnknownWindow')
        : t('chat.contextReestimating', { window }),
      nearThreshold: false,
      ...hint,
    };
  const tokens = formatTokens(context.tokens);
  return {
    ...hint,
    label: estimated
      ? t('chat.contextUsageUnknownWindow', { tokens })
      : t('chat.contextUsage', { tokens, window }),
    nearThreshold: thresholdReached(snapshot),
  };
}

export interface ContextMeter {
  ratio: number;
  valueText: string;
  capacity?: string;
  caption: string;
  nearThreshold: boolean;
  ariaLabel: string;
}

/** 保留一位小数并去掉尾随 `.0`，便于精确展示如 `461.6k` / `1M` */
export function formatContextTokens(count: number): string {
  if (count < 1_000) return String(Math.round(count));
  if (count < 999_950) {
    const fixed = (count / 1_000).toFixed(1);
    return `${fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed}k`;
  }
  const fixed = (count / 1_000_000).toFixed(1);
  return `${fixed.endsWith('.0') ? fixed.slice(0, -2) : fixed}M`;
}

/** 圆环进度与悬浮面板所需的数据（仅使用后端可信字段，不暴露兜底窗口为模型上限） */
export function contextMeter(snapshot: ContextRuntimeSnapshot | undefined, t: T): ContextMeter {
  const title = t('chat.contextTitle');
  const context = snapshot?.context;
  if (!context || context.contextWindow <= 0) {
    const caption = t('chat.contextNotEstimatedYet');
    return {
      ratio: 0,
      valueText: '—',
      caption,
      nearThreshold: false,
      ariaLabel: `${title} · ${caption}`,
    };
  }

  const window = formatContextTokens(context.contextWindow);
  const estimated = context.windowSource === 'estimated';

  if (context.tokens === null || context.source === 'unknown') {
    const valueText = estimated ? '—' : `—/${window}`;
    const awaiting = t('chat.contextAwaitingEstimate');
    const caption = estimated
      ? `${awaiting} · ${t('chat.contextWindowEstimatedHint', { window })}`
      : awaiting;
    return {
      ratio: 0,
      valueText,
      caption,
      nearThreshold: false,
      ariaLabel: `${title} ${valueText} · ${caption}`,
    };
  }

  const fraction = context.tokens / context.contextWindow;
  const capacity = estimated
    ? undefined
    : t('chat.contextCapacity', {
        percent: Number((fraction * 100).toFixed(1)),
        remaining: formatContextTokens(Math.max(0, context.contextWindow - context.tokens)),
      });
  const nearThreshold = thresholdReached(snapshot);
  const tokensText = formatContextTokens(context.tokens);
  const valueText = estimated ? tokensText : `${tokensText}/${window}`;
  const source = {
    sdk: t('chat.contextSdkEstimate'),
    cli: t('chat.contextCliEstimate'),
    live: t('chat.contextLiveEstimate'),
    compaction: t('chat.contextCompactionEstimate'),
  }[context.source];
  const caption = [
    source,
    estimated && t('chat.contextWindowEstimatedHint', { window }),
    nearThreshold && t('chat.contextNearThreshold'),
  ]
    .filter(Boolean)
    .join(' · ');

  return {
    ratio: Math.min(1, Math.max(0, fraction)),
    valueText,
    ...(capacity ? { capacity } : {}),
    caption,
    nearThreshold,
    ariaLabel: [`${title} ${valueText}`, capacity, caption].filter(Boolean).join(' · '),
  };
}
