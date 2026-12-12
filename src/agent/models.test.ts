import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Api,
  getSupportedThinkingLevels,
  type Message,
  type Model,
  normalizeContext,
} from '@earendil-works/pi-ai';
import { stream, streamSimple } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as streamResponses } from '@earendil-works/pi-ai/api/openai-responses';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { piModelSelection } from '@fynvra/agent-runtime';
import type { ThinkingLevel } from '@fynvra/core';
import { AGY_API_ID, AGY_RUNTIME_PROVIDER_ID } from '@shared/agy/constants';
import { PI_ULTRA_API_ID, PI_ULTRA_RUNTIME_PROVIDER_ID } from '@shared/piUltra/constants';
import type { ModelQuery } from '@shared/types/agent';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { setAgyWorkerConfig } from './agy/workerConfig';
import {
  createModelRegistry,
  createWorkerModelRuntime,
  findClosestModel,
  findSameNamedModel,
  normalizeModelId,
} from './models';
import { completeText } from './piSession';

// 真实的 pi ModelRuntime（目录内置，不联网）；只注册 provider，不发请求
let agentDir = '';
let runtime: ModelRuntime;

beforeAll(async () => {
  agentDir = await mkdtemp(join(tmpdir(), 'fynvra-agent-models-'));
  runtime = await createWorkerModelRuntime(agentDir);
});

afterAll(async () => {
  await rm(agentDir, { recursive: true, force: true });
});

const apiKeyOf = async (model: Parameters<ModelRuntime['getAuth']>[0]) =>
  (await runtime.getAuth(model))?.auth.apiKey;

// Main 的 createModelResolver 给出的运行时 provider 键：fynvra- + sha256(baseUrl + key) 前 16 位
const KEY_A = 'fynvra-00000000000000aa';
const KEY_B = 'fynvra-00000000000000bb';

