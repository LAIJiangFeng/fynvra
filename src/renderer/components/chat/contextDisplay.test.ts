import type { CompactionState, ContextRuntimeSnapshot } from '@fynvra/core';
import { describe, expect, it } from 'vitest';
import { translatorOf } from '../../i18n';
import {
  compactionFailure,
  contextLabel,
  contextMeter,
  strategyLabel,
  strategyNotice,
} from './contextDisplay';

const runtime: ContextRuntimeSnapshot = {
  configuredStrategy: 'magic-context',
  effectiveStrategy: 'magic-context',
  compactionTimeoutMs: 600_000,
  context: {
    tokens: 41_000,
    contextWindow: 128_000,
    source: 'sdk',
  },
  recoveryRequired: true,
  pendingPromptCount: 0,
};
const failed: CompactionState = {
  operationId: 'op',
  reason: 'threshold',
  phase: 'cancelled',
  startedAt: 10,
  deadlineAt: 20,
  attempt: 2,
  maxAttempts: 3,
  cancelSource: 'timeout',
};

describe('runtime strategy and current-context copy', () => {
  it.each(['zh-CN', 'en'] as const)(
    'distinguishes Magic recovery from a not-yet-applied strategy (%s)',
    (locale) => {
      const t = translatorOf(locale);
      expect(strategyLabel(undefined, t)).toBe(t('chat.engineUnknown'));
      expect(strategyLabel(runtime.effectiveStrategy, t)).toBe('Magic Context');
      expect(strategyNotice(runtime, 'magic-context', t)).toBe(t('chat.magicContextFallback'));
      expect(strategyNotice(runtime, 'off', t)).toBe(t('chat.strategyPending'));
      expect(strategyNotice(undefined, 'off', t)).toBeUndefined();
      expect(
        strategyNotice({ ...runtime, recoveryRequired: false }, 'magic-context', t)
      ).toBeUndefined();
    }
  );

  it('shows resolved context independently of cumulative tokens, and only uses the backend threshold', () => {
    const t = translatorOf('en');
    expect(contextLabel(runtime, t)).toEqual({
      label: 'Current context ≈ 41k / 128k',
      nearThreshold: false,
    });
    const large = {
      ...runtime,
      context: { tokens: 120_000, contextWindow: 128_000, source: 'sdk' as const },
    };
    expect(contextLabel(large, t).nearThreshold).toBe(false); // no guessed percentage / 272k limit
    expect(
      contextLabel(
        {
          ...large,
          configuredStrategy: 'native',
          effectiveStrategy: 'native',
          context: { ...large.context, compactionThresholdTokens: 112_000 },
        },
        t
      ).nearThreshold
    ).toBe(true);
    expect(
      contextLabel(
        { ...runtime, effectiveStrategy: 'off', context: { ...runtime.context, tokens: 120_000 } },
        t
      ).nearThreshold
    ).toBe(false);
  });

  it('shows the window only when it is real (settings / catalog), never an estimated one', () => {
    const t = translatorOf('zh-CN');
    const at = (windowSource: 'settings' | 'catalog' | 'estimated') => ({
      ...runtime,
      context: { tokens: 363_000, contextWindow: 1_000_000, source: 'sdk' as const, windowSource },
    });
    expect(contextLabel(at('settings'), t)).toEqual({
      label: '当前上下文约 363k / 1M',
      nearThreshold: false,
    });
    expect(contextLabel(at('catalog'), t).label).toBe('当前上下文约 363k / 1M');
    const estimated = contextLabel(
      { ...at('estimated'), context: { ...at('estimated').context, contextWindow: 128_000 } },
      t
    );
    expect(estimated.label).toBe('当前上下文约 363k · 窗口未知');
    expect(estimated.label).not.toContain('128k');
    expect(estimated.hint).toBe('窗口未知，暂按 128k 估算');
    expect(
      contextLabel(
        {
          ...at('estimated'),
          context: { ...at('estimated').context, tokens: null, source: 'unknown' },
        },
        t
      ).label
    ).toBe('当前上下文：等待重新估算 · 窗口未知');
  });

  it('unknown post-compaction usage never shows an obsolete count or a threshold warning', () => {
    const t = translatorOf('zh-CN');
    expect(
      contextLabel(
        { ...runtime, context: { ...runtime.context, tokens: null, source: 'unknown' } },
        t
      )
    ).toEqual({
      label: '当前上下文：等待重新估算 / 128k',
      nearThreshold: false,
    });
    expect(contextLabel(undefined, t).label).toBe(t('chat.contextUnknown'));
  });

  it('timeout and cancellation use explicit safe status copy; a failure displays only its safe message', () => {
    const t = translatorOf('zh-CN');
    expect(compactionFailure({ ...failed, errorMessage: 'ignored provider payload' }, t)).toBe(
      '历史压缩超时，原会话已保留，可重试'
    );
    expect(compactionFailure({ ...failed, cancelSource: 'user' }, t)).toBe(
      t('chat.compactionCancelled')
    );
    expect(
      compactionFailure(
        {
          ...failed,
          phase: 'failed',
          cancelSource: 'exception',
          errorMessage: 'safe bounded message',
        },
        t
      )
    ).toBe('safe bounded message');
    expect(compactionFailure({ ...failed, phase: 'failed' }, t)).toBe(t('chat.compactionTimeout'));
    expect(compactionFailure({ ...failed, phase: 'succeeded' }, t)).toBeUndefined();
  });
});

