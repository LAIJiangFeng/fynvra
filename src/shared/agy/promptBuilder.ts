import type { ToolPolicy } from '@fynvra/core';
import { asRecord } from '../guards';
import { AGY_MCP_SERVER_NAME } from './constants';
import { FYNVRA_TOOL_CALL, FYNVRA_TOOL_SEARCH } from './hostTools';
import type { AgyInteractionMode, AgyPromptContentBlock, AgyPromptMessage } from './types';

const PRIOR_HISTORY_MAX_CHARS = 12_000;
const PRIOR_MSG_MAX_CHARS = 2_000;

const DEFAULT_INSTRUCTIONS = `## Fynvra interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. NEVER call the native \`ask_question\` tool (Fynvra has no native \`ask_question\` UI control, and calling it blocks subsequent media/image attachments); when you must ask the user a question, write it directly in your reply body as plain Markdown text. Treat this mode as active until Fynvra supplies a different interaction-mode instruction.`;

const PLAN_INSTRUCTIONS = `## Fynvra interaction mode: Plan

Investigate with read-only actions and do not edit code files or execute implementation work. When the user asks for a written plan or Markdown document, follow the Fynvra instructions for write_plan / write_doc. NEVER call the native \`ask_question\` tool (Fynvra has no native \`ask_question\` UI control, and calling it blocks subsequent media/image attachments); when you must ask the user a question, write it directly in your reply body as plain Markdown text. Treat this mode as active until Fynvra supplies a different interaction-mode instruction.`;

const mcpName = (tool: string) => `\`mcp_${AGY_MCP_SERVER_NAME}_${tool}\``;

export function agyRuntimeInfoText(modelLabel: string): string {
  return `<runtime_info>In case you're asked: you are running inside Fynvra through the Antigravity harness as ${modelLabel}. No need to mention this otherwise.</runtime_info>`;
}

function fynvraToolsInstructions(input: {
  tools: readonly string[];
  roleTools: ToolPolicy;
  isWorker: boolean;
  isGroup?: boolean;
}): string | undefined {
  const { tools, roleTools, isWorker, isGroup } = input;
  if (tools.length === 0 && roleTools === 'all' && !isWorker) return undefined;
  const has = (name: string) => tools.includes(name);
  const listed = tools.filter((name) => name !== FYNVRA_TOOL_SEARCH && name !== FYNVRA_TOOL_CALL);
  const lines: string[] = ['## Fynvra tools'];
  if (listed.length > 0) {
    lines.push(
      `Fynvra host tools are exposed via the \`${AGY_MCP_SERVER_NAME}\` MCP server (${listed.map(mcpName).join(', ')}). Call them by their \`mcp_${AGY_MCP_SERVER_NAME}_<name>\` tool names.`
    );
  }
  if (has(FYNVRA_TOOL_SEARCH) && has(FYNVRA_TOOL_CALL)) {
    lines.push(
      `- Additional Fynvra tools (role MCP servers and plugins) are available via ${mcpName(FYNVRA_TOOL_SEARCH)} and ${mcpName(FYNVRA_TOOL_CALL)}.`
    );
  }
  if (roleTools === 'orchestrator') {
    const gitAccess = isGroup
      ? has('git')
        ? `${mcpName('git')} (native shell commands are disabled in group sessions)`
        : 'none (native shell commands are disabled in group sessions)'
      : has('git')
        ? `${mcpName('git')} or native \`git\` shell commands`
        : 'native `git` shell commands';
    lines.push(
      `- CRITICAL: You are a Fynvra Orchestrator (${mcpName('dispatch_task')}). Do NOT edit workspace code files directly, run non-git build/dev shell commands, or call your native \`invoke_subagent\`, \`manage_subagents\`, or \`swarm\` tools. Always delegate code implementation and checks through ${mcpName('dispatch_task')} so Fynvra creates isolated git worktrees. However, you MAY run \`git\` commands directly in the main workspace (via ${gitAccess}, e.g. \`git status\`, \`git add\`, \`git commit\`, \`git mv\`, \`git stash\`, \`git push\`) to inspect status, perform git operations requested by the user, or, when the user asks, commit or stash uncommitted main-workspace changes so ${mcpName('merge_worktree')} can merge (do not make unrequested commits, and never force-push).`
    );
  } else if (roleTools === 'readonly') {
    lines.push(
      '- CRITICAL: Your role tool policy is read-only. Only read/search files; do NOT edit files or run shell commands.'
    );
  }
  if (isWorker) {
    lines.push(
      `- CRITICAL: You are a Fynvra worker in your assigned task directory. Do NOT spawn native subagents (\`invoke_subagent\`, \`swarm\`) and NEVER call the native \`ask_question\` tool. Call ${mcpName('ask_coordinator')} when blocked on a user decision, and call ${mcpName('report_done')} exactly once when finished.`
    );
  }
  return lines.join('\n');
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      const row = asRecord(block);
      return row?.type === 'text' && typeof row.text === 'string' ? row.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

function imagesOfContent(content: unknown): AgyPromptContentBlock[] {
  if (!Array.isArray(content)) return [];
  const images: AgyPromptContentBlock[] = [];
  for (const block of content) {
    const row = asRecord(block);
    if (row?.type === 'image' && typeof row.data === 'string') {
      images.push({
        type: 'image',
        mimeType: typeof row.mimeType === 'string' ? row.mimeType : 'image/png',
        data: row.data,
      });
    }
  }
  return images;
}

function optionTextOf(opt: unknown): string {
  if (typeof opt === 'string') return opt.trim();
  const record = asRecord(opt);
  if (!record) return '';
  for (const key of ['label', 'text', 'title', 'name', 'value']) {
    if (typeof record[key] === 'string' && record[key].trim()) {
      return record[key].trim();
    }
  }
  return '';
}

/**
 * 解析 `ask_question` 工具参数 `{ questions: [{ question, options, is_multi_select }] }`
 * 为可读 Markdown 文本（含问题标题与选项列表），用于跨会话历史摘要与无正文回复兜底。
 */
export function formatAskQuestionArgs(args: unknown): string {
  const row = asRecord(args);
  if (!row || !Array.isArray(row.questions)) return '';

  const parsed: Array<{ question: string; options: string[]; isMulti: boolean }> = [];
  for (const item of row.questions) {
    const q = asRecord(item);
    if (!q || typeof q.question !== 'string') continue;
    const question = q.question.trim();
    if (!question) continue;
    const options = Array.isArray(q.options) ? q.options.map(optionTextOf).filter(Boolean) : [];
    parsed.push({ question, options, isMulti: q.is_multi_select === true });
  }
  if (parsed.length === 0) return '';

  const numbered = parsed.length > 1;
  return parsed
    .map((item, idx) => {
      const prefix = numbered ? `${idx + 1}. ` : '';
      const suffix = item.isMulti ? '（可多选）' : '';
      const lines = [`${prefix}**${item.question}**${suffix}`];
      for (const opt of item.options) {
        lines.push(`- ${opt}`);
      }
      return lines.join('\n');
    })
    .join('\n\n');
}

export function userTextOf(message: AgyPromptMessage | undefined): string {
  return textOfContent(message?.content);
}

/**
 * 收集最后一条 `assistant` 或 `toolResult` 之后的全部连续 `user` 消息（按时间正序）；
 * 若列表不含 `assistant`/`toolResult`，则按原序返回其中的全部 `user` 消息。
 */
export function trailingUserMessages(messages: readonly AgyPromptMessage[]): AgyPromptMessage[] {
  const trailing: AgyPromptMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === 'assistant' || message?.role === 'toolResult') break;
    if (message?.role === 'user') trailing.unshift(message);
  }
  return trailing;
}

