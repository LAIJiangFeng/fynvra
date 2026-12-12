import { describe, expect, it } from 'vitest';
import { parseProviderUpsert } from './parseProviderInput';

const valid = {
  name: '  Anthropic  ',
  api: 'anthropic-messages',
  baseUrl: ' https://relay.example.com/ ',
  enabled: true,
  models: [{ id: ' claude-opus-5-5 ', name: '', contextWindow: 1_000_000, reasoning: true }],
  apiKey: '  sk-ant-secret  ',
};

describe('parseProviderUpsert', () => {
  it('档位去重且保留顺序、默认值与显式空数组', () => {
    const result = parseProviderUpsert({
      ...valid,
      models: [
        {
          id: 'a',
          reasoningEfforts: ['none', 'deep+1.2_x-y', 'none'],
          defaultReasoningEffort: 'none',
        },
        { id: 'b', reasoningEfforts: [] },
      ],
    });
    expect(result.ok && result.input.models).toEqual([
      {
        id: 'a',
        name: 'a',
        reasoningEfforts: ['none', 'deep+1.2_x-y'],
        defaultReasoningEffort: 'none',
      },
      { id: 'b', name: 'b', reasoningEfforts: [] },
    ]);
  });

  it.each([
    { reasoningEfforts: null },
    { reasoningEfforts: 'high' },
    { reasoningEfforts: ['low', { effort: 'high' }] },
    { reasoningEfforts: ['1x'] },
    { reasoningEfforts: ['High'] },
    { reasoningEfforts: ['effort:ultra'] },
    { reasoningEfforts: ['system prompt'] },
    { reasoningEfforts: ['__proto__'] },
    { reasoningEfforts: ['prototype'] },
    { reasoningEfforts: ['constructor'] },
    { reasoningEfforts: ['x'.repeat(33)] },
    { reasoningEfforts: Array(33).fill('low') },
    { reasoningEfforts: ['sk-secret'] },
    { reasoningEfforts: ['x-testtoken'] },
    { defaultReasoningEffort: 'low' },
    { reasoningEfforts: ['high'], defaultReasoningEffort: 'low' },
  ])('拒绝非法推理声明 %j', (fields) => {
    const result = parseProviderUpsert({
      ...valid,
      apiKey: 'testtoken',
      models: [{ id: 'a', ...fields }],
    });
    expect(result.ok).toBe(false);
  });

  it('规整合法入参：trim、模型名缺省用 id、末尾斜杠保留给 resolveBaseUrl 处理', () => {
    expect(parseProviderUpsert(valid)).toEqual({
      ok: true,
      input: {
        name: 'Anthropic',
        api: 'anthropic-messages',
        baseUrl: 'https://relay.example.com/',
        enabled: true,
        models: [
          {
            id: 'claude-opus-5-5',
            name: 'claude-opus-5-5',
            contextWindow: 1_000_000,
            reasoning: true,
          },
        ],
        apiKey: 'sk-ant-secret',
      },
    });
  });

  it('apiKey：缺省表示保留，null 表示清除；空 baseUrl 视为缺省', () => {
    const { apiKey: _omit, ...rest } = valid;
    const kept = parseProviderUpsert({ ...rest, id: 'anthropic', baseUrl: '  ' });
    expect(kept).toMatchObject({ ok: true, input: { id: 'anthropic' } });
    expect(kept.ok && 'apiKey' in kept.input).toBe(false);
    expect(kept.ok && 'baseUrl' in kept.input).toBe(false);
    expect(parseProviderUpsert({ ...valid, apiKey: null })).toMatchObject({
      ok: true,
      input: { apiKey: null },
    });
  });

  it.each([
    ['非对象', null],
    ['数组', [valid]],
    ['未知字段', { ...valid, apiKeyPlain: 'x' }],
    ['非法 id', { ...valid, id: '../etc' }],
    ['保留 id agy-cli', { ...valid, id: 'agy-cli' }],
    ['保留 id pi-google-ai-ultra', { ...valid, id: 'pi-google-ai-ultra' }],
    ['空名称', { ...valid, name: '   ' }],
    ['未知协议', { ...valid, api: 'ollama' }],
    ['非 http 地址', { ...valid, baseUrl: 'file:///etc/passwd' }],
    ['不是 URL', { ...valid, baseUrl: 'relay.example.com' }],
    ['enabled 缺失', { ...valid, enabled: undefined }],
    ['models 不是数组', { ...valid, models: {} }],
    ['模型缺 id', { ...valid, models: [{ name: 'x' }] }],
    ['模型 id 重复', { ...valid, models: [{ id: 'a' }, { id: 'a' }] }],
    ['模型字段非法', { ...valid, models: [{ id: 'a', contextWindow: -5 }] }],
    ['模型未知字段', { ...valid, models: [{ id: 'a', cost: 1 }] }],
    ['空 key', { ...valid, apiKey: '   ' }],
    ['key 含空白', { ...valid, apiKey: 'sk-ant one' }],
  ])('拒绝 %s', (_label, raw) => {
    const result = parseProviderUpsert(raw);
    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.error).not.toBe('');
  });
});
