import { join } from 'node:path';
import {
  type Api,
  clampThinkingLevel,
  getSupportedThinkingLevels,
  InMemoryModelsStore,
  type Model,
  type ThinkingLevelMap,
} from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { checkThinkingLevel, type ResolvedModel } from '@fynvra/agent-runtime';
import {
  type ContextRuntimeSnapshot,
  isReasoningEffort,
  isStandardThinkingLevel,
  normalizeThinkingLevel,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '@fynvra/core';
import { AGY_API_ID } from '@shared/agy/constants';
import { isOpenAiRelay } from '@shared/modelCatalog';
import { findPiUltraModel, PI_ULTRA_MODELS } from '@shared/piUltra/catalog';
import { PI_ULTRA_API_ID } from '@shared/piUltra/constants';
import type { ModelQuery, PluginProviderSpec, ResolvedModelSpec } from '@shared/types/agent';
import {
  type ModelThinkingCapability,
  pickThinkingLevel,
  type ThinkingSource,
} from '@shared/types/chat';
import { registerAgyProvider } from './agy/provider';
import { getAgyWorkerConfig } from './agy/workerConfig';
import { refreshPiCatalog } from './piCatalog';
import { registerPiUltraProvider } from './piUltra/provider';

type ModelDefinition = Extract<
  NonNullable<Parameters<ModelRuntime['registerProvider']>[1]['models']>[number],
  { reasoning: boolean }
>;

/** spec 没给 baseUrl 时使用的官方端点 */
const DEFAULT_BASE_URLS: Readonly<Record<string, string>> = {
  'anthropic-messages': 'https://api.anthropic.com',
  'openai-responses': 'https://api.openai.com/v1',
  'openai-completions': 'https://api.openai.com/v1',
  'google-generative-ai': 'https://generativelanguage.googleapis.com/v1beta',
};

/**
 * 同名模型的网关条目和官方条目的上下文、价格与档位映射可能不同，优先官方。
 */
const OFFICIAL_PROVIDERS: Readonly<Record<string, string>> = {
  'anthropic-messages': 'anthropic',
  'openai-responses': 'openai',
  'openai-completions': 'openai',
  'google-generative-ai': 'google',
};

/** pi 新会话的默认思考档位（pi-coding-agent 的 DEFAULT_THINKING_LEVEL）：按模型能力 clamp 后就是模型的默认档位 */
const PI_DEFAULT_THINKING = 'medium';

/** 上下文窗口的来源：设置里的真实值、pi 目录同名条目，或推断 / 兜底的估计值 */
export type WindowSource = NonNullable<ContextRuntimeSnapshot['context']['windowSource']>;

/** worker 内的解析结果：多带窗口来源，快照据此告诉界面窗口是否可信 */
export type WorkerResolvedModel = ResolvedModel & { windowSource?: WindowSource };

/** pi 目录里查不到、也推断不出的模型用保守默认值（估计值） */
const FALLBACK_LIMITS = { contextWindow: 128_000, maxTokens: 32_000 } as const;

/** Main 的运行时 provider 键都带这个前缀，与 pi 内置目录的 provider 名分开 */
const MODEL_PROVIDER_PREFIX = 'fynvra-';

/**
 * 推断时规整 id 要反复去掉的后缀：-latest、-preview 与日期（YYYYMMDD、MM-YYYY、MM-DD、四位数）。
 * YYYY-MM-DD 不用单列：先按 MM-DD 去掉，剩下的四位年份下一轮再去掉。
 */
const VERSION_TAG_SUFFIX = /-(?:latest|preview|\d{8}|\d{2}-\d{4}|\d{2}-\d{2}|\d{4})$/;
/** 按段比较 id：- 与 . 都分段（gpt-6.1-sol → gpt / 6 / 1 / sol），变体名整段比较 */
const SEGMENT_SEPARATOR = /[-.]/;
/** 至少共享这么多段才算接近：只共享家族名（gpt / claude / gemini）不算 */
const MIN_SHARED_SEGMENTS = 2;
const NATURAL_ORDER = new Intl.Collator('en', { numeric: true });

/** 仅授权给官方 pi CLI 的内置 provider，禁止在内嵌 ModelRuntime 中暴露 */
const GOOGLE_AI_ULTRA_PROVIDER_ID = 'google-ai-ultra';

/**
 * 卸载 Fynvra 内嵌 ModelRuntime 中不应暴露的内置 google-ai-ultra provider。
 * ModelRuntime.create() 会将其放入内部 defaultBuiltins / builtins，
 * 仅靠 unregisterProvider() 无法从内置目录移除，因此需先清理内部 builtins 后刷新投影；
 * 若以注册型 provider 存在，则一并调用 unregisterProvider() 卸载。
 */
function stripGoogleAiUltraProvider(runtime: ModelRuntime): void {
  const internals = runtime as unknown as {
    defaultBuiltins?: Map<string, unknown>;
    builtins?: Map<string, unknown>;
    recomposeProvider?: (providerId: string) => unknown;
    updateModelSnapshot?: () => void;
  };
  const removedDefault = internals.defaultBuiltins?.delete(GOOGLE_AI_ULTRA_PROVIDER_ID) === true;
  const removedCurrent = internals.builtins?.delete(GOOGLE_AI_ULTRA_PROVIDER_ID) === true;
  const isRegistered =
    runtime.getRegisteredProviderIds?.().includes(GOOGLE_AI_ULTRA_PROVIDER_ID) === true;
  if (removedDefault || removedCurrent) {
    if (
      !isRegistered &&
      typeof internals.recomposeProvider === 'function' &&
      typeof internals.updateModelSnapshot === 'function'
    ) {
      internals.recomposeProvider(GOOGLE_AI_ULTRA_PROVIDER_ID);
      internals.updateModelSnapshot();
      return;
    }
    runtime.unregisterProvider?.(GOOGLE_AI_ULTRA_PROVIDER_ID);
    return;
  }
  if (isRegistered || runtime.getProvider?.(GOOGLE_AI_ULTRA_PROVIDER_ID) !== undefined) {
    runtime.unregisterProvider?.(GOOGLE_AI_ULTRA_PROVIDER_ID);
  }
}

/** 每个 worker 只初始化一次；只有生产入口或显式传入假网络的测试才更新公共目录。 */
export async function createWorkerModelRuntime(
  agentDir: string,
  catalogFetch?: typeof fetch
): Promise<ModelRuntime> {
  const modelsStore = new InMemoryModelsStore();
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: null,
    modelsStore,
    refreshOnCreate: false,
  });
  stripGoogleAiUltraProvider(runtime);
  if (catalogFetch) await refreshPiCatalog(agentDir, runtime, modelsStore, catalogFetch);
  return runtime;
}