/** 保留兼容导出：提取当前轮尾部连续 `user` 消息的纯文本列表。 */
export function trailingUserTexts(messages: readonly AgyPromptMessage[]): string[] {
  return trailingUserMessages(messages).map(userTextOf);
}

/** 提取历史消息在摘要中的可读正文（含 `assistant` 消息内 `ask_question` 调用格式化结果） */
function priorMessageText(msg: AgyPromptMessage): string {
  const parts: string[] = [];
  const text = textOfContent(msg.content).trim();
  if (text) parts.push(text);
  if (msg.role === 'assistant' && Array.isArray(msg.content)) {
    for (const block of msg.content) {
      const row = asRecord(block);
      if (row?.type === 'toolCall' && row.name === 'ask_question') {
        const formatted = formatAskQuestionArgs(row.arguments).trim();
        if (formatted) parts.push(formatted);
      }
    }
  }
  return parts.join('\n\n').trim();
}

/**
 * 构造前序对话摘要：
 * - 排除当前轮全部尾部 `user` 消息（避免 steer/排队多条消息被重复写入 `<prior_conversation>`）；
 * - 将历史 `assistant` 消息中的 `ask_question` 工具调用一并转为可读文本，确保会话重置后模型记得刚问过的问题。
 */
export function buildPriorConversationDigest(messages: readonly AgyPromptMessage[]): string {
  // 找到与 trailingUserMessages 一致的切分边界，排除全部尾部 user 消息（即便引用复用也不会误删更早消息）
  const trailing = trailingUserMessages(messages);
  const trailingSet = new Set<AgyPromptMessage>(trailing);
  let lastTurnEnd = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const role = messages[i]?.role;
    if (role === 'assistant' || role === 'toolResult') {
      lastTurnEnd = i;
      break;
    }
  }
  const prior = messages.filter((msg, index) => {
    if (msg.role !== 'user' && msg.role !== 'assistant') return false;
    if (msg.role === 'user' && index > lastTurnEnd && trailingSet.has(msg)) return false;
    return true;
  });
  if (prior.length === 0) return '';
  const kept: string[] = [];
  let total = 0;
  for (let i = prior.length - 1; i >= 0; i -= 1) {
    const msg = prior[i] as AgyPromptMessage;
    const raw = priorMessageText(msg);
    if (!raw) continue;
    const clipped =
      raw.length > PRIOR_MSG_MAX_CHARS ? `${raw.slice(0, PRIOR_MSG_MAX_CHARS - 1)}…` : raw;
    const line = `[${msg.role}]: ${clipped}`;
    if (total + line.length + 2 > PRIOR_HISTORY_MAX_CHARS) break;
    kept.push(line);
    total += line.length + 2;
  }
  if (kept.length === 0) return '';
  kept.reverse();
  return `<prior_conversation>\nEarlier turns in this session before switching to this model:\n${kept.join('\n\n')}\n</prior_conversation>`;
}

