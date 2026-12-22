import type { Role, ThinkingLevel } from '@fynvra/core';
import { AGY_API_ID, AGY_PROVIDER_ID, AGY_PROVIDER_NAME } from '@shared/agy/constants';
import type { AgyModelEntry, AgyStatusView } from '@shared/agy/types';
import {
  PI_ULTRA_API_ID,
  PI_ULTRA_PROVIDER_ID,
  PI_ULTRA_PROVIDER_NAME,
} from '@shared/piUltra/constants';
import type { PiUltraModelEntry, PiUltraStatusView } from '@shared/piUltra/types';
import {
  type ModelProviderOption,
  pickThinkingLevel,
  type ThinkingSource,
} from '@shared/types/chat';
import type { ModelProviderView } from '@shared/types/llm';
import type { T } from '../../i18n';
import { findModel, type ThinkingChoice, thinkingChoices } from '../../stores/sessions/modelChoice';

// 角色编辑器里模型与思考档位的规则（纯函数，在 node 下测试）。档位来自 sessions:model-options：
// worker 按 pi 内置目录算出每个模型可选的档位，与新建会话、模型选择器用的是同一份。

type ModelRef = Pick<NonNullable<Role['model']>, 'providerId' | 'modelId'>;

export interface RoleModelProviderGroup {
  id: string;
  name: string;
  enabled: boolean;
  models: { id: string; name: string }[];
}

function agyModelsOf(agy: AgyStatusView | null | undefined): readonly AgyModelEntry[] {
  if (!agy) return [];
  return agy.auth.status === 'signed-in' ? agy.auth.models : agy.cachedModels;
}

function appendBuiltInOption(
  options: readonly ModelProviderOption[] | null,
  option: ModelProviderOption
): readonly ModelProviderOption[] {
  return options ? [...options, option] : [option];
}

/**
 * 若本机 agy 已启用且有已检测/缓存的模型，而在 sessions:model-options 返回前或尚未包含 agy-cli 时，
 * 先用 agy 模型自带的 thinkingLevels 补齐选项，使切换角色模型时能立即落定思考档位。
 */
export function withAgyModelOptions(
  options: readonly ModelProviderOption[] | null,
  agy: AgyStatusView | null | undefined
): readonly ModelProviderOption[] | null {
  if (options?.some((provider) => provider.providerId === AGY_PROVIDER_ID)) return options;
  if (!agy?.enabled) return options;
  const models = agyModelsOf(agy);
  if (models.length === 0) return options;
  return appendBuiltInOption(options, {
    providerId: AGY_PROVIDER_ID,
    name: AGY_PROVIDER_NAME,
    api: AGY_API_ID,
    models: models.map((entry) => ({
      id: entry.id,
      name: entry.name,
      thinkingLevels: [...entry.thinkingLevels],
      ...(entry.defaultThinking ? { defaultThinking: entry.defaultThinking } : {}),
      source: 'catalog',
    })),
  });
}

function piUltraModelsOf(
  piUltra: PiUltraStatusView | null | undefined
): readonly PiUltraModelEntry[] {
  if (piUltra?.status !== 'signed-in') return [];
  return piUltra.models;
}

/**
 * 若本机 Google AI Ultra (Pi CLI) 已启用且处于登录态，而在 sessions:model-options 尚未包含它时，
 * 立即补齐 4 款官方试点模型与各自思考档位。
 */
export function withPiUltraModelOptions(
  options: readonly ModelProviderOption[] | null,
  piUltra: PiUltraStatusView | null | undefined
): readonly ModelProviderOption[] | null {
  if (options?.some((provider) => provider.providerId === PI_ULTRA_PROVIDER_ID)) return options;
  if (!piUltra?.enabled) return options;
  const models = piUltraModelsOf(piUltra);
  if (models.length === 0) return options;
  return appendBuiltInOption(options, {
    providerId: PI_ULTRA_PROVIDER_ID,
    name: PI_ULTRA_PROVIDER_NAME,
    api: PI_ULTRA_API_ID,
    models: models.map((entry) => ({
      id: entry.id,
      name: entry.name,
      thinkingLevels: [...entry.thinkingLevels],
      defaultThinking: entry.defaultThinking,
      source: 'catalog',
    })),
  });
}

/**
 * 角色编辑器的模型下拉分组：将本机已检测/缓存模型的内置 CLI 服务（Antigravity 与 Google AI Ultra (Pi CLI)）
 * 置于顶部（停用时若已有可用模型也同样列出并标记已停用），随后列出 providers.json 中的自定义服务。
 */
