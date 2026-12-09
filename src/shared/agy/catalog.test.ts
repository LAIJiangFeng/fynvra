import { describe, expect, it } from 'vitest';
import {
  classifyAuthProbe,
  extractModelsFromSessionNew,
  nearestThinkingLevel,
  parseAgyModelEntries,
  parseSemver,
  versionAtLeast,
} from './catalog';

describe('agy semver helpers', () => {
  it('parses and compares minimum versions cleanly', () => {
    expect(parseSemver('1.5.26')).toEqual([1, 5, 26]);
    expect(parseSemver('v1.5.1-beta.1')).toEqual([1, 5, 1]);
    expect(versionAtLeast('1.5.26', '1.5.1')).toBe(true);
    expect(versionAtLeast('1.5.1', '1.5.1')).toBe(true);
    expect(versionAtLeast('1.5.0', '1.5.1')).toBe(false);
    expect(versionAtLeast('invalid', '1.5.1')).toBe(false);
  });
});

describe('extractModelsFromSessionNew', () => {
  const sampleSessionNew = {
    sessionId: 'sess-123',
    configOptions: [
      {
        id: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Neon)' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
      {
        id: 'thought_level',
        type: 'select',
        currentValue: 'medium',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ],
    models: {
      availableModels: [
        { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Neon)' },
        { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
        { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
        { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
        { modelId: 'claude-opus-5-5-max', name: 'Claude Opus 5.5 (Max)' },
      ],
    },
    _meta: {
      antigravity: {
        tier: { name: 'Google AI Ultra' },
      },
    },
  };

  it('derives per-model thinkingLevels accurately and keeps orchestrators empty', () => {
    const extracted = extractModelsFromSessionNew(sampleSessionNew);
    expect(extracted.tier).toBe('Google AI Ultra');
    expect(extracted.models).toEqual([
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        thinkingLevels: ['low', 'high'],
        defaultThinking: 'high',
      },
      {
        id: 'gemini-pro-orchestrator',
        name: 'Orchestrator (Neon)',
        thinkingLevels: [],
      },
      {
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        thinkingLevels: ['low', 'medium', 'high'],
        defaultThinking: 'medium',
      },
    ]);
  });
});

describe('classifyAuthProbe', () => {
  it('distinguishes not-installed, too-old, signed-out, and signed-in', () => {
    expect(classifyAuthProbe({ found: false })).toEqual({ status: 'not-installed' });
    expect(classifyAuthProbe({ found: true, version: '1.4.9' })).toEqual({
      status: 'too-old',
      version: '1.4.9',
    });
    expect(
      classifyAuthProbe({
        found: true,
        version: '1.5.26',
        errorCode: -32603,
        errorMessage: 'Authentication failed: No browser is available',
      })
    ).toEqual({ status: 'signed-out', version: '1.5.26' });
    expect(
      classifyAuthProbe({
        found: true,
        version: '1.5.26',
        sessionId: 'abc',
        result: { configOptions: [], models: { availableModels: [] } },
      })
    ).toEqual({ status: 'signed-in', version: '1.5.26', models: [] });
  });

  it('picks nearest supported thinking level and validates persisted entries', () => {
    expect(nearestThinkingLevel('medium', ['low', 'high'])).toBe('low');
    expect(nearestThinkingLevel('xhigh', ['low', 'high'])).toBe('high');
    expect(nearestThinkingLevel('high', [])).toBeUndefined();

    const parsed = parseAgyModelEntries([
      {
        id: 'gemini-4-neon',
        name: 'Neon',
        thinkingLevels: ['low', 'high'],
        defaultThinking: 'bad',
      },
      { id: 'gemini-4-neon', name: 'Duplicate' },
      { id: '' },
    ]);
    expect(parsed).toEqual([
      {
        id: 'gemini-4-neon',
        name: 'Neon',
        thinkingLevels: ['low', 'high'],
        defaultThinking: 'high',
      },
    ]);
  });
});
