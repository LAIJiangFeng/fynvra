import type {
  AgyConfigOption,
  AgyConfigSelectOption,
  AgyContextUsage,
  AgyModeInfo,
  AgyPermissionOption,
  AgyPermissionRequest,
  AgyTurnUsage,
} from '@shared/agy/types';
import { asRecord } from '@shared/guards';

export interface AgyInitializeInfo {
  version: string;
  supportsHttpMcp: boolean;
  supportsSystemAppend: boolean;
}

export interface AgySessionSetup {
  sessionId: string;
  configOptions: AgyConfigOption[];
  availableModes: AgyModeInfo[];
  currentModeId?: string;
}

export function parseInitialize(raw: unknown): AgyInitializeInfo {
  const root = asRecord(raw);
  const agentInfo = asRecord(root?.agentInfo);
  const caps = asRecord(root?.agentCapabilities);
  const mcpCaps = asRecord(caps?.mcpCapabilities);
  const meta = asRecord(root?._meta);
  const antigravity = asRecord(meta?.antigravity);
  const systemPrompt = asRecord(antigravity?.systemPrompt);
  return {
    version: typeof agentInfo?.version === 'string' ? agentInfo.version : '',
    supportsHttpMcp: mcpCaps?.http === true,
    supportsSystemAppend: systemPrompt?.append === true,
  };
}

export function parseConfigOptions(raw: unknown): AgyConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const parsed: AgyConfigOption[] = [];
  for (const item of raw) {
    const row = asRecord(item);
    if (!row || typeof row.id !== 'string' || !row.id || row.type !== 'select') continue;
    const rawOpts = Array.isArray(row.options) ? row.options : [];
    const options: AgyConfigSelectOption[] = [];
    for (const opt of rawOpts) {
      const optRow = asRecord(opt);
      if (!optRow || typeof optRow.value !== 'string' || !optRow.value) continue;
      options.push({
        value: optRow.value,
        name: typeof optRow.name === 'string' && optRow.name ? optRow.name : optRow.value,
      });
    }
    parsed.push({
      id: row.id,
      ...(typeof row.category === 'string' && row.category ? { category: row.category } : {}),
      type: 'select',
      ...(typeof row.currentValue === 'string' ? { currentValue: row.currentValue } : {}),
      options,
    });
  }
  return parsed;
}

export function parseSessionSetup(raw: unknown): AgySessionSetup | null {
  const root = asRecord(raw);
  if (!root || typeof root.sessionId !== 'string' || !root.sessionId) return null;
  const modes = asRecord(root.modes);
  const rawModes = Array.isArray(modes?.availableModes) ? modes.availableModes : [];
  const availableModes: AgyModeInfo[] = [];
  for (const item of rawModes) {
    const row = asRecord(item);
    if (!row || typeof row.id !== 'string' || !row.id) continue;
    availableModes.push({
      id: row.id,
      ...(typeof row.name === 'string' && row.name ? { name: row.name } : {}),
    });
  }
  return {
    sessionId: root.sessionId,
    configOptions: parseConfigOptions(root.configOptions),
    availableModes,
    ...(typeof modes?.currentModeId === 'string' && modes.currentModeId
      ? { currentModeId: modes.currentModeId }
      : {}),
  };
}

export function parsePermissionRequest(raw: unknown): AgyPermissionRequest | null {
  const root = asRecord(raw);
  const call = asRecord(root?.toolCall);
  if (!root || !call || typeof call.toolCallId !== 'string' || !call.toolCallId) return null;
  const rawOptions = Array.isArray(root.options) ? root.options : [];
  const options: AgyPermissionOption[] = [];
  for (const opt of rawOptions) {
    const row = asRecord(opt);
    if (!row || typeof row.optionId !== 'string' || typeof row.kind !== 'string') continue;
    options.push({
      optionId: row.optionId,
      kind: row.kind,
      ...(typeof row.name === 'string' && row.name ? { name: row.name } : {}),
    });
  }
  if (options.length === 0) return null;
  return {
    toolCall: {
      toolCallId: call.toolCallId,
      ...(typeof call.name === 'string' ? { name: call.name } : {}),
      ...(typeof call.title === 'string' ? { title: call.title } : {}),
      ...(typeof call.kind === 'string' ? { kind: call.kind } : {}),
      ...(call.rawInput !== undefined ? { rawInput: call.rawInput } : {}),
    },
    options,
  };
}

export function configValue(
  options: readonly AgyConfigOption[],
  idOrCategory: string
): string | undefined {
  return options.find((opt) => opt.id === idOrCategory || opt.category === idOrCategory)
    ?.currentValue;
}

function numField(record: Record<string, unknown> | null, ...keys: string[]): number {
  if (!record) return 0;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return 0;
}

function optionalNumField(
  record: Record<string, unknown> | null,
  min: number,
  ...keys: string[]
): number | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= min) return value;
  }
  return undefined;
}

export function agyTurnUsage(response: unknown, context?: AgyContextUsage): AgyTurnUsage {
  const root = asRecord(response);
  const usage = asRecord(root?.usage);
  const respCtx = asRecord(root?.context) ?? asRecord(asRecord(root?._meta)?.context);
  const input = numField(usage, 'inputTokens', 'input', 'input_tokens');
  const output = numField(usage, 'outputTokens', 'output', 'output_tokens');
  const cacheRead = numField(
    usage,
    'cacheReadTokens',
    'cacheRead',
    'cachedInputTokens',
    'cache_read_input_tokens'
  );
  const cacheWrite = numField(
    usage,
    'cacheWriteTokens',
    'cacheWrite',
    'cache_creation_input_tokens'
  );
  const rawTotal = numField(usage, 'totalTokens', 'total_tokens');
  const totalTokens = rawTotal > 0 ? rawTotal : input + output + cacheRead + cacheWrite;
  const contextTokens =
    context?.used ??
    optionalNumField(usage, 0, 'contextTokens') ??
    optionalNumField(respCtx, 0, 'used', 'contextTokens');
  const contextWindow =
    context?.size ??
    optionalNumField(usage, 1, 'contextWindow') ??
    optionalNumField(respCtx, 1, 'size', 'contextWindow');
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

/**
 * Resolve single-point context window occupancy for an `agy-acp` turn.
 * `response.usage` aggregates all internal tool-loop LLM requests; prefer ACP
 * `usage_update.used`, and fall back to a single-step estimate when absent.
 */
export function resolveAgyContextTokens(opts: {
  usage: AgyTurnUsage;
  steps: number;
  turnDeltaChars?: number;
}): number {
  const { usage, steps } = opts;
  if (usage.contextTokens !== undefined && (usage.contextTokens > 0 || usage.totalTokens === 0)) {
    return Math.round(usage.contextTokens);
  }
  if (usage.totalTokens <= 0) return 0;
  if (steps <= 1) return Math.round(usage.totalTokens);
  const avgPerStep = usage.totalTokens / steps;
  const rawDeltaTokens = Math.ceil(Math.max(0, opts.turnDeltaChars ?? 0) / 4);
  const uncachedBound = usage.input + usage.cacheWrite + usage.output;
  const cappedDelta = Math.min(
    rawDeltaTokens,
    uncachedBound > 0 ? uncachedBound : avgPerStep,
    avgPerStep
  );
  const estimated = Math.round(avgPerStep + cappedDelta / 2);
  return Math.max(1, Math.min(Math.round(usage.totalTokens), estimated));
}
