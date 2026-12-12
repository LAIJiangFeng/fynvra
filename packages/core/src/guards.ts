import type {
  ApprovalMode,
  Dispatch,
  MessageType,
  StandardThinkingLevel,
  TaskStatus,
  ThinkingLevel,
  ToolPolicy,
} from './types';

/** 结算结果：{@link Dispatch.outcome} 的取值。 */
export type DispatchOutcome = NonNullable<Dispatch['outcome']>;

// Record 键强制穷举联合类型：§4 加了成员而这里没加会编译失败。
const APPROVAL_MODE_SET: Record<ApprovalMode, true> = {
  supervised: true,
  'auto-edits': true,
  full: true,
};
const TOOL_POLICY_SET: Record<ToolPolicy, true> = { all: true, readonly: true, orchestrator: true };
const THINKING_LEVEL_SET: Record<StandardThinkingLevel, true> = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
};
/** 档位的别名 → 档位：OpenAI 的 reasoning effort 把「关闭」叫 none */
const THINKING_LEVEL_ALIASES: Readonly<Record<string, ThinkingLevel>> = { none: 'off' };
const TASK_STATUS_SET: Record<TaskStatus, true> = {
  todo: true,
  'in-progress': true,
  'in-review': true,
  completed: true,
  failed: true,
  abandoned: true,
};
const MESSAGE_TYPE_SET: Record<MessageType, true> = {
  worker_done: true,
  question: true,
  reply: true,
  escalation: true,
  heartbeat: true,
  instruction: true,
};
const DISPATCH_OUTCOME_SET: Record<DispatchOutcome, true> = { succeeded: true, failed: true };

function membersOf<T extends string>(set: Record<T, true>): readonly T[] {
  return Object.freeze(Object.keys(set) as T[]);
}

function memberGuard<T extends string>(set: Record<T, true>): (value: unknown) => value is T {
  return (value: unknown): value is T => typeof value === 'string' && Object.hasOwn(set, value);
}

/** 全部 {@link ApprovalMode}，按 §4 声明顺序。 */
export const APPROVAL_MODES = membersOf(APPROVAL_MODE_SET);
/** 全部 {@link ToolPolicy}，按 §4 声明顺序。 */
export const TOOL_POLICIES = membersOf(TOOL_POLICY_SET);
/** 全部 {@link StandardThinkingLevel}，按 §4 声明顺序。 */
export const THINKING_LEVELS = membersOf(THINKING_LEVEL_SET);
/** 全部 {@link TaskStatus}，按 §4 声明顺序。 */
export const TASK_STATUSES = membersOf(TASK_STATUS_SET);
/** 全部 {@link MessageType}，按 §4 声明顺序。 */
export const MESSAGE_TYPES = membersOf(MESSAGE_TYPE_SET);
/** 全部 {@link DispatchOutcome}。 */
export const DISPATCH_OUTCOMES = membersOf(DISPATCH_OUTCOME_SET);

/** `value` 是否为合法 {@link ApprovalMode}。 */
export const isApprovalMode = memberGuard(APPROVAL_MODE_SET);
/** `value` 是否为合法 {@link ToolPolicy}。 */
export const isToolPolicy = memberGuard(TOOL_POLICY_SET);
export const isStandardThinkingLevel = memberGuard(THINKING_LEVEL_SET);

/** 服务声明的是原始值；额外档位只有经模型能力校验后才能发给该服务。 */
export function isReasoningEffort(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-z][a-z0-9+._-]{0,31}$/.test(value) &&
    value !== 'prototype' &&
    !Object.hasOwn(Object.prototype, value) &&
    !/^(?:sk[-_]|gsk_|gh[pousr]_|github_pat_|glpat-)/.test(value)
  );
}

const EFFORT_PREFIX = 'effort:';
export function thinkingLevelName(level: ThinkingLevel): string {
  return level.startsWith(EFFORT_PREFIX) ? level.slice(EFFORT_PREFIX.length) : level;
}

/** 标准档位及别名不能再套一层前缀，避免同一档位出现多种存储形式。 */
export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  if (isStandardThinkingLevel(value)) return true;
  if (typeof value !== 'string' || !value.startsWith(EFFORT_PREFIX)) return false;
  const effort = value.slice(EFFORT_PREFIX.length);
  return (
    isReasoningEffort(effort) &&
    !isStandardThinkingLevel(effort) &&
    !Object.hasOwn(THINKING_LEVEL_ALIASES, effort)
  );
}
/** 外部输入的档位 → {@link ThinkingLevel}：合法档位原样返回，别名 `none` 归一为 `off`，其他（含大小写不同）为 undefined。 */
export function normalizeThinkingLevel(value: unknown): ThinkingLevel | undefined {
  if (isThinkingLevel(value)) return value;
  return typeof value === 'string' && Object.hasOwn(THINKING_LEVEL_ALIASES, value)
    ? THINKING_LEVEL_ALIASES[value]
    : undefined;
}
/** `value` 是否为合法 {@link TaskStatus}。 */
export const isTaskStatus = memberGuard(TASK_STATUS_SET);
/** `value` 是否为合法 {@link MessageType}。 */
export const isMessageType = memberGuard(MESSAGE_TYPE_SET);
/** `value` 是否为合法 {@link DispatchOutcome}。 */
export const isDispatchOutcome = memberGuard(DISPATCH_OUTCOME_SET);
