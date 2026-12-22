import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { OrchestrationHost, WorkerHost } from '@fynvra/agent-runtime';
import type {
  ApprovalMode,
  ContextRuntimeSnapshot,
  FynvraSessionEvent,
  FynvraSessionEventBody,
  Role,
  SessionBotRef,
  SessionProfile,
  ThinkingLevel,
  Workflow,
} from '@fynvra/core';
import {
  isStandardThinkingLevel,
  isThinkingLevel,
  isValidBotId,
  summarizeWorkflow,
  thinkingLevelName,
} from '@fynvra/core';
import { AGY_API_ID, AGY_PROVIDER_ID, AGY_PROVIDER_NAME } from '@shared/agy/constants';
import type { AgyModelEntry } from '@shared/agy/types';
import { errorMessage } from '@shared/guards';
import { isOpenAiRelay } from '@shared/modelCatalog';
import { supportsFastMode } from '@shared/modelFast';
import {
  PI_ULTRA_API_ID,
  PI_ULTRA_PROVIDER_ID,
  PI_ULTRA_PROVIDER_NAME,
} from '@shared/piUltra/constants';
import type { PiUltraModelEntry } from '@shared/piUltra/types';
import { modelReasoning } from '@shared/reasoningEfforts';
import type {
  AgentApprovalRequest,
  AgentCommand,
  AgentMcpServer,
  AgentRoleOption,
  AgentWorkerEvent,
  AgentWorkflowOption,
  HostCallResult,
  LogLevel,
  ModelQuery,
  ModelsDescribedResult,
  PluginProviderSpec,
  ResolvedModelSpec,
  SessionIdentity,
  SpawnSessionSpec,
} from '@shared/types/agent';
import {
  COMPLETE_TEXT_MAX_TOKENS,
  COMPLETE_TEXT_PROMPT_MAX,
  COMPLETE_TEXT_SYSTEM_PROMPT_MAX,
  COMPLETE_TEXT_TIMEOUT_MAX_MS,
  type SpawnMemorySpec,
  type TextCompletedResult,
} from '@shared/types/agent';
import type { BotModelInfo, BotModelSource, BotResolvedModel } from '@shared/types/bots';
import type {
  ApprovalDecision,
  ApprovalRequest,
  ChatImage,
  ChatMessage,
  ContextRecoveryHint,
  ModelOptions,
  ModelThinkingCapability,
  ReplySuggestion,
  SessionEventEnvelope,
  SessionModelRef,
  SessionStatus,
  SessionSummary,
} from '@shared/types/chat';
import {
  isLegacySessionProfile,
  normalizeReplySuggestion,
  splitChatFiles,
} from '@shared/types/chat';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';
import type { ModelProviderView } from '@shared/types/llm';
import { MEMORY_INDEX_MAX_CHARS } from '@shared/types/memory';
import {
  type CompactionStrategy,
  compactionThresholdTokensOf,
  compactionTimeoutMsOf,
} from '@shared/types/settings';
import type { Workspace } from '@shared/types/workspace';
import { translate } from '../../i18n';
import { locateImportSources } from '../providers/import/locate';
import type { SessionAttachments } from '../sessions/attachments';
import type { BranchTracker } from '../sessions/branches';
import { readHistory, readHistoryProjection, sessionFilePath } from '../sessions/history';
import type { LastModelStore } from '../sessions/lastModels';
import { type SessionStore, type StoredSession, toSummary } from '../sessions/sessionStore';
import { invokeOrchestrationHost, invokeWorkerHost } from './hostDispatch';
import { Transcript } from './transcript';
import type { AgentHost, ModelRef, ModelResolver, WorkerSessionLauncher } from './types';
import { createWorkerClient, type WorkerClientOptions, type WorkerProcess } from './workerClient';

export interface RoleSource {
  get(id: string): Promise<Role | undefined>;
  list(): Promise<Role[]>;
}

export interface RoleResources {
  skills: string[];
  mcpServers: AgentMcpServer[];
  /** 插件路径（pi 包目录或扩展文件）；缺省等价于 [] */
  plugins?: string[];
  /** 与 plugins 同序的插件 id 与路径，agent 据此识别哪个插件在按名字找模型服务 */
  pluginRefs?: SpawnSessionSpec['pluginRefs'];
  instructionFile?: SpawnSessionSpec['instructionFile'];
  /** 配置问题（如角色引用了已删除的技能 / MCP），spawn 时记进日志 */
  warnings: string[];
}

/** 记忆调用方：取自会话记录（不信任工具参数）；worker 会话带 dispatchId，档位会话带 profile */
export interface MemoryCaller {
  sessionId: string;
  workspaceId: string;
  dispatchId?: string;
  profile?: SessionProfile;
  title?: string;
}

/** 项目记忆桥（§7.15）：由 Main 的记忆服务提供，权限只在那里判断 */
export interface AgentHostMemoryBridge {
  /** 会话启动时要注入的记忆；undefined = 不注入、不注册工具 */
  specFor(caller: MemoryCaller): Promise<SpawnMemorySpec | undefined>;
  /** 项目记忆与按需工作历史的宿主调用。 */
  handle(
    caller: MemoryCaller,
    method: string,
    input: unknown,
    signal?: AbortSignal
  ): Promise<{ ok: true; result?: unknown } | { ok: false; error: string }>;
}

/** completeText 的入参：给了 model 按它解析，解析不了或没给时用 sessionId 会话当前的模型 */
export interface CompleteTextInput {
  model?: { providerId: string; modelId: string };
  sessionId?: string;
  /** 只有调用方明确指定时才按该档位补全。 */
  thinking?: ThinkingLevel;
  systemPrompt: string;
  prompt: string;
  maxTokens: number;
  timeoutMs: number;
}

export interface AgentHostDeps {
  fork(): WorkerProcess;
  /** userData/agent：pi 的 agentDir，会话 jsonl 在它的 sessions/ 下 */
  agentDir: string;
  store: SessionStore;
  /**
   * 超过内联上限的聊天附件副本：spawn 时把会话的副本目录作为只读根交给 worker，删除会话时一并删掉。缺省不带
   */
  attachments?: Pick<SessionAttachments, 'dirOf' | 'remove'>;
  workspaces: {
    get(id: string): Workspace | undefined;
    findByBotId?(botId: string): Workspace | undefined;
    ensureForBot?(botId: string, name: string): Promise<Workspace>;
  };
  roles: RoleSource;
  /** 按 Bot id 读取 Bot 自身独立配置对应的 Role 视图；缺省时不加载 */
  botRoles?: { get(botId: string): Role | undefined | Promise<Role | undefined> };
  models: ModelResolver;
  /** 「设置 → 模型服务」的脱敏视图（不带 key）：model-options 的列表。缺省为空列表 */
  providers?: { list(): Promise<readonly ModelProviderView[]> };
  /**
   * 模型真实窗口的自动探测（生产为 createModelLimitsProber）：写回 providers.json 后返回 true，
   * 这里再把新窗口推给用着该模型的活会话。缺省不探测
   */
  modelLimits?: {
    ensure(providerId: string, modelId: string): Promise<boolean>;
    learn(providerId: string, modelId: string, message: string): Promise<boolean>;
    learnMaxOutput(providerId: string, modelId: string, maxOutput: number): Promise<boolean>;
  };
  /** 每个工作区上一次用过的模型（settings.json）；缺省不记 */
  lastModels?: LastModelStore;
  /** 会话 cwd 当前检出的分支（生产为 readGitBranch 加缓存与节流）；缺省时会话不带分支 */
  branches?: BranchTracker;
  /** 等 worker 回答 describe-models 的上限，默认 15 s */
  describeTimeoutMs?: number;
  /** Main → Renderer 推送（生产为 sendToAllWindows） */
  broadcast(channel: string, ...args: unknown[]): void;
  /** role.skillIds / mcpServerIds → 路径与服务器配置（生产为 createRoleResourceResolver）；缺省都为空 */
  resolveResources?(role: Role): Promise<RoleResources>;
  /** 会话 bash 工具用的 shell（生产为 createShellPathResolver）；缺省或返回 undefined 时由 pi 自己找 */
  resolveShellPath?(): Promise<string | undefined>;
  /** 上下文自动压缩策略（生产为 settings 的 preferences.compactionStrategy）；缺省 Magic Context */
  resolveCompactionStrategy?(): CompactionStrategy;
  resolveCompactionTimeoutMs?(): number;
  /** 自动压缩阈值（token）；缺省或返回 undefined 时按模型窗口自动决定 */
  resolveCompactionThresholdTokens?(): number | undefined;
  resolveNetworkProxy?(): SpawnSessionSpec['networkProxy'];
  /** 是否允许 web_fetch 访问本机回环地址（生产为 preferences.webFetchAllowLoopback）；缺省关闭 */
  resolveWebFetchAllowLoopback?(): boolean;
  /** 保护底线在 full 档是否仍要人确认（生产为 preferences.confirmDangerousActions）；缺省关闭 */
  resolveConfirmDangerousActions?(): boolean;
  /** Built-in local Antigravity CLI state (`agy-cli`). */
  agy?: {
    enabled(): boolean;
    binaryPath(): string | undefined;
    offeredModels(): readonly AgyModelEntry[];
  };
  /** 本机官方 `pi` CLI Google AI Ultra 状态供给（`pi-google-ai-ultra`） */
  piUltra?: {
    enabled(): boolean;
    binaryPath(): string | undefined;
    offeredModels(): readonly PiUltraModelEntry[];
  };
  /**
   * 插件可见的模型服务（生产为 providers.json 里已启用、有 key、有模型的服务，带 key 明文）；
   * 只在角色挂了插件时读取并下发。缺省不下发
   */
  resolvePluginProviders?(): Promise<PluginProviderSpec[]>;
  /** agent 报告插件按名字找了一个模型服务（生产为写进 plugins.json 的 requestedProviders）；缺省忽略 */
  onPluginProviderLookup?(pluginId: string, name: string): void;
  /** 用户定义的工作流（生产为 workflows.json 注册表），orchestrator 会话 spawn 时读取清单；缺省为空 */
  listWorkflows?(): Promise<readonly Workflow[]>;
  /** fynvra_config 背后的配置宿主（生产为 createConfigHost）；缺省时该工具的调用一律失败 */
  config?: {
    invoke(method: string, input: unknown, signal: AbortSignal): Promise<HostCallResult>;
  };

  /** 项目记忆桥；缺省时会话不带记忆，memory 调用一律失败 */
  memory?: AgentHostMemoryBridge;
  /** 内置开发预览浏览器桥；缺省时 browser 调用一律失败 */
  browser?: {
    invoke(
      workspaceId: string,
      method: string,
      input: unknown,
      signal: AbortSignal
    ): Promise<HostCallResult>;
  };
  /**
   * 删除带 worktree 的会话前删掉它的 worktree 与分支（生产为 OrchestrationService.removeSessionWorktree）；
   * 失败时会话保留。缺省只删注册表记录
   */
  removeWorktree?(session: StoredSession, force: boolean): Promise<IpcResult>;
  workerOptions?: Pick<
    WorkerClientOptions,
    'readyTimeoutMs' | 'maxRestarts' | 'restartWindowMs' | 'restartDelayMs'
  >;
  log?(level: LogLevel, message: string): void;
  now?(): number;
  newId?(): string;
}

export interface CreateSessionInput {
  workspaceId: string;
  roleId: string;
  model?: SessionModelRef;
  /** Main 内部（Bot 服务）用：会话归属的 Bot；IPC 入参不接受 */
  bot?: SessionBotRef;
  /** Main 内部用：固定标题（不再按第一条消息自动取名）；IPC 入参不接受 */
  title?: string;
}

export interface SetModelInput {
  sessionId: string;
  model: SessionModelRef;
}

export interface SetApprovalModeInput {
  sessionId: string;
  mode: ApprovalMode;
}

export interface SetPlanModeInput {
  sessionId: string;
  enabled: boolean;
}

export interface RespondApprovalInput {
  sessionId: string;
  requestId: string;
  decision: ApprovalDecision;
}

/** 旁路观察者（桌面通知用）：拿到的与推给 Renderer 的 sessions:event / sessions:approval-request 相同 */
export interface SessionObserver {
  event?(envelope: SessionEventEnvelope): void;
  approval?(request: ApprovalRequest): void;
  /** Main-only scheduling signals; automatic prompts do not emit `prompt`. */
  activity?(sessionId: string, action: 'prompt' | 'abort' | 'idle' | 'resume'): void;
}