export interface ModelRegistry {
  /**
   * Main 交来的可序列化模型描述 → agent-runtime 的 ResolvedModel；失败抛错（由 spawn 转成 session-error）。
   * 显式选档必须可用；只有缺省时才参考角色偏好和模型默认值。
   */
  resolve(spec: ResolvedModelSpec, preferred?: ThinkingLevel): Promise<WorkerResolvedModel>;
  /** 模型的思考档位与来源：与 resolve 注册的是同一份定义，界面列出的档位就是 pi 接受的档位 */
  describe(query: ModelQuery): ModelThinkingCapability;
  /**
   * 把「设置 → 模型服务」按服务 id 注册成 pi provider（别名），插件经 ctx.modelRegistry 按名字找得到。
   * 不覆盖 pi 内置目录里的 provider 与插件自己注册的 provider（跳过，返回其 id）；
   * 之前注册过、这次列表里没有的别名会被注销。多次调用串行执行。
   */
  exposeProviders(providers: readonly PluginProviderSpec[]): Promise<{ skipped: string[] }>;
}

/**
 * 按 spec.providerId 注册 pi provider。它是 Main 算好的运行时键（`fynvra-` + baseUrl 与 key 的哈希）：
 * 端点和 key 都相同的服务共用一个 provider，换了 key 就是新 provider，同进程的会话不会互相覆盖凭证；
 * 键里没有 key 或端点的明文，日志与用量事件里不会露出来。
 * key 用 setRuntimeApiKey 只放在内存：不写 auth.json，也不经 pi 的配置值解析
 * （registerProvider 的 apiKey 会把 `$VAR` 当环境变量、把 `!cmd` 当 shell 命令执行）。
 * 能力（上下文、thinking、价格）取 pi 目录里的同名模型（官方 provider 优先），
 * 目录里没有就按目录里最接近的模型推断，都不行才用 spec 的字段加保守默认值（见 {@link defineModel}）。
 */
