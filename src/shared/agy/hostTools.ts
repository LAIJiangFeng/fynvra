import { asRecord } from '../guards';
import { AGY_HOST_MCP_BUDGET_BYTES, AGY_MCP_SERVER_NAME } from './constants';

/**
 * 非群会话中由 `agy` 原生提供、不在 Host MCP 重复暴露的内置读写/命令/网页工具。
 * 群会话里禁用内置工具，因此这些工具也会通过 Host MCP 暴露并排在直挂列表最前面。
 */
const NOT_EXPOSED_LIST = [
  'read',
  'write',
  'edit',
  'apply_patch',
  'bash',
  'powershell',
  'grep',
  'find',
  'ls',
  'git_readonly',
  'web_fetch',
] as const;

const NOT_EXPOSED = new Set<string>(NOT_EXPOSED_LIST);

export interface AgyHostToolsOptions {
  /** 是否为群会话：开启时把 Fynvra 的文件、命令与网页工具也暴露并置顶直挂，不被预算挤进懒加载 */
  group?: boolean;
}

/**
 * Core Fynvra tools prioritized as eager declarations within AGY_HOST_MCP_BUDGET_BYTES.
 * Any overflowing tools plus role-mounted external MCP / plugin tools go through lazy search/call.
 */
const CORE_TOOL_PRIORITY: readonly string[] = [
  // Worker reporting
  'report_done',
  'ask_coordinator',
  // Orchestration
  'dispatch_task',
  'list_workers',
  'wait_for_workers',
  'read_worker_output',
  'send_to_worker',
  'review_diff',
  'run_checks',
  'merge_worktree',
  'open_pull_request',
  'reject_work',
  'cleanup_worktree',
  'assign_workflow_node',
  // 主工作区 Git 版本控制工具
  'git',
  'write_plan',
  'write_doc',
  // Memory & config
  'project_memory_search',
  'project_memory_write',
  'project_memory_feedback',
  'project_memory_history',
  'fynvra_config',
  'browser_inspect',
];

export const FYNVRA_TOOL_SEARCH = 'fynvra_tool_search';
export const FYNVRA_TOOL_CALL = 'fynvra_tool_call';
const META_TOOLS = new Set([FYNVRA_TOOL_SEARCH, FYNVRA_TOOL_CALL]);

export interface ExposableTool {
  name: string;
  description?: string;
  parameters?: unknown;
}

export interface HostMcpToolEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface AgyHostToolSet {
  eager: HostMcpToolEntry[];
  lazy: HostMcpToolEntry[];
}

export function isExposedToAgy(name: string, options?: AgyHostToolsOptions): boolean {
  if (META_TOOLS.has(name)) return false;
  return options?.group === true || !NOT_EXPOSED.has(name);
}

const encoder = new TextEncoder();

export function hostMcpToolBytes(tool: HostMcpToolEntry): number {
  return encoder.encode(JSON.stringify(tool)).byteLength;
}

const META_ENTRIES: readonly HostMcpToolEntry[] = [
  {
    name: FYNVRA_TOOL_SEARCH,
    description:
      'Find additional Fynvra tools (role-mounted MCP servers and plugin tools) not listed directly. Pass empty query to list all with brief descriptions, or keywords / exact name to get full schemas, then invoke via fynvra_tool_call.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords or exact tool name, or omit to list all available lazy tools',
        },
      },
    },
  },
  {
    name: FYNVRA_TOOL_CALL,
    description:
      'Invoke an additional Fynvra tool discovered with fynvra_tool_search. Provide exact tool name and arguments object matching its schema.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exact tool name from fynvra_tool_search' },
        arguments: { type: 'object', description: 'Arguments object for the tool' },
      },
      required: ['name'],
    },
  },
];

function sanitizeSchema(parameters: unknown): Record<string, unknown> {
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
    return { type: 'object', properties: {} };
  }
  const cloned = JSON.parse(JSON.stringify(parameters)) as Record<string, unknown>;
  return { type: 'object', ...cloned };
}

