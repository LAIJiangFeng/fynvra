/** Built-in Fynvra provider id for the local Google Antigravity CLI (`agy acp`). */
export const AGY_PROVIDER_ID = 'agy-cli';
/** Runtime provider key registered in pi's ModelRuntime (`fynvra-` prefix required). */
export const AGY_RUNTIME_PROVIDER_ID = 'fynvra-agy-cli';
/** Custom pi model API identifier handled by `streamAgy` + `AgySessionBridge`. */
export const AGY_API_ID = 'agy-acp' as const;
export type AgyApiId = typeof AGY_API_ID;
export const AGY_PROVIDER_NAME = 'Google Antigravity (agy)';
/** 两个授权桥仅使用 pi 原生档位，不接受 HTTP 专用的 effort 标签。 */
export const CLI_THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type CliThinkingLevel = (typeof CLI_THINKING_LEVELS)[number];
/** Minimum agy version supporting configOptions + ACP HTTP MCP + resume cleanly. */
export const AGY_MIN_VERSION = '1.5.1';
/** Minimum agy version supporting mid-turn prompt steering. */
export const AGY_STEER_MIN_VERSION = '1.5.0';
/** Placeholder runtime API key (real auth lives inside agy CLI itself). */
export const AGY_PLACEHOLDER_API_KEY = 'agy-cli';
export const AGY_CONTEXT_WINDOW = 1_000_000;
export const AGY_MAX_OUTPUT = 64_000;
/** Name of Fynvra's loopback HTTP MCP server passed in ACP session/new. */
export const AGY_MCP_SERVER_NAME = 'fynvra';
/** Conservative UTF-8 byte budget for eager tool declarations exposed to agy ACP. */
export const AGY_HOST_MCP_BUDGET_BYTES = 30_000;
export const AGY_PROBE_TIMEOUT_MS = 15_000;
export const SIGNED_OUT_NO_BROWSER = 'No browser is available';
export const AGY_SIGNED_OUT_MESSAGE = 'agy is not signed in';
export const AGY_PROTOCOL_ERROR_MESSAGE = 'agy returned invalid output on stdout';
