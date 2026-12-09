import { asRecord } from '../guards';
import { isOwnHostMcpCard } from './hostTools';
import type {
  AgyContextUsage,
  AgyToolCard,
  AgyToolStatus,
  AgyTranslatorEffect,
  AgyTranslatorState,
} from './types';

export type AgyStopReason = 'stop' | 'length' | 'aborted' | 'error';

const READONLY_EXACT: Record<string, string> = {
  read_file: 'read',
  view_file: 'read',
  client_view_file: 'read',
  edit_file: 'edit',
  replace_file_content: 'edit',
  multi_replace_file_content: 'edit',
  write_file: 'write',
  run_command: 'bash',
  grep_search: 'grep',
  client_search: 'grep',
  find_by_name: 'find',
  client_find: 'find',
  list_dir: 'ls',
  client_list_dir: 'ls',
};

const TITLE_NAME_RE = /^(?:Running|Run) ([A-Za-z0-9_]+)\??$/;
const SUBAGENT_TOOLS = new Set(['start_subagent', 'invoke_subagent']);

export function emptyTranslatorState(): AgyTranslatorState {
  return { text: '', thinking: '', tools: [], hiddenIds: [], steps: 1, stepHadSettledTool: false };
}

/** Normalize agy built-in tool names to Fynvra/pi conventions for diff/collapse UI. */
export function normalizeAgyToolName(rawName: string): string {
  const mapped = READONLY_EXACT[rawName];
  if (mapped) return mapped;
  if (rawName.startsWith('client_')) {
    const stripped = rawName.slice('client_'.length);
    return READONLY_EXACT[stripped] ?? stripped;
  }
  return rawName;
}

function toolNameFromUpdate(update: Record<string, unknown>): string {
  if (typeof update.name === 'string' && update.name) {
    return normalizeAgyToolName(update.name);
  }
  const raw = asRecord(update.rawInput);
  if (raw) {
    for (const key of ['name', 'tool_name', 'toolName']) {
      if (typeof raw[key] === 'string' && raw[key]) {
        return normalizeAgyToolName(raw[key]);
      }
    }
  }
  const title = typeof update.title === 'string' ? update.title.trim() : '';
  const matched = TITLE_NAME_RE.exec(title);
  if (matched?.[1]) return normalizeAgyToolName(matched[1]);
  return normalizeAgyToolName(title || 'tool');
}

function pickFirst(
  raw: Record<string, unknown>,
  fields: Record<string, readonly string[]>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, sources] of Object.entries(fields)) {
    for (const src of sources) {
      if (raw[src] !== undefined) {
        out[key] = raw[src];
        break;
      }
    }
  }
  return out;
}

export function normalizeAgyToolArgs(name: string, rawInput: unknown): Record<string, unknown> {
  const raw = asRecord(rawInput);
  if (!raw) return {};
  const { toolSummary: _omit, ...rest } = raw;
  switch (name) {
    case 'bash':
      return pickFirst(rest, { command: ['CommandLine', 'command', 'cmd'] });
    case 'write':
      return pickFirst(rest, {
        path: ['Path', 'path', 'TargetFile'],
        content: ['Content', 'content'],
      });
    case 'edit': {
      const normalized = pickFirst(rest, {
        path: ['Path', 'path', 'TargetFile'],
        oldText: ['Target', 'TargetContent', 'oldText'],
        newText: ['Replacement', 'ReplacementContent', 'newText'],
      });
      const rawEdits = rest.Edits ?? rest.ReplacementChunks ?? rest.edits;
      if (Array.isArray(rawEdits) && rawEdits.length > 0) {
        const edits = rawEdits.map((entry) => {
          const item = asRecord(entry);
          return item
            ? pickFirst(item, {
                oldText: ['Target', 'TargetContent', 'oldText'],
                newText: ['Replacement', 'ReplacementContent', 'newText'],
              })
            : {};
        });
        if (
          edits.every(
            (edit) => typeof edit.oldText === 'string' && typeof edit.newText === 'string'
          )
        ) {
          normalized.edits = edits;
        }
      }
      return normalized;
    }
    case 'read':
      return pickFirst(rest, {
        path: ['Path', 'absolute_path', 'path', 'TargetFile'],
        startLine: ['StartLine', 'offset'],
        endLine: ['EndLine', 'limit'],
      });
    case 'grep':
      return pickFirst(rest, {
        pattern: ['Query', 'pattern'],
        path: ['SearchPath', 'SearchDirectory', 'path'],
      });
    case 'find':
      return pickFirst(rest, {
        pattern: ['Pattern', 'pattern'],
        path: ['SearchDirectory', 'path'],
      });
    case 'ls':
      return pickFirst(rest, { path: ['DirectoryPath', 'path'] });
    default:
      return rest;
  }
}

