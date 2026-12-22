import { createHash } from 'node:crypto';
import { isStandardThinkingLevel, isThinkingLevel, type ThinkingLevel } from '@fynvra/core';
import {
  AGY_API_ID,
  AGY_CONTEXT_WINDOW,
  AGY_MAX_OUTPUT,
  AGY_PROVIDER_ID,
  AGY_PROVIDER_NAME,
  AGY_RUNTIME_PROVIDER_ID,
} from '@shared/agy/constants';
import type { AgyModelEntry } from '@shared/agy/types';
import { errorMessage } from '@shared/guards';
import { resolveBaseUrl } from '@shared/modelCatalog';
import { supportsFastMode } from '@shared/modelFast';
import {
  PI_ULTRA_API_ID,
  PI_ULTRA_CONTEXT_WINDOW,
  PI_ULTRA_MAX_OUTPUT,
  PI_ULTRA_PROVIDER_ID,
  PI_ULTRA_PROVIDER_NAME,
  PI_ULTRA_RUNTIME_PROVIDER_ID,
} from '@shared/piUltra/constants';
import type { PiUltraModelEntry } from '@shared/piUltra/types';
import { modelReasoning } from '@shared/reasoningEfforts';
import type { ModelEntry } from '@shared/types/llm';
import { translate } from '../../i18n';
import { getProviderStore } from '../../ipc/providers';
import type { ModelRef, ModelResolver } from '../agentHost/types';
import type { ProviderStore, StoredProvider } from './providerStore';

/** Role.model 也可以直接当引用传入：带着的 thinking / fastMode 写进 spec。 */
type RoleModelRef = ModelRef & { thinking?: ThinkingLevel };

type ResolveResult = Awaited<ReturnType<ModelResolver['resolve']>>;

export interface AgyModelSource {
  enabled(): boolean;
  offeredModels(): readonly AgyModelEntry[];
}

export interface PiUltraModelSource {
  enabled(): boolean;
  offeredModels(): readonly PiUltraModelEntry[];
}

export interface ModelResolverOptions {
  providers?: Pick<ProviderStore, 'list'>;
  agy?: AgyModelSource;
  piUltra?: PiUltraModelSource;
}

/**
 * 运行时 provider 键：同一 baseUrl + apiKey 的多个服务对应同一个 pi provider，worker 只需注册一次；
 * 换了 key 键也随之改变，长驻的 worker 不会继续用旧凭证。协议在模型上（pi 的 ProviderModelConfig.api），
 * 所以同一端点下混用协议也没有问题。取哈希，key 明文不会出现在 provider 名、日志或 usage 事件里。
 */
export function runtimeProviderId(baseUrl: string, apiKey: string): string {
  const digest = createHash('sha256').update(`${baseUrl}\n${apiKey}`).digest('hex');
  return `fynvra-${digest.slice(0, 16)}`;
}

/**
 * §9.5 ModelResolver：从 providers.json 解析模型引用。每次 resolve 都重新读注册表（内存缓存），
 * 设置页的修改对之后新建的会话立即生效。不指定模型时取第一个启用、有 key、有模型的服务的第一个模型。
 * 结果里的 `ref` 是解析到的服务 id 与模型 id，`model.providerId` 是运行时 provider 键。
 */
function isProviderSource(
  value: Pick<ProviderStore, 'list'> | ModelResolverOptions | undefined
): value is Pick<ProviderStore, 'list'> {
  return value !== undefined && 'list' in value && typeof value.list === 'function';
}

export function createModelResolver(
  sourceOrOptions?: Pick<ProviderStore, 'list'> | ModelResolverOptions
): ModelResolver {
  const isStore = isProviderSource(sourceOrOptions);
  const source = isStore ? sourceOrOptions : sourceOrOptions?.providers;
  const agy = isStore ? undefined : sourceOrOptions?.agy;
  const piUltra = isStore ? undefined : sourceOrOptions?.piUltra;

  return {
    async resolve(ref: RoleModelRef | undefined, options?: { apiOnly?: boolean }) {
      if (ref?.thinking !== undefined && !isThinkingLevel(ref.thinking)) {
        return { ok: false, error: 'invalid thinking level' };
      }
      const apiOnly = options?.apiOnly === true;
      if (ref?.providerId === AGY_PROVIDER_ID) {
        return apiOnly
          ? { ok: false, error: translate('agy.profileForbidden') }
          : resolveAgyRef(agy, ref);
      }
      if (ref?.providerId === PI_ULTRA_PROVIDER_ID) {
        return apiOnly
          ? { ok: false, error: translate('piUltra.profileForbidden') }
          : resolvePiUltraRef(piUltra, ref);
      }
      let providers: StoredProvider[];
      try {
        providers = await (source ?? getProviderStore()).list();
      } catch (error) {
        return {
          ok: false,
          error: translate('providers.readFailed', { error: errorMessage(error) }),
        };
      }
      return ref
        ? resolveRef(providers, ref)
        : resolveDefault(providers, apiOnly ? undefined : agy, apiOnly ? undefined : piUltra);
    },
  };
}

