import type { Role, ThinkingLevel } from '@fynvra/core';
import type { AgyModelEntry } from '@shared/agy/types';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { ModelResolver } from '../agentHost/types';
import type { StoredProvider } from './providerStore';
import { createModelResolver, runtimeProviderId } from './resolveModel';

// ARCHITECTURE §9.5 原文（接口归 agent-host），用来钉住结构兼容：createModelResolver() 可直接注入
interface Spec95ResolvedModelSpec {
  providerId: string;
  api: string;
  baseUrl?: string;
  apiKey?: string;
  modelId: string;
  thinking?: ThinkingLevel;
}
interface Spec95ModelResolver {
  resolve(ref: { providerId: string; modelId: string } | undefined): Promise<
    | {
        ok: true;
        model: Spec95ResolvedModelSpec;
        ref: { providerId: string; modelId: string };
      }
    | { ok: false; error: string }
  >;
}

const anthropic: StoredProvider = {
  id: 'anthropic',
  name: 'Anthropic',
  api: 'anthropic-messages',
  enabled: true,
  models: [
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
  ],
  apiKey: 'sk-ant-secret',
};

const source = (providers: StoredProvider[]) => ({ list: async () => structuredClone(providers) });

describe('createModelResolver', () => {
  it('与 §9.5 的 ModelResolver 结构兼容，Role.model 可以直接当引用传入', () => {
    expectTypeOf(createModelResolver).returns.toExtend<Spec95ModelResolver>();
    expectTypeOf<NonNullable<Role['model']>>().toExtend<Parameters<ModelResolver['resolve']>[0]>();
  });

  it('按 providerId / modelId 解析出可跨进程传递的模型描述', async () => {
    const resolver = createModelResolver(source([anthropic]));
    const roleModel: NonNullable<Role['model']> = {
      providerId: 'anthropic',
      modelId: 'claude-opus-5-5',
      thinking: 'high',
    };
    const result = await resolver.resolve(roleModel);
    expect(result).toEqual({
      ok: true,
      model: {
        providerId: runtimeProviderId('https://api.anthropic.com', 'sk-ant-secret'),
        api: 'anthropic-messages',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant-secret',
        modelId: 'claude-opus-5-5',
        thinking: 'high',
      },
      ref: { providerId: 'anthropic', modelId: 'claude-opus-5-5' },
    });
  });

  it('带上设置里模型条目的上下文窗口与最大输出，没填的不带', async () => {
    const provider: StoredProvider = {
      ...anthropic,
      models: [
        { id: 'claude-opus-5-5', name: 'Opus', contextWindow: 1_000_000, maxOutput: 128_000 },
        { id: 'claude-haiku-5-5', name: 'Haiku' },
      ],
    };
    const resolver = createModelResolver(source([provider]));
    expect(await resolver.resolve(undefined)).toMatchObject({
      ok: true,
      model: { modelId: 'claude-opus-5-5', contextWindow: 1_000_000, maxOutput: 128_000 },
    });
    const haiku = await resolver.resolve({ providerId: 'anthropic', modelId: 'claude-haiku-5-5' });
    expect(haiku.ok && 'contextWindow' in haiku.model).toBe(false);
    expect(haiku.ok && 'maxOutput' in haiku.model).toBe(false);
  });

  it('非法的 thinking 不回落到默认档；Google 地址补 /v1beta', async () => {
    const google: StoredProvider = {
      ...anthropic,
      id: 'google',
      api: 'google-generative-ai',
      baseUrl: 'https://gemini.example.com/',
      models: [{ id: 'gemini-pro-latest', name: 'Gemini Pro' }],
    };
    const resolver = createModelResolver(source([google]));
    const ref = { providerId: 'google', modelId: 'gemini-pro-latest' };
    expect(await resolver.resolve({ ...ref, thinking: 'turbo' } as never)).toMatchObject({
      ok: false,
    });
    const result = await resolver.resolve(ref);
    expect(result).toMatchObject({
      ok: true,
      model: { baseUrl: 'https://gemini.example.com/v1beta' },
    });
    expect(result.ok && 'thinking' in result.model).toBe(false);
  });

  it('运行时 provider 键按 baseUrl + apiKey 去重，且不含 key 明文', async () => {
    const copy: StoredProvider = { ...anthropic, id: 'anthropic-2', name: 'Claude 副本' };
    const rotated: StoredProvider = { ...anthropic, id: 'anthropic-3', apiKey: 'sk-ant-other' };
    const resolver = createModelResolver(source([anthropic, copy, rotated]));
    const ref = (providerId: string) => ({ providerId, modelId: 'claude-opus-5-5' });
    const [a, b, c] = await Promise.all(
      ['anthropic', 'anthropic-2', 'anthropic-3'].map((id) => resolver.resolve(ref(id)))
    );
    const idOf = (result: typeof a) => (result?.ok ? result.model.providerId : '');
    expect(idOf(a)).toBe(idOf(b));
    expect(idOf(a)).not.toBe(idOf(c));
    expect(idOf(a)).toMatch(/^fynvra-[0-9a-f]{16}$/);
    expect(idOf(a)).not.toContain('secret');
  });

  it.each([
    ['服务不存在', { providerId: 'ghost', modelId: 'm' }, [anthropic]],
    [
      '服务已停用',
      { providerId: 'anthropic', modelId: 'claude-opus-5-5' },
      [{ ...anthropic, enabled: false }],
    ],
    [
      '服务没有 key',
      { providerId: 'anthropic', modelId: 'claude-opus-5-5' },
      [{ ...anthropic, apiKey: undefined }],
    ],
    ['服务里没有该模型', { providerId: 'anthropic', modelId: 'gpt-5.5' }, [anthropic]],
  ])('%s：返回可读错误', async (_label, ref, providers) => {
    const result = await createModelResolver(source(providers)).resolve(ref);
    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.error).not.toBe('');
  });

  it('不指定模型时取第一个启用、有 key、有模型的服务的第一个模型', async () => {
    const providers: StoredProvider[] = [
      { ...anthropic, id: 'off', enabled: false },
      { ...anthropic, id: 'nokey', apiKey: undefined },
      { ...anthropic, id: 'empty', models: [] },
      { ...anthropic, id: 'usable' },
    ];
    // ref 写明选中的是哪个服务：会话记下它，之后 spawn 时按同一个服务解析
    expect(await createModelResolver(source(providers)).resolve(undefined)).toMatchObject({
      ok: true,
      model: { modelId: 'claude-opus-5-5', apiKey: 'sk-ant-secret' },
      ref: { providerId: 'usable', modelId: 'claude-opus-5-5' },
    });
    expect(
      await createModelResolver(source(providers.slice(0, 3))).resolve(undefined)
    ).toMatchObject({ ok: false });
  });

  it('读取 providers.json 失败时返回错误而不是抛出', async () => {
    const broken = { list: () => Promise.reject(new Error('EACCES')) };
    expect(await createModelResolver(broken).resolve(undefined)).toMatchObject({ ok: false });
  });

  it('支持 agy-cli 解析及无可用 API 服务时的默认兜底', async () => {
    const agyModels: AgyModelEntry[] = [
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        thinkingLevels: ['low', 'high'],
        defaultThinking: 'low',
      },
    ];
    let enabled = true;
    const resolver = createModelResolver({
      providers: source([]),
      agy: { enabled: () => enabled, offeredModels: () => agyModels },
    });

    const agyRef: NonNullable<Role['model']> = {
      providerId: 'agy-cli',
      modelId: 'gemini-4-neon',
      thinking: 'high',
    };
    expect(await resolver.resolve(agyRef)).toEqual({
      ok: true,
      model: {
        providerId: 'fynvra-agy-cli',
        api: 'agy-acp',
        modelId: 'gemini-4-neon',
        contextWindow: 1_000_000,
        maxOutput: 64_000,
        thinking: 'high',
      },
      ref: { providerId: 'agy-cli', modelId: 'gemini-4-neon' },
    });

    for (const thinking of ['max', 'effort:max++'] as const) {
      const unsupported = { ...agyRef, thinking };
      expect(await resolver.resolve(unsupported)).toMatchObject({ ok: false });
    }

    // HTTP 服务为空时回退到首个可用的 AGY 模型。
    expect(await resolver.resolve(undefined)).toMatchObject({
      ok: true,
      model: { providerId: 'fynvra-agy-cli', api: 'agy-acp', modelId: 'gemini-4-neon' },
      ref: { providerId: 'agy-cli', modelId: 'gemini-4-neon' },
    });

    enabled = false;
    expect(await resolver.resolve(undefined)).toMatchObject({ ok: false });
    expect(
      await resolver.resolve({ providerId: 'agy-cli', modelId: 'gemini-4-neon' })
    ).toMatchObject({ ok: false });
  });

  it('resolves pi-google-ai-ultra models when enabled and falls back cleanly when disabled', async () => {
    let enabled = true;
    const offered = [
      {
        id: 'gemini-4-carbon',
        name: 'Gemini 4 Carbon',
        thinkingLevels: ['low', 'medium', 'high'] as const,
        defaultThinking: 'medium' as const,
      },
    ];
    const resolver = createModelResolver({
      providers: { list: async () => [] },
      piUltra: { enabled: () => enabled, offeredModels: () => offered },
    });

    const unsupported = {
      providerId: 'pi-google-ai-ultra',
      modelId: 'gemini-4-carbon',
      thinking: 'effort:max++' as const,
    };
    expect(await resolver.resolve(unsupported)).toMatchObject({ ok: false });

    expect(
      await resolver.resolve({
        providerId: 'pi-google-ai-ultra',
        modelId: 'gemini-4-carbon',
        thinking: 'high',
      } as Parameters<typeof resolver.resolve>[0])
    ).toEqual({
      ok: true,
      model: {
        providerId: 'fynvra-pi-google-ai-ultra',
        api: 'pi-ultra-rpc',
        modelId: 'gemini-4-carbon',
        contextWindow: 1_048_576,
        maxOutput: 65_536,
        thinking: 'high',
      },
      ref: { providerId: 'pi-google-ai-ultra', modelId: 'gemini-4-carbon' },
    });

    expect(await resolver.resolve(undefined)).toMatchObject({
      ok: true,
      model: {
        providerId: 'fynvra-pi-google-ai-ultra',
        api: 'pi-ultra-rpc',
        modelId: 'gemini-4-carbon',
      },
      ref: { providerId: 'pi-google-ai-ultra', modelId: 'gemini-4-carbon' },
    });

    enabled = false;
    expect(await resolver.resolve(undefined)).toMatchObject({ ok: false });
    expect(
      await resolver.resolve({ providerId: 'pi-google-ai-ultra', modelId: 'gemini-4-carbon' })
    ).toMatchObject({ ok: false });
  });

  it('apiOnly 选项跳过本机 agy 与 Pi Ultra CLI，只解析普通 API 模型', async () => {
    const agyModels: AgyModelEntry[] = [
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        thinkingLevels: ['low', 'high'],
        defaultThinking: 'low',
      },
    ];
    const piUltraModels = [
      {
        id: 'gemini-4-carbon',
        name: 'Gemini 4 Carbon',
        thinkingLevels: ['low', 'medium', 'high'] as const,
        defaultThinking: 'medium' as const,
      },
    ];
    let providers: StoredProvider[] = [];
    const resolver = createModelResolver({
      providers: { list: async () => structuredClone(providers) },
      agy: { enabled: () => true, offeredModels: () => agyModels },
      piUltra: { enabled: () => true, offeredModels: () => piUltraModels },
    });

    // 没有普通 API 服务时，普通默认能回退到 agy，但 apiOnly 必须报错
    expect(await resolver.resolve(undefined)).toMatchObject({
      ok: true,
      ref: { providerId: 'agy-cli', modelId: 'gemini-4-neon' },
    });
    expect(await resolver.resolve(undefined, { apiOnly: true })).toMatchObject({ ok: false });
    expect(
      await resolver.resolve({ providerId: 'agy-cli', modelId: 'gemini-4-neon' }, { apiOnly: true })
    ).toMatchObject({ ok: false });
    expect(
      await resolver.resolve(
        { providerId: 'pi-google-ai-ultra', modelId: 'gemini-4-carbon' },
        { apiOnly: true }
      )
    ).toMatchObject({ ok: false });

    // 启用普通 API 服务后，apiOnly 取第一个已启用且有 key 的 API 模型
    providers = [
      { ...anthropic, enabled: false },
      { ...anthropic, id: 'api-1' },
    ];
    expect(await resolver.resolve(undefined, { apiOnly: true })).toMatchObject({
      ok: true,
      model: { api: 'anthropic-messages', modelId: 'claude-opus-5-5' },
      ref: { providerId: 'api-1', modelId: 'claude-opus-5-5' },
    });
  });
});