export function createModelRegistry(runtime: ModelRuntime): ModelRegistry {
  stripGoogleAiUltraProvider(runtime);
  /** registerProvider 整体替换模型列表：同一 provider 的模型要累积 */
  const definitions = new Map<string, Map<string, ModelDefinition>>();
  // 初始化后固定目录：后续注册的服务、插件和别名不能反过来改变匹配结果。
  const extensions = new Set(runtime.getRegisteredProviderIds());
  const catalog = runtime
    .getModels()
    .filter(
      (model) =>
        !model.provider.startsWith(MODEL_PROVIDER_PREFIX) && !extensions.has(model.provider)
    );
  const builtin = new Set(catalog.map((model) => model.provider));
  builtin.add(GOOGLE_AI_ULTRA_PROVIDER_ID);
  /** 本进程注册过的插件别名（Fynvra 服务 id） */
  const aliases = new Set<string>();
  let exposing: Promise<unknown> = Promise.resolve();

  async function expose(providers: readonly PluginProviderSpec[]): Promise<{ skipped: string[] }> {
    const skipped: string[] = [];
    const wanted = new Set(providers.map((provider) => provider.id));
    // 对账：用户禁用或删除了的服务不再可见
    for (const id of [...aliases]) {
      if (wanted.has(id)) continue;
      aliases.delete(id);
      try {
        runtime.unregisterProvider(id);
        await runtime.removeRuntimeApiKey(id);
      } catch {
        skipped.push(id);
      }
    }
    const registered = new Set(runtime.getRegisteredProviderIds());
    for (const provider of providers) {
      const { id } = provider;
      const ownedByPlugin = registered.has(id) && !aliases.has(id);
      if (id.startsWith(MODEL_PROVIDER_PREFIX) || builtin.has(id) || ownedByPlugin) {
        skipped.push(id);
        continue;
      }
      try {
        runtime.registerProvider(id, {
          name: provider.name,
          api: provider.api as Api,
          baseUrl: provider.baseUrl,
          models: provider.models.map((model) => {
            const info = defineModel(catalog, {
              ...model,
              api: provider.api,
              modelId: model.id,
              isRelay: isOpenAiRelay(provider.api, provider.baseUrl),
            });
            return forEndpoint(withSpecLimits(info, model).definition, provider.baseUrl);
          }),
        });
        aliases.add(id);
        // key 只放内存，不写 auth.json，也不经 pi 的配置值解析
        await runtime.setRuntimeApiKey(id, provider.apiKey);
      } catch {
        skipped.push(id);
      }
    }
    return { skipped };
  }

  return {
    exposeProviders(providers) {
      const run = exposing.then(() => expose(providers));
      exposing = run.catch(() => undefined);
      return run;
    },
    async resolve(spec, preferred) {
      const { providerId } = spec;
      // 不带前缀的名字可能就是 pi 内置的 provider（如 anthropic），注册会替换掉它的整个模型目录
      if (!providerId.startsWith(MODEL_PROVIDER_PREFIX)) {
        throw new Error(
          `model provider "${providerId}" is not a runtime provider key ("${MODEL_PROVIDER_PREFIX}…")`
        );
      }
      const select = (capability: ModelThinkingCapability) => {
        if (spec.thinking !== undefined)
          checkThinkingLevel(capability.thinkingLevels, spec.thinking);
        return pickThinkingLevel(capability, spec.thinking ?? preferred);
      };
      const cli = cliCapability(spec);
      if (cli) {
        const thinking = select(cli);
        if (spec.api === AGY_API_ID)
          registerAgyProvider(runtime, getAgyWorkerConfig().models, spec.modelId);
        else registerPiUltraProvider(runtime, PI_ULTRA_MODELS, spec.modelId);
        const model = runtime.getModel(providerId, spec.modelId);
        if (!model) throw new Error(`model ${spec.modelId} is missing after registration`);
        return {
          runtime,
          model,
          thinkingLevels: cli.thinkingLevels,
          windowSource: 'catalog',
          ...(thinking ? { thinking } : {}),
        };
      }
      const baseUrl = spec.baseUrl ?? DEFAULT_BASE_URLS[spec.api];
      if (!baseUrl) {
        throw new Error(
          `no base URL for ${providerId}/${spec.modelId}: api "${spec.api}" has no default endpoint`
        );
      }

      const info = defineModel(catalog, { ...spec, isRelay: isOpenAiRelay(spec.api, baseUrl) });
      const thinking = select(info.capability);
      const defined = withSpecLimits(info, spec);
      const definition = forEndpoint(defined.definition, baseUrl);
      const models = definitions.get(providerId) ?? new Map<string, ModelDefinition>();
      models.set(spec.modelId, definition);
      definitions.set(providerId, models);
      runtime.registerProvider(providerId, {
        name: providerId,
        api: spec.api as Api,
        baseUrl,
        models: [...models.values()],
      });
      const model = runtime.getModel(providerId, spec.modelId);
      if (!model) throw new Error(`model ${spec.modelId} is missing after registration`);
      if (spec.apiKey) await runtime.setRuntimeApiKey(providerId, spec.apiKey);
      return {
        runtime,
        model,
        thinkingLevels: info.capability.thinkingLevels,
        windowSource: defined.windowSource,
        ...(thinking ? { thinking } : {}),
      };
    },
    describe(query) {
      return cliCapability(query) ?? defineModel(catalog, query).capability;
    },
  };
}

