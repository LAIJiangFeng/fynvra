import type { CliThinkingLevel } from './constants';

export interface AgyModelEntry {
  id: string;
  name: string;
  thinkingLevels: CliThinkingLevel[];
  defaultThinking?: CliThinkingLevel;
}

export type AgyBinarySource = 'custom' | 'path' | 'default' | 'none';

export type AgyAuthStatus =
  | { status: 'signed-in'; version: string; tier?: string; models: AgyModelEntry[] }
  | { status: 'signed-out'; version: string }
  | { status: 'too-old'; version: string }
  | { status: 'not-installed' }
  | { status: 'unknown'; error?: string };

/** Sanitized view returned to Renderer over `agy:status` / `agy:pick-binary`. */
export interface AgyStatusView {
  enabled: boolean;
  binarySource: AgyBinarySource;
  /** Basename or short display label (never full local path unless needed). */
  binaryLabel?: string;
  auth: AgyAuthStatus;
  cachedModels: AgyModelEntry[];
}

export interface AgyConfigSelectOption {
  value: string;
  name: string;
}

export interface AgyConfigOption {
  id: string;
  category?: string;
  type: 'select';
  currentValue?: string;
  options: AgyConfigSelectOption[];
}

export interface AgyModeInfo {
  id: string;
  name?: string;
}

export interface AgyPermissionOption {
  optionId: string;
  kind: string;
  name?: string;
}

export interface AgyPermissionRequest {
  toolCall: {
    toolCallId: string;
    name?: string;
    title?: string;
    kind?: string;
    rawInput?: unknown;
  };
  options: AgyPermissionOption[];
}

export type AgyToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export interface AgyToolCard {
  id: string;
  name: string;
  status: AgyToolStatus;
  args: Record<string, unknown>;
  output?: string;
  title?: string;
  /** True for non-daemon execute/subagent tools that may outlive end_turn. */
  background?: boolean;
}

export interface AgyContextUsage {
  used: number;
  size?: number;
}

export interface AgyTurnUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  contextTokens?: number;
  contextWindow?: number;
}

export interface AgyTranslatorState {
  text: string;
  thinking: string;
  tools: AgyToolCard[];
  hiddenIds: string[];
  context?: AgyContextUsage;
  /** Number of internal LLM call rounds observed in this turn (starts at 1). */
  steps?: number;
  /** True once >=1 tool settled in the current step and may advance `steps` when all foreground tools settle. */
  stepHadSettledTool?: boolean;
}

export type AgyTranslatorEffect =
  | { type: 'text'; delta: string }
  | { type: 'thinking'; delta: string }
  | {
      type: 'tool';
      id: string;
      name: string;
      status: AgyToolStatus;
      args: Record<string, unknown>;
      output?: string;
    };

export type AgyPromptContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string };

export type AgyPromptMessage = {
  role: string;
  content: unknown;
};

export type AgyInteractionMode = 'default' | 'plan';
