import { asRecord } from '../guards';
import {
  AGY_MIN_VERSION,
  CLI_THINKING_LEVELS,
  type CliThinkingLevel,
  SIGNED_OUT_NO_BROWSER,
} from './constants';
import type { AgyAuthStatus, AgyModelEntry } from './types';

/** pi 会默认开放未指定的常规档位，两个 CLI 桥都必须把不支持的档位显式标为 null。 */
export function cliThinkingLevelMap(supported: readonly CliThinkingLevel[]) {
  return Object.fromEntries(
    CLI_THINKING_LEVELS.map((level) => [level, supported.includes(level) ? level : null] as const)
  );
}

export function parseSemver(version: string): [number, number, number] | null {
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function versionAtLeast(actual: string, minimum: string): boolean {
  const a = parseSemver(actual);
  const b = parseSemver(minimum);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

export function isSignedOutRpcError(
  code: number | undefined,
  message: string | undefined
): boolean {
  if (code === -32000) return true;
  if (code === -32603) {
    const text = (message ?? '').toLowerCase();
    return (
      text.includes(SIGNED_OUT_NO_BROWSER.toLowerCase()) ||
      text.includes('not logged in') ||
      text.includes('not signed in') ||
      text.includes('sign in')
    );
  }
  return false;
}

function selectOptionsOf(raw: unknown): { value: string; name: string }[] {
  if (!Array.isArray(raw)) return [];
  const options: { value: string; name: string }[] = [];
  for (const item of raw) {
    const row = asRecord(item);
    if (!row || typeof row.value !== 'string' || !row.value) continue;
    options.push({
      value: row.value,
      name: typeof row.name === 'string' && row.name ? row.name : row.value,
    });
  }
  return options;
}

/**
 * Parse logical models and derive exact per-model `thinkingLevels` from ACP `session/new`.
 *
 * `configOptions[id="model"]` lists logical models (e.g. `gemini-4-neon`, `gemini-pro-orchestrator`),
 * while `models.availableModels` lists concrete level-suffixed variants (e.g. `gemini-4-neon-high`).
 * Matching concrete variants yields exact per-model thinking capabilities without showing invalid
 * thinking selectors on Orchestrator presets.
 */
export function extractModelsFromSessionNew(result: unknown): {
  models: AgyModelEntry[];
  tier?: string;
} {
  const root = asRecord(result);
  const configOptions = Array.isArray(root?.configOptions) ? root.configOptions : [];
  const modelOption = configOptions
    .map(asRecord)
    .find((row) => row?.id === 'model' && row?.type === 'select');
  const thoughtOption = configOptions
    .map(asRecord)
    .find(
      (row) =>
        (row?.id === 'thought_level' || row?.category === 'thought_level') && row?.type === 'select'
    );

  const available = asRecord(root?.models);
  const rawAvailable = Array.isArray(available?.availableModels) ? available.availableModels : [];
  const availableIds: string[] = [];
  const availableEntries: { id: string; name: string }[] = [];
  for (const entry of rawAvailable) {
    const row = asRecord(entry);
    const id = typeof row?.modelId === 'string' ? row.modelId : '';
    if (!id) continue;
    availableIds.push(id);
    availableEntries.push({
      id,
      name: typeof row?.name === 'string' && row.name ? row.name : id,
    });
  }

  const meta = asRecord(asRecord(root?._meta)?.antigravity);
  const tierObj = asRecord(meta?.tier);
  const tier = typeof tierObj?.name === 'string' && tierObj.name ? tierObj.name : undefined;

  const logical = modelOption ? selectOptionsOf(modelOption.options) : [];
  if (logical.length > 0) {
    const models = logical.map((item): AgyModelEntry => {
      const levels = deriveModelThinkingLevels(item.value, availableIds);
      const fallbackDefault = pickDefaultThinking(levels, thoughtOption?.currentValue);
      return {
        id: item.value,
        name: item.name,
        thinkingLevels: levels,
        ...(fallbackDefault ? { defaultThinking: fallbackDefault } : {}),
      };
    });
    return { models, ...(tier ? { tier } : {}) };
  }

  // Fallback if configOptions is absent: return availableModels directly without fabricated levels.
  const models: AgyModelEntry[] = availableEntries.map((item) => ({
    id: item.id,
    name: item.name,
    thinkingLevels: [],
  }));
  return { models, ...(tier ? { tier } : {}) };
}

function deriveModelThinkingLevels(
  logicalId: string,
  availableIds: readonly string[]
): CliThinkingLevel[] {
  return CLI_THINKING_LEVELS.filter((level) => availableIds.includes(`${logicalId}-${level}`));
}

function pickDefaultThinking(
  levels: readonly CliThinkingLevel[],
  preferred?: unknown
): CliThinkingLevel | undefined {
  if (levels.length === 0) return undefined;
  const match = levels.find((level) => level === preferred);
  if (match) return match;
  if (levels.includes('medium')) return 'medium';
  if (levels.includes('high')) return 'high';
  return levels[Math.floor((levels.length - 1) / 2)];
}

export function classifyAuthProbe(input: {
  found: boolean;
  version?: string;
  sessionId?: string;
  result?: unknown;
  errorCode?: number;
  errorMessage?: string;
  timedOut?: boolean;
}): AgyAuthStatus {
  if (!input.found) return { status: 'not-installed' };
  if (input.timedOut) return { status: 'unknown', error: 'timeout' };
  const version = input.version ?? '';
  if (!parseSemver(version) || !versionAtLeast(version, AGY_MIN_VERSION)) {
    return version ? { status: 'too-old', version } : { status: 'unknown' };
  }
  if (input.sessionId) {
    const { models, tier } = extractModelsFromSessionNew(input.result);
    return {
      status: 'signed-in',
      version,
      ...(tier ? { tier } : {}),
      models,
    };
  }
  if (isSignedOutRpcError(input.errorCode, input.errorMessage)) {
    return { status: 'signed-out', version };
  }
  return { status: 'unknown', ...(input.errorMessage ? { error: input.errorMessage } : {}) };
}

/** Strict `unknown` narrowing for persisted cache and Main -> Worker config sync. */
export function parseAgyModelEntries(raw: unknown): AgyModelEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: AgyModelEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const row = asRecord(item);
    const id = typeof row?.id === 'string' ? row.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof row?.name === 'string' && row.name.trim() ? row.name.trim() : id;
    const rawLevels = Array.isArray(row?.thinkingLevels) ? row.thinkingLevels : [];
    const levels = CLI_THINKING_LEVELS.filter((level) => rawLevels.includes(level));
    const defaultThinking = pickDefaultThinking(levels, row?.defaultThinking);
    entries.push({
      id,
      name,
      thinkingLevels: levels,
      ...(defaultThinking ? { defaultThinking } : {}),
    });
  }
  return entries;
}
