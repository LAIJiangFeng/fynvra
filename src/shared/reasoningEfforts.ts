import { isReasoningEffort, normalizeThinkingLevel } from '@fynvra/core';
import type { ModelEntry } from './types/llm';

export type ReasoningEfforts = Pick<ModelEntry, 'reasoningEfforts' | 'defaultReasoningEffort'>;
export const MAX_REASONING_EFFORTS = 32;

/** 查询、实际请求与插件只投影同一组能力字段，不能展开整个模型或服务。 */
export function modelReasoning({
  reasoning,
  reasoningEfforts,
  defaultReasoningEffort,
}: ReasoningEfforts & Pick<ModelEntry, 'reasoning'>) {
  return {
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
    ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
  };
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
  const efforts = new Map<string, string>();
  for (const value of reasoningEfforts) {
    if (!isReasoningEffort(value) || (apiKey && value.includes(apiKey))) {
      if (strict) return null;
      continue;
    }
    // none 与 off 在会话里是同一档，远端同时给出时保留默认原值，否则取先出现的。
    const level = normalizeThinkingLevel(value) ?? value;
    const previous = efforts.get(level);
    if (strict && previous && previous !== value) return null;
    if (!previous || value === defaultReasoningEffort) efforts.set(level, value);
  }
  if (reasoningEfforts.length && !efforts.size) return null;
  const values = [...efforts.values()];
  const result: ReasoningEfforts = { reasoningEfforts: values };
  if (defaultReasoningEffort !== undefined) {
    if (typeof defaultReasoningEffort === 'string' && values.includes(defaultReasoningEffort)) {
      result.defaultReasoningEffort = defaultReasoningEffort;
    } else if (strict) return null;
  }
  return result;
}