/** AgentHost（§9.5）加上 sessions IPC 用到的会话操作 */
export interface AgentHostService extends AgentHost {
  /**
   * 派发出的 worker 会话以 Run 的主 agent 会话为 parentSessionId（launcher 入参只有 runId，
   * 此时 Dispatch 也还没写入）；由 orchestration 接线时注入，之前不设 parentSessionId。
   */
  setCoordinatorLookup(f: (workspaceId: string, runId: string) => string | undefined): void;
  /** 主 agent 会话是否还有未完成的编排任务（摘要的 awaitingWorkers）；由 orchestration 接线时注入 */
  setActiveWorkLookup(f: (sessionId: string) => boolean): void;
  /** 模型是否支持该思考档位（不支持推理的模型只接受 off） */
  checkThinking(ref: ModelRef, thinking: ThinkingLevel): Promise<IpcResult<object>>;
  start(): void;
  /** Push updated `agy` CLI configuration to the running worker (no-op when worker is stopped). */
  syncAgyConfig(): void;
  /** 将最新的 `pi` CLI 可执行文件路径同步给运行中的 Agent Worker */
  syncPiUltraConfig(): void;
  /** 关闭 worker（先让它关闭全部会话）并落盘注册表 */
  shutdown(timeoutMs: number): Promise<void>;
  list(workspaceId: string): SessionSummary[];
  create(input: CreateSessionInput): Promise<IpcResult<{ session: SessionSummary }>>;
  /** 带 worktree 的会话一并删 worktree 与分支；有未合并的改动时只在 `force` 时删，运行中拒绝 */
  remove(sessionId: string, force?: boolean): Promise<IpcResult>;
  /** 会话本身是否在运行（同 remove 的拒绝口径）；删除前预查用 */
  isSessionBusy(sessionId: string): boolean;
  /**
   * 发消息（首次使用时先在 worker 里 spawn）。images 是用户粘贴的图片，只来自 sessions:prompt；
   * 编排侧（任务书、打回反馈）只发文本。还没有标题的会话取这条的文本作标题，只有图片的消息不占用这次机会
   */
  prompt(sessionId: string, text: string, images?: ChatImage[]): Promise<IpcResult>;
  /**
   * Automatic continuation: never queues behind a user turn or revives an archived session.
   * images（渠道插件附件）与 prompt 走同一条投递路径。
   */
  promptWhenIdle(
    sessionId: string,
    text: string,
    images?: ChatImage[]
  ): Promise<IpcResult<{ delivered: boolean }>>;
  /**
   * 会话守护的自动恢复：只接受 `error`（`fromIdle` 时也接受被守护自己中止的 `idle`）；
   * 已归档、运行中、等审批、需要上下文恢复的一律不发，用户的操作优先。发出后通知 `resume` 活动
   */
  resumeAfterInterruption(
    sessionId: string,
    text: string,
    options?: { fromIdle?: boolean }
  ): Promise<IpcResult<{ delivered: boolean }>>;
  /** Same as prompt, but while running the message steers the current turn (only from sessions:steer) */
  steer(sessionId: string, text: string, images?: ChatImage[]): Promise<IpcResult>;
  retryCompaction(sessionId: string): Promise<IpcResult>;
  /** Manual compaction of an idle session: ACK on acceptance, the worker result settles it; Stop cancels. */
  compact(sessionId: string): Promise<IpcResult>;
  /** 撤回运行中以 steer 排队、尚未被模型读到的输入，返回原文；会话不在 worker 里时为空 */
  takeBackQueued(sessionId: string): Promise<IpcResult<{ texts: string[] }>>;
  abort(sessionId: string): Promise<IpcResult>;
  history(sessionId: string): Promise<
    IpcResult<{
      messages: ChatMessage[];
      contextRecovery?: ContextRecoveryHint;
      contextRuntime?: ContextRuntimeSnapshot;
      /** Read-start watermark for disk hints; actual runtime snapshots retain their live seq. */
      contextRuntimeSeq?: number;
    }>
  >;
  respondApproval(input: RespondApprovalInput): Promise<IpcResult>;
  /**
   * 为刚正常结束的一轮生成一条输入框灰字建议（`roundId` = settled 事件的会话级 seq）。
   * 只接受当前空闲、未归档、没有待审批的会话；同一轮只请求一次（含空结果），并发有界，
   * 失败 / 超时 / 旧轮 / 旧 generation 一律返回空建议，不影响主对话
   */
  suggestReply(input: {
    sessionId: string;
    roundId: number;
  }): Promise<IpcResult<{ suggestion: ReplySuggestion | null }>>;
  /** 计算指定 Bot 运行时应使用的桌面模型、群模型与来源 */
  botModelFor(input: { botId: string; group?: boolean }): Promise<IpcResult<BotModelInfo>>;
  /** 标记指定 Bot 已加载的会话需要按最新配置重新加载（不打断运行中会话），并同步群会话审批档位 */
  refreshBot(botId: string): Promise<void>;
  /**
   * 换会话的模型 / 思考档位：解析成功后更新记录（落 sessions.json），会话在 worker 里时发 set-model，
   * 下一次 prompt 起生效。运行中拒绝；解析失败返回可读错误，记录不变。
   */
  setModel(input: SetModelInput): Promise<IpcResult<{ session: SessionSummary }>>;
  /** 启用且有 key 的服务与模型，每个模型带 worker 按 pi 目录给出的思考档位；传 workspaceId 时带上次用过的模型 */
  modelOptions(input: { workspaceId?: string }): Promise<IpcResult<ModelOptions>>;
  /**
   * 换会话的审批档位：更新记录（落 sessions.json），会话在 worker 里时发 set-approval-mode。
   * 运行中也可以切（即时生效，这是与换模型的区别）；会话还没在 worker 里时只改记录，下次 spawn 用新值。
   */
  setApprovalMode(input: SetApprovalModeInput): Promise<IpcResult<{ session: SessionSummary }>>;
  /**
   * 开关会话的计划模式（不分角色）：更新记录（落 sessions.json，只在开启时带字段），会话在 worker 里时发 set-plan-mode。
   * 运行中也可以切；派发出的 worker 会话拒绝。会话还没在 worker 里时只改记录，下次 spawn 用新值。
   */
  setPlanMode(input: SetPlanModeInput): Promise<IpcResult<{ session: SessionSummary }>>;
  /** 「危险操作需要确认」改了：发给 worker 里所有会话立即生效，缓存的 spawn spec 一并改掉 */
  setConfirmDangerousActions(enabled: boolean): void;
  /** 窗口重新获得焦点：重读未归档会话目录的分支（节流），有变化的工作区广播 sessions:changed */
  refreshBranches(): void;
  /** 会话的 IPC 视图；不存在时 undefined */
  get(sessionId: string): SessionSummary | undefined;
  /** 订阅推给 Renderer 的会话事件与审批请求；观察者抛异常只记日志，不影响推送。返回取消订阅 */
  observe(observer: SessionObserver): () => void;
  /**
   * 独立的文本补全：发 complete-text 给 agent worker 并等 text-completed；
   * 超时、worker 崩溃或退出都结算为失败，永不抛异常
   */
  completeText(input: CompleteTextInput): Promise<TextCompletedResult>;
  /**
   * Main 内部（Bot 定时任务）用：开启期间该会话收到的审批请求自动以 deny 拒绝，
   * 不推给 Renderer 也不通知旁路观察者；关闭后恢复正常审批。
   */
  setUnattended(sessionId: string, enabled: boolean): void;
}

interface PendingCompactionRecovery {
  requestId: string;
  phase: 'loading' | 'requested';
  cancelled: boolean;
  /** Manual compaction shares the recovery slot (mutual exclusion, Stop, result settlement). */
  manual?: boolean;
}

/** Main 侧每个会话的运行态（不落盘） */
interface LiveSession {
  contextRuntime?: ContextRuntimeSnapshot;
  contextRuntimeSeq?: number;
  recovery?: PendingCompactionRecovery;
  /** 最近一次 spawn 用的 generation；0 表示还没 spawn 过 */
  generation: number;
  /** spawn-session 已交给当前 worker 进程，且没有关闭 / 失败 */
  spawned: boolean;
  /** 所属 Bot 配置已变更：下次空闲发起新回合时按最新配置重新 spawn */
  botConfigStale?: boolean;
  /** worker 崩溃时它在 worker 里：重启后重新 spawn */
  respawn: boolean;
  /** 最近一次 spawn 的参数（含 API key，只在 Main 内存里），崩溃重启时原样重发 */
  spec: SpawnSessionSpec | null;
  /** spec.model 对应的设置里的服务 id 与模型 id：探测到窗口后据此找要更新的会话 */
  modelRef?: ModelRef;
  /** 探测到新窗口时会话正忙：等这一轮结束再发 set-model */
  modelPushPending?: boolean;
  /** 当前 generation 已转发的最大 worker seq */
  workerSeq: number;
  /** 推给 Renderer 的会话级 seq：跨 generation 单调递增，Renderer 的「过期 seq 丢弃」在重启后依然成立 */
  sessionSeq: number;
  /** Warnings preserve suggestion validity but still participate in ordered delivery. */
  activitySeq: number;
  running: boolean;
  /** 还在途的 prompt（spawn / 发出之前）：这期间不能换模型，否则 spawn 用的还是旧模型 */
  prompting: number;
  /** Invalidates an automatic prompt when a user prompt/abort arrives during spawn. */
  activity: number;
  transcript: Transcript | null;
  /** 进行中的 host 调用：`<generation>:<callId>` → 中止器 */
  calls: Map<string, AbortController>;
  /** Bound lazily after initial dispatch registration, retained for the entire run */
  workerHost: WorkerHost | null;
  /** 插话可能仍在送往 Worker 的途中，不能依赖先到的空闲事件回收这一轮。 */
  workerRelease?: 'reported' | 'follow-up';
  releasing?: Promise<void>;
  interruption?: string;
  lastError?: string;
  /** lastError 来自模型请求（error 事件 source === 'model'） */
  lastErrorFromModel?: boolean;
  /** Invalidates queued fresh-attempt feedback on explicit stop/removal/crash */
  roundEpoch: number;
  /** Invalidates requests waiting to spawn when abandoned-worker cleanup explicitly clears error. */
  cleanupEpoch?: number;
  /** 最近一次正常结束（非 aborted）的 agent_settled 的会话级 seq；新一轮开始 / 换模型时清 0 */
  lastSettledSeq: number;
  /** 当前 generation 里正常结束的回合数：与 worker 同步计数，用于双重核对轮次 */
  settledRounds: number;
  /** 最近一次已发起建议请求的 settled 轮次：同一轮不再请求（含空结果 / 失败） */
  suggestedRound: number;
}

interface PendingApproval {
  sessionId: string;
  generation: number;
  expiresAt: number;
}

interface PendingSuggestion {
  sessionId: string;
  generation: number;
  roundId: number;
  /** worker 侧的回合计数，回包必须原样带回 */
  round: number;
  timer: ReturnType<typeof setTimeout>;
  resolve(result: Result<{ suggestion: ReplySuggestion | null }>): void;
}

type Result<T extends object = object> = IpcResult<T>;

const NO_ORCHESTRATION_HOST =
  'orchestration is not wired yet: this build has no OrchestrationHost for this session, so orchestration tools cannot run';
const NO_WORKER_HOST =
  'this session has no coordinator: it was not dispatched by an orchestrator, or the worker host is not wired yet';

/** 家目录下的凭据目录与文件：group 档位不可读写 */
const HOME_SECRET_PATHS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  join('.config', 'gh'),
  join('.config', 'gcloud'),
  '.git-credentials',
  '.netrc',
  '.npmrc',
  '.pypirc',
  // 其他编码助手的配置与凭据（auth.json 里有 API key 明文）
  '.pi',
  '.codex',
  '.claude',
];

/**
 * group 档位禁止读写的绝对路径：Fynvra userData（agentDir 的上级）、pi agentDir（含 auth.json）、家目录下的凭据，
 * 以及导入服务商时已知的第三方凭据位置（含 PI_CODING_AGENT_DIR 指向的目录）
 */
export function groupSensitivePaths(
  agentDir: string,
  options?: { home?: string; env?: Readonly<Record<string, string | undefined>> }
): string[] {
  const home = options?.home ?? homedir();
  const env = options?.env ?? process.env;
  return [
    dirname(agentDir),
    agentDir,
    ...HOME_SECRET_PATHS.map((name) => join(home, name)),
    ...Object.values(locateImportSources(home, env)),
  ];
}

const TITLE_MAX_CHARS = 60;

const DESCRIBE_TIMEOUT_MS = 15_000;
/** complete-text：worker 自己按 timeoutMs 中止，Main 多等这么久再判超时 */
const COMPLETE_TEXT_GRACE_MS = 5_000;
/** 等记忆桥给出 spawn 记忆的上限：超时当没有记忆，不挡会话启动 */
const MEMORY_SPEC_TIMEOUT_MS = 5_000;
/** take-back-queued 等 worker 回答的上限；超时当失败，迟到的结果丢弃 */
const TAKE_BACK_TIMEOUT_MS = 10_000;
/** 建议请求的总上限：worker 自己 8 s 超时，这里多留一点收尾时间 */
const SUGGESTION_TIMEOUT_MS = 10_000;
/** 等 worker 关完会话的上限：到时不再等，清理照常继续 */
const DISPOSE_ACK_TIMEOUT_MS = 5_000;
/** 同时最多几条建议请求：辅助功能不能与主对话争资源 */
const MAX_CONCURRENT_SUGGESTIONS = 2;
/** dispatch_task 认不出模型时错误里最多列出的可选模型数 */
const MODEL_OPTIONS_SHOWN = 30;

/**
 * Main 侧的 agent 会话管理：
 * - 托管一个 agent worker 进程（workerClient：fork、ready 握手、崩溃重启）；
 * - 会话注册表在 sessions.json，正文在 pi jsonl；会话首次使用时才在 worker 里 spawn（新 generation）；
 * - worker 事件已由 workerClient 收窄，这里再丢弃过期 generation / 重复 seq，改写为会话级 seq 后推给 Renderer；
 * - 编排 / worker 工具的 host-invoke 交给注入的 OrchestrationHost / WorkerHost 工厂执行；
 * - 审批门的 approval-request 记为待审批并推给 Renderer，respondApproval 只回给提出请求的 generation；
 * - worker 崩溃后 generation+1 重新 spawn 崩溃前的会话，进行中的回合按中止处理。
 */