function cliCapability({ api, modelId }: ModelQuery): ModelThinkingCapability | undefined {
  if (api !== AGY_API_ID && api !== PI_ULTRA_API_ID) return undefined;
  const entry =
    api === AGY_API_ID
      ? getAgyWorkerConfig().models.find((item) => item.id === modelId)
      : findPiUltraModel(modelId);
  const thinkingLevels: ThinkingLevel[] =
    entry?.thinkingLevels.filter(isStandardThinkingLevel) ?? [];
  const defaultThinking = entry?.defaultThinking;
  return {
    thinkingLevels,
    ...(defaultThinking && thinkingLevels.includes(defaultThinking) ? { defaultThinking } : {}),
    source: 'catalog',
  };
}

/** 服务声明覆盖档位，不覆盖目录的窗口、价格或缓存能力。插件和会话共用这份标准映射。 */
function defineModel(catalog: readonly Model<Api>[], spec: ModelQuery) {
  const { definition, source, windowSource } = catalogModel(catalog, spec);
  const { api, reasoningEfforts, defaultReasoningEffort } = spec;
  const anthropic = api === 'anthropic-messages';
  const chat = api === 'openai-completions';
  const openai = chat || api === 'openai-responses';
  const compat = definition.compat;
  const adaptive = compat && 'forceAdaptiveThinking' in compat && compat.forceAdaptiveThinking;
  // 旧 Claude 用 token 预算推理；不支持调节 effort 不能据此关闭预算。
  if (reasoningEfforts === undefined || (anthropic && !adaptive && !reasoningEfforts.length)) {
    // 预算模式把两档都降为 high，Google 不接受 max。
    if (anthropic && !adaptive && definition.thinkingLevelMap) {
      definition.thinkingLevelMap = { ...definition.thinkingLevelMap, xhigh: null, max: null };
    }
    if (api === 'google-generative-ai' && definition.thinkingLevelMap?.max) {
      definition.thinkingLevelMap = { ...definition.thinkingLevelMap, max: null };
    }
    // pi 的自适应 Claude 未映射 minimal 时也发 low；目录还可能显式把两档映射成同一个值。
    if (openai || (anthropic && adaptive)) {
      for (const level of THINKING_LEVELS) {
        if (level === 'off') continue;
        const mapped = definition.thinkingLevelMap?.[level];
        if ((mapped && mapped !== level) || (adaptive && level === 'minimal')) {
          definition.thinkingLevelMap = { ...definition.thinkingLevelMap, [level]: null };
        }
      }
    }
    return { definition, windowSource, capability: { ...capabilityOf(definition), source } };
  }

  // 预算、布尔开关和自定义模板不等价于可原样发送的 HTTP effort。
  const format = compat && 'thinkingFormat' in compat ? compat.thinkingFormat : undefined;
  const noEffort =
    compat && 'supportsReasoningEffort' in compat && compat.supportsReasoningEffort === false;
  const sendsEffort =
    api === 'openai-responses' ||
    (chat && !noEffort && (!format || format === 'openai' || format === 'openrouter')) ||
    (anthropic && (adaptive || source === 'fallback'));
  const thinkingLevels: ThinkingLevel[] = [];
  const map: ThinkingLevelMap = {};
  for (const level of THINKING_LEVELS) map[level] = null;
  let preferred: ThinkingLevel | undefined;
  if (sendsEffort) {
    for (const effort of reasoningEfforts) {
      if (!isReasoningEffort(effort)) continue;
      const level = normalizeThinkingLevel(effort);
      if (level && isStandardThinkingLevel(level)) {
        if (anthropic && level === 'minimal') continue;
        map[level] = effort;
        thinkingLevels.push(level);
      } else if (openai && spec.isRelay === true) {
        thinkingLevels.push(`effort:${effort}`);
      } else continue;
      if (effort === defaultReasoningEffort) preferred = level ?? `effort:${effort}`;
    }
  }
  // 展示顺序按服务声明，未指定默认档时仍优先 medium、最低标准档，最后才选扩展档。
  const defaultThinking =
    preferred ??
    (thinkingLevels.includes('medium')
      ? 'medium'
      : THINKING_LEVELS.find((level) => map[level] !== null)) ??
    thinkingLevels[0];
  definition.reasoning = thinkingLevels.length > 0;
  definition.thinkingLevelMap = map;
  if (!definition.reasoning && compat && 'supportsMidConvoEffort' in compat) {
    definition.compat = { ...compat, supportsMidConvoEffort: false };
  } else if (anthropic && definition.reasoning) {
    definition.compat = { ...compat, forceAdaptiveThinking: true };
  } else if (chat && definition.reasoning) {
    definition.compat = {
      ...compat,
      supportsReasoningEffort: true,
      thinkingFormat: format ?? 'openai',
    };
  }
  const capability: ModelThinkingCapability = {
    source: 'remote',
    thinkingLevels,
    ...(defaultThinking ? { defaultThinking } : {}),
  };
  return { definition, windowSource, capability };
}