describe('contextMeter', () => {
  it('按一位小数格式化容量，并在真实窗口下返回 461.6k/1M 与估算说明', () => {
    const t = translatorOf('zh-CN');
    const meter = contextMeter(
      {
        ...runtime,
        context: {
          tokens: 461_600,
          contextWindow: 1_000_000,
          source: 'sdk',
          windowSource: 'catalog',
        },
      },
      t
    );
    expect(meter.valueText).toBe('461.6k/1M');
    expect(meter.ratio).toBeCloseTo(0.4616, 4);
    expect(meter.nearThreshold).toBe(false);
    expect(meter.caption).toBe(t('chat.contextSdkEstimate'));
    expect(meter.capacity).toBe('已用 46.2% · 剩余 538.4k');
    expect(meter.ariaLabel).toContain(meter.capacity);
  });

  it('按 Pi CLI 上报的窗口显示占用和来源', () => {
    const t = translatorOf('zh-CN');
    expect(
      contextMeter(
        {
          ...runtime,
          effectiveStrategy: 'off',
          context: { tokens: 3200, contextWindow: 64_000, source: 'cli', windowSource: 'cli' },
        },
        t
      )
    ).toMatchObject({ valueText: '3.2k/64k', ratio: 0.05, caption: 'Pi CLI 估算' });
  });

  it('区分两类临时估算，超窗只截断图形进度，不截断真实百分比', () => {
    const t = translatorOf('en');
    const live = contextMeter(
      {
        ...runtime,
        effectiveStrategy: 'native',
        context: {
          tokens: 40_000,
          contextWindow: 32_000,
          compactionThresholdTokens: 30_000,
          source: 'live',
          windowSource: 'sdk',
        },
      },
      t
    );
    expect(live).toMatchObject({
      valueText: '40k/32k',
      ratio: 1,
      nearThreshold: false,
      capacity: '125% used · 0 remaining',
      caption: t('chat.contextLiveEstimate'),
    });
    expect(live.ariaLabel).toContain('125%');
    const compacted = contextMeter(
      { ...runtime, context: { ...runtime.context, source: 'compaction', tokens: 0 } },
      t
    );
    expect(compacted.capacity).toBe('0% used · 128k remaining');
    expect(compacted.caption).toBe(t('chat.contextCompactionEstimate'));
  });

  it('到达压缩阈值时标记 nearThreshold；兜底估算窗口不显示假分母', () => {
    const t = translatorOf('zh-CN');
    const near = contextMeter(
      {
        ...runtime,
        context: {
          tokens: 112_000,
          contextWindow: 128_000,
          source: 'sdk',
          compactionThresholdTokens: 112_000,
        },
      },
      t
    );
    expect(near.nearThreshold).toBe(true);
    expect(near.valueText).toBe('112k/128k');
    expect(near.caption).toContain(t('chat.contextNearThreshold'));

    const estimated = contextMeter(
      {
        ...runtime,
        context: {
          tokens: 41_000,
          contextWindow: 128_000,
          source: 'sdk',
          windowSource: 'estimated',
        },
      },
      t
    );
    expect(estimated.valueText).toBe('41k');
    expect(estimated.valueText).not.toContain('128k');
    expect(estimated.caption).toContain(t('chat.contextWindowEstimatedHint', { window: '128k' }));
    expect(estimated.caption).toContain(t('chat.contextSdkEstimate'));
    expect(estimated.capacity).toBeUndefined();
    expect(estimated.ariaLabel).not.toContain('%');
  });

  it('支持空快照与压缩后等待重估状态', () => {
    const t = translatorOf('en');
    expect(contextMeter(undefined, t)).toMatchObject({
      ratio: 0,
      valueText: '—',
      caption: t('chat.contextNotEstimatedYet'),
      nearThreshold: false,
    });
    const unknown = contextMeter(
      { ...runtime, context: { ...runtime.context, tokens: null, source: 'unknown' } },
      t
    );
    expect(unknown.capacity).toBeUndefined();
    expect(unknown.ariaLabel).not.toContain('0%');
    expect(unknown).toMatchObject({
      ratio: 0,
      valueText: '—/128k',
      caption: t('chat.contextAwaitingEstimate'),
      nearThreshold: false,
    });
  });
});
