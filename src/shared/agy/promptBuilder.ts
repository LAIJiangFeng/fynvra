import type { ToolPolicy } from '@fynvra/core';
import { asRecord } from '../guards';
import { AGY_MCP_SERVER_NAME } from './constants';
import { FYNVRA_TOOL_CALL, FYNVRA_TOOL_SEARCH } from './hostTools';
import type { AgyInteractionMode, AgyPromptContentBlock, AgyPromptMessage } from './types';

const PRIOR_HISTORY_MAX_CHARS = 12_000;
const PRIOR_MSG_MAX_CHARS = 2_000;

const DEFAULT_INSTRUCTIONS = `## Fynvra interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until Fynvra supplies a different interaction-mode instruction.`;

const PLAN_INSTRUCTIONS = `## Fynvra interaction mode: Plan

Investigate with read-only actions and do not edit code files or execute implementation work. When the user asks for a written plan or Markdown document, follow the Fynvra instructions for write_plan / write_doc. Treat this mode as active until Fynvra supplies a different interaction-mode instruction.`;

const mcpName = (tool: string) => `\`mcp_${AGY_MCP_SERVER_NAME}_${tool}\``;

export function agyRuntimeInfoText(modelLabel: string): string {
  return `<runtime_info>In case you're asked: you are running inside Fynvra through the Antigravity harness as ${modelLabel}. No need to mention this otherwise.</runtime_info>`;
}

function fynvraToolsInstructions(input: {
  tools: readonly string[];
  roleTools: ToolPolicy;
  isWorker: boolean;
}): string | undefined {
  const { tools, roleTools, isWorker } = input;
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
    const gitAccess = has('git')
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
      `- CRITICAL: You are a Fynvra worker in your assigned task directory. Do NOT spawn native subagents (\`invoke_subagent\`, \`swarm\`). Call ${mcpName('ask_coordinator')} when blocked on a user decision, and call ${mcpName('report_done')} exactly once when finished.`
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

function lastUserMessage(messages: readonly AgyPromptMessage[]): AgyPromptMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') return messages[i];
  }
  return undefined;
}

export function userTextOf(message: AgyPromptMessage | undefined): string {
  return textOfContent(message?.content);
}

/** Trailing user messages after the last assistant/toolResult message (used to adopt steered turns). */
export function trailingUserTexts(messages: readonly AgyPromptMessage[]): string[] {
  const texts: string[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === 'assistant' || message?.role === 'toolResult') break;
    if (message?.role === 'user') texts.unshift(userTextOf(message));
  }
  return texts;
}

/**
 * When a Fynvra session started on a non-agy model and switched mid-session to a fresh agy session,
 * format a bounded digest of prior turns so agy has conversation continuity.
 */
export function buildPriorConversationDigest(messages: readonly AgyPromptMessage[]): string {
  const lastUser = lastUserMessage(messages);
  const prior = messages.filter(
    (msg) => msg !== lastUser && (msg.role === 'user' || msg.role === 'assistant')
  );
  if (prior.length === 0) return '';
  const kept: string[] = [];
  let total = 0;
  for (let i = prior.length - 1; i >= 0; i -= 1) {
    const msg = prior[i] as AgyPromptMessage;
    const raw = textOfContent(msg.content).trim();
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

export function buildAgyPrompt(input: {
  messages: readonly AgyPromptMessage[];
  interactionMode: AgyInteractionMode;
  includeInstructions: boolean;
  includeRuntimeInfo: boolean;
  includePriorHistory?: boolean;
  modelLabel: string;
  roleTools: ToolPolicy;
  isWorker: boolean;
  fynvraTools?: readonly string[];
  systemAppend?: string;
}): AgyPromptContentBlock[] {
  const user = lastUserMessage(input.messages);
  const text = textOfContent(user?.content);
  const images = imagesOfContent(user?.content);
  if (text.trimStart().startsWith('/')) {
    const blocks: AgyPromptContentBlock[] = [];
    if (text) blocks.push({ type: 'text', text });
    blocks.push(...images);
    return blocks;
  }

  const sections: string[] = [];
  if (input.includeInstructions) {
    const instructions = [
      input.interactionMode === 'plan' ? PLAN_INSTRUCTIONS : DEFAULT_INSTRUCTIONS,
      fynvraToolsInstructions({
        tools: input.fynvraTools ?? [],
        roleTools: input.roleTools,
        isWorker: input.isWorker,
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