/**
 * 模型在 pi 里的定义与档位来源：
 * 1. 目录里同名的模型（{@link findSameNamedModel}，官方优先）→ `catalog`；
 *    跨协议时不带它的兼容开关（compat 按协议各不相同）；
 * 2. 否则找目录里同协议最接近的模型（{@link findClosestModel}）→ `inferred:<id>`：能力照搬它（档位映射、
 *    兼容开关、上下文、价格），id 与名字仍是设置里的；是否推理也看它，不看设置里的标记；
 * 3. 都没有 → `fallback`：保守上限；设置里标了推理才启用 pi 默认档位。
 * 2、3 的窗口是估计值（`estimated`）。
 */
function catalogModel(
  all: readonly Model<Api>[],
  spec: ModelQuery
): { definition: ModelDefinition; source: ThinkingSource; windowSource: WindowSource } {
  const named = findSameNamedModel(all, spec.modelId, spec.api);
  if (named) {
    const full = definitionFor(spec, named);
    const { compat: _protocolSpecific, ...definition } = full;
    // 其他协议的扩展档不代表 Google 适配器能按同名模型发送离散档位。
    if (
      spec.api === 'google-generative-ai' &&
      named.api !== spec.api &&
      definition.thinkingLevelMap
    ) {
      definition.thinkingLevelMap = { ...definition.thinkingLevelMap, xhigh: null, max: null };
    }
    return {
      definition: named.api === spec.api ? full : definition,
      source: 'catalog',
      windowSource: 'catalog',
    };
  }
  const official = OFFICIAL_PROVIDERS[spec.api];
  const catalog = all.filter((model) => model.api === spec.api);
  const closest = findClosestModel(catalog, bareModelId(spec.modelId), official);
  if (closest) {
    return {
      definition: { ...definitionFor(spec, closest), name: spec.modelId },
      source: `inferred:${closest.id}`,
      windowSource: 'estimated',
    };
  }
  return {
    definition: fallbackDefinition(spec),
    source: 'fallback',
    windowSource: 'estimated',
  };
}

/** 同名比较用的 id：小写，去掉 `vendor/` 前缀（openai/gpt-6-sol → gpt-6-sol） */
function bareModelId(id: string): string {
  return id.slice(id.lastIndexOf('/') + 1).toLowerCase();
}

/**
 * 目录里与 modelId 同名的模型（不区分大小写、忽略 vendor/ 前缀），跨协议、跨 provider：
 * 官方 provider 优先（本协议的官方在前），其次非官方里同协议的，再取目录顺序第一个。
 * 不带前缀的名字多是官方模型经中转转发，官方规格才是真实规格；窗口估大会直接超限报错，官方值更稳妥。
 */