describe('createModelRegistry', () => {
  it('registers a catalog model under the provider key from Main and keeps the literal key in memory', async () => {
    const registry = createModelRegistry(runtime);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: key 里的字面 ${...} 正是要验证的输入
    const apiKey = 'sk-$HOME-${PATH}-!echo';
    const resolved = await registry.resolve({
      providerId: KEY_A,
      api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      apiKey,
      modelId: 'claude-sonnet-5-5',
      thinking: 'high',
    });

    expect(resolved.runtime).toBe(runtime);
    expect(resolved.thinking).toBe('high');
    // 能力（上下文、thinking）取 pi 目录里同 id 同 api 的模型
    expect(resolved.model).toMatchObject({
      id: 'claude-sonnet-5-5',
      api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      provider: KEY_A,
      reasoning: true,
      contextWindow: 1_000_000,
    });
    // `$VAR` 与 `!cmd` 原样当作 key，不经 pi 的配置值解析
    expect(await apiKeyOf(resolved.model)).toBe(apiKey);
    expect(await readFile(join(agentDir, 'auth.json'), 'utf8').catch(() => '')).not.toContain(
      'sk-'
    );
  });

  it('accumulates models of one provider key and keeps different keys apart', async () => {
    const registry = createModelRegistry(runtime);
    const base = { api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' };
    const first = await registry.resolve({
      ...base,
      providerId: KEY_A,
      apiKey: 'key-a',
      modelId: 'gpt-5.5',
    });
    const other = await registry.resolve({
      ...base,
      providerId: KEY_B,
      apiKey: 'key-b',
      modelId: 'gpt-5.5',
    });
    const sibling = await registry.resolve({
      ...base,
      providerId: KEY_A,
      apiKey: 'key-a',
      modelId: 'gpt-5.4',
    });

    expect([first.model.provider, other.model.provider, sibling.model.provider]).toEqual([
      KEY_A,
      KEY_B,
      KEY_A,
    ]);
    expect(await apiKeyOf(first.model)).toBe('key-a');
    expect(await apiKeyOf(other.model)).toBe('key-b');
    // registerProvider 整体替换模型列表：后注册的 gpt-5.4 不能挤掉 gpt-5.5
    expect(runtime.getModel(KEY_A, 'gpt-5.5')).toBeDefined();
    expect(runtime.getModel(KEY_A, 'gpt-5.4')).toBeDefined();
  });

  it('builds models the catalog does not know from the spec fields and conservative defaults', async () => {
    const registry = createModelRegistry(runtime);
    const { model } = await registry.resolve({
      providerId: KEY_A,
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'local',
      modelId: 'my-local-model',
    });
    expect(model).toMatchObject({
      id: 'my-local-model',
      name: 'my-local-model',
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:9/v1',
      provider: KEY_A,
      reasoning: false,
      contextWindow: 128_000,
      maxTokens: 32_000,
    });
  });

  it('marks the window source: settings over catalog, exact catalog id, otherwise estimated', async () => {
    const registry = createModelRegistry(runtime);
    const base = {
      providerId: KEY_A,
      api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'k',
    };
    const catalog = await registry.resolve({ ...base, modelId: 'claude-sonnet-5-5' });
    expect(catalog.windowSource).toBe('catalog');
    expect(catalog.model.contextWindow).toBe(1_000_000);

    // 设置里的值覆盖目录；maxTokens 不超过窗口
    const settings = await registry.resolve({
      ...base,
      modelId: 'claude-sonnet-5-5',
      contextWindow: 200_000,
      maxOutput: 500_000,
    });
    expect(settings.windowSource).toBe('settings');
    expect(settings.model).toMatchObject({ contextWindow: 200_000, maxTokens: 200_000 });

    // 推断（目录里没有同名，按最接近的）与兜底都是估计值，内部仍有窗口
    const inferred = await registry.resolve({ ...base, modelId: 'claude-sonnet-5-5-20990101' });
    expect(inferred.windowSource).toBe('estimated');
    expect(inferred.model.contextWindow).toBe(1_000_000);
    const fallback = await registry.resolve({
      ...base,
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:9/v1',
      modelId: 'my-local-model',
    });
    expect(fallback.windowSource).toBe('estimated');
    expect(fallback.model).toMatchObject({ contextWindow: 128_000, maxTokens: 32_000 });

    // 只填了最大输出：窗口仍是估计值
    const onlyMax = await registry.resolve({
      ...base,
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:9/v1',
      modelId: 'my-local-model',
      maxOutput: 8_000,
    });
    expect(onlyMax.windowSource).toBe('estimated');
    expect(onlyMax.model.maxTokens).toBe(8_000);
  });

  it('takes the window of a same-named catalog model across protocols, vendor prefixes and case', async () => {
    const registry = createModelRegistry(runtime);
    const relay = {
      providerId: KEY_B,
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'k',
    };
    // 中转的协议里没有这个 id：取其他协议官方 provider 的同名模型
    for (const modelId of [
      'claude-sonnet-5-5',
      'anthropic/claude-sonnet-5-5',
      'Claude-Sonnet-5-5',
    ]) {
      const resolved = await registry.resolve({ ...relay, api: 'google-generative-ai', modelId });
      expect(resolved.windowSource).toBe('catalog');
      expect(resolved.model).toMatchObject({ id: modelId, contextWindow: 1_000_000 });
      // 跨协议不带另一协议的兼容开关
      expect(resolved.model.compat).toBeUndefined();
    }
    expect(
      registry.describe({ api: 'openai-completions', modelId: 'anthropic/claude-sonnet-5-5' })
        .source
    ).toBe('catalog');
    // 大小写不同也算同名，同协议的官方 provider 优先（不取网关写的 1.05M）
    const upper = await registry.resolve({
      ...relay,
      api: 'openai-responses',
      modelId: 'GPT-6-SOL',
    });
    expect(upper.windowSource).toBe('catalog');
    expect(upper.model.contextWindow).toBe(272_000);
    // 不带前缀经中转：官方 openai 的 272k，不取同协议 openrouter 的 1.05M
    const bare = await registry.resolve({
      ...relay,
      api: 'openai-completions',
      modelId: 'gpt-6-sol',
    });
    expect(bare.windowSource).toBe('catalog');
    expect(bare.model.contextWindow).toBe(272_000);
    // 写了 openai/ 前缀：第 1 步同协议完全同名就命中 openrouter 的条目
    const routed = await registry.resolve({
      ...relay,
      api: 'openai-completions',
      modelId: 'openai/gpt-6-sol',
    });
    expect(routed.windowSource).toBe('catalog');
    expect(routed.model.contextWindow).toBe(1_050_000);
    expect(runtime.getModels().find((model) => model.id === 'openai/gpt-6-sol')?.provider).toBe(
      'openrouter'
    );
  });

  it('falls back to the official endpoint of the api when the spec has no base URL', async () => {
    const registry = createModelRegistry(runtime);
    const { model } = await registry.resolve({
      providerId: KEY_B,
      api: 'anthropic-messages',
      apiKey: 'k',
      modelId: 'claude-haiku-5-5',
    });
    expect(model.baseUrl).toBe('https://api.anthropic.com');
  });

  describe('Anthropic relays: no native mid-conversation tool changes', () => {
    const tool = (name: string) => ({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
    });
    // The shape pi persisted in the user's session: a tool declared up front, removed later on reload.
    const transcript: Message[] = [
      { role: 'system', content: '', toolsAdded: [tool('read'), tool('ctx_search')], timestamp: 0 },
      { role: 'user', content: 'hi', timestamp: 1 },
      { role: 'system', content: '', toolsRemoved: [{ name: 'ctx_search' }], timestamp: 2 },
      { role: 'user', content: 'hello', timestamp: 3 },
    ];
    /** The Anthropic request pi would send, captured before any network I/O. */
    async function payloadFor(model: Model<Api>) {
      let payload: { tools?: { name: string }[]; messages: { content: unknown }[] } | undefined;
      const result = await stream(
        model as Model<'anthropic-messages'>,
        normalizeContext({ messages: transcript }),
        {
          apiKey: 'k',
          onPayload: (params) => {
            payload = params as typeof payload;
            throw new Error('captured');
          },
        }
      ).result();
      expect(result.stopReason).toBe('error');
      if (!payload) throw new Error('no payload');
      return payload;
    }
    const resolveAt = (baseUrl: string, providerId = KEY_A) =>
      createModelRegistry(runtime).resolve({
        providerId,
        api: 'anthropic-messages',
        baseUrl,
        apiKey: 'k',
        modelId: 'claude-opus-5-5',
      });

    it('turns supportsMidConvoToolChanges off for a relay and keeps it on the official endpoint', async () => {
      const relay = await resolveAt('https://relay.example.com');
      expect(relay.model.compat).toMatchObject({
        supportsMidConvoSystemMessages: true,
        supportsMidConvoToolChanges: false,
      });
      for (const official of ['https://api.anthropic.com', 'https://api.anthropic.com/v1/']) {
        const { model } = await resolveAt(official, KEY_B);
        expect(model.compat).toMatchObject({ supportsMidConvoToolChanges: true });
      }
    });

    it('sends the current tools and no tool_removal block through a relay', async () => {
      const relay = await payloadFor((await resolveAt('http://localhost:8080')).model);
      expect(relay.tools?.map((t) => t.name)).toEqual(['read']);
      expect(JSON.stringify(relay.messages)).not.toContain('tool_removal');

      const official = await payloadFor(
        (await resolveAt('https://api.anthropic.com', KEY_B)).model
      );
      expect(JSON.stringify(official.messages)).toContain('tool_removal');
    });
  });

  describe('relays: the selected thinking effort goes at request level', () => {
    const context = normalizeContext({ messages: [{ role: 'user', content: 'hi', timestamp: 0 }] });
    /** Run pi's real stream and capture the request payload before any network I/O. */
    async function capture<T>(
      run: typeof streamSimple,
      model: Model<Api>,
      reasoning: 'max' | 'high'
    ): Promise<T> {
      let payload: T | undefined;
      const result = await run(model as Model<'anthropic-messages'>, context, {
        apiKey: 'k',
        reasoning,
        onPayload: (params) => {
          payload = params as T;
          throw new Error('captured');
        },
      }).result();
      expect(result.stopReason).toBe('error');
      if (!payload) throw new Error('no payload');
      return payload;
    }
    type AnthropicPayload = {
      thinking?: { type: string };
      output_config?: { effort?: string };
      messages: { role: string; output_config?: unknown }[];
    };
    const resolve = (api: string, baseUrl: string, modelId: string, providerId = KEY_A) =>
      createModelRegistry(runtime).resolve({ providerId, api, baseUrl, apiKey: 'k', modelId });

    it('sends output_config.effort = the selected level for claude-opus-5-5 through an Anthropic relay', async () => {
      const { model } = await resolve(
        'anthropic-messages',
        'https://relay.example.com',
        'claude-opus-5-5'
      );
      expect(model.compat).toMatchObject({ supportsMidConvoEffort: false });
      for (const level of ['max', 'high'] as const) {
        const payload = await capture<AnthropicPayload>(streamSimple, model, level);
        expect(payload.output_config?.effort).toBe(level);
        expect(payload.thinking?.type).toBe('adaptive');
        expect(payload.messages.some((m) => m.role === 'system' && m.output_config)).toBe(false);
      }
    });

    it('keeps mid-conversation effort on the official Anthropic endpoint', async () => {
      const { model } = await resolve(
        'anthropic-messages',
        'https://api.anthropic.com/v1',
        'claude-opus-5-5',
        KEY_B
      );
      expect(model.compat).toMatchObject({ supportsMidConvoEffort: true });
      const payload = await capture<AnthropicPayload>(streamSimple, model, 'max');
      expect(payload.messages).toContainEqual(
        expect.objectContaining({ role: 'system', output_config: { effort: 'max' } })
      );
    });

    it('sends reasoning.effort = the selected level through an OpenAI Responses relay, unchanged on the official one', async () => {
      type ResponsesPayload = { reasoning?: { effort?: string }; input: { type?: string }[] };
      const run = streamResponses as unknown as typeof streamSimple;
      const relay = await resolve(
        'openai-responses',
        'https://relay.example.com/v1',
        'gpt-6-astra'
      );
      expect(relay.model.compat).toMatchObject({ supportsMidConvoEffort: false });
      const viaRelay = await capture<ResponsesPayload>(run, relay.model, 'max');
      expect(viaRelay.reasoning?.effort).toBe('max');
      expect(viaRelay.input.some((i) => i.type === 'configuration_update')).toBe(false);

      const official = await resolve(
        'openai-responses',
        'https://api.openai.com/v1/',
        'gpt-6-astra',
        KEY_B
      );
      expect(official.model.compat).toMatchObject({ supportsMidConvoEffort: true });
      const direct = await capture<ResponsesPayload>(run, official.model, 'max');
      expect(direct.input.some((i) => i.type === 'configuration_update')).toBe(true);
    });
    it('记忆补全沿用 gpt-6.2-astra 的 xhigh 与选定端点，适配器请求前截获', async () => {
      const resolved = await resolve(
        'openai-responses',
        'https://relay.example.com/v1',
        'gpt-6.2-astra'
      );
      let payload: unknown;
      const completeSimple: ModelRuntime['completeSimple'] = (model, context, input) =>
        streamResponses(model as Model<'openai-responses'>, normalizeContext(context), {
          ...input,
          apiKey: 'fake-key',
          onPayload: (params) => {
            payload = params;
            throw new Error('请求已截获');
          },
        }).result();
      await expect(
        completeText(
          { ...resolved, runtime: { completeSimple } as ModelRuntime },
          {
            systemPrompt: 'Consolidate project notes.',
            prompt: '[]',
            maxTokens: 8192,
            thinking: 'xhigh',
          },
          new AbortController().signal
        )
      ).rejects.toThrow('请求已截获');
      expect(resolved.model.baseUrl).toBe('https://relay.example.com/v1');
      expect(payload).toMatchObject({
        model: 'gpt-6.2-astra',
        max_output_tokens: 8192,
        reasoning: { effort: 'xhigh' },
      });
    });
  });

  it('fails when an unknown api has no base URL', async () => {
    const registry = createModelRegistry(runtime);
    await expect(
      registry.resolve({ providerId: KEY_A, api: 'mystery-api', modelId: 'm', apiKey: 'k' })
    ).rejects.toThrow(/no base URL/);
  });

  it('refuses provider keys outside the fynvra- namespace instead of replacing a built-in pi provider', async () => {
    const registry = createModelRegistry(runtime);
    const catalogBefore = runtime.getModels().filter((model) => model.provider === 'anthropic');
    await expect(
      registry.resolve({
        providerId: 'anthropic',
        api: 'anthropic-messages',
        apiKey: 'k',
        modelId: 'claude-sonnet-5-5',
      })
    ).rejects.toThrow(/runtime provider key/);
    expect(runtime.getModels().filter((model) => model.provider === 'anthropic')).toEqual(
      catalogBefore
    );
  });

  it('卸载内置 google-ai-ultra provider，避免内嵌 ModelRuntime 暴露官方 CLI 专属 OAuth 客户端', async () => {
    expect(runtime.getProvider('google-ai-ultra')).toBeUndefined();
    expect(runtime.getModels('google-ai-ultra')).toEqual([]);
    expect(runtime.getProviders().some((provider) => provider.id === 'google-ai-ultra')).toBe(
      false
    );
    expect(runtime.getRegisteredProviderIds()).not.toContain('google-ai-ultra');

    const rawRuntime = await ModelRuntime.create({
      authPath: join(agentDir, 'raw-auth.json'),
      modelsPath: null,
      refreshOnCreate: false,
    });
    expect(rawRuntime.getProvider('google-ai-ultra')).toBeDefined();
    createModelRegistry(rawRuntime);
    expect(rawRuntime.getProvider('google-ai-ultra')).toBeUndefined();
    expect(rawRuntime.getModels('google-ai-ultra')).toEqual([]);
    await rawRuntime.refresh({ allowNetwork: false });
    expect(rawRuntime.getProvider('google-ai-ultra')).toBeUndefined();
  });
});

describe('服务声明的真实 effort', () => {
  const relay = {
    providerId: KEY_A,
    baseUrl: 'https://relay.invalid/v1',
    apiKey: 'k',
    modelId: 'gpt-6.3-astra',
    reasoningEfforts: ['none', 'high', 'max', 'max+', 'max++'],
  };
  const context = { messages: [{ role: 'user' as const, content: 'hi', timestamp: 0 }] };

  it.each(['openai-responses', 'openai-completions'])(
    '%s 每档按原文发送，独立选择互不污染',
    async (api) => {
      const registry = createModelRegistry(runtime);
      const spec = { ...relay, api, defaultReasoningEffort: 'high' };
      const levels = ['off', 'high', 'max', 'effort:max+', 'effort:max++'] as const;
      expect(registry.describe({ ...spec, isRelay: true })).toEqual({
        thinkingLevels: levels,
        defaultThinking: 'high',
        source: 'remote',
      });
      const selections = await Promise.all(
        levels.map(async (thinking) => {
          const resolved = await registry.resolve({ ...spec, thinking });
          expect(resolved.thinking).toBe(thinking);
          return piModelSelection(resolved, resolved.thinking);
        })
      );
      const payloads: unknown[] = [];
      for (const { model, thinking } of selections) {
        const result = await runtime
          .streamSimple(model, context, {
            ...(thinking && thinking !== 'off' ? { reasoning: thinking } : {}),
            onPayload: (payload) => {
              payloads.push(payload);
              throw new Error('请求已截获');
            },
          })
          .result();
        expect(result.errorMessage).toContain('请求已截获');
      }
      expect(payloads).toEqual(
        relay.reasoningEfforts.map((effort) =>
          expect.objectContaining(
            api === 'openai-responses'
              ? { reasoning: expect.objectContaining({ effort }) }
              : { reasoning_effort: effort }
          )
        )
      );
      expect(runtime.getModel(KEY_A, relay.modelId)?.thinkingLevelMap?.max).toBe('max');
      const resolved = await registry.resolve(spec, 'medium');
      expect(resolved.thinking).toBe('high');
      await expect(registry.resolve({ ...spec, thinking: 'effort:max+++' })).rejects.toThrow(
        'max+++; supported: off, high, max, max+, max++'
      );
      const complete = vi
        .spyOn(runtime, 'completeSimple')
        .mockImplementation((model, input, options) =>
          runtime
            .streamSimple(model, input, {
              ...options,
              onPayload: (payload) => {
                payloads.push(payload);
                throw new Error('补全已截获');
              },
            })
            .result()
        );
      try {
        const input = { systemPrompt: 's', prompt: 'p', maxTokens: 128 };
        const signal = new AbortController().signal;
        await expect(
          completeText(resolved, { ...input, thinking: 'effort:max+' }, signal)
        ).rejects.toThrow('补全已截获');
        expect(payloads.at(-1)).toMatchObject(
          api === 'openai-responses'
            ? { reasoning: { effort: 'max+' } }
            : { reasoning_effort: 'max+' }
        );
        await expect(
          completeText(resolved, { ...input, thinking: 'effort:unknown' }, signal)
        ).rejects.toThrow('does not support thinking unknown');
        expect(complete).toHaveBeenCalledTimes(1);
      } finally {
        complete.mockRestore();
      }
    }
  );

  it('选择服务默认值，缺省优先 medium，空声明不再推断；官方、无声明和其他协议不接受扩展', async () => {
    const registry = createModelRegistry(runtime);
    const spec = { ...relay, api: 'openai-responses' };
    expect((await registry.resolve({ ...spec, defaultReasoningEffort: 'max+' })).thinking).toBe(
      'effort:max+'
    );
    expect((await registry.resolve({ ...spec, defaultReasoningEffort: 'none' })).thinking).toBe(
      'off'
    );
    expect(
      (await registry.resolve({ ...spec, reasoningEfforts: ['max+', 'medium', 'max'] })).thinking
    ).toBe('medium');
    expect((await registry.resolve({ ...spec, reasoningEfforts: ['low', 'max'] })).thinking).toBe(
      'low'
    );
    const mixed = await registry.resolve({
      ...spec,
      reasoningEfforts: ['max+', 'max', 'deep', 'low'],
    });
    expect(mixed.thinkingLevels).toEqual(['effort:max+', 'max', 'effort:deep', 'low']);
    expect(mixed.thinking).toBe('low');
    const onlyExtra = await registry.resolve({ ...spec, reasoningEfforts: ['max+', 'max++'] });
    expect(onlyExtra.thinking).toBe('effort:max+');
    expect(() => piModelSelection(onlyExtra, 'max')).toThrow('max; supported: max+, max++');
    expect(registry.describe({ ...spec, reasoningEfforts: [] })).toEqual({
      thinkingLevels: [],
      source: 'remote',
    });
    expect(registry.describe(spec).thinkingLevels).toEqual(['off', 'high', 'max']);
    for (const patch of [
      { baseUrl: 'https://api.openai.com/v1/' },
      { api: 'openai-completions', baseUrl: 'https://api.openai.com' },
      { reasoningEfforts: [] },
      { reasoningEfforts: undefined },
      { api: 'google-generative-ai', modelId: 'gemini-pro-latest' },
      { api: 'openai-completions', modelId: 'Ling-3.0-flash' },
      { api: 'anthropic-messages', modelId: 'claude-opus-5-5' },
    ]) {
      await expect(
        registry.resolve({ ...spec, ...patch, thinking: 'effort:max+' })
      ).rejects.toThrow(/does not support thinking max\+/);
    }
  });

  it('插件按服务注册真实的标准映射，不借用其他服务的声明', async () => {
    const registry = createModelRegistry(runtime);
    const api = 'openai-responses';
    const modelId = 'unique-alias-123';
    const exposed = await registry.exposeProviders([
      {
        ...relay,
        id: 'my-alias',
        name: 'Alias',
        api,
        models: [
          {
            id: modelId,
            reasoningEfforts: ['none', 'max', 'max+'],
            contextWindow: 8192,
            maxOutput: 16_384,
          },
        ],
      },
    ]);
    expect(exposed.skipped).toEqual([]);
    expect(runtime.getModel('my-alias', modelId)).toMatchObject({
      contextWindow: 8192,
      maxTokens: 8192,
      thinkingLevelMap: { off: 'none', medium: null, max: 'max' },
    });
    expect(registry.describe({ api, modelId })).toEqual({ thinkingLevels: [], source: 'fallback' });
    await registry.exposeProviders([]);
  });

  it('Anthropic 标准集合按声明发送，官方保留内联缓存优化，不把仅预算模型当作支持 effort', async () => {
    const registry = createModelRegistry(runtime);
    const spec = {
      ...relay,
      api: 'anthropic-messages',
      modelId: 'claude-opus-5-5',
      reasoningEfforts: ['minimal', 'low', 'high', 'max'],
    };
    expect(registry.describe(spec)).toEqual({
      thinkingLevels: ['low', 'high', 'max'],
      defaultThinking: 'low',
      source: 'remote',
    });
    await expect(registry.resolve({ ...spec, thinking: 'medium' })).rejects.toThrow(
      /supported: low, high, max/
    );
    await expect(
      registry.resolve({ ...spec, modelId: 'claude-haiku-4-5', thinking: 'max' })
    ).rejects.toThrow(/does not support/);
    const budget = await registry.resolve({
      ...spec,
      modelId: 'claude-haiku-4-5',
      reasoningEfforts: [],
      thinking: 'minimal',
    });
    expect(budget.thinking).toBe('minimal');
    expect(budget.model.reasoning).toBe(true);
    expect(budget.model.compat).not.toMatchObject({ forceAdaptiveThinking: true });
    for (const baseUrl of [relay.baseUrl, 'https://api.anthropic.com']) {
      const { model } = await registry.resolve({ ...spec, baseUrl, thinking: 'max' });
      let captured: unknown;
      await runtime
        .streamSimple(model, context, {
          reasoning: 'max',
          onPayload: (payload) => {
            captured = payload;
            throw new Error('请求已截获');
          },
        })
        .result();
      const selected = { output_config: { effort: 'max' } };
      expect(captured).toMatchObject(
        baseUrl === relay.baseUrl
          ? selected
          : {
              messages: expect.arrayContaining([expect.objectContaining(selected)]),
            }
      );
    }
  });

  it('AGY 不继承 HTTP 声明，也不接受未支持的显式档位', async () => {
    setAgyWorkerConfig({
      models: [{ id: 'agy', name: 'AGY', thinkingLevels: ['low', 'high'], defaultThinking: 'low' }],
    });
    try {
      const registry = createModelRegistry(runtime);
      const spec = {
        ...relay,
        providerId: AGY_RUNTIME_PROVIDER_ID,
        api: AGY_API_ID,
        modelId: 'agy',
      };
      for (const thinking of ['medium', 'effort:max+'] as const) {
        await expect(registry.resolve({ ...spec, thinking })).rejects.toThrow(
          /supported: low, high/
        );
      }
      expect((await registry.resolve(spec, 'medium')).thinking).toBe('low');
    } finally {
      setAgyWorkerConfig({ models: [] });
    }
  });
});

describe('createModelRegistry thinking levels', () => {
  const levelsOf = (query: ModelQuery) => createModelRegistry(runtime).describe(query);
  const anthropic = (modelId: string, reasoning?: boolean) =>
    levelsOf({ api: 'anthropic-messages', modelId, ...(reasoning ? { reasoning } : {}) });
  const openai = (modelId: string, reasoning?: boolean) =>
    levelsOf({ api: 'openai-responses', modelId, ...(reasoning ? { reasoning } : {}) });
  const google = (modelId: string, reasoning?: boolean) =>
    levelsOf({ api: 'google-generative-ai', modelId, ...(reasoning ? { reasoning } : {}) });
  /** pi 目录里这个条目自己的档位（getSupportedThinkingLevels） */
  const piLevelsOf = (provider: string, id: string) => {
    const model = runtime.getModels().find((m) => m.provider === provider && m.id === id);
    if (!model) throw new Error(`${provider}/${id} is missing from the pi catalog`);
    return getSupportedThinkingLevels(model);
  };

  it('保留目录的真实档位，去掉自适应 Claude 会改成 low 的 minimal', () => {
    expect(anthropic('claude-fable-5-1')).toEqual({
      thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultThinking: 'medium',
      source: 'catalog',
    });
    // opus / sonnet 5.5 的 off、minimal 映射为 null
    expect(anthropic('claude-opus-5-5').thinkingLevels).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(anthropic('claude-sonnet-5-5').thinkingLevels).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(anthropic('claude-haiku-5-5').thinkingLevels).toEqual([
      'off',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(anthropic('claude-opus-4-8').thinkingLevels).toEqual([
      'off',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    // sonnet 4.6 只映射了 max：没有 xhigh
    expect(anthropic('claude-sonnet-4-6').thinkingLevels).toEqual([
      'off',
      'low',
      'medium',
      'high',
      'max',
    ]);
    // 没有 xhigh / max 映射的老模型：pi 只在显式映射时提供这两档
    expect(anthropic('claude-opus-4-5').thinkingLevels).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
    ]);
    expect(google('gemini-pro-latest').thinkingLevels).toEqual(['low', 'medium', 'high']);
    expect(google('gemini-flash-latest').thinkingLevels).toEqual([
      'minimal',
      'low',
      'medium',
      'high',
    ]);
  });

  it('maps OpenAI models with the official openai provider entry, not the first gateway that lists the id', () => {
    // cloudflare-ai-gateway 排在 openai 前面，它的 gpt-5.5 没有 off；官方 openai 的 off 映射为 "none"、max 为 null
    expect(openai('gpt-5.5')).toEqual({
      thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh'],
      defaultThinking: 'medium',
      source: 'catalog',
    });
    expect(openai('gpt-5.6-sol').thinkingLevels).toEqual([
      'off',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(openai('gpt-6-sol').thinkingLevels).toEqual([
      'off',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(openai('gpt-6-astra').thinkingLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(openai('gpt-6.1-sol').thinkingLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(openai('gpt-6.3-astra')).toEqual({
      thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultThinking: 'medium',
      source: 'catalog',
    });
  });

  it('has no levels for models without reasoning', () => {
    expect(openai('gpt-4.1')).toEqual({ thinkingLevels: [], source: 'catalog' });
    expect(levelsOf({ api: 'openai-completions', modelId: 'my-local-model' })).toEqual({
      thinkingLevels: [],
      source: 'fallback',
    });
  });

  describe('models the catalog does not list: the closest catalog model of the same api', () => {
    it('matches the catalog id case-insensitively', () => {
      expect(anthropic('Claude-Fable-5-1')).toEqual({
        thinkingLevels: anthropic('claude-fable-5-1').thinkingLevels,
        defaultThinking: 'medium',
        source: 'catalog',
      });
    });

    it('drops bracketed tags such as [1m]', () => {
      expect(anthropic('claude-opus-4-8[1m]')).toMatchObject({
        thinkingLevels: anthropic('claude-opus-4-8').thinkingLevels,
        source: 'inferred:claude-opus-4-8',
      });
    });

    it('drops date suffixes (YYYYMMDD, YYYY-MM-DD, MM-YYYY) and -latest / -preview', () => {
      expect(anthropic('claude-opus-5-5-20261001')).toMatchObject({
        thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        source: 'inferred:claude-opus-5-5',
      });
      expect(openai('gpt-5.6-sol-2026-09-01')).toMatchObject({
        thinkingLevels: piLevelsOf('openai', 'gpt-5.6-sol'),
        source: 'inferred:gpt-5.6-sol',
      });
      expect(anthropic('claude-haiku-5-5-latest').source).toBe('inferred:claude-haiku-5-5');
      // 目录里的 id 同样规整：gemini-3.1-pro-preview → gemini-3.1-pro
      expect(google('gemini-3.1-pro-preview-06-2026')).toMatchObject({
        thinkingLevels: ['low', 'medium', 'high'],
        source: 'inferred:gemini-3.1-pro-preview',
      });
    });

    it('matches a variant such as -sol as a whole segment, then backs off one segment at a time', () => {
      // 目录里没有 gpt-5.6，只有 gpt-5.6-luna / -sol / -terra：退到「gpt-5.6」这一段就找到了
      expect(openai('gpt-5.6')).toMatchObject({
        thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
        source: expect.stringMatching(/^inferred:gpt-5\.6-(luna|sol|terra)$/),
      });
      // 目录里没有 6.3-sol：退到「gpt-6.3」就能找到同版本的 astra
      expect(openai('gpt-6.3-sol')).toMatchObject({
        thinkingLevels: piLevelsOf('openai', 'gpt-6.3-astra'),
        source: 'inferred:gpt-6.3-astra',
      });
      // 新出的小版本按最近的版本推断：opus 4.9 → 4.8；opus 4.0 → 4.5（老一代，没有 xhigh / max）
      expect(anthropic('claude-opus-4-9').source).toBe('inferred:claude-opus-4-8');
      expect(anthropic('claude-opus-4-0')).toMatchObject({
        thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'],
        source: 'inferred:claude-opus-4-5',
      });
    });

    it('takes the reasoning of the catalog model it matched, whatever the flag says', () => {
      // gpt-4o 不推理：推断出来也不显示档位
      expect(openai('gpt-4o-2024-12-17', true)).toEqual({
        thinkingLevels: [],
        source: 'inferred:gpt-4o',
      });
      expect(
        levelsOf({ api: 'anthropic-messages', modelId: 'claude-opus-4-8[1m]', reasoning: false })
      ).toEqual(anthropic('claude-opus-4-8[1m]'));
    });

    it('does not count a shared family name alone; same-named models count across apis', () => {
      // 只共享「gpt」：不算接近，按协议兜底（没标推理就没有档位）
      expect(openai('gpt-7-sol')).toEqual({ thinkingLevels: [], source: 'fallback' });
      expect(openai('gpt-oss-999b')).toEqual({ thinkingLevels: [], source: 'fallback' });
      // 完全同名的模型跨协议也算目录里有：gpt-6.1-sol 只在 openai-responses 下，openai-completions 照样取它
      expect(levelsOf({ api: 'openai-completions', modelId: 'gpt-6.1-sol' }).source).toBe(
        'catalog'
      );
    });
  });

  describe('falling back by protocol when nothing in the catalog is close', () => {
    it("gives an Anthropic model marked as reasoning pi's levels for the current Claude generation", () => {
      expect(anthropic('acme-relay-model', true)).toEqual({
        thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultThinking: 'medium',
        source: 'fallback',
      });
      expect(anthropic('acme-relay-model', true).thinkingLevels).toEqual(
        piLevelsOf('anthropic', 'claude-opus-5-5')
      );
    });

    it('gives an OpenAI model marked as reasoning low / medium / high / xhigh, on both OpenAI apis', () => {
      const levels = ['low', 'medium', 'high', 'xhigh'];
      expect(openai('gpt-7-sol', true)).toEqual({
        thinkingLevels: levels,
        defaultThinking: 'medium',
        source: 'fallback',
      });
      expect(
        levelsOf({ api: 'openai-completions', modelId: 'qwen3-coder-local', reasoning: true })
          .thinkingLevels
      ).toEqual(levels);
    });

    it('gives a Google model marked as reasoning the levels of the newest Gemini in the catalog', () => {
      // pi 1.9.0 里版本号最大的是 gemini-4-neon
      expect(google('gemini-5-flash', true)).toEqual({
        thinkingLevels: piLevelsOf('google', 'gemini-4-neon'),
        defaultThinking: 'medium',
        source: 'fallback',
      });
    });

    it("keeps pi's default set for an api without a fallback, and no levels without the reasoning flag", () => {
      expect(
        levelsOf({ api: 'mystery-api', modelId: 'm', reasoning: true }).thinkingLevels
      ).toEqual(['off', 'minimal', 'low', 'medium', 'high']);
      expect(anthropic('acme-relay-model')).toEqual({ thinkingLevels: [], source: 'fallback' });
      // 目录里有的模型以目录为准：标记改不了它的能力
      expect(openai('gpt-4.1', true)).toEqual({ thinkingLevels: [], source: 'catalog' });
      expect(
        levelsOf({ api: 'anthropic-messages', modelId: 'claude-opus-5-5', reasoning: false })
          .thinkingLevels
      ).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    });
  });

  it('registers the same definition it describes, so the levels shown are the levels pi accepts', async () => {
    const registry = createModelRegistry(runtime);
    const queries: ModelQuery[] = [
      { api: 'anthropic-messages', modelId: 'claude-opus-5-5' },
      { api: 'anthropic-messages', modelId: 'claude-haiku-5-5' },
      { api: 'anthropic-messages', modelId: 'claude-fable-5-1' },
      { api: 'anthropic-messages', modelId: 'claude-opus-4-8[1m]' },
      { api: 'anthropic-messages', modelId: 'acme-relay-model', reasoning: true },
      { api: 'openai-responses', modelId: 'gpt-5.5' },
      { api: 'openai-responses', modelId: 'gpt-6.2-sol' },
      { api: 'openai-responses', modelId: 'gpt-7-sol', reasoning: true },
      { api: 'google-generative-ai', modelId: 'gemini-flash-latest' },
      { api: 'google-generative-ai', modelId: 'gemini-5-flash', reasoning: true },
      { api: 'openai-completions', modelId: 'qwen3-coder-local', reasoning: true },
      { api: 'openai-completions', modelId: 'plain-local' },
    ];
    for (const query of queries) {
      const { model } = await registry.resolve({
        ...query,
        providerId: KEY_A,
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: 'k',
      });
      const accepted = model.reasoning ? getSupportedThinkingLevels(model) : [];
      expect(registry.describe(query).thinkingLevels, query.modelId).toEqual(accepted);
    }
    // 官方 openai 条目的上下文是 272k（网关条目写的是 1M），与设置页模板一致
    expect(runtime.getModel(KEY_A, 'gpt-5.5')?.contextWindow).toBe(272_000);
  });

  it("registers an inferred model under the user's id with the matched model's capabilities", async () => {
    const { model } = await createModelRegistry(runtime).resolve({
      providerId: KEY_B,
      api: 'anthropic-messages',
      apiKey: 'k',
      modelId: 'claude-opus-4-8[1m]',
      thinking: 'max',
    });
    // 请求里仍是中转认的 id；max 要靠 forceAdaptiveThinking 才会作为 effort 发出去
    expect(model).toMatchObject({
      id: 'claude-opus-4-8[1m]',
      name: 'claude-opus-4-8[1m]',
      reasoning: true,
      contextWindow: 1_000_000,
      compat: { forceAdaptiveThinking: true },
    });
    // 目录外又推断不出的模型：保守上限，不带别的模型的兼容开关
    const { model: unknown } = await createModelRegistry(runtime).resolve({
      providerId: KEY_B,
      api: 'anthropic-messages',
      apiKey: 'k',
      modelId: 'acme-relay-model',
      reasoning: true,
    });
    expect(unknown).toMatchObject({
      id: 'acme-relay-model',
      contextWindow: 128_000,
      maxTokens: 32_000,
    });
    expect(unknown.compat).toBeUndefined();
  });

  it('显式指定档位不支持时列出可用档，隐式偏好可回落到模型默认档', async () => {
    const registry = createModelRegistry(runtime);
    const resolve = (modelId: string, thinking?: ThinkingLevel, api = 'anthropic-messages') =>
      registry.resolve({
        providerId: KEY_B,
        api,
        apiKey: 'k',
        modelId,
        ...(thinking ? { thinking } : {}),
      });
    expect((await resolve('claude-opus-5-5', 'xhigh')).thinking).toBe('xhigh');
    expect((await resolve('claude-fable-5-1', 'max')).thinking).toBe('max');
    expect((await resolve('claude-opus-4-8[1m]', 'max')).thinking).toBe('max');
    await expect(resolve('gpt-5.5', 'max', 'openai-responses')).rejects.toThrow(
      /max; supported: off, low, medium, high, xhigh/
    );
    await expect(resolve('claude-opus-5-5', 'off')).rejects.toThrow(/off; supported: low/);
    await expect(resolve('claude-opus-4.8', 'minimal')).rejects.toThrow(
      /minimal; supported: off, low/
    );
    const implicit = await registry.resolve(
      { providerId: KEY_B, api: 'anthropic-messages', apiKey: 'k', modelId: 'claude-opus-5-5' },
      'off'
    );
    expect(implicit.thinking).toBe('medium');
    expect((await resolve('claude-haiku-5-5', 'off')).thinking).toBe('off');
    expect((await resolve('claude-opus-5-5')).thinking).toBe('medium');
    const plain = {
      providerId: KEY_B,
      api: 'openai-completions',
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'k',
      modelId: 'plain-local',
    };
    await expect(registry.resolve({ ...plain, thinking: 'high' })).rejects.toThrow(
      /supported: off/
    );
    expect((await registry.resolve({ ...plain, thinking: 'off' })).thinking).toBeUndefined();
  });
});

describe('findSameNamedModel', () => {
  const m = (provider: string, api: string, id: string) => ({ provider, api, id });
  it('prefers official providers in any api (own api first), then non-official of the same api, then catalog order', () => {
    const gateway = m('gateway', 'anthropic-messages', 'x/claude-a');
    const anthropic = m('anthropic', 'anthropic-messages', 'claude-a');
    const openai = m('openai', 'openai-completions', 'CLAUDE-A');
    const relay = m('relay', 'openai-completions', 'vendor/claude-a');
    const other = m('other', 'google-generative-ai', 'claude-a');
    // 官方 provider 跨协议也先于同协议的非官方
    expect(findSameNamedModel([relay, anthropic], 'claude-a', 'openai-completions')).toBe(
      anthropic
    );
    // 本协议的官方先于其他官方
    expect(findSameNamedModel([relay, anthropic, openai], 'Claude-A', 'openai-completions')).toBe(
      openai
    );
    // 非官方里同协议优先，再取目录顺序
    expect(findSameNamedModel([other, gateway, relay], 'claude-a', 'openai-completions')).toBe(
      relay
    );
    expect(findSameNamedModel([other, gateway], 'claude-a', 'openai-completions')).toBe(other);
    expect(findSameNamedModel([anthropic], 'claude-a-1', 'anthropic-messages')).toBeUndefined();
  });
});

describe('normalizeModelId', () => {
  it.each([
    ['lowercases', 'Claude-Opus-4-8', 'claude-opus-4-8'],
    ['drops bracketed tags', 'claude-opus-4-8[1m]', 'claude-opus-4-8'],
    ['drops bracketed tags with spaces around', 'gpt-6-astra [beta] ', 'gpt-6-astra'],
    ['drops a YYYYMMDD date', 'claude-haiku-4-5-20251001', 'claude-haiku-4-5'],
    ['drops a YYYY-MM-DD date', 'gpt-4o-2024-08-06', 'gpt-4o'],
    ['drops an MM-YYYY date', 'deep-research-preview-04-2026', 'deep-research'],
    ['drops an MM-DD date', 'gemini-2.5-pro-preview-06-05', 'gemini-2.5-pro'],
    ['drops a four-digit date', 'deepseek-r1-0528', 'deepseek-r1'],
    ['drops -latest', 'claude-haiku-5-5-latest', 'claude-haiku-5-5'],
    ['drops -preview', 'gemini-3.1-pro-preview', 'gemini-3.1-pro'],
    [
      'keeps other suffixes',
      'gemini-3.1-pro-preview-customtools',
      'gemini-3.1-pro-preview-customtools',
    ],
    ['keeps three-digit versions', 'gemini-2.0-flash-001', 'gemini-2.0-flash-001'],
    ['keeps variants', 'gpt-5.6-sol', 'gpt-5.6-sol'],
  ])('%s', (_rule, id, normalized) => {
    expect(normalizeModelId(id)).toBe(normalized);
  });
});

describe('findClosestModel', () => {
  const entries = (...ids: string[]) => ids.map((id) => ({ id, provider: 'gateway' }));

  it('prefers the official provider among equally close entries', () => {
    const own = { id: 'claude-opus-5-5', provider: 'anthropic' };
    const gateway = { id: 'claude-opus-5-5', provider: 'gateway' };
    expect(findClosestModel([gateway, own], 'claude-opus-5-5-20261001', 'anthropic')).toBe(own);
    expect(findClosestModel([gateway], 'claude-opus-5-5-20261001', 'anthropic')).toBe(gateway);
  });

  it('prefers the closest version in the first segment that differs', () => {
    const list = entries('x-4-5', 'x-4-8');
    expect(findClosestModel(list, 'x-4-6')?.id).toBe('x-4-5');
    expect(findClosestModel(list, 'x-4-9')?.id).toBe('x-4-8');
  });

  it('then the entry with the fewest extra segments, then the newest', () => {
    expect(
      findClosestModel(entries('m-3.5-flash-lite', 'm-3.5-flash'), 'm-3.5-flash-001')?.id
    ).toBe('m-3.5-flash');
    expect(findClosestModel(entries('gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna'), 'gpt-6')?.id).toBe(
      'gpt-6-sol'
    );
    // 同一模型的别名与带日期的版本：取较短的别名
    expect(findClosestModel(entries('m-4-5-20251001', 'm-4-5'), 'm-4-5-20260101')?.id).toBe(
      'm-4-5'
    );
  });

  it('needs at least two shared segments', () => {
    expect(findClosestModel(entries('gpt-5', 'gpt-6-sol'), 'gpt-oss-999b')).toBeUndefined();
    expect(findClosestModel(entries('o3', 'o4-mini'), 'o5')).toBeUndefined();
    expect(findClosestModel(entries('gpt-6-sol'), 'gpt-6-nova')?.id).toBe('gpt-6-sol');
  });

  it('resolves and describes Google AI Ultra (Pi CLI) models with exact thinking levels', async () => {
    const registry = createModelRegistry(runtime);
    const carbonHigh = await registry.resolve({
      providerId: PI_ULTRA_RUNTIME_PROVIDER_ID,
      api: PI_ULTRA_API_ID,
      modelId: 'gemini-4-carbon',
      thinking: 'high',
    });
    expect(carbonHigh.model.api).toBe(PI_ULTRA_API_ID);
    expect(carbonHigh.windowSource).toBe('catalog');
    expect(carbonHigh.thinking).toBe('high');

    await expect(
      registry.resolve({
        providerId: PI_ULTRA_RUNTIME_PROVIDER_ID,
        api: PI_ULTRA_API_ID,
        modelId: 'gemini-4-carbon',
        thinking: 'xhigh',
      })
    ).rejects.toThrow(/xhigh; supported: low, medium, high/);

    const neonXhigh = await registry.resolve({
      providerId: PI_ULTRA_RUNTIME_PROVIDER_ID,
      api: PI_ULTRA_API_ID,
      modelId: 'gemini-4-neon',
      thinking: 'xhigh',
    });
    expect(neonXhigh.thinking).toBe('xhigh');

    const flash = await registry.resolve({
      providerId: PI_ULTRA_RUNTIME_PROVIDER_ID,
      api: PI_ULTRA_API_ID,
      modelId: 'gemini-3.5-flash-lite',
      thinking: 'minimal',
    });
    expect(flash.thinking).toBe('minimal');

    expect(registry.describe({ api: PI_ULTRA_API_ID, modelId: 'gemini-4-neon' })).toEqual({
      thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
      defaultThinking: 'medium',
      source: 'catalog',
    });
  });
});