export function createAgentHost(deps: AgentHostDeps): AgentHostService {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? randomUUID;
  const log = deps.log ?? defaultLog;
  const resolveResources =
    deps.resolveResources ??
    (async (): Promise<RoleResources> => ({ skills: [], mcpServers: [], warnings: [] }));
  const resolveShellPath = deps.resolveShellPath ?? (async () => undefined);
  const resolveCompactionStrategy =
    deps.resolveCompactionStrategy ?? (() => 'magic-context' as const);
  const describeTimeoutMs = deps.describeTimeoutMs ?? DESCRIBE_TIMEOUT_MS;
  const live = new Map<string, LiveSession>();
  const approvals = new Map<string, PendingApproval>();
  /** 处于无人值守模式（自动拒绝审批且不推给 Renderer）的会话 id */
  const unattendedSessions = new Set<string>();
  /** 在途的建议请求：requestId → 结算；同时用它限制并发并丢弃旧回包 */
  const suggestions = new Map<string, PendingSuggestion>();
  /** 等 worker 回执 session-disposed 的结算：`${sessionId}:${generation}` → resolve */
  const disposals = new Map<string, () => void>();
  let suggestionSeq = 0;
  let recoverySeq = 0;
  /** 相同目录与服务声明的能力可复用，键由 capabilityKey 生成。 */
  const capabilities = new Map<string, ModelThinkingCapability>();
  /** 等 worker 回答的 describe-models：requestId → 结算 */
  const describing = new Map<string, (result: ModelsDescribedResult) => void>();
  let describeSeq = 0;
  /** 等 worker 回答的 complete-text：requestId → 结算 */
  const completing = new Map<string, (result: TextCompletedResult) => void>();
  let completeSeq = 0;
  /** 等 worker 回答的 take-back-queued：requestId → 结算（带会话与 generation，过期回包丢弃） */
  const takingBack = new Map<
    string,
    { sessionId: string; generation: number; settle(result: IpcResult<{ texts: string[] }>): void }
  >();
  let takeBackSeq = 0;
  let orchestrationHostFor: (
    coordinatorSessionId: string,
    workspaceId: string
  ) => OrchestrationHost | null = () => null;
  let workerHostFor: (sessionId: string) => WorkerHost | null = () => null;
  let coordinatorOf: (workspaceId: string, runId: string) => string | undefined = () => undefined;
  let hasActiveWork: (sessionId: string) => boolean = () => false;

  const observers = new Set<SessionObserver>();
  const failureListeners = new Set<() => void>();
  const roundWaiters = new Set<() => void>();
  /** Removable queue entries preserve ordering when a waiting call is cancelled. */
  const roundQueue = new Map<string, Set<symbol>>();

  const wakeRounds = () => {
    for (const wake of [...roundWaiters]) wake();
  };
  function announceFailure(sessionId: string): void {
    for (const listener of failureListeners) {
      try {
        listener();
      } catch (error) {
        log('warn', `session ${sessionId} failure listener: ${errorMessage(error)}`);
      }
    }
  }
  function interrupted(sessionId: string, state: LiveSession, reason: string): void {
    state.interruption = reason;
    state.roundEpoch += 1;
    wakeRounds();
    announceFailure(sessionId);
  }

  const client = createWorkerClient({
    fork: deps.fork,
    onEvent: (event) => handleEvent(event),
    onStarted: () => {
      // 重启间隙仍可校验已有选择；新进程就绪前丢弃上个 worker 的目录快照。
      capabilities.clear();
      syncAgyConfig();
      syncPiUltraConfig();
      respawnSessions();
    },
    onCrash: ({ code, reason, willRestart }) =>
      handleCrash(reason ? `${code}, ${reason}` : String(code), willRestart),
    log,
    ...deps.workerOptions,
  });

  function syncAgyConfig(): void {
    if (!deps.agy) return;
    if (client.state !== 'starting' && client.state !== 'ready') return;
    const binaryPath = deps.agy.binaryPath();
    send({
      type: 'set-agy-config',
      ...(binaryPath ? { binaryPath } : {}),
      models: [...deps.agy.offeredModels()],
    });
  }

  function syncPiUltraConfig(): void {
    if (!deps.piUltra) return;
    if (client.state !== 'starting' && client.state !== 'ready') return;
    const binaryPath = deps.piUltra.binaryPath();
    send({
      type: 'set-pi-ultra-config',
      ...(binaryPath ? { binaryPath } : {}),
    });
  }

  function liveOf(sessionId: string): LiveSession {
    let state = live.get(sessionId);
    if (!state) {
      state = {
        generation: 0,
        spawned: false,
        respawn: false,
        spec: null,
        workerSeq: 0,
        sessionSeq: 0,
        activitySeq: 0,
        running: false,
        prompting: 0,
        activity: 0,
        transcript: null,
        calls: new Map(),
        workerHost: null,
        roundEpoch: 0,
        lastSettledSeq: 0,
        settledRounds: 0,
        suggestedRound: 0,
      };
      live.set(sessionId, state);
    }
    return state;
  }

  /** identity 是会话的当前 generation，且会话仍在 worker 里 */
  function currentOf(identity: SessionIdentity): LiveSession | undefined {
    const state = live.get(identity.sessionId);
    return state?.spawned && state.generation === identity.generation ? state : undefined;
  }

  function identityOf(sessionId: string, state: LiveSession): SessionIdentity {
    return { sessionId, generation: state.generation };
  }

  function changed(workspaceId: string): void {
    deps.broadcast(IPC_CHANNELS.SESSIONS_CHANGED, workspaceId);
  }

  /** 带上缓存里 cwd 的分支（没读过或不是 git 目录时不带），以及主 agent 是否还有 worker 在跑 */
  function withBranch(summary: SessionSummary): SessionSummary {
    const branch = deps.branches?.get(summary.cwd);
    const awaiting = hasActiveWork(summary.id);
    if (!branch && !awaiting) return summary;
    return {
      ...summary,
      ...(branch ? { branch } : {}),
      ...(awaiting ? { awaitingWorkers: true as const } : {}),
    };
  }

  /** IPC 视图：去掉内部字段，带上分支 */
  function summaryOf(stored: StoredSession): SessionSummary {
    const state = live.get(stored.id);
    return withBranch({
      ...toSummary(stored),
      ...(state?.contextRuntime
        ? { contextRuntime: state.contextRuntime, contextRuntimeSeq: state.contextRuntimeSeq }
        : {}),
    });
  }

  /**
   * 在后台重读这些目录的分支；分支有变化的目录所属的工作区各广播一次 sessions:changed，Renderer 重拉列表拿到新分支。
   * 读到的与缓存相同就不广播，重拉列表时的重读又落在节流窗口里，所以不会循环。
   */
  function rereadBranches(cwds: Iterable<string>, force = false): void {
    const branches = deps.branches;
    if (!branches) return;
    void branches
      .refresh(cwds, { force })
      .then((moved) => {
        if (moved.length === 0) return;
        const cwdsMoved = new Set(moved);
        const workspaceIds = new Set(
          deps.store
            .all()
            .filter((session) => cwdsMoved.has(session.cwd))
            .map((session) => session.workspaceId)
        );
        for (const workspaceId of workspaceIds) changed(workspaceId);
      })
      .catch((error: unknown) => log('warn', `读取会话分支失败：${errorMessage(error)}`));
  }

  function tellObservers(notify: (observer: SessionObserver) => void): void {
    for (const observer of observers) {
      try {
        notify(observer);
      } catch (error) {
        log('warn', `会话观察者出错：${errorMessage(error)}`);
      }
    }
  }

  function setStatus(sessionId: string, status: SessionStatus): void {
    wakeRounds();
    const stored = deps.store.get(sessionId);
    if (!stored || stored.status === status) return;
    deps.store.update(sessionId, { status, updatedAt: now() });
    changed(stored.workspaceId);
    if (status === 'idle') tellObservers((observer) => observer.activity?.(sessionId, 'idle'));
  }

  /** 推一条事件给 Renderer（同时进 transcript），seq 改写为会话级 */
  function deliver(sessionId: string, state: LiveSession, event: FynvraSessionEventBody): void {
    state.transcript?.append(event);
    state.sessionSeq += 1;
    if (!['warning', 'context_runtime', 'compaction', 'retry'].includes(event.type))
      state.activitySeq = state.sessionSeq;
    if (event.type === 'context_runtime') {
      state.contextRuntime = event.snapshot;
      state.contextRuntimeSeq = state.sessionSeq;
      // prober 自带去重：重复的快照不会重复请求。窗口来自设置时也探测：条目可能缺最大输出（只补缺失的）
      if (event.snapshot.context.windowSource !== 'catalog' && state.modelRef)
        probeModelLimits(state.modelRef);
    }
    const envelope: SessionEventEnvelope = {
      sessionId,
      event: { ...event, seq: state.sessionSeq } as FynvraSessionEvent,
    };
    deps.broadcast(IPC_CHANNELS.SESSIONS_EVENT, envelope);
    tellObservers((observer) => observer.event?.(envelope));
  }

  /** 会话不再在 worker 里：中止它进行中的 host 调用，作废待审批请求，丢弃建议 */
  function detach(sessionId: string, state: LiveSession): void {
    state.spawned = false;
    state.botConfigStale = false;
    state.workerRelease = undefined;
    state.contextRuntime = undefined;
    state.contextRuntimeSeq = undefined;
    state.recovery = undefined;
    state.running = false;
    state.lastSettledSeq = 0;
    state.suggestedRound = 0;
    cancelSuggestions(sessionId, false);
    for (const controller of state.calls.values()) controller.abort();
    state.calls.clear();
    for (const [requestId, pending] of approvals) {
      if (pending.sessionId === sessionId) approvals.delete(requestId);
    }
    for (const pending of [...takingBack.values()]) {
      if (pending.sessionId === sessionId)
        pending.settle(fail(translate('agent.workerUnavailable')));
    }
  }

  function send(command: AgentCommand): boolean {
    return client.send(command);
  }

  /** 结算一条建议请求：删表、清定时器，只结算一次 */
  function settleSuggestion(
    requestId: string,
    result: Result<{ suggestion: ReplySuggestion | null }>
  ): void {
    const pending = suggestions.get(requestId);
    if (!pending) return;
    suggestions.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  /**
   * 丢弃一个会话所有在途建议：立即结算为空（不阻塞调用方），并让 worker 中止请求。
   * 会话关闭 / 崩溃时 notifyWorker 为 false（worker 进程已经不在了）
   */
  function cancelSuggestions(sessionId: string, notifyWorker: boolean): void {
    for (const [requestId, pending] of suggestions) {
      if (pending.sessionId !== sessionId) continue;
      const command: AgentCommand = {
        type: 'cancel-suggestion',
        identity: { sessionId, generation: pending.generation },
        requestId,
      };
      if (notifyWorker) send(command);
      settleSuggestion(requestId, { ok: true, suggestion: null });
    }
  }

  /** 新轮 / 换模型 / 停止 / 删除：旧轮的建议不能再出现 */
  function invalidateSuggestion(sessionId: string, state: LiveSession): void {
    state.lastSettledSeq = 0;
    state.suggestedRound = 0;
    cancelSuggestions(sessionId, state.spawned);
  }

  function spawnWith(sessionId: string, state: LiveSession, spec: SpawnSessionSpec): boolean {
    state.generation += 1;
    state.workerRelease = undefined;
    state.releasing = undefined;
    state.workerSeq = 0;
    // worker 里的回合计数从 0 重新开始，Main 同步重置（建议请求的 round 要两边一致）
    state.settledRounds = 0;
    state.lastSettledSeq = 0;
    state.suggestedRound = 0;
    state.spec = spec;
    state.botConfigStale = false;
    state.spawned = send({ type: 'spawn-session', identity: identityOf(sessionId, state), spec });
    return state.spawned;
  }

  /**
   * 按会话解析对应的 Role：
   * - Bot 会话优先读取 Bot 自己的独立配置（使历史会话自动切换为 Bot 独立配置）；
   * - 已加载旧会话且 Bot 已被删除时，按 `stored.roleId` 回退角色表以继续旧会话，仍取不到则返回只读错误；
   * - 新建会话或非 Bot 会话按对应来源校验，不跨源误用。
   */
  async function roleForSession(
    target: Pick<StoredSession, 'roleId' | 'bot'>,
    fallbackRoleOnDeletedBot: boolean
  ): Promise<Result<{ role: Role }>> {
    if (target.bot) {
      let botRole: Role | undefined;
      try {
        botRole = await deps.botRoles?.get(target.bot.id);
      } catch (error) {
        return fail(errorMessage(error));
      }
      if (botRole) return { ok: true, role: botRole };
      if (fallbackRoleOnDeletedBot) {
        try {
          const fallback = await deps.roles.get(target.roleId);
          if (fallback) return { ok: true, role: fallback };
        } catch (error) {
          return fail(errorMessage(error));
        }
        return fail(translate('bots.deletedSessionReadOnly'));
      }
      return fail(translate('bots.notFound'));
    }
    let role: Role | undefined;
    try {
      role = await deps.roles.get(target.roleId);
    } catch (error) {
      return fail(errorMessage(error));
    }
    if (!role) return fail(translate('agent.roleNotFound', { id: target.roleId }));
    return { ok: true, role };
  }

  async function buildSpec(
    stored: StoredSession
  ): Promise<Result<{ spec: SpawnSessionSpec; ref: ModelRef }>> {
    try {
      const { profile } = stored;
      if (isLegacySessionProfile(profile)) return fail(translate('agent.legacyProfileReadOnly'));
      const roleResult = await roleForSession(stored, true);
      if (!roleResult.ok) return roleResult;
      const { role } = roleResult;
      const resolved = await deps.models.resolve(stored.model ?? modelRefOf(role));
      if (!resolved.ok) return resolved;
      if (profile !== undefined && resolved.model.api === AGY_API_ID) {
        return fail(translate('agy.profileForbidden'));
      }
      if (profile !== undefined && resolved.model.api === PI_ULTRA_API_ID) {
        return fail(translate('piUltra.profileForbidden'));
      }
      const resources: RoleResources = await resolveResources(role);
      for (const warning of resources.warnings) log('warn', `session ${stored.id}: ${warning}`);
      const roles = role.tools === 'orchestrator' ? roleOptions(await deps.roles.list()) : [];
      const workflows = role.tools === 'orchestrator' ? await workflowOptions(stored.id) : [];
      const shellPath = await resolveShellPath();
      const networkProxy = deps.resolveNetworkProxy?.();
      const webFetchAllowLoopback = deps.resolveWebFetchAllowLoopback?.() === true;
      const confirmDangerousActions = deps.resolveConfirmDangerousActions?.() === true;
      const pluginProviders = resources.plugins?.length
        ? await pluginProvidersFor(stored.id)
        : undefined;
      const compactionStrategy = resolveCompactionStrategy();
      const compactionThresholdTokens = compactionThresholdTokensOf({
        compactionThresholdTokens: deps.resolveCompactionThresholdTokens?.(),
      });
      // 普通目录（无 git）的工作区编排原地进行：提示词按此追加说明、换 worker 契约；
      // git 工作区里用不了 worktree 而原地派发的 worker 没有 worktree，也按原地契约
      const inPlace =
        deps.workspaces.get(stored.workspaceId)?.vcs === 'none' ||
        (stored.dispatchId !== undefined && stored.worktreeId === undefined);
      const attachmentsDir = deps.attachments?.dirOf(stored.id);
      // 档位会话一律不带记忆（worker 与 agent-runtime 另有拦截）
      const memory = profile ? undefined : await memorySpecFor(stored);
      return {
        ok: true,
        ref: resolved.ref,
        spec: {
          // 审批门按会话自己的档位建（创建时取自角色，之后可能被用户切过）
          role: { ...role, approvalMode: stored.approvalMode },
          cwd: stored.cwd,
          sessionFile: sessionFilePath(deps.agentDir, stored.id),
          ...(attachmentsDir ? { attachmentsDir } : {}),
          model: resolved.model,
          skills: resources.skills,
          ...(resources.instructionFile ? { instructionFile: resources.instructionFile } : {}),
          mcpServers: resources.mcpServers,
          ...(resources.plugins?.length ? { plugins: resources.plugins } : {}),
          ...(resources.plugins?.length && resources.pluginRefs?.length
            ? { pluginRefs: resources.pluginRefs }
            : {}),
          ...(pluginProviders ? { pluginProviders } : {}),
          worker: stored.dispatchId !== undefined,
          roles,
          ...(workflows.length > 0 ? { workflows } : {}),
          ...(networkProxy ? { networkProxy } : {}),
          ...(webFetchAllowLoopback ? { webFetchAllowLoopback: true as const } : {}),
          ...(confirmDangerousActions ? { confirmDangerousActions: true as const } : {}),
          ...(shellPath ? { shellPath } : {}),
          compactionStrategy,
          compactionTimeoutMs: compactionTimeoutMsOf({
            compactionTimeoutMs: deps.resolveCompactionTimeoutMs?.(),
          }),
          ...(compactionThresholdTokens !== undefined ? { compactionThresholdTokens } : {}),
          ...(inPlace ? { inPlace: true } : {}),
          // 计划模式按会话记录，不分角色：派发出的 worker 会话永远不带
          ...(stored.planMode === true && stored.dispatchId === undefined
            ? { planMode: true }
            : {}),

          ...(profile === 'group'
            ? {
                profile,
                groupSensitivePaths: groupSensitivePaths(deps.agentDir),
              }
            : {}),
          ...(memory ? { memory } : {}),
        },
      };
    } catch (error) {
      return fail(translate('agent.startFailed', { error: errorMessage(error) }));
    }
  }

  /**
   * 桌面 Bot 会话（`session.bot` 有值且没有 `bot.chat`）的记忆归属该 Bot 的私有工作区（还没有就懒创建），
   * 不再使用会话所在的工作区；普通会话与群会话保持原 workspaceId。
   */
  async function resolveMemoryWorkspaceId(stored: StoredSession): Promise<string | undefined> {
    if (!stored.bot || stored.bot.chat !== undefined || stored.profile !== undefined) {
      return stored.workspaceId;
    }
    const current = deps.workspaces.get(stored.workspaceId);
    if (current?.botId === stored.bot.id) return current.id;
    const found = deps.workspaces.findByBotId?.(stored.bot.id);
    if (found) return found.id;
    if (!isValidBotId(stored.bot.id) || !deps.workspaces.ensureForBot) return undefined;
    return (await deps.workspaces.ensureForBot(stored.bot.id, stored.bot.id)).id;
  }

  async function resolveMemoryCaller(stored: StoredSession): Promise<MemoryCaller | undefined> {
    const workspaceId = await resolveMemoryWorkspaceId(stored);
    if (!workspaceId) return undefined;
    return {
      sessionId: stored.id,
      workspaceId,
      ...(stored.dispatchId !== undefined ? { dispatchId: stored.dispatchId } : {}),
      ...(stored.profile !== undefined ? { profile: stored.profile } : {}),
      ...(stored.title ? { title: stored.title } : {}),
    };
  }

  /** 会话要注入的记忆；桥抛错、超时或给出坏形状都当没有记忆，只记日志，绝不挡会话启动 */
  async function memorySpecFor(stored: StoredSession): Promise<SpawnMemorySpec | undefined> {
    const bridge = deps.memory;
    if (!bridge) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const caller = await resolveMemoryCaller(stored);
      if (!caller) return undefined;
      const spec = await Promise.race([
        bridge.specFor(caller),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`timed out after ${MEMORY_SPEC_TIMEOUT_MS} ms`)),
            MEMORY_SPEC_TIMEOUT_MS
          );
        }),
      ]);
      if (!spec || typeof spec.index !== 'string' || typeof spec.write !== 'boolean') {
        return undefined;
      }
      return { index: spec.index.slice(0, MEMORY_INDEX_MAX_CHARS), write: spec.write };
    } catch (error) {
      log('warn', `session ${stored.id}: project memory unavailable: ${errorMessage(error)}`);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 插件可见的模型服务；读不到时记 warning 并按不带处理（不让会话启动失败） */
  async function pluginProvidersFor(sessionId: string): Promise<PluginProviderSpec[] | undefined> {
    if (!deps.resolvePluginProviders) return undefined;
    try {
      return await deps.resolvePluginProviders();
    } catch {
      // 不带原始错误：读 providers.json 的解析错误可能引用文件片段（含 key）
      log('warn', `session ${sessionId}: model services for plugins unavailable`);
      return undefined;
    }
  }

  /** 工作流清单；读不到（如 workflows.json 损坏）时记 warning 并按空清单继续 */
  async function workflowOptions(sessionId: string): Promise<AgentWorkflowOption[]> {
    if (!deps.listWorkflows) return [];
    try {
      return (await deps.listWorkflows()).map((workflow) => ({
        id: workflow.id,
        name: workflow.name,
        ...(workflow.description ? { description: workflow.description } : {}),
        steps: workflow.steps.map((step) => ({ name: step.name, roleId: step.roleId })),
        summary: summarizeWorkflow(workflow.steps, (step) => `${step.name} [${step.roleId}]`),
      }));
    } catch (error) {
      log('warn', `session ${sessionId}: could not read workflows: ${errorMessage(error)}`);
      return [];
    }
  }

  async function providerViews(): Promise<readonly ModelProviderView[]> {
    return (await deps.providers?.list()) ?? [];
  }

  /**
   * dispatch_task 的 model 参数 → 设置里的模型：按 modelId（不区分大小写）或 providerId/modelId 匹配，
   * 只看启用且有 key 的服务。认不出或有歧义时报错并列出可选项（只有 id，不带 key）。
   */
  async function pickModel(wanted: string): Promise<Result<{ ref: ModelRef }>> {
    let views: readonly ModelProviderView[];
    try {
      views = await providerViews();
    } catch (error) {
      return fail(translate('providers.readFailed', { error: errorMessage(error) }));
    }
    const options = [
      ...views
        .filter((view) => view.enabled && view.hasApiKey)
        .flatMap((view) =>
          view.models.map((entry) => ({ providerId: view.id, modelId: entry.id }))
        ),
      ...(deps.agy?.enabled()
        ? deps.agy
            .offeredModels()
            .map((entry) => ({ providerId: AGY_PROVIDER_ID, modelId: entry.id }))
        : []),
      ...(deps.piUltra?.enabled()
        ? deps.piUltra
            .offeredModels()
            .map((entry) => ({ providerId: PI_ULTRA_PROVIDER_ID, modelId: entry.id }))
        : []),
    ];
    const key = wanted.trim().toLowerCase();
    const matches = options.filter(
      (option) =>
        option.modelId.toLowerCase() === key || qualifiedModelId(option).toLowerCase() === key
    );
    const [only] = matches;
    if (only && matches.length === 1) return { ok: true, ref: only };
    const listed = (matches.length > 1 ? matches : options).map(qualifiedModelId);
    const more =
      listed.length > MODEL_OPTIONS_SHOWN
        ? `, … (${listed.length - MODEL_OPTIONS_SHOWN} more)`
        : '';
    const shown = `${listed.slice(0, MODEL_OPTIONS_SHOWN).join(', ')}${more}`;
    if (matches.length > 1) {
      return fail(`model "${wanted}" is ambiguous; use providerId/modelId: ${shown}`);
    }
    return fail(
      listed.length > 0
        ? `unknown model "${wanted}"; available: ${shown}`
        : `unknown model "${wanted}"; no models are configured`
    );
  }

  /** 先校验再落盘。只有显式选档且能力未缓存时，才需向 worker 查询。 */
  async function resolveChoice(
    requested?: SessionModelRef,
    thinking = requested?.thinking,
    options?: { apiOnly?: boolean }
  ): ReturnType<ModelResolver['resolve']> {
    const choice = requested && { ...requested, thinking };
    const resolved = options
      ? await deps.models.resolve(choice, options)
      : await deps.models.resolve(choice);
    if (!resolved.ok || thinking === undefined) return resolved;
    const { model, ref } = resolved;
    // CLI 档位由解析器按本机授权目录校验。派发只给档位时，先选定默认模型再校验。
    if (model.api === AGY_API_ID || model.api === PI_ULTRA_API_ID) {
      return choice ? resolved : resolveChoice(ref, thinking, options);
    }
    const checked = await checkQuery(ref, queryOf(model), thinking);
    return checked.ok ? resolved : checked;
  }

  /** 查找模型在设置里的显示名（有配置时返回 name，读不到则 undefined） */
  async function findModelDisplayName(ref: ModelRef): Promise<string | undefined> {
    if (ref.providerId === AGY_PROVIDER_ID) {
      return deps.agy?.offeredModels().find((entry) => entry.id === ref.modelId)?.name;
    }
    if (ref.providerId === PI_ULTRA_PROVIDER_ID) {
      return deps.piUltra?.offeredModels().find((entry) => entry.id === ref.modelId)?.name;
    }
    try {
      const views = await providerViews();
      return views
        .find((view) => view.id === ref.providerId)
        ?.models.find((entry) => entry.id === ref.modelId)?.name;
    } catch {
      return undefined;
    }
  }

  /** 判断解析出的模型协议是否属于禁止用于群会话的本机 CLI */
  function isLocalCliApi(api: ResolvedModelSpec['api']): boolean {
    return api === AGY_API_ID || api === PI_ULTRA_API_ID;
  }

  /** 把模型引用与显示名拼成供 Bot 界面展示和同步使用的描述 */
  async function toBotResolvedModel(
    ref: ModelRef,
    thinking?: ThinkingLevel,
    fastMode?: boolean
  ): Promise<BotResolvedModel> {
    const base = sessionModelOf(ref, thinking, fastMode);
    const modelName = await findModelDisplayName(base);
    return {
      ...base,
      ...(modelName ? { modelName } : {}),
    };
  }

  /**
   * 按角色（或显式传入模型）算出该用的模型与来源：
   * 规则与会话创建一致：`explicit ?? modelRefOf(role)` → `resolveChoice` → `sessionModelOf`。
   */
  async function resolveRoleModel(
    role: Role,
    explicit?: SessionModelRef
  ): Promise<
    Result<{
      model: SessionModelRef;
      resolved: Extract<Awaited<ReturnType<ModelResolver['resolve']>>, { ok: true }>;
    }>
  > {
    const requested = explicit ?? modelRefOf(role);
    const resolved = await resolveChoice(requested);
    if (!resolved.ok) return resolved;
    return {
      ok: true,
      model: sessionModelOf(resolved.ref, requested?.thinking, resolved.model.fastMode),
      resolved,
    };
  }

  /**
   * 解析 Bot 的基础桌面模型：顺序 `config.model`（即 Bot 配置里选择的模型）→ 默认模型（`resolveDefault`）。
   * 若 `config.model` 解析失败（服务停用/删除或模型不可用），退回默认并附带 `warning` 说明，
   * 避免 Bot 因旧选择失效而建不出会话。
   */
  async function resolveBotBaseModel(role: Role): Promise<
    Result<{
      model: SessionModelRef;
      source: BotModelSource;
      resolved: Extract<Awaited<ReturnType<ModelResolver['resolve']>>, { ok: true }>;
      warning?: string;
    }>
  > {
    const configured = modelRefOf(role);
    if (!configured) {
      const resolved = await resolveChoice(undefined);
      if (!resolved.ok) return resolved;
      return {
        ok: true,
        model: sessionModelOf(resolved.ref, undefined, resolved.model.fastMode),
        source: 'default',
        resolved,
      };
    }
    const attempt = await resolveChoice(configured);
    if (attempt.ok) {
      return {
        ok: true,
        model: sessionModelOf(attempt.ref, configured.thinking, attempt.model.fastMode),
        source: 'bot',
        resolved: attempt,
      };
    }
    const selected = (await findModelDisplayName(configured)) ?? qualifiedModelId(configured);
    const fallbackResolved = await resolveChoice(undefined);
    if (!fallbackResolved.ok) return fallbackResolved;
    const fallbackModel = sessionModelOf(
      fallbackResolved.ref,
      undefined,
      fallbackResolved.model.fastMode
    );
    const actual = (await findModelDisplayName(fallbackModel)) ?? qualifiedModelId(fallbackModel);
    return {
      ok: true,
      model: fallbackModel,
      source: 'default',
      resolved: fallbackResolved,
      warning: translate('bots.modelUnavailableFallback', { selected, actual }),
    };
  }

  /**
   * 计算 Bot 应使用的桌面模型与群模型（规则唯一入口）：
   * 桌面模型顺序为 `config.model` → 默认；若为本机 CLI（agy / pi-ultra），
   * 群模型改为首个可用 API 模型并标记 groupFallback；group 为 true 且没有可用 API 模型时返回错误。
   */
  async function resolveBotModel(options: {
    role: Role;
    group?: boolean;
  }): Promise<IpcResult<BotModelInfo>> {
    const base = await resolveBotBaseModel(options.role);
    if (!base.ok) return base;
    const model = await toBotResolvedModel(base.model, base.model.thinking, base.model.fastMode);
    const warningPatch = base.warning ? { warning: base.warning } : {};
    if (!isLocalCliApi(base.resolved.model.api)) {
      return {
        ok: true,
        model,
        source: base.source,
        ...warningPatch,
        groupModel: model,
      };
    }
    const apiAttempt = await resolveChoice(undefined, undefined, { apiOnly: true });
    if (!apiAttempt.ok) {
      if (options.group) return apiAttempt;
      return {
        ok: true,
        model,
        source: base.source,
        ...warningPatch,
      };
    }
    const groupModel = await toBotResolvedModel(
      apiAttempt.ref,
      undefined,
      apiAttempt.model.fastMode
    );
    return {
      ok: true,
      model,
      source: base.source,
      ...warningPatch,
      groupModel,
      groupFallback: true,
    };
  }

  /** 计算指定 Bot 作为运行时应使用的桌面模型、群模型、来源与回退信息 */
  async function botModelFor(input: {
    botId: string;
    group?: boolean;
  }): Promise<IpcResult<BotModelInfo>> {
    let role: Role | undefined;
    try {
      role = await deps.botRoles?.get(input.botId);
    } catch (error) {
      return fail(errorMessage(error));
    }
    if (!role) return fail(translate('bots.notFound'));
    return resolveBotModel({
      role,
      group: input.group,
    });
  }

  /** Bot 配置变更后：把已加载会话标为过期（下次空闲发消息时重新加载），并同步群会话审批档位 */
  async function refreshBot(botId: string): Promise<void> {
    let botRole: Role | undefined;
    try {
      botRole = await deps.botRoles?.get(botId);
    } catch {
      botRole = undefined;
    }
    const touchedWorkspaces = new Set<string>();
    for (const stored of deps.store.all()) {
      if (stored.bot?.id !== botId) continue;
      const state = live.get(stored.id);
      if (state?.spawned) state.botConfigStale = true;
      if (
        stored.bot.chat !== undefined &&
        botRole &&
        stored.approvalMode !== botRole.approvalMode
      ) {
        deps.store.update(stored.id, { approvalMode: botRole.approvalMode });
        touchedWorkspaces.add(stored.workspaceId);
      }
    }
    for (const workspaceId of touchedWorkspaces) changed(workspaceId);
  }

  async function checkQuery(
    ref: ModelRef,
    query: ModelQuery,
    thinking: ThinkingLevel
  ): Promise<Result> {
    const name = qualifiedModelId(ref);
    const level = thinkingLevelName(thinking);
    if (
      !isStandardThinkingLevel(thinking) &&
      (!query.isRelay || !query.reasoningEfforts?.includes(level))
    ) {
      return fail(`model ${name} does not support thinking "${level}"`);
    }
    const described = await describeModels([query]);
    if (!described.ok) return described;
    const levels = described.models[0]?.thinkingLevels ?? [];
    if (levels.includes(thinking) || (levels.length === 0 && thinking === 'off'))
      return { ok: true };
    return fail(
      levels.length > 0
        ? `model ${name} does not support thinking "${level}"; supported: ${levels.map(thinkingLevelName).join(', ')}`
        : `model ${name} does not support thinking levels; omit thinking`
    );
  }

  async function checkThinking(ref: ModelRef, thinking: ThinkingLevel): Promise<Result> {
    const resolved = await resolveChoice(ref, thinking);
    return resolved.ok ? { ok: true } : resolved;
  }

  /** 问 worker（pi 内置目录）每个模型的思考档位；问过的从缓存取，结果与 queries 一一对应 */
  async function describeModels(
    queries: ModelQuery[]
  ): Promise<Result<{ models: ModelThinkingCapability[] }>> {
    const missing = new Map<string, ModelQuery>();
    for (const query of queries) {
      const key = capabilityKey(query);
      if (!capabilities.has(key)) missing.set(key, query);
    }
    if (missing.size > 0) {
      const asked = [...missing.values()];
      const answer = await askWorker(asked);
      if (!answer.ok) return answer;
      if (answer.models.length !== asked.length) {
        return fail(translate('agent.describeMismatch'));
      }
      asked.forEach((query, index) => {
        const capability = answer.models[index];
        if (capability) capabilities.set(capabilityKey(query), capability);
      });
    }
    return {
      ok: true,
      models: queries.map((query) => {
        const capability = capabilities.get(capabilityKey(query)) ?? { thinkingLevels: [] };
        return { ...capability, thinkingLevels: [...capability.thinkingLevels] };
      }),
    };
  }

  function askWorker(models: ModelQuery[]): Promise<ModelsDescribedResult> {
    if (client.state === 'stopped') client.start();
    const requestId = `describe-${++describeSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => settle(fail(translate('agent.describeTimeout'))),
        describeTimeoutMs
      );
      const settle = (result: ModelsDescribedResult) => {
        clearTimeout(timer);
        describing.delete(requestId);
        resolve(result);
      };
      describing.set(requestId, settle);
      if (!send({ type: 'describe-models', requestId, models }))
        settle(fail(translate('agent.workerUnavailable')));
    });
  }

  function failDescribes(error: string): void {
    for (const settle of [...describing.values()]) settle(fail(error));
  }

  /** worker 崩溃 / 退出：在途的 complete-text 一律结算为失败 */
  function failCompletions(error: string): void {
    for (const settle of [...completing.values()]) settle(fail(error));
  }

  /** 只有未指定档位时，才允许将无法解析的模型回退到会话当前模型。 */
  async function completionModelOf(
    input: CompleteTextInput
  ): Promise<Result<{ model: ResolvedModelSpec; ref: ModelRef }>> {
    const isCliApi = (api: string) => api === AGY_API_ID || api === PI_ULTRA_API_ID;
    if (input.model) {
      const resolved = await deps.models.resolve({
        providerId: input.model.providerId,
        modelId: input.model.modelId,
      });
      if (resolved.ok && !isCliApi(resolved.model.api)) return resolved;
      if (input.thinking !== undefined)
        return fail('requested model is unavailable for text completion');
      log(
        'warn',
        `text completion: model ${qualifiedModelId(input.model)} unavailable, falling back to the session model`
      );
    }
    const stored = input.sessionId !== undefined ? deps.store.get(input.sessionId) : undefined;
    if (stored?.model) {
      const resolved = await deps.models.resolve(bareRef(stored.model));
      if (resolved.ok && !isCliApi(resolved.model.api)) return resolved;
      if (resolved.ok && isCliApi(resolved.model.api)) {
        return fail(`${resolved.model.api} does not support stateless text completion`);
      }
    }
    return fail('no model is available for text completion');
  }

  async function completeText(input: CompleteTextInput): Promise<TextCompletedResult> {
    const { systemPrompt, prompt, maxTokens, timeoutMs, thinking } = input;
    // 越界的请求 worker 会整条丢弃，在这里就拒绝，免得干等到超时
    if (
      (thinking !== undefined && !isThinkingLevel(thinking)) ||
      typeof systemPrompt !== 'string' ||
      systemPrompt.length > COMPLETE_TEXT_SYSTEM_PROMPT_MAX ||
      typeof prompt !== 'string' ||
      prompt.length > COMPLETE_TEXT_PROMPT_MAX ||
      !isIntegerIn(maxTokens, 1, COMPLETE_TEXT_MAX_TOKENS) ||
      !isIntegerIn(timeoutMs, 1, COMPLETE_TEXT_TIMEOUT_MAX_MS)
    ) {
      return fail('invalid text completion request');
    }
    let model: ResolvedModelSpec;
    try {
      const picked = await completionModelOf(input);
      if (!picked.ok) return picked;
      model = picked.model;
    } catch (error) {
      return fail(`no model is available for text completion: ${errorMessage(error)}`);
    }
    if (client.state === 'stopped') client.start();
    const requestId = `complete-${++completeSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => settle(fail(`text completion timed out after ${timeoutMs} ms`)),
        timeoutMs + COMPLETE_TEXT_GRACE_MS
      );
      const settle = (result: TextCompletedResult) => {
        if (!completing.delete(requestId)) return;
        clearTimeout(timer);
        resolve(result);
      };
      completing.set(requestId, settle);
      const command: AgentCommand = {
        type: 'complete-text',
        requestId,
        model,
        ...(thinking !== undefined ? { thinking } : {}),
        systemPrompt,
        prompt,
        maxTokens,
        timeoutMs,
      };
      if (!send(command)) settle(fail(translate('agent.workerUnavailable')));
    });
  }

  /** 正在跑一轮、等审批，或有 prompt 在途：这时换模型，spawn / 当前回合用的就对不上记录了 */
  function isBusy(stored: StoredSession): boolean {
    const state = live.get(stored.id);
    return (
      stored.status === 'running' ||
      stored.status === 'waiting-approval' ||
      state?.running === true ||
      state?.recovery !== undefined ||
      (state?.prompting ?? 0) > 0
    );
  }

  async function loadTranscript(stored: StoredSession): Promise<Transcript> {
    const file = sessionFilePath(deps.agentDir, stored.id);
    return Transcript.fromMessages(await readHistory(file, stored.id).catch(() => []));
  }

  async function ensureTranscript(stored: StoredSession, state: LiveSession): Promise<Transcript> {
    if (!state.transcript) {
      const transcript = await loadTranscript(stored);
      // 并发的调用可能已经初始化并开始追加实时事件，不能覆盖
      state.transcript ??= transcript;
    }
    return state.transcript;
  }

  /** 活会话的显式档位也受最新声明约束。只查本地注册表，能力变化才重新校验，不自动切换账号。 */
  async function checkLiveChoice(state: LiveSession): Promise<Result> {
    const previous = state.spec?.model;
    const ref = state.modelRef;
    if (
      !previous?.thinking ||
      !ref ||
      previous.api === AGY_API_ID ||
      previous.api === PI_ULTRA_API_ID
    ) {
      return { ok: true };
    }
    const current = await deps.models.resolve(ref);
    if (!current.ok) return current;
    if (current.model.providerId !== previous.providerId || current.model.api !== previous.api) {
      return fail('The model service has changed. Select the model again before sending.');
    }
    const query = queryOf(current.model);
    if (capabilityKey(query) === capabilityKey(queryOf(previous))) return { ok: true };
    return checkQuery(ref, query, previous.thinking);
  }

  /** 会话首次使用（或 worker 丢了它）时在 worker 里创建；transcript 先从 jsonl 初始化，再接实时事件 */
  async function ensureSpawned(
    stored: StoredSession,
    wanted: () => boolean = () => true,
    reload = false
  ): Promise<Result> {
    const state = liveOf(stored.id);
    // 已加载但配置过期的 Bot 会话在空闲后发起新消息时按新配置重新 spawn；正在运行中则不打断
    const botReload =
      !reload &&
      state.spawned &&
      state.botConfigStale === true &&
      !state.running &&
      stored.status !== 'running' &&
      stored.status !== 'waiting-approval' &&
      state.recovery === undefined;
    if (state.spawned && !reload && !botReload) {
      const generation = state.generation;
      const checked = await checkLiveChoice(state);
      if (!state.spawned || state.generation !== generation || !wanted()) {
        return fail('The session operation was cancelled.');
      }
      return checked;
    }
    if (client.state === 'stopped') client.start();
    if (client.state !== 'starting' && client.state !== 'ready')
      return fail(translate('agent.workerUnavailable'));
    const built = await buildSpec(stored);
    if (!built.ok) return built;
    await ensureTranscript(stored, state);
    const current = deps.store.get(stored.id);
    if (!current) return fail(translate('common.sessionNotFound'));
    if (!wanted()) return fail('The session operation was cancelled.');
    if (state.spawned && !reload && !state.botConfigStale) return { ok: true };
    // 构建 spec 的这段等待里用户可能切过计划模式：以记录的当前值为准
    // 先记引用：spawn 后的第一个 context_runtime 快照就要用它判断是否探测
    state.modelRef = built.ref;
    return spawnWith(stored.id, state, withPlanMode(built.spec, current))
      ? { ok: true }
      : fail(translate('agent.workerUnavailable'));
  }

  /**
   * worker 报窗口是估计值或设置值时在后台探测（不等它），只补设置里缺的窗口 / 最大输出，写回后推给活会话。
   * 会话创建和换模型后 worker 都会立刻发快照，所以探测在换模型时就开始。
   * pi 目录里有的不探测：目录值不写进设置，随 pi 目录更新
   */
  function probeModelLimits(ref: ModelRef): void {
    if (
      !deps.modelLimits ||
      ref.providerId === AGY_PROVIDER_ID ||
      ref.providerId === PI_ULTRA_PROVIDER_ID
    ) {
      return;
    }
    void deps.modelLimits
      .ensure(ref.providerId, ref.modelId)
      .then((updated) => (updated ? pushModelLimits(ref) : undefined))
      .catch((error: unknown) => log('warn', `model ${ref.modelId}: ${errorMessage(error)}`));
  }

  /** worker 已按端点报的最大输出静默重发：写回设置（与 learn 同一口径：只降不升、不超过窗口），再推给活会话 */
  function learnMaxOutput(state: LiveSession, maxOutput: number): void {
    const ref = state.modelRef;
    if (
      !deps.modelLimits ||
      !ref ||
      ref.providerId === AGY_PROVIDER_ID ||
      ref.providerId === PI_ULTRA_PROVIDER_ID
    ) {
      return;
    }
    void deps.modelLimits
      .learnMaxOutput(ref.providerId, ref.modelId, maxOutput)
      .then((updated) => (updated ? pushModelLimits(ref) : undefined))
      .catch((error: unknown) => log('warn', `model ${ref.modelId}: ${errorMessage(error)}`));
  }

  /** 模型请求因上下文超限或 max_tokens 超范围失败：从报错里学服务端的真实上限，写回后推给活会话 */
  function learnModelLimits(state: LiveSession, message: string): void {
    const ref = state.modelRef;
    if (
      !deps.modelLimits ||
      !ref ||
      ref.providerId === AGY_PROVIDER_ID ||
      ref.providerId === PI_ULTRA_PROVIDER_ID
    ) {
      return;
    }
    void deps.modelLimits
      .learn(ref.providerId, ref.modelId, message)
      .then((updated) => (updated ? pushModelLimits(ref) : undefined))
      .catch((error: unknown) => log('warn', `model ${ref.modelId}: ${errorMessage(error)}`));
  }

  /**
   * 把设置里新的窗口 / 最大输出推给用着这个服务 + 模型的活会话：只改这两个字段，思考档位、Fast 等不动。
   * 走 set-model；会话正忙时等这一轮结束再发。
   */
  async function pushModelLimits(ref: ModelRef): Promise<void> {
    const resolved = await deps.models.resolve(bareRef(ref));
    if (!resolved.ok) return;
    const { contextWindow, maxOutput } = resolved.model;
    for (const [sessionId, state] of live) {
      const current = state.modelRef;
      if (!state.spec || current?.providerId !== ref.providerId || current.modelId !== ref.modelId)
        continue;
      const { contextWindow: _window, maxOutput: _output, ...rest } = state.spec.model;
      const model: ResolvedModelSpec = {
        ...rest,
        ...(contextWindow ? { contextWindow } : {}),
        ...(maxOutput ? { maxOutput } : {}),
      };
      state.spec = { ...state.spec, model };
      if (!state.spawned) continue;
      const stored = deps.store.get(sessionId);
      if (stored && isBusy(stored)) state.modelPushPending = true;
      else sendModel(sessionId, state);
    }
  }

  /** 发缓存 spec 里的模型；发不出去时下次使用前重新 spawn */
  function sendModel(sessionId: string, state: LiveSession): void {
    state.modelPushPending = false;
    if (!state.spec) return;
    if (
      !send({ type: 'set-model', identity: identityOf(sessionId, state), model: state.spec.model })
    )
      detach(sessionId, state);
  }

  function finishRecovery(
    sessionId: string,
    state: LiveSession,
    operation: PendingCompactionRecovery,
    result: Result
  ): void {
    if (state.recovery !== operation) return;
    state.recovery = undefined;
    state.running = false;
    if (operation.cancelled) {
      setStatus(sessionId, 'idle');
    } else if (!result.ok) {
      if (state.lastError !== result.error)
        deliver(sessionId, state, { type: 'error', source: 'compaction', message: result.error });
      state.lastError = result.error;
      state.lastErrorFromModel = false;
      setStatus(sessionId, 'error');
    } else {
      setStatus(
        sessionId,
        state.contextRuntime?.recoveryRequired || deps.store.get(sessionId)?.status === 'error'
          ? 'error'
          : 'idle'
      );
    }
  }

  async function startRecovery(
    stored: StoredSession,
    state: LiveSession,
    operation: PendingCompactionRecovery
  ): Promise<void> {
    const wanted = () => state.recovery === operation && !operation.cancelled;
    try {
      if (client.state === 'restarting') client.start();
      // Explicit recovery reloads a suspended Magic binding using the same jsonl/DB.
      // The worker closes the previous generation before opening its replacement.
      const reload =
        !operation.manual &&
        (resolveCompactionStrategy() === 'magic-context' ||
          state.spec?.compactionStrategy === 'magic-context');
      const spawned = await ensureSpawned(stored, wanted, reload);
      if (!wanted()) return;
      if (!spawned.ok) {
        finishRecovery(stored.id, state, operation, spawned);
        return;
      }
      operation.phase = 'requested';
      if (
        !send({
          type: operation.manual ? 'compact' : 'retry-compaction',
          identity: identityOf(stored.id, state),
          requestId: operation.requestId,
        })
      ) {
        finishRecovery(stored.id, state, operation, fail(translate('agent.workerUnavailable')));
      }
    } catch (error) {
      if (wanted()) finishRecovery(stored.id, state, operation, fail(errorMessage(error)));
    }
  }

  function handleEvent(event: Exclude<AgentWorkerEvent, { type: 'ready' }>): void {
    switch (event.type) {
      case 'session-disposed':
        // 会话此时已 detach，不走 currentOf；键含 generation，过期回执碰不到新的等待
        disposals.get(`${event.identity.sessionId}:${event.identity.generation}`)?.();
        return;
      case 'compaction-recovery-result': {
        const state = currentOf(event.identity);
        const operation = state?.recovery;
        if (!state || !operation || operation.requestId !== event.requestId) return;
        finishRecovery(event.identity.sessionId, state, operation, event.result);
        return;
      }
      case 'queue-taken-back': {
        const pending = takingBack.get(event.requestId);
        // requestId / 会话 / generation 任一对不上就是过期回包
        if (
          !pending ||
          !currentOf(event.identity) ||
          pending.sessionId !== event.identity.sessionId ||
          pending.generation !== event.identity.generation
        ) {
          return;
        }
        pending.settle(event.result);
        return;
      }
      case 'session-event': {
        const state = currentOf(event.identity);
        // 过期 generation、重复或乱序的 seq 一律丢弃
        if (!state || event.seq <= state.workerSeq) return;
        state.workerSeq = event.seq;
        const { sessionId } = event.identity;
        if (event.event.type === 'error') {
          state.lastError = event.event.message;
          state.lastErrorFromModel = event.event.source === 'model';
          if (event.event.source === 'model') learnModelLimits(state, event.event.message);
        }
        if (event.event.type === 'agent_settled' && event.event.aborted) {
          interrupted(sessionId, state, 'Worker attempt interrupted: the agent run was aborted');
          state.lastSettledSeq = 0;
          cancelSuggestions(sessionId, state.spawned);
        }
        deliver(sessionId, state, event.event);
        if (event.event.type === 'agent_settled') {
          // 不再有进行中的回合：状态事件可能稍后才到，建议请求不必等它
          state.running = false;
          if (!event.event.aborted) {
            state.lastSettledSeq = state.sessionSeq;
            state.settledRounds += 1;
          }
          for (const [requestId, pending] of approvals) {
            if (pending.sessionId === sessionId) approvals.delete(requestId);
          }
          if (state.modelPushPending && state.spawned) sendModel(sessionId, state);
          // 这一轮里 agent 可能切过分支：不等节流，重读一次
          const stored = deps.store.get(sessionId);
          if (stored) rereadBranches([stored.cwd], true);
        }
        return;
      }
      case 'session-status': {
        const state = currentOf(event.identity);
        if (!state) return;
        state.running = event.status === 'running' || event.status === 'waiting-approval';
        // 派发出去的 worker 在 pi 自动重试用完后仍是模型错误：不判失败，保留会话与这次尝试，
        // 由编排侧通知主 agent 用 send_to_worker 在原会话里继续（见 coordinatorWake / workerErrored）
        const keepAttempt =
          state.lastError !== undefined &&
          state.lastErrorFromModel === true &&
          deps.store.get(event.identity.sessionId)?.dispatchId !== undefined;
        if (event.status === 'error' && !keepAttempt) {
          interrupted(
            event.identity.sessionId,
            state,
            `Worker attempt interrupted: ${state.lastError ?? 'the agent run ended with an error'}`
          );
        }
        setStatus(event.identity.sessionId, event.status);
        if (!state.running && state.workerRelease) {
          const reported = state.workerRelease === 'reported';
          state.workerRelease = undefined;
          if (reported && event.status === 'idle') releaseReportedWorker(event.identity, state);
        }
        return;
      }
      case 'host-invoke':
        void runHostCall(event);
        return;
      case 'host-cancel':
        currentOf(event.identity)
          ?.calls.get(`${event.identity.generation}:${event.callId}`)
          ?.abort();
        return;
      case 'approval-request':
        // 过期 generation 的请求没有人在等，不推给 Renderer
        if (!currentOf(event.identity)) return;
        announceApproval(event.identity, event.request);
        return;
      case 'model-limits-learned': {
        // 过期 generation 的不认；只写回会话当前模型（期间换过模型就丢弃）
        const state = currentOf(event.identity);
        if (!state || state.modelRef?.modelId !== event.modelId) return;
        learnMaxOutput(state, event.maxOutput);
        return;
      }
      case 'session-error': {
        const state = currentOf(event.identity);
        if (!state) return;
        const { sessionId } = event.identity;
        state.lastError = event.error;
        state.lastErrorFromModel = false;
        state.lastSettledSeq = 0;
        cancelSuggestions(sessionId, false);
        if (event.fatal) {
          detach(sessionId, state);
          interrupted(sessionId, state, `Worker attempt interrupted: ${event.error}`);
        }
        deliver(sessionId, state, { type: 'error', source: 'host', message: event.error });
        setStatus(sessionId, 'error');
        return;
      }
      case 'suggestion-result': {
        const pending = suggestions.get(event.requestId);
        const { sessionId, generation } = event.identity;
        // requestId / generation / 会话 / 轮次任一对不上就是过期回包
        if (
          !pending ||
          pending.sessionId !== sessionId ||
          pending.generation !== generation ||
          pending.roundId !== event.roundId ||
          pending.round !== event.round
        ) {
          return;
        }
        const stored = deps.store.get(sessionId);
        const state = live.get(sessionId);
        const text = normalizeReplySuggestion(event.text);
        const current =
          stored !== undefined &&
          stored.archivedAt === undefined &&
          stored.status !== 'error' &&
          state !== undefined &&
          state.lastSettledSeq === event.roundId &&
          state.activitySeq === event.roundId &&
          state.settledRounds === event.round &&
          !state.running;
        settleSuggestion(event.requestId, {
          ok: true,
          suggestion: current && text ? { sessionId, roundId: event.roundId, text } : null,
        });
        return;
      }
      case 'models-described':
        describing.get(event.requestId)?.(event.result);
        return;
      case 'text-completed':
        completing.get(event.requestId)?.(event.result);
        return;
      case 'log':
        log(event.level, `[agent] ${event.message}`);
        return;
      case 'plugin-provider-lookup':
        try {
          deps.onPluginProviderLookup?.(event.pluginId, event.name);
        } catch {
          log('warn', `failed to record a model service lookup of plugin ${event.pluginId}`);
        }
        return;
    }
  }

  async function runHostCall(event: Extract<AgentWorkerEvent, { type: 'host-invoke' }>) {
    const { identity, callId, kind, method, input } = event;
    const state = currentOf(identity);
    const stored = deps.store.get(identity.sessionId);
    // 过期 generation 的调用不执行：不能替已关闭的会话派活或合并
    if (!state || !stored) return;
    const key = `${identity.generation}:${callId}`;
    const controller = new AbortController();
    state.calls.set(key, controller);
    let result: HostCallResult;
    try {
      if (kind === 'config') {
        result =
          stored.profile !== undefined
            ? fail(`${stored.profile} session: Fynvra configuration is not available`)
            : deps.config
              ? await deps.config.invoke(method, input, controller.signal)
              : fail('Fynvra configuration is not available in this session');
      } else if (kind === 'memory') {
        // 权限只在记忆服务里按会话记录判断，这里只做工作区映射与转发
        const caller = deps.memory
          ? await resolveMemoryCaller(stored).catch(() => undefined)
          : undefined;
        result =
          deps.memory && caller
            ? await deps.memory.handle(caller, method, input, controller.signal)
            : fail('project memory is unavailable');
      } else if (kind === 'browser') {
        result =
          stored.profile !== undefined
            ? fail(`${stored.profile} session: built-in browser is not available`)
            : deps.browser
              ? await deps.browser.invoke(stored.workspaceId, method, input, controller.signal)
              : fail('built-in browser is unavailable');
      } else if (kind === 'orchestration') {
        const host = orchestrationHostFor(stored.id, stored.workspaceId);
        result = host
          ? await invokeOrchestrationHost(host, method, input, controller.signal)
          : fail(NO_ORCHESTRATION_HOST);
      } else {
        // Never rebind an old run to a retry inserted while report_done is returning.
        if (stored.dispatchId !== undefined) state.workerHost ??= workerHostFor(stored.id);
        const host = state.workerHost;
        result = host
          ? await invokeWorkerHost(host, method, input, controller.signal)
          : fail(NO_WORKER_HOST);
      }
    } catch (error) {
      result = fail(errorMessage(error));
    } finally {
      state.calls.delete(key);
    }
    // 等待期间 worker 可能已重启或会话已关闭：旧调用的结果不发给新进程
    if (currentOf(identity) !== state) return;
    const command: AgentCommand = { type: 'host-result', identity, callId, result };
    if (!send(command) && result.ok) {
      // 结果无法跨进程传递（如带函数）时至少让工具拿到错误，而不是等到超时
      send({ ...command, result: fail(`${method} returned a result that cannot be delivered`) });
    }
  }

  /** 审批门的请求：记为待审批，推给 Renderer 的审批条（kind / 标题 / 详情 / 到期时间以 worker 为准） */
  function announceApproval(identity: SessionIdentity, request: AgentApprovalRequest): void {
    const { sessionId, generation } = identity;
    const { requestId, kind, title, detail, protectedAction, expiresAt } = request;
    if (unattendedSessions.has(sessionId)) {
      send({ type: 'respond-approval', identity, requestId, decision: 'deny' });
      return;
    }
    approvals.set(requestId, { sessionId, generation, expiresAt });
    const pushed: ApprovalRequest = {
      id: requestId,
      sessionId,
      kind,
      title: protectedAction
        ? translate('agent.protectedTitle', { title, action: protectedAction })
        : title,
      detail,
      expiresAt,
    };
    deps.broadcast(IPC_CHANNELS.SESSIONS_APPROVAL_REQUEST, pushed);
    tellObservers((observer) => observer.approval?.(pushed));
  }

  function handleCrash(code: string, willRestart: boolean): void {
    failDescribes(translate('agent.describeCrashed', { code }));
    failCompletions(`the agent worker exited unexpectedly (code ${code})`);
    // 持有句柄的进程已经没了，不会再有回执
    for (const settle of [...disposals.values()]) settle();
    for (const [sessionId, state] of live) {
      if (!state.spawned) continue;
      const wasRunning = state.running;
      detach(sessionId, state);
      state.respawn = willRestart;
      if (!wasRunning) continue;
      interrupted(
        sessionId,
        state,
        `Worker attempt interrupted: the agent process exited (code ${code})`
      );
      deliver(sessionId, state, {
        type: 'error',
        source: 'host',
        message: willRestart
          ? translate('agent.crashedRestarting', { code })
          : translate('agent.crashedStopped', { code }),
      });
      deliver(sessionId, state, { type: 'agent_settled', aborted: true });
      setStatus(sessionId, 'error');
    }
  }

  /** worker（重新）启动后、任何排队命令之前：为崩溃前在 worker 里的会话重发 spawn（generation+1） */
  function respawnSessions(): void {
    for (const [sessionId, state] of live) {
      if (!state.respawn) continue;
      state.respawn = false;
      if (state.spec && deps.store.get(sessionId)) {
        const {
          webFetchAllowLoopback: _previous,
          confirmDangerousActions: _confirm,
          ...spec
        } = state.spec;
        spawnWith(sessionId, state, {
          ...spec,
          networkProxy: deps.resolveNetworkProxy?.(),
          ...(deps.resolveWebFetchAllowLoopback?.() === true
            ? { webFetchAllowLoopback: true as const }
            : {}),
          ...(deps.resolveConfirmDangerousActions?.() === true
            ? { confirmDangerousActions: true as const }
            : {}),
        });
      }
    }
  }

  function prompt(sessionId: string, text: string, images?: ChatImage[]): Promise<Result> {
    return deliverMessage('prompt', sessionId, text, images);
  }

  function steer(sessionId: string, text: string, images?: ChatImage[]): Promise<Result> {
    return deliverMessage('steer', sessionId, text, images);
  }

  async function promptWhenIdle(
    sessionId: string,
    text: string,
    images?: ChatImage[]
  ): Promise<Result<{ delivered: boolean }>> {
    const stored = deps.store.get(sessionId);
    if (!stored) return fail(translate('common.sessionNotFound'));
    if (
      stored.status !== 'idle' ||
      stored.archivedAt !== undefined ||
      isBusy(stored) ||
      live.get(sessionId)?.contextRuntime?.recoveryRequired
    ) {
      return { ok: true, delivered: false };
    }
    const state = liveOf(sessionId);
    const activity = state.activity;
    // 自动继续也算新一轮：旧轮的建议不能再出现 / 返回
    invalidateSuggestion(sessionId, state);
    state.prompting += 1;
    try {
      const spawned = await ensureSpawned(stored);
      if (!spawned.ok) return spawned;
      const current = deps.store.get(sessionId);
      // Spawn can await model/resources/history. Recheck after all awaits so a user turn wins.
      if (
        current?.status !== 'idle' ||
        current.archivedAt !== undefined ||
        state.activity !== activity ||
        state.running ||
        state.prompting > 1
      ) {
        return { ok: true, delivered: false };
      }
      const identity = identityOf(sessionId, state);
      if (!send({ type: 'prompt', identity, text, ...(images?.length ? { images } : {}) })) {
        return fail(translate('agent.workerUnavailable'));
      }
      state.running = true;
      setStatus(sessionId, 'running');
      return { ok: true, delivered: true };
    } finally {
      state.prompting -= 1;
    }
  }

  async function resumeAfterInterruption(
    sessionId: string,
    text: string,
    options: { fromIdle?: boolean } = {}
  ): Promise<Result<{ delivered: boolean }>> {
    const accepts = (status: SessionStatus | undefined) =>
      status === 'error' || (options.fromIdle === true && status === 'idle');
    const stored = deps.store.get(sessionId);
    if (!stored) return fail(translate('common.sessionNotFound'));
    if (
      !accepts(stored.status) ||
      stored.archivedAt !== undefined ||
      isBusy(stored) ||
      live.get(sessionId)?.contextRuntime?.recoveryRequired
    ) {
      return { ok: true, delivered: false };
    }
    const state = liveOf(sessionId);
    const activity = state.activity;
    invalidateSuggestion(sessionId, state);
    state.prompting += 1;
    try {
      const spawned = await ensureSpawned(stored);
      if (!spawned.ok) return spawned;
      const current = deps.store.get(sessionId);
      // spawn 期间可能有用户操作或状态变化：await 之后重查，用户优先
      if (
        !accepts(current?.status) ||
        current?.archivedAt !== undefined ||
        state.activity !== activity ||
        state.running ||
        state.prompting > 1 ||
        state.recovery !== undefined ||
        state.contextRuntime?.recoveryRequired
      ) {
        return { ok: true, delivered: false };
      }
      if (!send({ type: 'prompt', identity: identityOf(sessionId, state), text })) {
        return fail(translate('agent.workerUnavailable'));
      }
      state.workerHost = null;
      state.interruption = undefined;
      state.lastError = undefined;
      state.running = true;
      setStatus(sessionId, 'running');
      tellObservers((observer) => observer.activity?.(sessionId, 'resume'));
      return { ok: true, delivered: true };
    } finally {
      state.prompting -= 1;
    }
  }

  /**
   * 在 Renderer 已确认输入框空闲、没有队列 / 待审批 / 图片 / 草稿之后，为刚结束的一轮生成建议。
   * 这里再核对 Main 记录的会话状态与轮次；worker 还会在生成前后核对自己的空闲状态与 generation。
   * 任何失败、超时、旧轮都返回空建议，不向 Renderer 抛错
   */
  async function suggestReply({
    sessionId,
    roundId,
  }: {
    sessionId: string;
    roundId: number;
  }): Promise<Result<{ suggestion: ReplySuggestion | null }>> {
    const empty: Result<{ suggestion: ReplySuggestion | null }> = {
      ok: true,
      suggestion: null,
    };
    const stored = deps.store.get(sessionId);
    if (!stored || stored.archivedAt !== undefined) return empty;
    // 状态事件可能比 Renderer 的请求晚到：真正权威的是本轮 settled 的 seq 与运行态；
    // 错误 / 等审批永远不生成
    if (stored.status === 'error' || stored.status === 'waiting-approval') return empty;
    const state = live.get(sessionId);
    if (!state?.spawned || state.running || state.prompting > 0) return empty;
    if (state.lastSettledSeq !== roundId || state.activitySeq !== roundId) return empty;
    const round = state.settledRounds;
    if (round <= 0) return empty;
    // 每轮只发起一次，空结果 / 失败也算（避免 Renderer 重渲染时反复请求）
    if (state.suggestedRound === roundId) return empty;
    if (suggestions.size >= MAX_CONCURRENT_SUGGESTIONS) return empty;
    for (const pending of approvals.values()) {
      if (pending.sessionId === sessionId) return empty;
    }

    const requestId = `suggest-${++suggestionSeq}`;
    const identity = identityOf(sessionId, state);
    state.suggestedRound = roundId;
    const answer = new Promise<Result<{ suggestion: ReplySuggestion | null }>>((resolve) => {
      const timer = setTimeout(() => {
        send({ type: 'cancel-suggestion', identity, requestId });
        settleSuggestion(requestId, empty);
      }, SUGGESTION_TIMEOUT_MS);
      suggestions.set(requestId, {
        sessionId,
        generation: identity.generation,
        roundId,
        round,
        timer,
        resolve,
      });
    });
    if (!send({ type: 'suggest-reply', identity, requestId, roundId, round })) {
      settleSuggestion(requestId, empty);
    }
    return answer;
  }

  async function deliverMessage(
    type: 'prompt' | 'steer',
    sessionId: string,
    text: string,
    images?: ChatImage[],
    freshRound = false,
    signal?: AbortSignal
  ): Promise<Result> {
    if (signal?.aborted) return fail('feedback delivery was aborted');
    const stored = deps.store.get(sessionId);
    if (!stored) return fail(translate('common.sessionNotFound'));
    if (isLegacySessionProfile(stored.profile))
      return fail(translate('agent.legacyProfileReadOnly'));
    const pending = liveOf(sessionId);
    if (pending.recovery || pending.contextRuntime?.recoveryRequired)
      return fail(translate('agent.compactionRecoveryRequired'));
    // 用户开始新一轮（或插话）：旧轮的建议立即作废，worker 里的在途请求也中止
    invalidateSuggestion(sessionId, pending);
    const epoch = pending.roundEpoch;
    const cleanupEpoch = pending.cleanupEpoch;
    const stillWanted = () => pending.cleanupEpoch === cleanupEpoch && pending.roundEpoch === epoch;
    pending.activity += 1;
    tellObservers((observer) => observer.activity?.(sessionId, 'prompt'));
    pending.prompting += 1;
    try {
      const spawned = await ensureSpawned(stored, stillWanted);
      if (!stillWanted()) return fail('The session was interrupted before message delivery.');
      if (signal?.aborted) return fail('feedback delivery was aborted');
      if (!spawned.ok) return spawned;
      const state = liveOf(sessionId);
      if (freshRound && (state.roundEpoch !== epoch || !deps.store.get(sessionId))) {
        return fail('the worker was interrupted before feedback delivery');
      }
      if (freshRound && (state.running || pending.prompting > 1)) {
        return fail(
          'the worker started another run before feedback delivery; retry the instruction'
        );
      }
      const identity = identityOf(sessionId, state);
      if (!send({ type, identity, text, ...(images?.length ? { images } : {}) })) {
        return fail(translate('agent.workerUnavailable'));
      }
      if (state.running && stored.dispatchId) state.workerRelease = 'follow-up';
      if (!state.running) {
        state.workerHost = null;
        state.interruption = undefined;
        state.lastError = undefined;
      }
      state.running = true;
      const current = deps.store.get(sessionId) ?? stored;
      // 只有图片或附件（正文取不出标题）的消息不占用自动标题，留给下一条有文字的
      const title = current.autoTitle ? titleFrom(text) : '';
      deps.store.update(sessionId, {
        status: 'running',
        updatedAt: now(),
        ...(title ? { title, autoTitle: false } : {}),
      });
      changed(stored.workspaceId);
      return { ok: true };
    } finally {
      pending.prompting -= 1;
      wakeRounds();
    }
  }

  /** pi followUp stays in the old run; keep fresh-attempt feedback in Main until it really ends. */
  async function promptWorkerRound(
    sessionId: string,
    text: string,
    signal?: AbortSignal
  ): Promise<Result> {
    if (signal?.aborted) return fail('feedback delivery was aborted');
    const state = liveOf(sessionId);
    const epoch = state.roundEpoch;
    const queue = roundQueue.get(sessionId) ?? new Set<symbol>();
    const turn = Symbol();
    queue.add(turn);
    roundQueue.set(sessionId, queue);
    try {
      for (;;) {
        if (signal?.aborted) return fail('feedback delivery was aborted');
        const stored = deps.store.get(sessionId);
        if (!stored) return fail(translate('common.sessionNotFound'));
        if (state.roundEpoch !== epoch)
          return fail('the worker was interrupted before feedback delivery');
        if (queue.values().next().value === turn && !isBusy(stored)) break;
        await new Promise<void>((resolve) => {
          const wake = () => {
            roundWaiters.delete(wake);
            signal?.removeEventListener('abort', wake);
            resolve();
          };
          roundWaiters.add(wake);
          signal?.addEventListener('abort', wake, { once: true });
        });
      }
      return await deliverMessage('prompt', sessionId, text, undefined, true, signal);
    } finally {
      queue.delete(turn);
      if (queue.size === 0) roundQueue.delete(sessionId);
      wakeRounds();
    }
  }

  /**
   * 换模型：记录（sessions.json）是权威，会话在 worker 里时再发 set-model；之后崩溃重启按新 spec 重建。
   * 解析与校验之后再查一次：这期间会话可能被删了或开始了新一轮。
   */
  async function setModel({
    sessionId,
    model,
  }: SetModelInput): Promise<Result<{ session: SessionSummary }>> {
    const stored = deps.store.get(sessionId);
    if (!stored) return fail(translate('common.sessionNotFound'));
    if (isBusy(stored)) return fail(translate('agent.switchWhileRunning'));
    const resolved = await resolveChoice(model);
    if (!resolved.ok) return resolved;
    if (stored.profile !== undefined && resolved.model.api === AGY_API_ID) {
      return fail(translate('agy.profileForbidden'));
    }
    if (stored.profile !== undefined && resolved.model.api === PI_ULTRA_API_ID) {
      return fail(translate('piUltra.profileForbidden'));
    }
    const current = deps.store.get(sessionId);
    if (!current) return fail(translate('common.sessionNotFound'));
    if (isBusy(current)) return fail(translate('agent.switchWhileRunning'));

    const next = sessionModelOf(resolved.ref, model.thinking, resolved.model.fastMode);
    const updated =
      deps.store.update(sessionId, {
        model: next,
        updatedAt: now(),
        // 换模型常是为了绕开上一轮的错误（如 key 失效）：回到空闲
        ...(current.status === 'error' ? { status: 'idle' as const } : {}),
      }) ?? current;
    const state = live.get(sessionId);
    if (state) invalidateSuggestion(sessionId, state);
    // 缓存的 spawn spec 一并改掉（含崩溃后等着重建的会话），重建时不会退回旧模型
    const spec = resolved.model;
    if (state?.spec) state.spec = { ...state.spec, model: spec };
    if (state) {
      state.modelRef = resolved.ref;
      state.modelPushPending = false;
    }
    if (state?.spawned) {
      // 发不出去（worker 正在退出）：会话不再算在 worker 里，下次使用前按新记录重新 spawn
      if (!send({ type: 'set-model', identity: identityOf(sessionId, state), model: spec })) {
        detach(sessionId, state);
      }
    }
    if (current.dispatchId === undefined && current.bot === undefined) {
      deps.lastModels?.set(current.workspaceId, next);
    }
    changed(current.workspaceId);
    return { ok: true, session: summaryOf(updated) };
  }

  /**
   * 换审批档位：记录（sessions.json）是权威。缓存的 spawn spec 一并改掉（含崩溃后等着重建的会话），
   * 重建时不会退回旧档位；会话在 worker 里时再发 set-approval-mode，不论是否在跑。
   */
  async function setApprovalMode({
    sessionId,
    mode,
  }: SetApprovalModeInput): Promise<Result<{ session: SessionSummary }>> {
    const stored = deps.store.get(sessionId);
    if (!stored) return fail(translate('common.sessionNotFound'));
    // 档位会话从不弹审批，记录里的 supervised 只作兜底，不许切换
    if (stored.profile !== undefined) return fail(translate('sessions.profileApprovalLocked'));
    if (stored.approvalMode === mode) return { ok: true, session: summaryOf(stored) };
    const updated =
      deps.store.update(sessionId, { approvalMode: mode, updatedAt: now() }) ?? stored;
    const state = live.get(sessionId);
    if (state?.spec) {
      state.spec = { ...state.spec, role: { ...state.spec.role, approvalMode: mode } };
    }
    if (state?.spawned) {
      const identity = identityOf(sessionId, state);
      // 发不出去（worker 正在退出）：会话不再算在 worker 里，下次使用前按新记录重新 spawn
      if (!send({ type: 'set-approval-mode', identity, mode })) detach(sessionId, state);
    }
    changed(stored.workspaceId);
    return { ok: true, session: summaryOf(updated) };
  }

  /**
   * 开关计划模式：同审批档位，记录（sessions.json）是权威，缓存的 spawn spec 一并改掉，
   * 会话在 worker 里时再发 set-plan-mode，不论是否在跑。不分角色，只有派发出的 worker 会话拒绝。
   */
  async function setPlanMode({
    sessionId,
    enabled,
  }: SetPlanModeInput): Promise<Result<{ session: SessionSummary }>> {
    const stored = deps.store.get(sessionId);
    if (!stored) return fail(translate('common.sessionNotFound'));
    if (stored.dispatchId !== undefined) return fail(translate('agent.planModeWorkerSession'));
    if ((stored.planMode === true) === enabled) return { ok: true, session: summaryOf(stored) };
    // 记录只在开启时带这个字段（store 的 update 把 false 去掉）
    const updated = deps.store.update(sessionId, { planMode: enabled, updatedAt: now() }) ?? stored;
    const state = live.get(sessionId);
    if (state?.spec) state.spec = withPlanMode(state.spec, updated);
    if (state?.spawned) {
      const identity = identityOf(sessionId, state);
      // 发不出去（worker 正在退出）：会话不再算在 worker 里，下次使用前按新记录重新 spawn
      if (!send({ type: 'set-plan-mode', identity, enabled })) detach(sessionId, state);
    }
    changed(stored.workspaceId);
    return { ok: true, session: summaryOf(updated) };
  }

  function setConfirmDangerousActions(enabled: boolean): void {
    for (const [sessionId, state] of live) {
      if (state.spec) {
        const { confirmDangerousActions: _previous, ...spec } = state.spec;
        state.spec = enabled ? { ...spec, confirmDangerousActions: true } : spec;
      }
      if (!state.spawned) continue;
      const identity = identityOf(sessionId, state);
      // 发不出去（worker 正在退出）：下次使用前重新 spawn，从设置读到新值
      if (!send({ type: 'set-confirm-dangerous-actions', identity, enabled }))
        detach(sessionId, state);
    }
  }

  async function modelOptions({
    workspaceId,
  }: {
    workspaceId?: string;
  }): Promise<Result<ModelOptions>> {
    let views: readonly ModelProviderView[];
    try {
      views = await providerViews();
    } catch (error) {
      return fail(translate('providers.readFailed', { error: errorMessage(error) }));
    }
    const usable = views.filter((view) => view.enabled && view.hasApiKey && view.models.length > 0);
    const queries = usable.flatMap(({ api, baseUrl, models }) =>
      models.map((entry) => queryOf({ ...entry, api, baseUrl, modelId: entry.id }))
    );
    const described = await describeModels(queries);
    if (!described.ok) return described;
    let index = 0;
    const providers: ModelOptions['providers'] = usable.map((view) => ({
      providerId: view.id,
      name: view.name,
      api: view.api,
      models: view.models.map((entry) => ({
        id: entry.id,
        name: entry.name,
        ...(described.models[index++] ?? { thinkingLevels: [] }),
      })),
    }));
    const agyModels = deps.agy?.enabled() ? deps.agy.offeredModels() : [];
    if (agyModels.length > 0) {
      providers.push({
        providerId: AGY_PROVIDER_ID,
        name: AGY_PROVIDER_NAME,
        api: AGY_API_ID,
        models: agyModels.map((entry) => ({
          id: entry.id,
          name: entry.name,
          thinkingLevels: [...entry.thinkingLevels],
          ...(entry.defaultThinking ? { defaultThinking: entry.defaultThinking } : {}),
          source: 'catalog' as const,
        })),
      });
    }
    const piUltraModels = deps.piUltra?.enabled() ? deps.piUltra.offeredModels() : [];
    if (piUltraModels.length > 0) {
      providers.push({
        providerId: PI_ULTRA_PROVIDER_ID,
        name: PI_ULTRA_PROVIDER_NAME,
        api: PI_ULTRA_API_ID,
        models: piUltraModels.map((entry) => ({
          id: entry.id,
          name: entry.name,
          thinkingLevels: [...entry.thinkingLevels],
          defaultThinking: entry.defaultThinking,
          source: 'catalog' as const,
        })),
      });
    }
    const lastUsed = workspaceId ? deps.lastModels?.get(workspaceId) : undefined;
    return { ok: true, providers, ...(lastUsed ? { lastUsed } : {}) };
  }

  /** 等 worker 关完该 generation 的会话；超时或崩溃也结算，卡住的 agent 不阻塞清理 */
  function awaitDisposed(identity: SessionIdentity): Promise<void> {
    const key = `${identity.sessionId}:${identity.generation}`;
    return new Promise((resolve) => {
      const previous = disposals.get(key);
      const timer = setTimeout(settle, DISPOSE_ACK_TIMEOUT_MS);
      function settle(): void {
        clearTimeout(timer);
        if (disposals.get(key) === settle) disposals.delete(key);
        previous?.();
        resolve();
      }
      disposals.set(key, settle);
    });
  }

  /** 仅卸载本轮运行资源，保留会话记录和输出，不发停止事件、不取消退回反馈。 */
  function releaseReportedWorker(identity: SessionIdentity, state: LiveSession): void {
    const { sessionId } = identity;
    if (
      currentOf(identity) !== state ||
      !state.lastSettledSeq ||
      state.prompting ||
      roundQueue.has(sessionId) ||
      state.calls.size ||
      state.recovery ||
      state.contextRuntime?.recoveryRequired ||
      state.contextRuntime?.pendingPromptCount ||
      [...approvals.values()].some((entry) => entry.sessionId === sessionId) ||
      [...takingBack.values()].some((entry) => entry.sessionId === sessionId)
    )
      return;
    if (!send({ type: 'dispose-session', identity })) return;
    detach(sessionId, state);
    state.releasing = awaitDisposed(identity);
  }

  function disposeLive(sessionId: string): SessionIdentity | undefined {
    const state = live.get(sessionId);
    if (state) {
      state.activity += 1;
      state.roundEpoch += 1;
      wakeRounds();
    }
    tellObservers((observer) => observer.activity?.(sessionId, 'abort'));
    if (!state?.spawned) return undefined;
    const identity = identityOf(sessionId, state);
    // 没发出去（worker 不在）就没有回执可等
    const sent = send({ type: 'dispose-session', identity }) ? identity : undefined;
    const wasRunning = state.running;
    detach(sessionId, state);
    if (!wasRunning) return sent;
    // worker 关闭会话时按 deny 结束待审批、不再发事件：这里替它收尾，Renderer 据此清掉审批条
    deliver(sessionId, state, { type: 'agent_settled', aborted: true });
    setStatus(sessionId, 'idle');
    return sent;
  }

  async function remove(sessionId: string, force = false): Promise<Result> {
    const stored = deps.store.get(sessionId);
    if (!stored) return fail(translate('common.sessionNotFound'));
    if (stored.worktreeId !== undefined && deps.removeWorktree) {
      if (isBusy(stored)) return fail(translate('sessions.removeBusy'));
      const removed = await deps.removeWorktree(stored, force);
      if (!removed.ok) return removed;
    }
    dropRecord(stored);
    return { ok: true };
  }

  function dropRecord(stored: StoredSession): void {
    unattendedSessions.delete(stored.id);
    disposeLive(stored.id);
    live.delete(stored.id);
    // 只删注册表记录；pi jsonl 保留（会话正文的权威源，误删可从文件恢复）
    deps.store.remove(stored.id);
    // 附件副本不是权威源，随会话删除；失败只记日志，不阻塞删除
    if (deps.attachments) {
      const attachments = deps.attachments;
      void Promise.resolve()
        .then(() => attachments.remove(stored.id))
        .catch((error: unknown) =>
          log(
            'warn',
            `session ${stored.id}: removing attachment copies failed: ${errorMessage(error)}`
          )
        );
    }
    wakeRounds();
    announceFailure(stored.id);
    changed(stored.workspaceId);
  }

  const launcher: WorkerSessionLauncher = {
    async createWorkerSession(input) {
      if (!deps.workspaces.get(input.workspaceId))
        return fail(translate('common.workspaceNotFound'));
      let role: Role | undefined;
      try {
        role = await deps.roles.get(input.roleId);
      } catch (error) {
        return fail(errorMessage(error));
      }
      if (!role) return fail(translate('agent.roleNotFound', { id: input.roleId }));
      const parentSessionId = coordinatorOf(input.workspaceId, input.runId);
      const parent = parentSessionId ? deps.store.get(parentSessionId) : undefined;
      // 群会话派出的 worker 继承 group：同样的安全提示词与执行兜底，审批档位照普通规则随主会话
      const groupParent = parent?.profile === 'group';
      // 派发时指定的模型优先；否则角色配了模型用角色的；没配就跟主 agent 当前的模型、思考档位与 Fast

      let requested: SessionModelRef | undefined;
      if (input.model !== undefined) {
        const picked = await pickModel(input.model);
        if (!picked.ok) return picked;
        requested = picked.ref;
      } else {
        requested =
          modelRefOf(role) ??
          (parentSessionId ? deps.store.get(parentSessionId)?.model : undefined);
      }
      const resolved = await resolveChoice(requested, input.thinking);
      if (!resolved.ok) return resolved;
      if (groupParent && resolved.model.api === AGY_API_ID) {
        return fail(translate('agy.profileForbidden'));
      }
      if (groupParent && resolved.model.api === PI_ULTRA_API_ID) {
        return fail(translate('piUltra.profileForbidden'));
      }
      // 模型落定后覆盖 Fast（包括没有角色 / 主会话模型的默认分支）；false 明确关闭继承。
      // 只存协议允许的值，随后 buildSpec 从会话记录解析最终 spec，不支持时仍用同一模型。
      const fastMode =
        (input.fastMode ?? resolved.model.fastMode) === true &&
        supportsFastMode(resolved.model.api);
      const time = now();
      const stored: StoredSession = {
        id: newId(),
        workspaceId: input.workspaceId,
        roleId: role.id,
        title: titleFrom(input.brief) || role.name,
        cwd: input.cwd,
        // 普通目录的尝试没有 worktree
        ...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        dispatchId: input.dispatchId,
        status: 'idle',
        createdAt: time,
        updatedAt: time,
        model: sessionModelOf(resolved.ref, input.thinking ?? requested?.thinking, fastMode),
        // 权限随主 agent：按派发时主 agent 会话的当前档位（用户可能切过）；没有主 agent 时才用角色自己的
        approvalMode: parent?.approvalMode ?? role.approvalMode,
        // 计划模式不随主 agent：worker 会话永远没有
        ...(groupParent ? { profile: 'group' as const } : {}),
      };
      deps.store.put(stored);
      changed(stored.workspaceId);
      // 第一条 prompt 就是任务书
      const prompted = await prompt(stored.id, input.brief);
      if (!prompted.ok) {
        // 起不来的 worker 会话：worktree 由编排侧自己回滚，这里只删记录
        dropRecord(stored);
        return prompted;
      }
      return { ok: true, sessionId: stored.id };
    },
    async promptSession(sessionId, text, options) {
      const result = options?.freshAttempt
        ? await promptWorkerRound(sessionId, text, options.signal)
        : await prompt(sessionId, text);
      return result.ok ? { ok: true } : result;
    },
    async readTranscript(sessionId, cursor) {
      const stored = deps.store.get(sessionId);
      if (!stored) return fail(translate('common.sessionNotFound'));
      const state = liveOf(sessionId);
      const { text, total } = (await ensureTranscript(stored, state)).read(cursor);
      return { ok: true, text, total, done: !state.running };
    },
    sessionFailure(sessionId) {
      if (deps.store.exists(sessionId) === false) {
        return 'Worker attempt interrupted: the worker session is missing from the session registry';
      }
      return live.get(sessionId)?.interruption;
    },
    onSessionFailure(listener) {
      failureListeners.add(listener);
      return () => failureListeners.delete(listener);
    },
    releaseAfterReport(sessionId) {
      const state = live.get(sessionId);
      if (state?.spawned && state.running) state.workerRelease ??= 'reported';
    },
    async disposeSession(sessionId, options?: { clearError?: boolean }) {
      const identity = disposeLive(sessionId);
      // 自动卸载中的会话也要等回执，避免清理提前删除工作目录。
      if (identity) await awaitDisposed(identity);
      else await live.get(sessionId)?.releasing;
      if (options?.clearError !== true) return;
      const state = live.get(sessionId);
      if (state) {
        state.cleanupEpoch = (state.cleanupEpoch ?? 0) + 1;
        state.respawn = false;
        // disposeLive may return early for an already unloaded worker. Still invalidate any
        // pending recovery/host calls and reject late events from the discarded generation.
        detach(sessionId, state);
      }
      if (deps.store.get(sessionId)?.status === 'error') setStatus(sessionId, 'idle');
    },
  };

  return {
    completeText,
    implementsLauncher: () => launcher,
    setOrchestrationHostFactory(factory) {
      orchestrationHostFor = factory;
    },
    setWorkerHostFactory(factory) {
      workerHostFor = factory;
    },
    setCoordinatorLookup(lookup) {
      coordinatorOf = lookup;
    },
    setActiveWorkLookup(lookup) {
      hasActiveWork = lookup;
    },

    start() {
      client.start();
    },
    syncAgyConfig,
    syncPiUltraConfig,
    async shutdown(timeoutMs) {
      for (const stored of deps.store.all()) {
        const state = live.get(stored.id);
        if (state) {
          state.activity += 1;
          state.roundEpoch += 1;
        }
        tellObservers((observer) => observer.activity?.(stored.id, 'abort'));
      }
      wakeRounds();
      deps.store.flush();
      await client.shutdown(timeoutMs);
      unattendedSessions.clear();
      failDescribes(translate('agent.workerUnavailable'));
      failCompletions(translate('agent.workerUnavailable'));
      for (const [sessionId, state] of live) {
        if (state.running) {
          interrupted(
            sessionId,
            state,
            'Worker attempt interrupted: the application shut down during the run'
          );
        }
        detach(sessionId, state);
      }
      deps.store.flush();
    },
    list(workspaceId) {
      const sessions = deps.store.list(workspaceId);
      // 列表马上返回缓存里的分支；分支在后台重读，变了再广播 sessions:changed
      rereadBranches(
        sessions.filter((session) => session.archivedAt === undefined).map((session) => session.cwd)
      );
      return sessions.map(withBranch);
    },
    async create(input) {
      const workspace = deps.workspaces.get(input.workspaceId);
      if (!workspace) return fail(translate('common.workspaceNotFound'));
      const roleResult = await roleForSession(
        { roleId: input.roleId, ...(input.bot ? { bot: input.bot } : {}) },
        false
      );
      if (!roleResult.ok) return roleResult;
      const { role } = roleResult;
      // Bot 会话走与 botModelFor 相同的规则；带 bot.chat 的群会话固定用 groupModel，禁止建出本机 CLI 模型会话
      let model: SessionModelRef;
      if (input.bot) {
        const resolved = await resolveBotModel({
          role,
          group: input.bot.chat !== undefined,
        });
        if (!resolved.ok) return resolved;
        const chosen = input.bot.chat ? resolved.groupModel : resolved.model;
        if (!chosen) return fail(translate('providers.noProviders'));
        model = sessionModelOf(chosen, chosen.thinking, chosen.fastMode);
      } else {
        const resolved = await resolveRoleModel(role, input.model);
        if (!resolved.ok) return resolved;
        model = resolved.model;
      }
      const time = now();
      const stored: StoredSession = {
        id: newId(),
        workspaceId: workspace.id,
        roleId: role.id,
        title: input.title ?? role.name,
        cwd: workspace.repoPath,
        status: 'idle',
        createdAt: time,
        updatedAt: time,
        model,
        approvalMode: role.approvalMode,
        ...(input.title === undefined ? { autoTitle: true } : {}),
        ...(input.bot ? { bot: input.bot } : {}),
        // Bot 的群会话：加护栏，审批档位取 Bot 配置的值
        ...(input.bot?.chat ? { profile: 'group' as const } : {}),
      };
      deps.store.put(stored);
      // Bot 会话不改动所属工作区的「上次用的模型」
      if (!input.bot) deps.lastModels?.set(workspace.id, model);
      changed(workspace.id);
      return { ok: true, session: summaryOf(stored) };
    },
    remove,
    isSessionBusy(sessionId) {
      const stored = deps.store.get(sessionId);
      return stored !== undefined && isBusy(stored);
    },
    prompt,
    promptWhenIdle,
    resumeAfterInterruption,
    steer,
    suggestReply,
    async retryCompaction(sessionId) {
      const stored = deps.store.get(sessionId);
      if (!stored) return fail(translate('common.sessionNotFound'));
      const state = liveOf(sessionId);
      if (isBusy(stored)) return fail(translate('agent.switchWhileRunning'));
      if (state.spawned && state.contextRuntime && !state.contextRuntime.recoveryRequired)
        return fail(translate('agent.noCompactionRecovery'));
      invalidateSuggestion(sessionId, state);
      const operation: PendingCompactionRecovery = {
        requestId: `compaction-recovery-${++recoverySeq}`,
        phase: 'loading',
        cancelled: false,
      };
      state.recovery = operation;
      state.running = true;
      state.interruption = undefined;
      state.lastError = undefined;
      setStatus(sessionId, 'running');
      // ACK acceptance now. Opening the original jsonl and checking its checkpoint happen asynchronously.
      void startRecovery(stored, state, operation);
      return { ok: true };
    },
    async compact(sessionId) {
      const stored = deps.store.get(sessionId);
      if (!stored) return fail(translate('common.sessionNotFound'));
      const state = liveOf(sessionId);
      if (isBusy(stored)) return fail(translate('agent.compactWhileRunning'));
      const phase = state.contextRuntime?.compaction?.phase;
      if (phase === 'running' || phase === 'backoff')
        return fail(translate('agent.compactWhileCompacting'));
      if (state.contextRuntime?.recoveryRequired)
        return fail(translate('agent.compactionRecoveryRequired'));
      invalidateSuggestion(sessionId, state);
      const operation: PendingCompactionRecovery = {
        requestId: `compaction-manual-${++recoverySeq}`,
        phase: 'loading',
        cancelled: false,
        manual: true,
      };
      state.recovery = operation;
      state.running = true;
      state.interruption = undefined;
      state.lastError = undefined;
      setStatus(sessionId, 'running');
      // Loading an unloaded session and compacting happen asynchronously after the ACK.
      void startRecovery(stored, state, operation);
      return { ok: true };
    },
    async takeBackQueued(sessionId) {
      if (!deps.store.get(sessionId)) return fail(translate('common.sessionNotFound'));
      const state = live.get(sessionId);
      if (!state?.spawned) return { ok: true, texts: [] };
      const identity = identityOf(sessionId, state);
      const requestId = `take-back-${++takeBackSeq}`;
      return new Promise((resolve) => {
        const timer = setTimeout(
          () => settle(fail(translate('agent.workerUnavailable'))),
          TAKE_BACK_TIMEOUT_MS
        );
        const settle = (result: IpcResult<{ texts: string[] }>) => {
          clearTimeout(timer);
          takingBack.delete(requestId);
          resolve(result);
        };
        takingBack.set(requestId, { ...identity, settle });
        if (!send({ type: 'take-back-queued', identity, requestId }))
          settle(fail(translate('agent.workerUnavailable')));
      });
    },
    async abort(sessionId) {
      if (!deps.store.get(sessionId)) return fail(translate('common.sessionNotFound'));
      const state = liveOf(sessionId);
      invalidateSuggestion(sessionId, state);
      state.activity += 1;
      state.roundEpoch += 1;
      const recovery = state.recovery;
      if (recovery) {
        recovery.cancelled = true;
        if (recovery.phase === 'loading') {
          // No recovery command was sent. Invalidate pending reads before they can spawn, and discard
          // a spawn that won the final microtask race without killing the shared worker process.
          if (state.spawned)
            send({ type: 'dispose-session', identity: identityOf(sessionId, state) });
          detach(sessionId, state);
          setStatus(sessionId, 'idle');
        }
      }
      for (const [requestId, pending] of approvals) {
        if (pending.sessionId === sessionId) approvals.delete(requestId);
      }
      wakeRounds();
      tellObservers((observer) => observer.activity?.(sessionId, 'abort'));
      if (!state.spawned) {
        // 尚未投递的旧轮已被 roundEpoch 作废，没有 SDK 会再发结算。
        if (state.prompting) deliver(sessionId, state, { type: 'agent_settled', aborted: true });
        return { ok: true };
      }
      return send({ type: 'abort', identity: identityOf(sessionId, state) })
        ? { ok: true }
        : fail(translate('agent.workerUnavailable'));
    },
    async history(sessionId) {
      const stored = deps.store.get(sessionId);
      if (!stored) return fail(translate('common.sessionNotFound'));
      rereadBranches([stored.cwd]);
      const before = live.get(sessionId);
      const readSeq = before?.sessionSeq ?? 0;
      const readGeneration = before?.generation ?? 0;
      const readActivity = before?.activity ?? 0;
      const wasActive = !!(before?.spawned || before?.recovery || before?.prompting);
      try {
        const projection = await readHistoryProjection(
          sessionFilePath(deps.agentDir, sessionId),
          sessionId,
          {
            running: before?.running ?? false,
          }
        );
        const state = live.get(sessionId);
        const stableCold =
          !wasActive &&
          !state?.spawned &&
          !state?.recovery &&
          !state?.prompting &&
          (state?.sessionSeq ?? 0) === readSeq &&
          (state?.generation ?? 0) === readGeneration &&
          (state?.activity ?? 0) === readActivity;
        return {
          ok: true,
          messages: projection.messages,
          ...(state?.contextRuntime
            ? {
                contextRuntime: state.contextRuntime,
                contextRuntimeSeq: state.contextRuntimeSeq ?? readSeq,
              }
            : {
                // Never label an older disk read with a newer live sequence, including while loading.
                contextRuntimeSeq: readSeq,
                ...(stableCold && projection.contextRecovery
                  ? { contextRecovery: projection.contextRecovery }
                  : {}),
              }),
        };
      } catch (error) {
        return fail(translate('agent.historyFailed', { error: errorMessage(error) }));
      }
    },
    async respondApproval({ sessionId, requestId, decision }) {
      const pending = approvals.get(requestId);
      if (!pending || pending.sessionId !== sessionId)
        return fail(translate('agent.approvalNotFound'));
      approvals.delete(requestId);
      if (now() >= pending.expiresAt) return fail(translate('agent.approvalExpired'));
      const state = live.get(sessionId);
      if (!state?.spawned || state.generation !== pending.generation) {
        return fail(translate('agent.approvalStale'));
      }
      const identity = { sessionId, generation: pending.generation };
      return send({ type: 'respond-approval', identity, requestId, decision })
        ? { ok: true }
        : fail(translate('agent.workerUnavailable'));
    },
    botModelFor,
    refreshBot,
    setModel,
    modelOptions,
    checkThinking,
    setApprovalMode,
    setPlanMode,
    setConfirmDangerousActions,
    refreshBranches() {
      // 只重读未归档会话的目录：归档会话与已清理的 worktree 不起 git
      rereadBranches(
        deps.store
          .all()
          .filter((session) => session.archivedAt === undefined)
          .map((session) => session.cwd)
      );
    },
    get(sessionId) {
      const stored = deps.store.get(sessionId);
      return stored ? summaryOf(stored) : undefined;
    },
    observe(observer) {
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    },
    setUnattended(sessionId, enabled) {
      if (enabled) unattendedSessions.add(sessionId);
      else unattendedSessions.delete(sessionId);
    },
  };
}

