import type { ApprovalMode } from '@fynvra/core';
import { asRecord } from '../tools/args';
import { BROWSER_INSPECT_TOOL_NAME } from '../tools/browserTool';
import { CONFIG_TOOL_NAME, describeConfigAction, isConfigMutation } from '../tools/configTool';
import { extractNormalizedGitArgs, GIT_TOOL_NAME } from '../tools/gitTool';
import { checkGitArgs } from '../tools/readonlyTools';
import { truncateHeadChars } from '../tools/result';

// 与 src/shared/types/chat.ts 的 ApprovalKind / ApprovalDecision 同形（packages 不能 import src）。
/** 审批类别 */
export type ApprovalKind = 'command' | 'file-edit' | 'file-write' | 'mcp' | 'network' | 'plugin';
/** 人的决定：放行一次 / 本会话同类（kind + 工具名）后续自动放行 / 拒绝 */
export type ApprovalDecision = 'allow' | 'allowSession' | 'deny';

/** 审批条展示用 */
export interface ToolCallDescription {
  /** 工具名 */
  title: string;
  /** 命令全文 / 文件路径（每行一个）/ 参数预览 */
  detail: string;
}

/** 参数预览（MCP 等没有约定字段的工具）的长度上限 */
export const APPROVAL_ARGS_PREVIEW_CHARS = 2_000;

/**
 * 会改状态的工具。pi 的 bash / powershell / write / edit、编排的 run_checks（在 worker 的 worktree 里执行命令），
 * apply_patch（pi 1.4 没有，按约定预留），计划模式下写 Markdown 文档的 write_doc，以及访问网络的内置 web_fetch。
 * MCP 工具按 `mcp__<server>__<tool>` 的命名识别；插件工具由审批门按宿主给的名单识别（见 gate 的 pluginTools）。
 */
const TOOL_KINDS = new Map<string, ApprovalKind>([
  ['bash', 'command'],
  ['powershell', 'command'],
  ['run_checks', 'command'],
  ['write', 'file-write'],
  ['edit', 'file-edit'],
  ['apply_patch', 'file-edit'],
  ['write_doc', 'file-write'],
  ['web_fetch', 'network'],
  [BROWSER_INSPECT_TOOL_NAME, 'network'],
]);

const MODE_KINDS: Record<ApprovalMode, readonly ApprovalKind[]> = {
  supervised: ['command', 'file-write', 'file-edit', 'mcp', 'network', 'plugin'],
  'auto-edits': ['command', 'mcp', 'network', 'plugin'],
  full: [],
};

/**
 * 工具的审批类别；只读与协调类工具（read / grep / report_done / dispatch_task …）返回 null，任何档位都不审批。
 * fynvra_config 按 action：list 只读，其余改配置的动作按 command 审批（supervised / auto-edits 要问）；
 * git 工具按归一化参数判定：纯只读查询免审批返回 null，其余归入 command 审批。
 */
export function approvalKindOf(toolName: string, input?: unknown): ApprovalKind | null {
  if (toolName === CONFIG_TOOL_NAME) return isConfigMutation(input) ? 'command' : null;
  if (toolName === GIT_TOOL_NAME) {
    const args = extractNormalizedGitArgs(input);
    return args && args.length > 0 && checkGitArgs(args).ok ? null : 'command';
  }
  return TOOL_KINDS.get(toolName) ?? (toolName.startsWith('mcp__') ? 'mcp' : null);
}

/** 该档位是否要审批这一类工具；不认识的档位按 supervised 处理（fail-closed） */
export function modeRequiresApproval(mode: ApprovalMode, kind: ApprovalKind): boolean {
  return (MODE_KINDS[mode] ?? MODE_KINDS.supervised).includes(kind);
}

/** command 类工具参数里的命令全文 */
export function commandOf(input: unknown, toolName?: string): string | undefined {
  const { command } = asRecord(input);
  if (typeof command === 'string') return command;
  if (toolName !== undefined && toolName !== GIT_TOOL_NAME) return undefined;
  const args = extractNormalizedGitArgs(input);
  return args && args.length > 0 ? `git ${args.join(' ')}` : undefined;
}

export function describeToolCall(
  toolName: string,
  kind: ApprovalKind,
  input: unknown
): ToolCallDescription {
  if (kind === 'network') {
    if (toolName === BROWSER_INSPECT_TOOL_NAME) {
      const targetUrl = urlOf(input);
      const reload = asRecord(input).reload === true;
      const base = targetUrl ?? 'Current workspace browser preview';
      return {
        title: `${toolName} (network access)`,
        detail: reload ? `${base} (reload)` : base,
      };
    }
    // detail 是完整 URL（不截断），供人核对；取不到 URL 时退回参数预览
    return {
      title: `${toolName} (network access)`,
      detail: urlOf(input) ?? argsPreview(input),
    };
  }
  if (toolName === CONFIG_TOOL_NAME) {
    return { title: 'Change Fynvra settings', detail: describeConfigAction(input) };
  }
  const detail =
    kind === 'command'
      ? commandOf(input, toolName)
      : kind === 'mcp' || kind === 'plugin'
        ? undefined
        : fileTargetsOf(toolName, input).join('\n') || undefined;
  return { title: toolName, detail: detail ?? argsPreview(input) };
}

/** network 类工具（web_fetch）参数里的 URL */
export function urlOf(input: unknown): string | undefined {
  const { url } = asRecord(input);
  return typeof url === 'string' && url ? url : undefined;
}

/** 文件工具的写目标：pi 的 write / edit 与 write_doc 用 `path`；apply_patch 从补丁头里取 */
export function fileTargetsOf(toolName: string, input: unknown): string[] {
  const args = asRecord(input);
  if (toolName === 'apply_patch') {
    const patch = [args.input, args.patch].find((value) => typeof value === 'string');
    return typeof patch === 'string' ? patchTargets(patch) : [];
  }
  return typeof args.path === 'string' && args.path ? [args.path] : [];
}

function patchTargets(patch: string): string[] {
  const targets: string[] = [];
  for (const match of patch.matchAll(
    /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm
  )) {
    const target = (match[1] as string).trim();
    if (target && !targets.includes(target)) targets.push(target);
  }
  return targets;
}

function argsPreview(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input) ?? '';
  } catch {
    return '';
  }
  const preview = truncateHeadChars(text, APPROVAL_ARGS_PREVIEW_CHARS - 1);
  return preview.truncated ? `${preview.text}…` : text;
}