export function agyHostTools(
  tools: readonly ExposableTool[],
  budget = AGY_HOST_MCP_BUDGET_BYTES,
  options?: AgyHostToolsOptions
): AgyHostToolSet {
  const isGroup = options?.group === true;
  const seen = new Set<string>();
  const candidates: HostMcpToolEntry[] = [];
  for (const tool of tools) {
    if (!tool?.name || !isExposedToAgy(tool.name, options) || seen.has(tool.name)) continue;
    seen.add(tool.name);
    candidates.push({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: sanitizeSchema(tool.parameters),
    });
  }

  // 群会话下把文件和命令工具置顶直挂，无论 30,000 B 预算是否紧张都不挤进懒加载。
  const groupPinned = isGroup
    ? candidates
        .map((tool, index) => ({
          tool,
          index,
          rank: (NOT_EXPOSED_LIST as readonly string[]).indexOf(tool.name),
        }))
        .filter((entry) => entry.rank >= 0)
        .sort((a, b) => a.rank - b.rank || a.index - b.index)
        .map((entry) => entry.tool)
    : [];
  const groupPinnedSet = new Set(groupPinned);

  const core = candidates
    .filter((tool) => !groupPinnedSet.has(tool))
    .map((tool, index) => ({
      tool,
      index,
      rank: CORE_TOOL_PRIORITY.indexOf(tool.name),
    }))
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.tool);

  const metaBytes = META_ENTRIES.reduce((sum, entry) => sum + hostMcpToolBytes(entry), 0);
  const eager: HostMcpToolEntry[] = [...groupPinned];
  let used = metaBytes + groupPinned.reduce((sum, entry) => sum + hostMcpToolBytes(entry), 0);
  for (const tool of core) {
    const size = hostMcpToolBytes(tool);
    if (used + size > budget) continue;
    used += size;
    eager.push(tool);
  }
  const eagerSet = new Set(eager);
  const lazy = candidates.filter((tool) => !eagerSet.has(tool));
  if (lazy.length > 0 && metaBytes <= budget) {
    for (const meta of META_ENTRIES) {
      eager.push(JSON.parse(JSON.stringify(meta)) as HostMcpToolEntry);
    }
  }
  return { eager, lazy };
}

const ONE_LINE_MAX = 140;
const SEARCH_LIMIT = 10;

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= ONE_LINE_MAX ? flat : `${flat.slice(0, ONE_LINE_MAX - 1)}…`;
}

export function searchLazyTools(lazy: readonly HostMcpToolEntry[], query: unknown): string {
  const text = typeof query === 'string' ? query.trim() : '';
  if (!text) {
    if (lazy.length === 0) return 'No additional Fynvra tools are available.';
    return [
      `${lazy.length} additional Fynvra tools. Search by name or keywords for schemas, then call via ${FYNVRA_TOOL_CALL}.`,
      ...lazy.map((tool) => `- ${tool.name}: ${oneLine(tool.description)}`),
    ].join('\n');
  }
  const needle = text.toLowerCase();
  const words = needle.split(/[\s,]+/).filter(Boolean);
  const scored = lazy
    .map((tool, index) => {
      const name = tool.name.toLowerCase();
      const desc = tool.description.toLowerCase();
      let score = name === needle || words.includes(name) ? 100 : 0;
      for (const word of words) {
        if (name.includes(word)) score += 3;
        else if (desc.includes(word)) score += 1;
      }
      return { tool, index, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, SEARCH_LIMIT)
    .map((entry) => entry.tool);
  if (scored.length === 0) {
    return `No Fynvra tool matches "${text}". Call ${FYNVRA_TOOL_SEARCH} without a query to list all.`;
  }
  return JSON.stringify(scored, null, 1);
}

export function parseLazyToolCall(
  args: Record<string, unknown>
): { name: string; arguments: Record<string, unknown> } | { error: string } {
  const name = typeof args.name === 'string' ? args.name.trim() : '';
  if (!name) return { error: `${FYNVRA_TOOL_CALL} requires the exact tool name in "name".` };
  let value: unknown = args.arguments ?? {};
  if (typeof value === 'string') {
    try {
      value = value.trim() ? JSON.parse(value) : {};
    } catch {
      return { error: `"arguments" for ${name} must be a JSON object.` };
    }
  }
  const record = asRecord(value);
  if (!record) return { error: `"arguments" for ${name} must be a JSON object.` };
  return { name, arguments: record };
}

export function toMcpToolResultContent(content: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(content)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const block of content) {
    const row = asRecord(block);
    if (!row) continue;
    if (row.type === 'text' && typeof row.text === 'string') {
      out.push({ type: 'text', text: row.text });
    } else if (row.type === 'image' && typeof row.data === 'string') {
      out.push({
        type: 'image',
        data: row.data,
        mimeType: typeof row.mimeType === 'string' ? row.mimeType : 'image/png',
      });
    }
  }
  return out;
}

const PROXIED_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_-]+)\??$/;

/** Identify agy's own tool cards for Fynvra's Host MCP tools so we avoid duplicate UI cards. */
export function isOwnHostMcpCard(
  call: { name?: string; title?: string; rawInput?: unknown },
  serverName = AGY_MCP_SERVER_NAME
): boolean {
  if (call.name?.startsWith(`mcp_${serverName}_`)) return true;
  if (call.name !== undefined && call.name !== 'call_mcp_tool') return false;
  const tool = PROXIED_TITLE.exec(call.title?.trim() ?? '')?.groups?.tool;
  if (!tool) return false;
  const raw = asRecord(call.rawInput);
  if (!raw || typeof raw.CommandLine === 'string') return false;
  return raw.ServerName === serverName && raw.ToolName === tool;
}