function outlivesPrompt(update: Record<string, unknown>, name: string): boolean | undefined {
  const raw = asRecord(update.rawInput);
  if (update.kind === undefined && !raw) return undefined;
  if (name === 'schedule') return false;
  if (SUBAGENT_TOOLS.has(name)) return true;
  if (update.kind !== 'execute' && name !== 'bash' && update.name !== 'run_command') return false;
  return raw?.IsDaemon !== true;
}

export function holdsTurn(tools: readonly AgyToolCard[]): boolean {
  return tools.some(
    (tool) =>
      tool.background === true && (tool.status === 'in_progress' || tool.status === 'pending')
  );
}

function chunkTextOf(update: Record<string, unknown>): string {
  const content = asRecord(update.content);
  if (content && typeof content.text === 'string') return content.text;
  return typeof update.text === 'string' ? update.text : '';
}

function statusOf(value: unknown): AgyToolStatus {
  if (
    value === 'pending' ||
    value === 'in_progress' ||
    value === 'completed' ||
    value === 'failed'
  ) {
    return value;
  }
  return 'pending';
}

function readPathOf(update: Record<string, unknown>): string | undefined {
  const locations = update.locations;
  if (Array.isArray(locations)) {
    const first = asRecord(locations[0]);
    if (typeof first?.path === 'string') return first.path;
  }
  const raw = asRecord(update.rawInput);
  if (raw) {
    for (const key of ['Path', 'absolute_path', 'path', 'TargetFile']) {
      if (typeof raw[key] === 'string') return raw[key];
    }
  }
  return undefined;
}

function outputTextOf(update: Record<string, unknown>): string | undefined {
  if (typeof update.rawOutput === 'string') return update.rawOutput;
  const raw = asRecord(update.rawOutput);
  if (typeof raw?.output === 'string') return raw.output;
  if (!Array.isArray(update.content)) return undefined;
  const texts: string[] = [];
  for (const entry of update.content) {
    const block = asRecord(entry);
    if (block?.type !== 'content') continue;
    const content = asRecord(block.content);
    if (content?.type === 'text' && typeof content.text === 'string') texts.push(content.text);
  }
  return texts.length > 0 ? texts.join('\n') : undefined;
}

function upsertTool(state: AgyTranslatorState, card: AgyToolCard): AgyTranslatorState {
  const index = state.tools.findIndex((tool) => tool.id === card.id);
  const tools = [...state.tools];
  if (index >= 0) {
    const prev = tools[index] as AgyToolCard;
    tools[index] = {
      ...prev,
      ...card,
      args: { ...prev.args, ...card.args },
    };
  } else {
    tools.push(card);
  }
  return { ...state, tools };
}

function hasActiveForegroundTool(tools: readonly AgyToolCard[]): boolean {
  return tools.some(
    (t) => t.background !== true && (t.status === 'pending' || t.status === 'in_progress')
  );
}

function advanceStepIfSettled(state: AgyTranslatorState): AgyTranslatorState {
  if (state.stepHadSettledTool === true && !hasActiveForegroundTool(state.tools)) {
    return {
      ...state,
      steps: (state.steps ?? 1) + 1,
      stepHadSettledTool: false,
    };
  }
  return state;
}

