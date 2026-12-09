import type { ApprovalMode, ToolPolicy } from '@fynvra/core';
import { asRecord } from '../guards';
import { AGY_MCP_SERVER_NAME } from './constants';
import { isOwnHostMcpCard } from './hostTools';
import type { AgyPermissionOption, AgyPermissionRequest } from './types';

export type AgyPermissionDecision =
  | { kind: 'selected'; optionId: string }
  | { kind: 'ask'; protectedAction?: string };

export type AgyUserPermissionChoice = 'allow' | 'allowSession' | 'deny' | 'cancel';

export type AgyPermissionResponse =
  | { outcome: 'cancelled' }
  | { outcome: 'selected'; optionId: string };

const EDIT_KINDS = new Set(['edit', 'delete', 'move', 'write']);
const EDIT_TOOL_NAMES = new Set(['edit_file', 'write_file', 'delete_file', 'replace_file_content']);
const EXEC_TOOL_NAMES = new Set(['run_command', 'bash', 'command']);
const NATIVE_SUBAGENT_NAMES = new Set([
  'invoke_subagent',
  'start_subagent',
  'manage_subagents',
  'define_subagent',
  'run_workflow',
  'swarm',
]);

const MCP_PREFIX = `mcp_${AGY_MCP_SERVER_NAME}_`;
const MCP_TITLE_RE = new RegExp(`^Run mcp_${AGY_MCP_SERVER_NAME}_(?<tool>[A-Za-z0-9_-]+)\\??$`);
const DOC_EXTENSION_RE = /\.(?:md|markdown)$/i;

function optionByKind(
  options: readonly AgyPermissionOption[],
  kind: string
): AgyPermissionOption | undefined {
  return options.find((option) => option.kind === kind);
}

function selectAllow(
  options: readonly AgyPermissionOption[],
  preferAlways: boolean
): string | undefined {
  const once = optionByKind(options, 'allow_once');
  const always = optionByKind(options, 'allow_always');
  return preferAlways ? (always?.optionId ?? once?.optionId) : (once?.optionId ?? always?.optionId);
}

function selectReject(options: readonly AgyPermissionOption[]): AgyPermissionResponse {
  const reject = optionByKind(options, 'reject_once') ?? optionByKind(options, 'reject_always');
  return reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' };
}

function ownMcpToolName(request: AgyPermissionRequest): string | undefined {
  const { name, title, rawInput } = request.toolCall;
  if (isOwnHostMcpCard(request.toolCall)) {
    const raw = asRecord(rawInput);
    if (typeof raw?.ToolName === 'string') return raw.ToolName;
    if (name?.startsWith(MCP_PREFIX)) return name.slice(MCP_PREFIX.length);
  }
  const match = MCP_TITLE_RE.exec(title?.trim() ?? '');
  return match?.groups?.tool;
}

function targetPathsOf(request: AgyPermissionRequest): string[] {
  const raw = asRecord(request.toolCall.rawInput);
  if (!raw) return [];
  const paths: string[] = [];
  for (const key of ['Path', 'path', 'absolute_path', 'file_path', 'target', 'TargetFile']) {
    if (typeof raw[key] === 'string' && raw[key]) paths.push(raw[key]);
  }
  if (Array.isArray(raw.paths)) {
    for (const item of raw.paths) {
      if (typeof item === 'string' && item) paths.push(item);
    }
  }
  return paths;
}

function commandOf(request: AgyPermissionRequest): string | undefined {
  const raw = asRecord(request.toolCall.rawInput);
  if (!raw) return undefined;
  for (const key of ['CommandLine', 'command', 'cmd']) {
    if (typeof raw[key] === 'string' && raw[key].trim()) return raw[key];
  }
  return undefined;
}

