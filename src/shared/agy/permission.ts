import type { ApprovalMode, ToolPolicy } from '@fynvra/core';
import { asRecord } from '../guards';
import { AGY_MCP_SERVER_NAME } from './constants';
import { isOwnHostMcpCard } from './hostTools';
import type { AgyPermissionOption, AgyPermissionRequest } from './types';

export type AgyPermissionDecision =
  | { kind: 'selected'; optionId: string }
  | { kind: 'cancelled' }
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

/** 分派者 Git 组合命令允许的前置目录切换辅助命令（不区分大小写） */
const AUXILIARY_DIR_COMMANDS = new Set([
  'cd',
  'set-location',
  'sl',
  'push-location',
  'pop-location',
]);

/** 分派者 Git 命令段允许后接的只读查看管道程序（不区分大小写） */
const ALLOWED_PIPE_VIEWERS = new Set([
  'out-string',
  'select-object',
  'select-string',
  'head',
  'tail',
  'cat',
]);

// biome-ignore lint/suspicious/noControlCharactersInRegex: 拦截非法的 ASCII 控制字符，允许制表符与换行符
const DISALLOWED_COMMAND_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
/** PowerShell 会把弯引号当作字符串边界，引号外出现时一律拒绝 */
const UNICODE_QUOTES = /[\u2018-\u201e]/;
const IF_COND_PREFIX_RE = /^if(?=\s|\()/i;
const IF_WRAPPER_COND_RE = /^(?:\$\?|\$lastexitcode\s+-eq\s+0)$/i;

function skipSingleQuoted(text: string, start: number): number | undefined {
  for (let index = start + 1; index < text.length; index++) {
    if (text[index] === "'") return index + 1;
  }
  return undefined;
}

function skipDoubleQuoted(text: string, start: number): number | undefined {
  for (let index = start + 1; index < text.length; index++) {
    const ch = text[index] ?? '';
    if (ch === '\\') {
      const next = text[index + 1];
      if (next === undefined) return undefined;
      if (next === '"' || next === '\\') {
        index++;
      }
      continue;
    }
    if (ch === '$' && text[index + 1] === '(') return undefined;
    if (ch === '`') return undefined;
    if (ch === '"') return index + 1;
  }
  return undefined;
}

function skipBalancedParens(text: string, openIndex: number): number | undefined {
  let depth = 0;
  let at = openIndex;
  while (at < text.length) {
    const ch = text[at] ?? '';
    if (ch === "'") {
      const end = skipSingleQuoted(text, at);
      if (end === undefined) return undefined;
      at = end;
      continue;
    }
    if (ch === '"') {
      const end = skipDoubleQuoted(text, at);
      if (end === undefined) return undefined;
      at = end;
      continue;
    }
    if (ch === '`' || (ch === '$' && text[at + 1] === '(') || UNICODE_QUOTES.test(ch)) {
      return undefined;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return at;
    }
    at++;
  }
  return undefined;
}

function skipBalancedBraces(text: string, openIndex: number): number | undefined {
  let depth = 0;
  let at = openIndex;
  while (at < text.length) {
    const ch = text[at] ?? '';
    if (ch === "'") {
      const end = skipSingleQuoted(text, at);
      if (end === undefined) return undefined;
      at = end;
      continue;
    }
    if (ch === '"') {
      const end = skipDoubleQuoted(text, at);
      if (end === undefined) return undefined;
      at = end;
      continue;
    }
    if (ch === '`' || (ch === '$' && text[at + 1] === '(') || UNICODE_QUOTES.test(ch)) {
      return undefined;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return at;
    }
    at++;
  }
  return undefined;
}

/** 按引号外与花括号/圆括号外的 `;`、`&&`、`||`、换行切分顶层语句 */
function splitTopLevelStatements(source: string): string[] | undefined {
  const statements: string[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let start = 0;
  let at = 0;
  while (at < source.length) {
    const ch = source[at] ?? '';
    if (ch === "'") {
      const end = skipSingleQuoted(source, at);
      if (end === undefined) return undefined;
      at = end;
      continue;
    }
    if (ch === '"') {
      const end = skipDoubleQuoted(source, at);
      if (end === undefined) return undefined;
      at = end;
      continue;
    }
    if (ch === '`' || (ch === '$' && source[at + 1] === '(') || UNICODE_QUOTES.test(ch)) {
      return undefined;
    }
    if (ch === '(') {
      parenDepth++;
      at++;
      continue;
    }
    if (ch === ')') {
      if (parenDepth === 0) return undefined;
      parenDepth--;
      at++;
      continue;
    }
    if (ch === '{') {
      braceDepth++;
      at++;
      continue;
    }
    if (ch === '}') {
      if (braceDepth === 0) return undefined;
      braceDepth--;
      at++;
      continue;
    }
    if (braceDepth === 0 && parenDepth === 0) {
      if (ch === ';' || ch === '\r' || ch === '\n') {
        statements.push(source.slice(start, at));
        at++;
        start = at;
        continue;
      }
      if ((ch === '&' && source[at + 1] === '&') || (ch === '|' && source[at + 1] === '|')) {
        statements.push(source.slice(start, at));
        at += 2;
        start = at;
        continue;
      }
    }
    at++;
  }
  if (braceDepth !== 0 || parenDepth !== 0) return undefined;
  statements.push(source.slice(start));
  return statements;
}

/** 仅放行 `2>&1`、`1>&2`、`2>$null`、`>/dev/null` 等流重定向；普通文件输出重定向一律拒绝 */
function skipSafeRedirection(command: string, at: number): number | undefined {
  let next = command[at + 1] === '>' ? at + 2 : at + 1;
  if (command[next] === '&') {
    if (next !== at + 1) return undefined;
    const fd = /^\d+/.exec(command.slice(next + 1))?.[0];
    if (!fd) return undefined;
    next += 1 + fd.length;
    const after = command[next];
    return after === undefined || /[\s;|&]/.test(after) ? next : undefined;
  }
  while (command[next] === ' ' || command[next] === '\t') next++;
  const target = /^[^\s;|&]*/.exec(command.slice(next))?.[0] ?? '';
  if (target !== '/dev/null' && target.toLowerCase() !== '$null') return undefined;
  const end = next + target.length;
  const after = command[end];
  return after === undefined || /[\s;|&]/.test(after) ? end : undefined;
}

interface ParsedToken {
  text: string;
  quoted: boolean;
}

/** 解析单条管道语句（可能含 `|`），同时拦截引号外危险语法 */
function tokenizePipeline(statement: string): ParsedToken[][] | undefined {
  const stages: ParsedToken[][] = [];
  let tokens: ParsedToken[] = [];
  let currentText: string | undefined;
  let currentQuoted = false;

  const endToken = () => {
    if (currentText !== undefined) {
      if (!currentQuoted && currentText === '--%') return false;
      tokens.push({ text: currentText, quoted: currentQuoted });
    }
    currentText = undefined;
    currentQuoted = false;
    return true;
  };

  let at = 0;
  while (at < statement.length) {
    const ch = statement[at] ?? '';
    if (ch === ' ' || ch === '\t') {
      if (!endToken()) return undefined;
      at++;
      continue;
    }
    if (ch === '|') {
      if (!endToken() || tokens.length === 0) return undefined;
      stages.push(tokens);
      tokens = [];
      at++;
      continue;
    }
    if (ch === '>') {
      // 紧邻 `>` 的未加引号流编号（如 `2>&1`、`2>$null`、`*>&1`）不作为命令参数
      if (!currentQuoted && currentText !== undefined && /^[1-6*]$/.test(currentText)) {
        currentText = undefined;
        currentQuoted = false;
      }
      if (!endToken()) return undefined;
      const next = skipSafeRedirection(statement, at);
      if (next === undefined) return undefined;
      at = next;
      continue;
    }
    if (ch === '&') {
      // 仅允许语句首部（首个词位置）的 PowerShell `&` 调用运算符
      const atStageStart = stages.length === 0 && tokens.length === 0 && currentText === undefined;
      if (!atStageStart || statement[at + 1] === '&') return undefined;
      tokens.push({ text: '&', quoted: false });
      at++;
      continue;
    }
    if (ch === "'") {
      const end = skipSingleQuoted(statement, at);
      if (end === undefined) return undefined;
      currentText = (currentText ?? '') + statement.slice(at + 1, end - 1);
      currentQuoted = true;
      at = end;
      continue;
    }
    if (ch === '"') {
      const end = skipDoubleQuoted(statement, at);
      if (end === undefined) return undefined;
      currentText = (currentText ?? '') + statement.slice(at + 1, end - 1);
      currentQuoted = true;
      at = end;
      continue;
    }
    if (
      ch === '<' ||
      ch === '(' ||
      ch === ')' ||
      ch === '{' ||
      ch === '}' ||
      ch === '`' ||
      (ch === '$' && statement[at + 1] === '(') ||
      UNICODE_QUOTES.test(ch)
    ) {
      return undefined;
    }
    currentText = (currentText ?? '') + ch;
    at++;
  }
  if (!endToken() || tokens.length === 0) return undefined;
  stages.push(tokens);
  return stages;
}

function isGitCommandWord(word: string): boolean {
  const base = word
    .slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1)
    .toLowerCase();
  return base === 'git' || base === 'git.exe';
}

function classifySimpleStatement(statement: string): 'git' | 'aux' | undefined {
  const stages = tokenizePipeline(statement);
  if (!stages || stages.length === 0) return undefined;
  const firstStage = [...(stages[0] as ParsedToken[])];
  const head = firstStage[0];
  if (!head) return undefined;
  let cmdToken = head;
  if (!head.quoted && head.text === '&') {
    firstStage.shift();
    if (!firstStage[0]) return undefined;
    cmdToken = firstStage[0];
  }

  let kind: 'git' | 'aux' | undefined;
  if (isGitCommandWord(cmdToken.text)) {
    kind = 'git';
  } else if (AUXILIARY_DIR_COMMANDS.has(cmdToken.text.toLowerCase())) {
    kind = 'aux';
  }
  if (!kind) return undefined;

  if (stages.length > 1) {
    // 辅助切目录命令不允许带管道；git 命令仅允许后接只读查看管道
    if (kind !== 'git') return undefined;
    for (const pipeStage of stages.slice(1)) {
      const viewer = pipeStage[0]?.text.toLowerCase().replace(/\.exe$/, '') ?? '';
      if (!ALLOWED_PIPE_VIEWERS.has(viewer)) return undefined;
    }
  }
  return kind;
}

function classifyStatement(statement: string, depth = 0): ('git' | 'aux')[] | undefined {
  if (depth > 8) return undefined;
  const trimmed = statement.trim();
  if (!trimmed) return [];
  if (IF_COND_PREFIX_RE.test(trimmed)) {
    let at = 2;
    while (at < trimmed.length && /\s/.test(trimmed[at] ?? '')) at++;
    if (trimmed[at] !== '(') return undefined;
    const closeParen = skipBalancedParens(trimmed, at);
    if (closeParen === undefined) return undefined;
    const cond = trimmed.slice(at + 1, closeParen).trim();
    if (!IF_WRAPPER_COND_RE.test(cond)) return undefined;
    at = closeParen + 1;
    while (at < trimmed.length && /\s/.test(trimmed[at] ?? '')) at++;
    if (trimmed[at] !== '{') return undefined;
    const closeBrace = skipBalancedBraces(trimmed, at);
    if (closeBrace === undefined) return undefined;
    if (trimmed.slice(closeBrace + 1).trim() !== '') return undefined;
    const inner = trimmed.slice(at + 1, closeBrace);
    const innerStatements = splitTopLevelStatements(inner);
    if (!innerStatements) return undefined;
    const kinds: ('git' | 'aux')[] = [];
    for (const innerStmt of innerStatements) {
      const subKinds = classifyStatement(innerStmt, depth + 1);
      if (!subKinds) return undefined;
      kinds.push(...subKinds);
    }
    return kinds.length > 0 ? kinds : undefined;
  }
  const kind = classifySimpleStatement(trimmed);
  return kind ? [kind] : undefined;
}

/**
 * 判断 `agy` 分派者发起的 shell 命令是否为安全可放行的 Git 版本控制命令：
 * - 正确跳过单引号/双引号内部字符与转义（确保提交信息中的分号等不被误切）；
 * - 拒绝引号外与双引号内的 `$()`、反引号、以及文件输出重定向（放行 `2>&1`、`2>$null`、`1>&2` 等流重定向）；
 * - 支持剥离 `if ($?) { ... }` / `if ($LASTEXITCODE -eq 0) { ... }` 条件包裹；
 * - 至少包含一条 `git` / `git.exe` 命令段（可带前导 `&` 与只读查看管道），其余辅助段仅限切换工作目录命令。
 */
export function isAllowedOrchestratorGitCommand(command: string | undefined): boolean {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (!trimmed || DISALLOWED_COMMAND_CONTROL_CHARS.test(trimmed)) return false;
  const statements = splitTopLevelStatements(trimmed);
  if (!statements) return false;
  const kinds: ('git' | 'aux')[] = [];
  for (const stmt of statements) {
    const stmtKinds = classifyStatement(stmt);
    if (!stmtKinds) return false;
    kinds.push(...stmtKinds);
  }
  return kinds.includes('git');
}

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

const ASK_QUESTION_TITLE_RE = /^(?:(?:running|run)\s+)?ask_question\??$/i;

/** 识别 agy 原生交互工具 `ask_question`（名称或标题匹配均拦截） */
function isAskQuestionRequest(request: AgyPermissionRequest): boolean {
  if (request.toolCall.name?.trim().toLowerCase() === 'ask_question') return true;
  const title = request.toolCall.title?.trim() ?? '';
  return ASK_QUESTION_TITLE_RE.test(title);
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
  isGroup?: boolean;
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
    if (input.isGroup) return { kind: 'cancelled' };
  }

  // 群会话除 Fynvra 自有 Host MCP 工具外，所有原生工具请求一律自动拒绝（无 reject 选项时回 cancelled，绝不弹窗询问）
  if (input.isGroup) {
    const response = selectReject(request.options);
    return response.outcome === 'selected'
      ? { kind: 'selected', optionId: response.optionId }
      : { kind: 'cancelled' };
  }

  // 一律拒绝 agy 原生 ask_question：Fynvra 无原生交互控件，且调用后会话会被锁定并拒收后续图片附件
  if (isAskQuestionRequest(request)) {
    return rejectAction(request.options);
  }

  // Block native subagents/swarms when Fynvra orchestration or worker contract governs delegation.
  if ((input.roleTools === 'orchestrator' || input.isWorker) && isNativeSubagentRequest(request)) {
    return rejectAction(request.options);
  }

  const isEdit = isFileEditRequest(request);
  const isExec = isExecuteRequest(request);

  // 只读角色禁止一切直接文件编辑与命令执行；分派者禁止直接编辑文件，仅放行合法的 Git 命令执行
  if (input.roleTools === 'readonly' && (isEdit || isExec)) {
    return rejectAction(request.options);
  }
  if (input.roleTools === 'orchestrator') {
    if (isEdit) return rejectAction(request.options);
    if (isExec && !isAllowedOrchestratorGitCommand(commandOf(request))) {
      return rejectAction(request.options);
    }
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
