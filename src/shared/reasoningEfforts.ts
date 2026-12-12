import type { ModelEntry } from './types/llm';

export type ReasoningEfforts = Pick<ModelEntry, 'reasoningEfforts' | 'defaultReasoningEffort'>;
export const MAX_REASONING_EFFORTS = 32;

export function isReasoningEffort(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-z][a-z0-9+._-]{0,31}$/.test(value) &&
    value !== 'prototype' &&
    !Object.hasOwn(Object.prototype, value) &&
    !/^(?:sk[-_]|gsk_|gh[pousr]_|github_pat_|glpat-)/.test(value)
  );
}

/** IPC 严格拒绝非法声明；磁盘和远端只保留有效值，不能把全无效的列表解释为显式空列表。 */
export function parseReasoningEfforts(
  {
    reasoningEfforts,
    defaultReasoningEffort,
  }: {
    reasoningEfforts?: unknown;
    defaultReasoningEffort?: unknown;
  },
  { strict, apiKey }: { strict?: boolean; apiKey?: string | null } = {}
): ReasoningEfforts | null {
  if (reasoningEfforts === undefined && defaultReasoningEffort === undefined) return {};
  if (!Array.isArray(reasoningEfforts) || reasoningEfforts.length > MAX_REASONING_EFFORTS) {
    return null;
  }
  const efforts = new Set<string>();
  for (const value of reasoningEfforts) {
    if (isReasoningEffort(value) && !(apiKey && value.includes(apiKey))) efforts.add(value);
    else if (strict) return null;
  }
  if (reasoningEfforts.length && !efforts.size) return null;
  const result: ReasoningEfforts = { reasoningEfforts: [...efforts] };
  if (defaultReasoningEffort !== undefined) {
    if (typeof defaultReasoningEffort === 'string' && efforts.has(defaultReasoningEffort)) {
      result.defaultReasoningEffort = defaultReasoningEffort;
    } else if (strict) return null;
  }
  return result;
}
