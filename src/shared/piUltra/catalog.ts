import { versionAtLeast as agyVersionAtLeast, parseSemver } from '../agy/catalog';
import {
  PI_ULTRA_CLI_PROVIDER_ID,
  PI_ULTRA_MIN_VERSION,
  PI_ULTRA_THINKING_ORDER,
} from './constants';
import type {
  PiAuthCheckPayload,
  PiUltraAuthStatus,
  PiUltraModelEntry,
  PiUltraProbeResult,
  PiUltraSupportedThinkingLevel,
  PiUltraThinkingLevel,
} from './types';

/**
 * 与 `@earendil-works/pi-ai@1.9.0` 的 `google-ai-ultra.json` 严格对齐的 4 款官方试点模型目录。
 */
export const PI_ULTRA_MODELS: readonly PiUltraModelEntry[] = [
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
] as const;

const MODEL_MAP = new Map<string, PiUltraModelEntry>(
  PI_ULTRA_MODELS.map((entry) => [entry.id, entry])
);

const VALID_AUTH_STATUSES: ReadonlySet<string> = new Set([
  'signed-in',
  'signed-out',
  'too-old',
  'not-installed',
  'unknown',
]);

/** 导出 semver 解析与比较函数，复用 agy 目录中的实现避免重复逻辑 */
export { parseSemver };

/**
 * 比较检测到的版本号是否满足最低版本要求（默认 `PI_ULTRA_MIN_VERSION`）。
 */
export function versionAtLeast(version: string, minVersion = PI_ULTRA_MIN_VERSION): boolean {
  return agyVersionAtLeast(version, minVersion);
}

/**
 * 从 `pi --version` 的输出文本中提取 `x.y.z` 形式的版本号（兼容 `v1.9.0` 与 `@pkg 1.9.0`）。
 */
export function extractPiVersion(output: string): string | undefined {
  const match = /(?:^|[^\d.])v?(\d+\.\d+\.\d+)(?=$|[^\d])/i.exec(output);
  if (!match?.[1]) return undefined;
  return parseSemver(match[1]) ? match[1] : undefined;
}

/** 返回克隆后的全部 Pi Ultra 内置模型列表 */
export function listPiUltraModels(): PiUltraModelEntry[] {
  return PI_ULTRA_MODELS.map((entry) => ({
    ...entry,
    thinkingLevels: [...entry.thinkingLevels],
  }));
}

/** 按模型 ID 查找内置 Google AI Ultra 模型定义 */
export function findPiUltraModel(modelId: string): PiUltraModelEntry | undefined {
  return MODEL_MAP.get(modelId);
}

/**
 * 在模型声明的思考档位集合中寻找就近匹配值。
 * 注：Google AI Ultra 4 款模型均包含思考档位（不含 `off`），若传入 `off` 或其他档位会映射到最接近的支持档位。
 */
export function nearestPiUltraThinkingLevel(
  supported: readonly PiUltraSupportedThinkingLevel[],
  requested: PiUltraThinkingLevel,
  fallback: PiUltraSupportedThinkingLevel = 'medium'
): PiUltraSupportedThinkingLevel {
  if (supported.length === 0) return fallback;
  if (supported.includes(requested as PiUltraSupportedThinkingLevel)) {
    return requested as PiUltraSupportedThinkingLevel;
  }

  const targetIdx = PI_ULTRA_THINKING_ORDER.indexOf(requested);
  if (targetIdx === -1) {
    return supported.includes(fallback) ? fallback : supported[0];
  }

  let best = supported.includes(fallback) ? fallback : supported[0];
  let bestDist = Number.POSITIVE_INFINITY;
  for (const level of supported) {
    const idx = PI_ULTRA_THINKING_ORDER.indexOf(level);
    const dist = Math.abs(idx - targetIdx);
    // 同距离优先取较低/更保守的一档（顺序表已按从低到高排列）
    if (dist < bestDist) {
      bestDist = dist;
      best = level;
    }
  }
  return best;
}

/**
 * 为指定 Google AI Ultra 模型挑选最终生效的思考档位。
 */
export function resolvePiUltraThinkingLevel(
  model: PiUltraModelEntry,
  requested?: PiUltraThinkingLevel
): PiUltraSupportedThinkingLevel {
  if (!requested) return model.defaultThinking;
  return nearestPiUltraThinkingLevel(model.thinkingLevels, requested, model.defaultThinking);
}

/**
 * 从 `pi auth check --provider google-ai-ultra --json` 的标准输出中解析 JSON 负载。
 * 会从多行输出末尾逆序寻找包含 `status` 的合法 JSON 对象，容忍前导提示文本。
 */
export function parsePiAuthCheckJson(stdout: string): PiAuthCheckPayload | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{') && line.endsWith('}'));

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed: unknown = JSON.parse(lines[i]);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const record = parsed as Record<string, unknown>;
      const status = record.status;
      if (status !== 'ready' && status !== 'not_ready' && status !== 'invalid') continue;
      const provider = typeof record.provider === 'string' ? record.provider : undefined;
      if (provider && provider !== PI_ULTRA_CLI_PROVIDER_ID) continue;
      const reason =
        typeof record.reason === 'string' && record.reason.trim().length > 0
          ? record.reason.trim()
          : undefined;
      return {
        status,
        ...(provider ? { provider } : {}),
        ...(reason ? { reason } : {}),
      };
    } catch {
      // 忽略无法解析的行，继续向前回溯
    }
  }
  return null;
}

/**
 * 将 `pi auth check --json` 的输出归一为 `PiUltraAuthStatus` 及附带模型列表。
 */
export function classifyPiUltraAuthProbe(
  payload: PiAuthCheckPayload | null,
  version: string | undefined,
  rawError?: string
): Pick<PiUltraProbeResult, 'status' | 'models' | 'reason' | 'error'> {
  if (!payload) {
    return {
      status: 'unknown',
      models: [],
      ...(rawError ? { error: rawError } : {}),
    };
  }
  if (payload.status === 'ready') {
    return {
      status: 'signed-in',
      models: listPiUltraModels(),
    };
  }
  return {
    status: 'signed-out',
    models: [],
    reason: payload.reason ?? (payload.status === 'invalid' ? 'invalid' : 'not_ready'),
    ...(version ? {} : rawError ? { error: rawError } : {}),
  };
}

/** 校验并收窄外部输入的 `PiUltraAuthStatus` 值 */
export function parsePiUltraAuthStatus(value: unknown): PiUltraAuthStatus | null {
  return typeof value === 'string' && VALID_AUTH_STATUSES.has(value)
    ? (value as PiUltraAuthStatus)
    : null;
}

/** 从未知输入收窄并校验 `PiUltraModelEntry[]` */
export function parsePiUltraModelEntries(raw: unknown): PiUltraModelEntry[] {
  if (!Array.isArray(raw)) return [];
  const result: PiUltraModelEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || rec.id.trim().length === 0) continue;
    const known = findPiUltraModel(rec.id.trim());
    if (known) {
      result.push({
        ...known,
        thinkingLevels: [...known.thinkingLevels],
      });
    }
  }
  return result;
}