/** 构造 `<fynvra_instructions>` 与 `<prior_conversation>` 前缀段落 */
function buildPrefixSections(input: {
  messages: readonly AgyPromptMessage[];
  interactionMode: AgyInteractionMode;
  includeInstructions: boolean;
  includePriorHistory?: boolean;
  roleTools: ToolPolicy;
  isWorker: boolean;
  isGroup?: boolean;
  fynvraTools?: readonly string[];
  systemAppend?: string;
}): string[] {
  const sections: string[] = [];
  if (input.includeInstructions) {
    const instructions = [
      input.interactionMode === 'plan' ? PLAN_INSTRUCTIONS : DEFAULT_INSTRUCTIONS,
      fynvraToolsInstructions({
        tools: input.fynvraTools ?? [],
        roleTools: input.roleTools,
        isWorker: input.isWorker,
        isGroup: input.isGroup,
      }),
      input.systemAppend?.trim(),
    ]
      .filter(Boolean)
      .join('\n\n');
    sections.push(`<fynvra_instructions>\n${instructions}\n</fynvra_instructions>`);
  }
  if (input.includePriorHistory) {
    const digest = buildPriorConversationDigest(input.messages);
    if (digest) sections.push(digest);
  }
  return sections;
}

export function buildAgyPrompt(input: {
  messages: readonly AgyPromptMessage[];
  interactionMode: AgyInteractionMode;
  includeInstructions: boolean;
  includeRuntimeInfo: boolean;
  includePriorHistory?: boolean;
  modelLabel: string;
  roleTools: ToolPolicy;
  isWorker: boolean;
  isGroup?: boolean;
  fynvraTools?: readonly string[];
  systemAppend?: string;
}): AgyPromptContentBlock[] {
  const users = trailingUserMessages(input.messages);

  // 单条（或空）用户消息保持原有输出格式完全兼容，包括斜杠命令直传
  if (users.length <= 1) {
    const user = users[0];
    const text = textOfContent(user?.content);
    const images = imagesOfContent(user?.content);
    if (text.trimStart().startsWith('/')) {
      const blocks: AgyPromptContentBlock[] = [];
      if (text) blocks.push({ type: 'text', text });
      blocks.push(...images);
      return blocks;
    }

    const sections = buildPrefixSections(input);
    if (sections.length > 0) {
      sections.push(`<user_request>\n${text}\n</user_request>`);
    } else if (text) {
      sections.push(text);
    }

    const body = sections.join('\n\n');
    const blocks: AgyPromptContentBlock[] = [];
    if (body) blocks.push({ type: 'text', text: body });
    blocks.push(...images);
    if (input.includeRuntimeInfo) {
      blocks.push({ type: 'text', text: agyRuntimeInfoText(input.modelLabel) });
    }
    return blocks;
  }

  // 同一轮包含多条排队/steer 用户消息时，按时间正序交错保留每条正文及其图片附件
  const prefixSections = buildPrefixSections(input);
  const blocks: AgyPromptContentBlock[] = [];
  if (prefixSections.length > 0) {
    blocks.push({ type: 'text', text: prefixSections.join('\n\n') });
  }
  for (let i = 0; i < users.length; i += 1) {
    const user = users[i];
    const text = textOfContent(user?.content);
    const images = imagesOfContent(user?.content);
    const msgText =
      prefixSections.length > 0
        ? `<user_request index="${i + 1}" total="${users.length}">\n${text}\n</user_request>`
        : `[User message ${i + 1}/${users.length}]${text ? `\n${text}` : ''}`;
    blocks.push({ type: 'text', text: msgText });
    blocks.push(...images);
  }
  if (input.includeRuntimeInfo) {
    blocks.push({ type: 'text', text: agyRuntimeInfoText(input.modelLabel) });
  }
  return blocks;
}