function normalizePosix(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isInsideWorkspace(target: string, root: string): boolean {
  if (!root || !target) return false;
  const normRoot = normalizePosix(root);
  const normTarget = normalizePosix(target);
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

function isFileEditRequest(request: AgyPermissionRequest): boolean {
  const kind = request.toolCall.kind ?? '';
  if (EDIT_KINDS.has(kind)) return true;
  const name = request.toolCall.name ?? '';
  return EDIT_TOOL_NAMES.has(name);
}

function isExecuteRequest(request: AgyPermissionRequest): boolean {
  const kind = request.toolCall.kind ?? '';
  if (kind === 'execute') return true;
  const name = request.toolCall.name ?? '';
  return EXEC_TOOL_NAMES.has(name) || commandOf(request) !== undefined;
}

function isNativeSubagentRequest(request: AgyPermissionRequest): boolean {
  const name = (request.toolCall.name ?? '').toLowerCase();
  if (NATIVE_SUBAGENT_NAMES.has(name)) return true;
  const title = (request.toolCall.title ?? '').toLowerCase();
  return [...NATIVE_SUBAGENT_NAMES].some((tool) => title.includes(tool));
}

/** Match dangerous commands matching Fynvra's protectedAction baseline (`rm -rf`, `git push`, etc.). */
export function matchProtectedAgyCommand(command: string): string | undefined {
  const lower = command.toLowerCase();
  if (/\bgit\b[\s\S]*\bpush\b/.test(lower)) return 'git push';
  if (/\bgit\b[\s\S]*\breset\b[\s\S]*--hard\b/.test(lower)) return 'git reset --hard';
  if (/\brm\b[\s\S]*(?:^|\s)(?:-[a-z]*r[a-z]*|--recursive)\b/.test(lower)) return 'rm -rf';
  if (/\b(?:remove-item|ri)\b[\s\S]*-rec/.test(lower)) return 'Remove-Item -Recurse';
  if (/\b(?:del|erase|rd|rmdir)\b[\s\S]*\/s\b/.test(lower)) return 'del /s';
  if (/\b(?:npm|pnpm|yarn|bun|cargo)\b[\s\S]*\bpublish\b/.test(lower)) return 'package publish';
  return undefined;
}

function rejectAction(options: readonly AgyPermissionOption[]): AgyPermissionDecision {
  const response = selectReject(options);
  return response.outcome === 'selected'
    ? { kind: 'selected', optionId: response.optionId }
    : { kind: 'ask' };
}

/**
 * Decide whether an ACP permission request should auto-allow, auto-reject, or prompt Fynvra's gate.
 */
export function decideAgyPermission(input: {
  request: AgyPermissionRequest;
  roleTools: ToolPolicy;
  isWorker: boolean;
  approvalMode: ApprovalMode;
  planMode: boolean;
  confirmDangerousActions: boolean;
  workspaceRoot: string;
  ownMcpTools?: readonly string[];
}): AgyPermissionDecision {
  const { request } = input;
  const own = ownMcpToolName(request);
  if (own && input.ownMcpTools?.includes(own)) {
    const allow = selectAllow(request.options, false);
    if (allow) return { kind: 'selected', optionId: allow };
  }

  // Block native subagents/swarms when Fynvra orchestration or worker contract governs delegation.
  if ((input.roleTools === 'orchestrator' || input.isWorker) && isNativeSubagentRequest(request)) {
    return rejectAction(request.options);
  }

  const isEdit = isFileEditRequest(request);
  const isExec = isExecuteRequest(request);

  // Enforce orchestrator / readonly role boundaries: no direct built-in file edits or shell execution.
  if (
    (input.roleTools === 'orchestrator' || input.roleTools === 'readonly') &&
    (isEdit || isExec)
  ) {
    return rejectAction(request.options);
  }

  // Plan mode: reject non-Markdown edits; Markdown edits follow approvalMode; commands & external tools always ask.
  if (input.planMode) {
    if (isEdit) {
      const paths = targetPathsOf(request);
      if (paths.length === 0 || !paths.every((target) => DOC_EXTENSION_RE.test(target))) {
        return rejectAction(request.options);
      }
    } else if (isExec || (request.toolCall.kind !== 'read' && request.toolCall.kind !== 'search')) {
      const cmd = isExec ? commandOf(request) : undefined;
      const hit = cmd ? matchProtectedAgyCommand(cmd) : undefined;
      return hit ? { kind: 'ask', protectedAction: hit } : { kind: 'ask' };
    }
  }

  // Protected command baseline always asks in supervised/auto-edits, and in full when confirmDangerousActions is on.
  if (isExec) {
    const cmd = commandOf(request);
    const hit = cmd ? matchProtectedAgyCommand(cmd) : undefined;
    if (hit && (input.approvalMode !== 'full' || input.confirmDangerousActions)) {
      return { kind: 'ask', protectedAction: hit };
    }
  }

  if (input.approvalMode === 'full') {
    const allow = selectAllow(request.options, false);
    return allow ? { kind: 'selected', optionId: allow } : { kind: 'ask' };
  }

  if (input.approvalMode === 'auto-edits' && isEdit) {
    const paths = targetPathsOf(request);
    if (
      paths.length > 0 &&
      paths.every((target) => isInsideWorkspace(target, input.workspaceRoot))
    ) {
      const allow = selectAllow(request.options, false);
      if (allow) return { kind: 'selected', optionId: allow };
    }
  }

  return { kind: 'ask' };
}

export function agyPermissionOutcome(
  choice: AgyUserPermissionChoice,
  options: readonly AgyPermissionOption[]
): AgyPermissionResponse {
  if (choice === 'cancel') return { outcome: 'cancelled' };
  if (choice === 'allow') {
    const optionId = selectAllow(options, false);
    return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
  }
  if (choice === 'allowSession') {
    const optionId = selectAllow(options, true);
    return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
  }
  return selectReject(options);
}

export function agySessionModeFor(planMode: boolean): 'plan' | 'default' {
  return planMode ? 'plan' : 'default';
}
