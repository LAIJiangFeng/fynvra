import { describe, expect, it } from 'vitest';
import {
  classifyPiUltraAuthProbe,
  extractPiVersion,
  findPiUltraModel,
  nearestPiUltraThinkingLevel,
  PI_ULTRA_MODELS,
  parsePiAuthCheckJson,
  parsePiUltraAuthStatus,
  resolvePiUltraThinkingLevel,
  versionAtLeast,
} from './catalog';
import { PI_ULTRA_MIN_VERSION } from './constants';

describe('Pi Ultra 模型目录与版本/状态收窄', () => {
  it('内置 4 款官方试点模型与 google-ai-ultra.json 精确对齐', () => {
    expect(PI_ULTRA_MODELS).toEqual([
      {
        id: 'gemini-4-carbon',
        name: 'Gemini 4 Carbon',
        thinkingLevels: ['low', 'medium', 'high'],
        defaultThinking: 'medium',
      },
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
        defaultThinking: 'medium',
      },
      {
        id: 'gemini-4-hydrogen',
        name: 'Gemini 4 Hydrogen',
        thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
        defaultThinking: 'medium',
      },
      {
        id: 'gemini-3.5-flash-lite',
        name: 'Gemini 3.5 Flash-Lite',
        thinkingLevels: ['minimal', 'low', 'medium', 'high'],
        defaultThinking: 'medium',
      },
    ]);
  });

  it('按能力就近匹配思考档位', () => {
    const carbon = findPiUltraModel('gemini-4-carbon');
    const flashLite = findPiUltraModel('gemini-3.5-flash-lite');
    const neon = findPiUltraModel('gemini-4-neon');
    if (!carbon || !flashLite || !neon) {
      throw new Error('Built-in Pi Ultra models should exist');
    }

    expect(resolvePiUltraThinkingLevel(carbon, undefined)).toBe('medium');
    expect(resolvePiUltraThinkingLevel(carbon, 'xhigh')).toBe('high');
    expect(resolvePiUltraThinkingLevel(carbon, 'minimal')).toBe('low');
    expect(resolvePiUltraThinkingLevel(carbon, 'off')).toBe('low');
    expect(resolvePiUltraThinkingLevel(flashLite, 'minimal')).toBe('minimal');
    expect(resolvePiUltraThinkingLevel(flashLite, 'xhigh')).toBe('high');
    expect(nearestPiUltraThinkingLevel(neon.thinkingLevels, 'xhigh')).toBe('xhigh');
  });

  it('提取并比较 pi CLI 版本号', () => {
    expect(extractPiVersion('1.9.0\n')).toBe('1.9.0');
    expect(extractPiVersion('@earendil-works/pi-coding-agent v1.10.2')).toBe('1.10.2');
    expect(extractPiVersion('invalid output')).toBeUndefined();

    expect(versionAtLeast('1.9.0', PI_ULTRA_MIN_VERSION)).toBe(true);
    expect(versionAtLeast('1.10.0', PI_ULTRA_MIN_VERSION)).toBe(true);
    expect(versionAtLeast('2.0.0', PI_ULTRA_MIN_VERSION)).toBe(true);
    expect(versionAtLeast('1.8.9', PI_ULTRA_MIN_VERSION)).toBe(false);
  });

  it('解析并分类 pi auth check --json 输出', () => {
    const ready = parsePiAuthCheckJson('{"provider":"google-ai-ultra","status":"ready"}\n');
    expect(ready).toEqual({ provider: 'google-ai-ultra', status: 'ready' });
    expect(classifyPiUltraAuthProbe(ready, '1.9.0')).toMatchObject({
      status: 'signed-in',
      models: PI_ULTRA_MODELS,
    });

    const notReady = parsePiAuthCheckJson(
      'notice line\n{"provider":"google-ai-ultra","status":"not_ready","reason":"missing_credentials"}\n'
    );
    expect(classifyPiUltraAuthProbe(notReady, '1.9.0')).toEqual({
      status: 'signed-out',
      models: [],
      reason: 'missing_credentials',
    });

    const invalid = parsePiAuthCheckJson('{"status":"invalid"}');
    expect(classifyPiUltraAuthProbe(invalid, '1.9.0')).toEqual({
      status: 'signed-out',
      models: [],
      reason: 'invalid',
    });

    expect(parsePiAuthCheckJson('not json')).toBeNull();
    expect(classifyPiUltraAuthProbe(null, '1.9.0', 'timeout')).toEqual({
      status: 'unknown',
      models: [],
      error: 'timeout',
    });
  });

  it('收窄校验认证状态枚举', () => {
    expect(parsePiUltraAuthStatus('signed-in')).toBe('signed-in');
    expect(parsePiUltraAuthStatus('too-old')).toBe('too-old');
    expect(parsePiUltraAuthStatus('bogus')).toBeNull();
  });
});