export function roleModelProviders(
  providers: readonly Pick<ModelProviderView, 'id' | 'name' | 'enabled' | 'models'>[],
  agy: AgyStatusView | null | undefined,
  options: readonly ModelProviderOption[] | null,
  piUltra?: PiUltraStatusView | null
): RoleModelProviderGroup[] {
  const groups: RoleModelProviderGroup[] = [];
  const agyModels = agyModelsOf(agy);
  const fallbackAgyModels =
    agyModels.length > 0
      ? agyModels
      : (options?.find((provider) => provider.providerId === AGY_PROVIDER_ID)?.models ?? []);
  if (fallbackAgyModels.length > 0) {
    groups.push({
      id: AGY_PROVIDER_ID,
      name: AGY_PROVIDER_NAME,
      enabled: agy ? agy.enabled : true,
      models: fallbackAgyModels.map((model) => ({ id: model.id, name: model.name })),
    });
  }

  const piUltraModels = piUltraModelsOf(piUltra);
  const fallbackPiUltraModels =
    piUltraModels.length > 0
      ? piUltraModels
      : (options?.find((provider) => provider.providerId === PI_ULTRA_PROVIDER_ID)?.models ?? []);
  if (fallbackPiUltraModels.length > 0) {
    groups.push({
      id: PI_ULTRA_PROVIDER_ID,
      name: PI_ULTRA_PROVIDER_NAME,
      enabled: piUltra ? piUltra.enabled : true,
      models: fallbackPiUltraModels.map((model) => ({ id: model.id, name: model.name })),
    });
  }

  for (const provider of providers) {
    if (provider.id === AGY_PROVIDER_ID || provider.id === PI_ULTRA_PROVIDER_ID) continue;
    groups.push({
      id: provider.id,
      name: provider.name,
      enabled: provider.enabled,
      models: provider.models.map((model) => ({ id: model.id, name: model.name })),
    });
  }
  return groups;
}

/** 思考档位控件的样子 */
export type RoleThinking =
  /** 角色没选模型：显示「跟随会话模型」，不能选 */
  | { kind: 'follow-session' }
  /** 模型不支持推理：不显示档位控件，保存时去掉角色里的 thinking */
  | { kind: 'unsupported' }
  /** 只列这个模型的档位；value 是生效的档位（角色的不在集合里就是模型的默认档位）；source 是档位的来源 */
  | {
      kind: 'levels';
      levels: ThinkingLevel[];
      value: ThinkingLevel;
      defaultThinking?: ThinkingLevel;
      source?: ThinkingSource;
    }
  /** 读不到这个模型的档位：还在读、读失败，或服务停用 / 没填 key / 模型已删（不在 model-options 里） */
  | { kind: 'unknown'; reason: 'loading' | 'failed' | 'unavailable' };

/** `failed`：最近一次读 model-options 失败；之前读到过的照旧用 */
export function roleThinking(
  model: Role['model'],
  options: readonly ModelProviderOption[] | null,
  failed: boolean
): RoleThinking {
  if (!model) return { kind: 'follow-session' };
  const found = options ? findModel(options, model)?.model : undefined;
  if (!found) {
    return { kind: 'unknown', reason: failed ? 'failed' : options ? 'unavailable' : 'loading' };
  }
  const value = pickThinkingLevel(found, model.thinking);
  if (!value) return { kind: 'unsupported' };
  return {
    kind: 'levels',
    levels: found.thinkingLevels,
    value,
    ...(found.defaultThinking ? { defaultThinking: found.defaultThinking } : {}),
    ...(found.source ? { source: found.source } : {}),
  };
}

/**
 * 换模型（`ref` 缺省为跟随会话模型）：角色的档位在新模型的集合里就沿用，不在就取它的默认档位，
 * 不支持推理就去掉（与新建会话、worker 落定档位同一条规则）；读不到新模型的档位时原样保留。
 */
export function withRoleModel<T extends { model?: Role['model'] }>(
  role: T,
  ref: ModelRef | undefined,
  options: readonly ModelProviderOption[] | null
): T {
  if (!ref) {
    const { model: _omit, ...rest } = role;
    return rest as T;
  }
  const thinking = role.model?.thinking;
  const found = options ? findModel(options, ref)?.model : undefined;
  const level = found ? pickThinkingLevel(found, thinking) : thinking;
  return {
    ...role,
    model: {
      providerId: ref.providerId,
      modelId: ref.modelId,
      ...(level ? { thinking: level } : {}),
    },
  };
}

/** 保存前：读得到模型的档位时去掉它不支持的 thinking（不支持推理的模型不留档位）；读不到就原样保存 */
export function normalizeRoleThinking<T extends { model?: Role['model'] }>(
  role: T,
  options: readonly ModelProviderOption[] | null
): T {
  const thinking = role.model?.thinking;
  if (!role.model || !thinking || !options) return role;
  const found = findModel(options, role.model)?.model;
  if (!found || found.thinkingLevels.includes(thinking)) return role;
  const { thinking: _omit, ...model } = role.model;
  return { ...role, model };
}

/** 档位下拉的选项：官方等级名与会话里一致，模型的默认档位标「默认」，悬停显示几个字的说明 */
export function thinkingOptions(
  levels: readonly ThinkingLevel[],
  defaultThinking: ThinkingLevel | undefined,
  t: T
): ThinkingChoice[] {
  return thinkingChoices(levels, t).map((choice) =>
    choice.value === defaultThinking
      ? { ...choice, label: t('thinking.withDefault', { level: choice.label }) }
      : choice
  );
}