function isIntegerIn(value: unknown, min: number, max: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
}

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error };
}

function defaultLog(level: LogLevel, message: string): void {
  if (level === 'error') console.error(message);
  else if (level === 'warn') console.warn(message);
  else console.log(message);
}

/** 角色配的模型（含思考档位） */
function modelRefOf(role: Role): SessionModelRef | undefined {
  return role.model ? sessionModelOf(role.model, role.model.thinking) : undefined;
}

function qualifiedModelId({ providerId, modelId }: ModelRef): string {
  return `${providerId}/${modelId}`;
}

/** 交给解析器的引用：服务 id、模型 id 与 Fast 开关；思考档位由会话记录另外带 */
function bareRef({ providerId, modelId, fastMode }: ModelRef): ModelRef {
  return { providerId, modelId, ...(fastMode === true ? { fastMode: true } : {}) };
}

/**
 * 会话记录只存设置里的服务 id、模型 id、思考档位与 Fast（不带运行时 provider 键、key 等）。
 * Fast 只取解析器确认过协议后的值：切到不支持的模型时记录里自动清掉。
 */
function sessionModelOf(
  { providerId, modelId }: ModelRef,
  thinking?: ThinkingLevel,
  fastMode?: boolean
): SessionModelRef {
  return {
    providerId,
    modelId,
    ...(thinking ? { thinking } : {}),
    ...(fastMode === true ? { fastMode: true } : {}),
  };
}

