// @fynvra/agent-runtime：pi SDK 封装、fynvra 工具与事件归一化（纯 Node，不依赖 Electron）。
// §4 领域类型与会话事件类型以 @fynvra/core 为准；事件类型经 events/normalize 继续从这里导出。

export {
  APPROVAL_TIMEOUT_DEFAULT_MS,
  type ApprovalGate,
  type ApprovalGateOptions,
  type ApprovalGateRequest,
  type ApprovalPolicyHooks,
  type ApprovalRequestFn,
  createApprovalGate,
  type GatedToolCall,
  type NamedInlineExtension,
  type ToolCallBlock,
} from './approval/gate';
export {
  APPROVAL_ARGS_PREVIEW_CHARS,
  type ApprovalDecision,
  type ApprovalKind,
  approvalKindOf,
  describeToolCall,
  fileTargetsOf,
  modeRequiresApproval,
  type ToolCallDescription,
} from './approval/policy';
export { protectedAction } from './approval/protectedCommand';
export { isReadOnlyCommand } from './approval/readonlyCommand';
export {
  createEventNormalizer,
  type EventNormalizer,
  type FynvraSessionEvent,
  type FynvraSessionEventBody,
  type NormalizedSubscription,
  type NormalizerStats,
  type SubscribeNormalizedOptions,
  subscribeNormalized,
  TOOL_OUTPUT_PREVIEW_CHARS,
} from './events/normalize';
export { type ExecFn, type ExecOptions, type ExecResult, nodeExec } from './exec';
export {
  type BrowserHost,
  type BrowserInspectConsoleItem,
  type BrowserInspectInput,
  type BrowserInspectOutput,
  type CleanupWorktreeInput,
  type CleanupWorktreeOutput,
  type ConfigHost,
  type DispatchOutcome,
  type DispatchRef,
  type DispatchTaskInput,
  type DispatchTaskOutput,
  type HostResult,
  type ListWorkersOutput,
  type MemoryCategory,
  type MemoryFeedbackInput,
  type MemoryHistoryInput,
  type MemoryHost,
  type MemorySearchInput,
  type MemoryWriteInput,
  type MergeWorktreeOutput,
  type OpenPullRequestInput,
  type OpenPullRequestOutput,
  ORCHESTRATION_TOOL_METHODS,
  type OrchestrationHost,
  type OrchestrationToolName,
  type ReadWorkerOutputInput,
  type ReadWorkerOutputOutput,
  type RejectWorkInput,
  type RejectWorkOutput,
  type ReviewDiffOutput,
  type RunChecksInput,
  type RunChecksOutput,
  type SendToWorkerInput,
  type SendToWorkerOutput,
  type WaitForWorkersInput,
  type WaitForWorkersOutput,
  type WaitUntil,
  type WorkerEntry,
  type WorkerHost,
} from './host';
export type { McpServerConfig } from './pi/mcp';
export { GROUP_SAFETY_PROMPT } from './prompts/groupSafetyPrompt';
export { type MemoryPromptInput, memoryPrompt } from './prompts/memoryPrompt';
export {
  buildRolePromptAppend,
  DIRECT_PLAN_MODE_PROMPT,
  ORCHESTRATOR_PROMPT,
  PLAN_MODE_PROMPT,
  WORKER_CONTRACT_PROMPT,
  workflowPrompt,
} from './prompts/orchestratorPrompt';
export {
  type CreateRoleSessionOptions,
  checkThinkingLevel,
  createRoleSession,
  piModelSelection,
  type ResolvedModel,
  type RoleResourcePaths,
  type RoleSession,
} from './session/createRoleSession';
export {
  BROWSER_INSPECT_TOOL_NAME,
  BROWSER_TEXT_MAX_CHARS,
  BROWSER_WAIT_MAX_MS,
  createBrowserInspectTool,
} from './tools/browserTool';
export {
  CONFIG_ACTIONS,
  CONFIG_TOOL_NAME,
  type ConfigAction,
  createConfigTool,
  describeConfigAction,
} from './tools/configTool';
export { DOCUMENT_EXTENSIONS, isDocumentPath } from './tools/documentPath';
export {
  checkGitExecutionArgs,
  createGitTool,
  GIT_EXEC_OUTPUT_MAX_CHARS,
  GIT_NON_INTERACTIVE_ENV,
  GIT_TOOL_NAME,
} from './tools/gitTool';
export {
  createMemoryFeedbackTool,
  createMemorySearchTool,
  createMemoryTools,
  createMemoryWriteTool,
  MEMORY_CATEGORIES,
  MEMORY_FEEDBACK_TOOL_NAME,
  MEMORY_HISTORY_TOOL_NAME,
  MEMORY_SEARCH_TOOL_NAME,
  MEMORY_WRITE_TOOL_NAME,
} from './tools/memoryTools';
export {
  CHECK_OUTPUT_MAX_CHARS,
  createOrchestrationTools,
  DEFAULT_ROLE_ID,
  DIFF_MAX_CHARS,
  type OrchestrationToolsOptions,
  type RoleOption,
  WAIT_TIMEOUT_DEFAULT_MS,
  WAIT_TIMEOUT_MAX_MS,
  WAIT_TIMEOUT_MIN_MS,
  WORKER_OUTPUT_PAGE_CHARS,
  type WorkflowOption,
} from './tools/orchestrationTools';
export {
  checkGitArgs,
  createGitReadonlyTool,
  createReadonlyTools,
  GIT_OUTPUT_MAX_CHARS,
  GIT_READONLY_SUBCOMMANDS,
  type GitArgsCheck,
  type ReadonlyToolsOptions,
} from './tools/readonlyTools';
export { checkUrl as checkWebUrl, isBlockedAddress } from './tools/web/addressPolicy';
export {
  FetchError,
  type FetchedPage,
  type FetchOptions,
  fetchPage,
} from './tools/web/transport';
export {
  createWebFetchTool,
  WEB_FETCH_TOOL_NAME,
  type WebFetchDetails,
  type WebFetchToolOptions,
} from './tools/web/webFetchTool';
export {
  ASK_TIMEOUT_DEFAULT_MS,
  createWorkerTools,
  type WorkerToolset,
  type WorkerToolsOptions,
} from './tools/workerTools';
export {
  createWriteDocTool,
  WRITE_DOC_TOOL_NAME,
  type WriteDocDetails,
  type WriteDocToolOptions,
} from './tools/writeDocTool';
export {
  createWritePlanTool,
  PLAN_CONTENT_MAX_BYTES,
  PLAN_TITLE_MAX_CHARS,
  PLANS_DIR,
  WRITE_PLAN_TOOL_NAME,
  type WritePlanDetails,
  type WritePlanToolOptions,
} from './tools/writePlanTool';