export function findSameNamedModel<T extends { id: string; provider: string; api: string }>(
  candidates: readonly T[],
  modelId: string,
  api: string
): T | undefined {
  const wanted = bareModelId(modelId);
  const officials = new Set(Object.values(OFFICIAL_PROVIDERS));
  const rank = (model: T) => {
    if (model.provider === OFFICIAL_PROVIDERS[api]) return model.api === api ? 0 : 1;
    if (officials.has(model.provider)) return 2;
    if (model.api === api) return model.id === modelId ? 3 : 4;
    return 5;
  };
  let best: T | undefined;
  for (const model of candidates) {
    if (bareModelId(model.id) !== wanted) continue;
    if (!best || rank(model) < rank(best)) best = model;
  }
  return best;
}

/**
 * 设置里的窗口 / 最大输出最优先，覆盖目录、推断与兜底；其次是目录同名条目；推断与兜底只是估计值
 * （内部压缩仍按它算，界面标成「窗口未知」）。maxTokens 不超过 contextWindow。
 */
export function withSpecLimits(
  defined: { definition: ModelDefinition; windowSource: WindowSource },
  spec: Pick<ResolvedModelSpec, 'contextWindow' | 'maxOutput'>
): { definition: ModelDefinition; windowSource: WindowSource } {
  const contextWindow = spec.contextWindow ?? defined.definition.contextWindow;
  const maxTokens = Math.min(spec.maxOutput ?? defined.definition.maxTokens, contextWindow);
  const windowSource = spec.contextWindow ? 'settings' : defined.windowSource;
  return { definition: { ...defined.definition, contextWindow, maxTokens }, windowSource };
}

/** 推断用的 id 规整：小写，去掉 […]（如 Claude Code 的 [1m]），反复去掉日期 / -latest / -preview 后缀 */
export function normalizeModelId(id: string): string {
  let normalized = id
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, '')
    .trim();
  let previous: string;
  do {
    previous = normalized;
    normalized = normalized.replace(VERSION_TAG_SUFFIX, '');
  } while (normalized !== previous);
  return normalized;
}

interface CatalogEntry<T> {
  model: T;
  normalized: string;
  segments: string[];
}

/**
 * 目录里与 modelId 最接近的模型：两边的 id 都先规整（{@link normalizeModelId}），再按段比较。
 * 规整后相同的最近；否则从完整 id 起逐段退让（gpt-6.2-sol → gpt-6.2 → gpt-6），取第一个有模型以它开头的前缀，
 * 至少要共享两段（只共享 gpt / claude 这样的家族名不算接近）。同一前缀下的挑法见 {@link closestOf}。
 */
export function findClosestModel<T extends { id: string; provider: string }>(
  candidates: readonly T[],
  modelId: string,
  officialProvider?: string
): T | undefined {
  const normalizedQuery = normalizeModelId(modelId);
  const query = normalizedQuery.split(SEGMENT_SEPARATOR);
  const entries = candidates.map((model): CatalogEntry<T> => {
    const normalized = normalizeModelId(model.id);
    return { model, normalized, segments: normalized.split(SEGMENT_SEPARATOR) };
  });
  const same = entries.filter((entry) => entry.normalized === normalizedQuery);
  if (same.length > 0) return closestOf(same, query, query.length, officialProvider);
  for (let shared = query.length; shared >= MIN_SHARED_SEGMENTS; shared--) {
    const prefix = query.slice(0, shared);
    const found = entries.filter((entry) =>
      prefix.every((segment, index) => entry.segments[index] === segment)
    );
    if (found.length > 0) return closestOf(found, query, shared, officialProvider);
  }
  return undefined;
}

/**
 * 共享了前 shared 段的候选里挑一个：官方 provider 的优先；再看下一段的版本号谁离得近（claude-opus-4-0 取 4-5
 * 而不是 4-8），多出来的段谁最少，谁的版本最新（自然序最大）；最后取 id 较短的（别名先于带日期的版本）。
 */