/** spec 的计划模式按会话记录：记录里开着时才带，不分角色；派发出的 worker 会话永远不带 */
function withPlanMode(spec: SpawnSessionSpec, stored: StoredSession): SpawnSessionSpec {
  const { planMode: _previous, ...rest } = spec;
  return stored.planMode === true && stored.dispatchId === undefined
    ? { ...rest, planMode: true }
    : rest;
}

function queryOf(entry: ModelQuery & { baseUrl?: string }): ModelQuery {
  const { api, baseUrl, modelId } = entry;
  return {
    api,
    modelId,
    ...modelReasoning(entry),
    ...(entry.reasoningEfforts && isOpenAiRelay(api, baseUrl) ? { isRelay: true } : {}),
  };
}

/** 只按影响能力的字段复用答案；空声明与缺省分开，端点和凭证不入键。 */
function capabilityKey(query: ModelQuery): string {
  const { api, modelId, reasoning, isRelay, reasoningEfforts, defaultReasoningEffort } = query;
  return JSON.stringify([
    api,
    modelId,
    reasoning === true,
    isRelay === true,
    reasoningEfforts,
    defaultReasoningEffort,
  ]);
}

function roleOptions(roles: readonly Role[]): AgentRoleOption[] {
  return roles.map(({ id, name, description }) =>
    description ? { id, name, description } : { id, name }
  );
}

/** 会话标题：去掉开头的文档附件块后，第一行非空文本去掉 Markdown 标记，压成一行 */
export function titleFrom(text: string): string {
  const line =
    splitChatFiles(text)
      .text.split('\n')
      .map((candidate) => candidate.replace(/^[\s#>*\-+]+/, '').trim())
      .find(Boolean) ?? '';
  const flat = line.replace(/\s+/g, ' ');
  return flat.length > TITLE_MAX_CHARS ? `${flat.slice(0, TITLE_MAX_CHARS - 1)}…` : flat;
}