export function reduceAgyUpdate(
  state: AgyTranslatorState,
  update: unknown,
  servedReads: readonly string[] = []
): { state: AgyTranslatorState; effects: AgyTranslatorEffect[] } {
  const row = asRecord(update);
  if (!row) return { state, effects: [] };
  const kind = row.sessionUpdate;
  if (kind === 'agent_message_chunk') {
    const delta = chunkTextOf(row);
    if (!delta) return { state, effects: [] };
    const next = advanceStepIfSettled(state);
    return { state: { ...next, text: next.text + delta }, effects: [{ type: 'text', delta }] };
  }
  if (kind === 'agent_thought_chunk') {
    const delta = chunkTextOf(row);
    if (!delta) return { state, effects: [] };
    const next = advanceStepIfSettled(state);
    return {
      state: { ...next, thinking: next.thinking + delta },
      effects: [{ type: 'thinking', delta }],
    };
  }
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    const id = typeof row.toolCallId === 'string' ? row.toolCallId : '';
    if (!id) return { state, effects: [] };
    const rawStatus = statusOf(row.status);
    const settledRaw = rawStatus === 'completed' || rawStatus === 'failed';
    if (state.hiddenIds.includes(id)) {
      return {
        state:
          settledRaw && !state.stepHadSettledTool ? { ...state, stepHadSettledTool: true } : state,
        effects: [],
      };
    }
    if (
      isOwnHostMcpCard({
        name: typeof row.name === 'string' ? row.name : undefined,
        title: typeof row.title === 'string' ? row.title : undefined,
        rawInput: row.rawInput,
      })
    ) {
      return {
        state: {
          ...state,
          hiddenIds: [...state.hiddenIds, id],
          ...(settledRaw ? { stepHadSettledTool: true } : {}),
        },
        effects: [],
      };
    }
    const previous = state.tools.find((tool) => tool.id === id);
    const resolvedName = (() => {
      const candidate = toolNameFromUpdate(row);
      return candidate === 'tool' && previous ? previous.name : candidate;
    })();
    let status = rawStatus;
    if (status === 'failed' && resolvedName === 'read') {
      const target =
        readPathOf(row) ??
        (typeof previous?.args.path === 'string' ? previous.args.path : undefined);
      if (target && servedReads.includes(target)) status = 'completed';
    }
    const background = previous?.background ?? outlivesPrompt(row, resolvedName);
    const output = outputTextOf(row);
    const args = normalizeAgyToolArgs(resolvedName, row.rawInput ?? row.args);
    const card: AgyToolCard = {
      id,
      name: resolvedName,
      status,
      args,
      ...(output !== undefined ? { output } : {}),
      ...(typeof row.title === 'string' ? { title: row.title } : {}),
      ...(background !== undefined ? { background } : {}),
    };
    const base = previous ? state : advanceStepIfSettled(state);
    const upserted = upsertTool(base, card);
    const settled = status === 'completed' || status === 'failed';
    return {
      state: settled ? { ...upserted, stepHadSettledTool: true } : upserted,
      effects: [
        {
          type: 'tool',
          id,
          name: resolvedName,
          status,
          args: card.args,
          ...(card.output !== undefined ? { output: card.output } : {}),
        },
      ],
    };
  }
  if (kind === 'usage_update') {
    const parsed = contextUsageOf(row);
    if (!parsed) return { state, effects: [] };
    const context: AgyContextUsage =
      parsed.size === undefined && state.context?.size !== undefined
        ? { used: parsed.used, size: state.context.size }
        : parsed;
    return { state: { ...state, context }, effects: [] };
  }
  return { state, effects: [] };
}

export function contextUsageOf(update: Record<string, unknown>): AgyContextUsage | undefined {
  const src = asRecord(update.usage) ?? asRecord(update.context) ?? update;
  const usedRaw = src.used ?? src.contextTokens;
  const sizeRaw = src.size ?? src.contextWindow;
  if (typeof usedRaw !== 'number' || !Number.isFinite(usedRaw) || usedRaw < 0) return undefined;
  const validSize = typeof sizeRaw === 'number' && Number.isFinite(sizeRaw) && sizeRaw > 0;
  return validSize ? { used: usedRaw, size: sizeRaw } : { used: usedRaw };
}

export function stopReasonFromAgy(stopReason: unknown): AgyStopReason {
  if (stopReason === 'end_turn') return 'stop';
  if (stopReason === 'max_tokens' || stopReason === 'max_turn_requests') return 'length';
  if (stopReason === 'cancelled' || stopReason === 'canceled') return 'aborted';
  return 'error';
}