function closestOf<T extends { id: string; provider: string }>(
  found: readonly CatalogEntry<T>[],
  query: readonly string[],
  shared: number,
  officialProvider: string | undefined
): T | undefined {
  const official = found.filter((entry) => entry.model.provider === officialProvider);
  const pool = official.length > 0 ? official : found;
  const wanted = versionOf(query[shared]);
  const distance = (entry: CatalogEntry<T>) =>
    wanted === undefined ? 0 : Math.abs(wanted - (versionOf(entry.segments[shared]) ?? 0));
  return [...pool].sort(
    (a, b) =>
      distance(a) - distance(b) ||
      a.segments.length - b.segments.length ||
      NATURAL_ORDER.compare(b.normalized, a.normalized) ||
      a.model.id.length - b.model.id.length
  )[0]?.model;
}

function versionOf(segment: string | undefined): number | undefined {
  return segment !== undefined && /^\d+$/.test(segment) ? Number(segment) : undefined;
}

/**
 * 模型可选的档位：pi 的 getSupportedThinkingLevels（reasoning 与 thinkingLevelMap：映射为 null 的不可选，
 * xhigh / max 要显式映射），只含标准档位；默认档位是 pi 的默认 medium 按模型能力 clamp。
 */
function capabilityOf(definition: ModelDefinition): ModelThinkingCapability {
  if (!definition.reasoning) return { thinkingLevels: [] };
  const model: Model<Api> = {
    ...definition,
    api: definition.api ?? ('' as Api),
    provider: 'fynvra-capability',
    baseUrl: '',
  };
  const thinkingLevels: ThinkingLevel[] = getSupportedThinkingLevels(model);
  if (thinkingLevels.length === 0) return { thinkingLevels };
  return { thinkingLevels, defaultThinking: clampThinkingLevel(model, PI_DEFAULT_THINKING) };
}

/** 照搬目录模型的能力；id 用 spec 的（请求里发的是设置里的 id） */
function definitionFor(spec: ModelQuery, template: Model<Api>): ModelDefinition {
  return {
    id: spec.modelId,
    name: template.name,
    api: spec.api as Api,
    reasoning: template.reasoning,
    input: [...template.input],
    cost: { ...template.cost },
    contextWindow: template.contextWindow,
    maxTokens: template.maxTokens,
    ...(template.thinkingLevelMap ? { thinkingLevelMap: template.thinkingLevelMap } : {}),
    ...(template.promptCache ? { promptCache: template.promptCache } : {}),
    ...(template.inputLimits ? { inputLimits: template.inputLimits } : {}),
    ...(template.compat ? { compat: template.compat } : {}),
  };
}

const OFFICIAL_URL: Partial<Record<Api, RegExp>> = {
  'anthropic-messages': /^https:\/\/api\.anthropic\.com(?:\/v1)?\/*$/i,
  'openai-responses': /^https:\/\/api\.openai\.com\/v1\/*$/i,
};

/**
 * 中转（非官方端点）关掉对话中途的原生改动，官方端点保持原样以保住 prompt cache：
 * - Anthropic 工具增减（tool_addition / tool_removal）：推断中转会改写请求级 tools 却不改这些引用块，
 *   移除工具时报 400 tool_reference_unresolved；关掉后 pi 每次请求发当前工具列表。
 * - 思考档位（Anthropic 内联 output_config 消息 / OpenAI configuration_update）：中转读取并转发的是请求级字段，
 *   所选档位必须放在请求级，否则请求级被固定成 high / medium。
 */
export function forEndpoint(definition: ModelDefinition, baseUrl: string): ModelDefinition {
  const official = definition.api && OFFICIAL_URL[definition.api];
  const compat = definition.compat as
    | { supportsMidConvoToolChanges?: boolean; supportsMidConvoEffort?: boolean }
    | undefined;
  if (!official || !compat || official.test(baseUrl.trim())) return definition;
  const off = {
    ...(compat.supportsMidConvoEffort ? { supportsMidConvoEffort: false } : {}),
    ...(definition.api === 'anthropic-messages' && compat.supportsMidConvoToolChanges
      ? { supportsMidConvoToolChanges: false }
      : {}),
  };
  if (Object.keys(off).length === 0) return definition;
  return { ...definition, compat: { ...definition.compat, ...off } } as ModelDefinition;
}

/** 未知模型没有档位映射，不能借用其它模型的扩展档。 */
function fallbackDefinition(spec: ModelQuery): ModelDefinition {
  return {
    id: spec.modelId,
    name: spec.modelId,
    api: spec.api as Api,
    reasoning: spec.reasoning === true,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...FALLBACK_LIMITS,
  };
}
