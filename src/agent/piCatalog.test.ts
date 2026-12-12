import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatUserAgent, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import {
  getBuiltinModel,
  getBuiltinModelDataGeneratedAt,
} from '@earendil-works/pi-ai/providers/all';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createModelRegistry, createWorkerModelRuntime } from './models';

const generated = getBuiltinModelDataGeneratedAt() ?? 0;
const hour = 60 * 60 * 1000;
const builtin = getBuiltinModel('openai', 'gpt-5.5');
const updated = {
  ...builtin,
  contextWindow: 512_000,
  maxTokens: 96_000,
  thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, xhigh: null, max: 'max' },
  baseUrl: 'https://untrusted.invalid',
  headers: { Authorization: '!untrusted' },
  compat: { openRouterRouting: { only: ['untrusted'] } },
  samplingParams: { model: 'untrusted' },
};
const shard = (raw: unknown, modified = generated + hour) =>
  Response.json(raw, { headers: { 'last-modified': new Date(modified).toUTCString() } });
const fetchCatalog = () =>
  vi.fn<typeof fetch>(async (url) => {
    switch (new URL(String(url)).pathname.split('/').at(-1)) {
      case 'openai':
        return shard({ models: [updated, { ...updated, type: 'image', id: 'not-chat' }] });
      case 'anthropic':
        return shard([{ ...getBuiltinModel('anthropic', 'claude-opus-5-5'), id: 'claude-new' }]);
      case 'google':
        return shard({ gemini: getBuiltinModel('google', 'gemini-4-neon') });
      default:
        throw new Error('意外的目录请求');
    }
  });
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fynvra-pi-catalog-'));
  vi.stubEnv('PI_OFFLINE', undefined);
  vi.useFakeTimers({ toFake: ['Date'], now: generated + 2 * hour });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it('只有中转也能合入公共目录，别名、插件和实际发包同源，目录不能注入请求配置', async () => {
  const request = fetchCatalog();
  const runtime = await createWorkerModelRuntime(dir, request);
  const registry = createModelRegistry(runtime);
  expect(runtime.getModel('openai', updated.id)).toMatchObject({
    contextWindow: 512_000,
    baseUrl: 'https://api.openai.com/v1',
  });
  expect(runtime.getModel('openai', 'not-chat')).toBeUndefined();
  expect(runtime.getProvider('google-ai-ultra')).toBeUndefined();
  expect(runtime.getModel('anthropic', 'claude-new')?.compat).toEqual({
    forceAdaptiveThinking: true,
  });
  const spec = {
    api: 'openai-completions',
    providerId: 'fynvra-relay',
    apiKey: 'relay-key',
    baseUrl: 'https://relay.invalid/v1',
    modelId: 'openai/gpt-5.5',
  };
  const selected = await registry.resolve({ ...spec, thinking: 'max' });
  expect(registry.describe(spec)).toEqual({
    source: 'catalog',
    thinkingLevels: ['high', 'max'],
    defaultThinking: 'high',
  });
  expect(getSupportedThinkingLevels(selected.model)).toEqual(['high', 'max']);
  expect(selected.model).toMatchObject({
    id: spec.modelId,
    api: spec.api,
    baseUrl: spec.baseUrl,
    contextWindow: 512_000,
    maxTokens: 96_000,
  });
  expect(JSON.stringify(selected.model)).not.toContain('untrusted');
  let payload: unknown;
  await runtime
    .streamSimple(
      selected.model,
      { messages: [] },
      {
        reasoning: 'max',
        onPayload: (params) => {
          payload = params;
          throw new Error('请求已截获');
        },
      }
    )
    .result();
  expect(payload).toMatchObject({ model: spec.modelId, reasoning_effort: 'max' });
  await registry.exposeProviders([
    { ...spec, id: 'my-alias', name: 'Alias', models: [{ id: spec.modelId }] },
  ]);
  expect(runtime.getModel('my-alias', spec.modelId)).toMatchObject({
    contextWindow: 512_000,
    maxTokens: 96_000,
    thinkingLevelMap: selected.model.thinkingLevelMap,
  });
  const declared = {
    ...spec,
    contextWindow: 64_000,
    maxOutput: 4096,
    reasoningEfforts: ['low', 'max++'],
  };
  const actual = await registry.resolve({ ...declared, thinking: 'effort:max++' });
  expect(actual.thinkingLevels).toEqual(['low', 'effort:max++']);
  expect(actual.model).toMatchObject({ contextWindow: 64_000, maxTokens: 4096 });
  await expect(registry.resolve({ ...declared, thinking: 'max' })).rejects.toThrow(
    /does not support/
  );
  expect(request).toHaveBeenCalledTimes(3);
  for (const [url, options] of request.mock.calls) {
    expect(String(url)).toMatch(
      /^https:\/\/pi\.dev\/api\/models\/providers\/(openai|anthropic|google)\?types=chat%2Cimage%2Cclassifier$/
    );
    expect(options).toEqual({
      headers: { accept: 'application/json', 'User-Agent': formatUserAgent() },
      credentials: 'omit',
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
  }
  expect(await readFile(join(dir, 'pi-catalog-openai.json'), 'utf8')).not.toMatch(
    /untrusted|relay/
  );
});

it('缓存四小时内不重拉，过期离线、失败或返回旧数据仍用上次可信结果', async () => {
  const request = fetchCatalog();
  const window = async () =>
    (await createWorkerModelRuntime(dir, request)).getModel('openai', updated.id)?.contextWindow;
  expect(await window()).toBe(512_000);
  expect(await window()).toBe(512_000);
  vi.setSystemTime(generated + 7 * hour);
  vi.stubEnv('PI_OFFLINE', '1');
  expect(await window()).toBe(512_000);
  expect(request).toHaveBeenCalledTimes(3);
  vi.stubEnv('PI_OFFLINE', undefined);
  request.mockRejectedValue(new Error('网络断开'));
  expect(await window()).toBe(512_000);
  expect(request).toHaveBeenCalledTimes(6);
  request.mockImplementation(async () =>
    shard([{ ...updated, contextWindow: 900_000 }], generated + 10_000)
  );
  expect(await window()).toBe(512_000);
  request.mockImplementation(async () =>
    shard([{ ...updated, contextWindow: -1 }], generated + 6 * hour)
  );
  expect(await window()).toBe(512_000);
  request.mockImplementation(async () =>
    shard([{ ...updated, contextWindow: 640_000 }], generated + 6 * hour)
  );
  expect(await window()).toBe(640_000);
});

it('损坏缓存和过时分片不覆盖内置目录，网络悬挂也能完成初始化', async () => {
  const path = join(dir, 'pi-catalog-openai.json');
  await writeFile(path, '{');
  const stale = await createWorkerModelRuntime(dir, async () => shard([updated], generated - hour));
  expect(stale.getModel('openai', updated.id)).toEqual(builtin);
  const stalled = await createWorkerModelRuntime(dir, () => new Promise(() => {}));
  expect(stalled.getModel('openai', updated.id)).toEqual(builtin);
});