function resolveAgyRef(agy: AgyModelSource | undefined, ref: RoleModelRef): ResolveResult {
  if (!agy?.enabled()) {
    return {
      ok: false,
      error: translate('providers.providerDisabled', { name: AGY_PROVIDER_NAME }),
    };
  }
  const offered = agy.offeredModels();
  if (offered.length === 0) {
    return { ok: false, error: translate('agy.modelsEmpty') };
  }
  const entry = offered.find((item) => item.id === ref.modelId);
  if (!entry) {
    return {
      ok: false,
      error: translate('providers.modelMissing', { name: AGY_PROVIDER_NAME, model: ref.modelId }),
    };
  }
  if (!supportsCliThinking(entry, ref.thinking)) {
    return { ok: false, error: `model ${entry.id} does not support this thinking level` };
  }
  return toAgySpec(entry.id, ref.thinking);
}

function supportsCliThinking(
  entry: AgyModelEntry | PiUltraModelEntry,
  thinking?: ThinkingLevel
): boolean {
  const levels: readonly string[] = entry.thinkingLevels;
  return (
    thinking === undefined ||
    (isStandardThinkingLevel(thinking) &&
      (levels.includes(thinking) || (!levels.length && thinking === 'off')))
  );
}

function toAgySpec(modelId: string, thinking?: ThinkingLevel): ResolveResult {
  return {
    ok: true,
    model: {
      providerId: AGY_RUNTIME_PROVIDER_ID,
      api: AGY_API_ID,
      modelId,
      contextWindow: AGY_CONTEXT_WINDOW,
      maxOutput: AGY_MAX_OUTPUT,
      ...(thinking ? { thinking } : {}),
    },
    ref: { providerId: AGY_PROVIDER_ID, modelId },
  };
}

function resolvePiUltraRef(
  piUltra: PiUltraModelSource | undefined,
  ref: RoleModelRef
): ResolveResult {
  if (!piUltra?.enabled()) {
    return {
      ok: false,
      error: translate('providers.providerDisabled', { name: PI_ULTRA_PROVIDER_NAME }),
    };
  }
  const offered = piUltra.offeredModels();
  if (offered.length === 0) {
    return { ok: false, error: translate('piUltra.modelsEmpty') };
  }
  const entry = offered.find((item) => item.id === ref.modelId);
  if (!entry) {
    return {
      ok: false,
      error: translate('providers.modelMissing', {
        name: PI_ULTRA_PROVIDER_NAME,
        model: ref.modelId,
      }),
    };
  }
  if (!supportsCliThinking(entry, ref.thinking)) {
    return { ok: false, error: `model ${entry.id} does not support this thinking level` };
  }
  return toPiUltraSpec(entry.id, ref.thinking);
}

function toPiUltraSpec(modelId: string, thinking?: ThinkingLevel): ResolveResult {
  return {
    ok: true,
    model: {
      providerId: PI_ULTRA_RUNTIME_PROVIDER_ID,
      api: PI_ULTRA_API_ID,
      modelId,
      contextWindow: PI_ULTRA_CONTEXT_WINDOW,
      maxOutput: PI_ULTRA_MAX_OUTPUT,
      ...(thinking ? { thinking } : {}),
    },
    ref: { providerId: PI_ULTRA_PROVIDER_ID, modelId },
  };
}

function resolveRef(providers: StoredProvider[], ref: RoleModelRef): ResolveResult {
  const provider = providers.find((candidate) => candidate.id === ref.providerId);
  if (!provider) {
    return { ok: false, error: translate('providers.providerMissing', { id: ref.providerId }) };
  }
  if (!provider.enabled)
    return { ok: false, error: translate('providers.providerDisabled', { name: provider.name }) };
  const entry = provider.models.find((model) => model.id === ref.modelId);
  if (!entry) {
    return {
      ok: false,
      error: translate('providers.modelMissing', { name: provider.name, model: ref.modelId }),
    };
  }
  return toSpec(provider, entry, ref.thinking, ref.fastMode);
}

function resolveDefault(
  providers: StoredProvider[],
  agy?: AgyModelSource,
  piUltra?: PiUltraModelSource
): ResolveResult {
  for (const provider of providers) {
    const [model] = provider.models;
    if (provider.enabled && provider.apiKey && model) return toSpec(provider, model);
  }
  if (agy?.enabled()) {
    const first = agy.offeredModels()[0];
    if (first) return toAgySpec(first.id);
  }
  if (piUltra?.enabled()) {
    const first = piUltra.offeredModels()[0];
    if (first) return toPiUltraSpec(first.id);
  }
  return {
    ok: false,
    error: translate('providers.noProviders'),
  };
}

function toSpec(
  provider: StoredProvider,
  entry: ModelEntry,
  thinking?: ThinkingLevel,
  fastMode?: unknown
): ResolveResult {
  const { apiKey } = provider;
  if (!apiKey)
    return { ok: false, error: translate('providers.noApiKeyFor', { name: provider.name }) };
  const baseUrl = resolveBaseUrl(provider.api, provider.baseUrl);
  const modelId = entry.id;
  return {
    ok: true,
    model: {
      providerId: runtimeProviderId(baseUrl, apiKey),
      api: provider.api,
      baseUrl,
      apiKey,
      modelId,
      ...modelReasoning(entry),
      ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
      ...(entry.maxOutput ? { maxOutput: entry.maxOutput } : {}),
      ...(thinking ? { thinking } : {}),
      // Main 也在这里校验协议：切到不支持 Fast 的服务时清掉，不把旧开关带进请求
      ...(fastMode === true && supportsFastMode(provider.api) ? { fastMode: true } : {}),
    },
    ref: { providerId: provider.id, modelId },
  };
}
