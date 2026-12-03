import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MEMORY_PREFERENCES,
  DEFAULT_PREFERENCES,
  memoryPreferencesOf,
  parsePreferences,
  parsePreferencesPatch,
} from './settings';

// 项目记忆设置的默认值与收窄

const DEFAULTS = { enabled: true, expireDays: 28 };
const MODEL = { providerId: 'p1', modelId: 'm1' };

describe('memory 默认值', () => {
  it('默认开启、28 天，冻结；没配置过时返回默认值副本', () => {
    expect(DEFAULT_MEMORY_PREFERENCES).toEqual(DEFAULTS);
    expect(Object.isFrozen(DEFAULT_MEMORY_PREFERENCES)).toBe(true);
    const effective = memoryPreferencesOf(DEFAULT_PREFERENCES);
    expect(effective).toEqual(DEFAULTS);
    effective.enabled = false;
    expect(DEFAULT_MEMORY_PREFERENCES.enabled).toBe(true);
  });
});

describe('parsePreferences：memory（宽松读盘）', () => {
  it('没有这一块或不是对象时不加字段', () => {
    expect(parsePreferences({})).not.toHaveProperty('memory');
    expect(parsePreferences({ memory: true })).not.toHaveProperty('memory');
  });

  it('丢弃旧提炼配置和未知键；合法设置照常保留，坏值回退默认', () => {
    expect(
      parsePreferences({
        memory: {
          enabled: false,
          autoExtract: false,
          expireDays: 7,
          model: { ...MODEL, thinking: 'high' },
          extra: 1,
        },
      }).memory
    ).toEqual({ enabled: false, expireDays: 7 });
    expect(
      parsePreferences({ memory: { expireDays: 365, model: { providerId: '' } } }).memory
    ).toEqual({ ...DEFAULTS, expireDays: 365 });
    expect(parsePreferences({ memory: { expireDays: 30.5 } }).memory).toEqual(DEFAULTS);
  });
});

describe('parsePreferencesPatch：memory（严格整块）', () => {
  it('新配置不依赖旧字段', () => {
    expect(parsePreferencesPatch({ memory: DEFAULTS })).toEqual({ memory: DEFAULTS });
    const memory = { enabled: false, expireDays: 7 };
    expect(parsePreferencesPatch({ memory })).toEqual({ memory });
  });

  it.each([
    ['null', null],
    ['缺 enabled', { expireDays: 28 }],
    ['缺 expireDays', { enabled: true }],
    ['天数过小', { ...DEFAULTS, expireDays: 6 }],
    ['天数过大', { ...DEFAULTS, expireDays: 366 }],
    ['天数非整数', { ...DEFAULTS, expireDays: 10.5 }],
    ['开关类型不符', { ...DEFAULTS, enabled: 'yes' }],
    ['旧开关', { ...DEFAULTS, autoExtract: true }],
    ['未知键', { ...DEFAULTS, extra: true }],
    ['旧模型', { ...DEFAULTS, model: MODEL }],
  ])('拒绝 %s', (_label, memory) => {
    expect(parsePreferencesPatch({ memory })).toBeNull();
  });
});
