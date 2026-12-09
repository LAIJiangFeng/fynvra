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

/**
 * Only backend-resolved context/window/threshold values are used, never cumulative usage.
 * An estimated window (inferred / fallback) is not shown as the model's window; `hint` explains it.
 */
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
    nearThreshold:
      snapshot.effectiveStrategy !== 'off' &&
      context.compactionThresholdTokens !== undefined &&
      context.tokens >= context.compactionThresholdTokens,
  };
}

export interface ContextMeter {
  ratio: number;
  valueText: string;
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

  const ratio = Math.min(1, Math.max(0, context.tokens / context.contextWindow));
  const nearThreshold =
    snapshot.effectiveStrategy !== 'off' &&
    context.compactionThresholdTokens !== undefined &&
    context.tokens >= context.compactionThresholdTokens;
  const tokensText = formatContextTokens(context.tokens);
  const valueText = estimated ? tokensText : `${tokensText}/${window}`;
  const baseCaption = estimated
    ? t('chat.contextWindowEstimatedHint', { window })
    : t('chat.contextEstimatedFromLastResponse');
  const caption = nearThreshold
    ? `${baseCaption} · ${t('chat.contextNearThreshold')}`
    : baseCaption;

  return {
    ratio,
    valueText,
    caption,
    nearThreshold,
    ariaLabel: `${title} ${valueText} · ${caption}`,
  };
}
