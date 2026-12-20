import {
  type ApprovalMode,
  type FynvraSessionEvent,
  type FynvraSessionEventBody,
  isApprovalMode,
  isStandardThinkingLevel,
  isThinkingLevel,
  normalizeThinkingLevel,
  parseRole,
  type Role,
  type SessionProfile,
  type ThinkingLevel,
} from '@fynvra/core';
import { parseAgyModelEntries } from '../agy/catalog';
import type { AgyModelEntry } from '../agy/types';
import { asRecord, isNonEmptyString } from '../guards';
import { parseResolvedNetworkProxy, type ResolvedNetworkProxy } from '../networkProxy';
import {
  MAX_REASONING_EFFORTS,
  parseReasoningEfforts,
  type ReasoningEfforts,
} from '../reasoningEfforts';
import {
  type ApprovalDecision,
  type ApprovalKind,
  type ChatImage,
  isThinkingSource,
  MAX_REPLY_SUGGESTION_CHARS,
  type ModelThinkingCapability,
  parseChatImages,
  type SessionStatus,
} from './chat';
import { parseCompactionState, parseContextRuntime, parseRetryState } from './contextRuntime';
import { MEMORY_INDEX_MAX_CHARS } from './memory';
import { isPluginProviderName, isRegistryId } from './plugins';
import {
  type CompactionStrategy,
  isCompactionStrategy,
  isCompactionThresholdTokens,
  isCompactionTimeoutMs,
} from './settings';

/**
 * Main ⇄ Agent Worker（utilityProcess，`src/agent`）的消息协议（ARCHITECTURE §3）。
 * 两端收到的消息一律先经本文件的 parser 按 `unknown` 收窄：类型不认识或字段不合法的整条丢弃。
 */

/**
 * 会话身份。Main 每次在 worker 里（重新）创建会话都换一个更大的 generation，
 * 两端都丢弃过期 generation 的消息（如崩溃重启前的残留事件、已关闭会话的 host 调用）。
 */
export interface SessionIdentity {
  sessionId: string;
  generation: number;
}

/** 跨进程可序列化的模型描述（ARCHITECTURE §9.5）；worker 进程内再换成 agent-runtime 的 ResolvedModel。 */
export interface ResolvedModelSpec extends ReasoningEfforts {
  providerId: string;
  api: string;
  baseUrl?: string;
  apiKey?: string;
  modelId: string;
  thinking?: ThinkingLevel;
  /** 会话自己的 Fast（优先服务）开关；只对 OpenAI Responses / Chat Completions 发送 service_tier */
  fastMode?: boolean;
  /**
   * 设置里模型条目的 reasoning 标记：只对 pi 内置目录里没有、也推断不出的模型生效（按协议兜底）；
   * 目录里有的、按目录推断出来的，以目录为准
   */
  reasoning?: boolean;
  /** 设置里模型条目的上下文窗口 / 最大输出（token，正整数）：优先于 pi 目录、推断与兜底 */
  contextWindow?: number;
  maxOutput?: number;
}

/**
 * describe-models 的一项：按协议与模型 id 在 pi 内置目录里找；找不到就按目录里最接近的模型推断，
 * 再找不到时按协议兜底（看 reasoning 标记）
 */
export interface ModelQuery extends ReasoningEfforts {
  api: string;
  modelId: string;
  reasoning?: boolean;
  /** 仅描述能力时由 Main 按端点计算，实际请求由 worker 重新判断。 */
  isRelay?: boolean;
}

/** models-described 的结果：成功时与 describe-models 的 models 一一对应、顺序相同 */
export type ModelsDescribedResult =
  | { ok: true; models: ModelThinkingCapability[] }
  | { ok: false; error: string };

/** 项目记忆的注入（§7.15）：index 是注入的目录，write 表示可注册直聊专用的写入和工作历史工具。 */
export interface SpawnMemorySpec {
  index: string;
  write: boolean;
}

/** complete-text 的上限（§7.15 进程协议） */
export const COMPLETE_TEXT_SYSTEM_PROMPT_MAX = 20_000;
export const COMPLETE_TEXT_PROMPT_MAX = 200_000;
export const COMPLETE_TEXT_MAX_TOKENS = 8192;
export const COMPLETE_TEXT_TIMEOUT_MAX_MS = 300_000;

/** complete-text 的结果（text-completed 带回） */
export type TextCompletedResult = { ok: true; text: string } | { ok: false; error: string };

/** 角色挂载的 MCP 服务器（Main 已解析；env / headers 明文只在 Main → worker 这一跳出现）。 */
export interface AgentMcpServer {
  name: string;
  /** stdio 服务器 */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** HTTP 服务器 */
  url?: string;
  headers?: Record<string, string>;
}

/** dispatch_task 可选的角色（与 agent-runtime 的 RoleOption 同形）。 */
export interface AgentRoleOption {
  id: string;
  name: string;
  description?: string;
}

/** dispatch_task 可选的工作流（orchestrator 会话用）：id、名称、说明、各步名称与角色 */
export interface AgentWorkflowOption {
  id: string;
  name: string;
  description?: string;
  steps: { name: string; roleId: string }[];
  /** 图的文字摘要（summarizeWorkflow），如 `开发 [worker] → (测试 [worker] ‖ 审查 [worker])` */
  summary?: string;
}

/**
 * 插件可见的模型服务（「设置 → 模型服务」里已启用、有 key、有模型的服务）：worker 按服务 id 注册成 pi provider，
 * 插件经 ctx.modelRegistry 按名字查找（与原生 pi 读 models.json 一致）。只对挂了插件的会话下发；
 * key 明文只在 Main → worker 这一跳出现。
 */
export interface PluginProviderSpec {
  /**
   * 插件查找用的名字：Fynvra 服务 id，或 providerMap 里的插件服务名（别名）；
   * 符合 {@link isPluginProviderName}
   */
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  apiKey: string;
  models: (ReasoningEfforts &
    Pick<ResolvedModelSpec, 'reasoning' | 'contextWindow' | 'maxOutput'> & { id: string })[];
}

/** 角色挂载的插件：agent 据此把调用栈里的路径对应到插件 id（识别插件按名字找了哪些模型服务） */
export interface PluginRefSpec {
  id: string;
  /** 插件实际加载的绝对路径（与 plugins 里的相同） */
  path: string;
}

const MAX_PLUGIN_PROVIDERS = 64;
const MAX_PLUGIN_REFS = 64;
const MAX_PLUGIN_PROVIDER_MODELS = 512;

/** `spawn-session` 的会话参数：全部由 Main 解析好，worker 不读任何 Main 的存储。 */
export interface SpawnSessionSpec {
  /** Snapshot for shell/Git subprocesses only, never the shared worker environment. */
  /** system 模式下 Main 解析出的系统代理地址随 url 下发（不落盘） */
  networkProxy?: ResolvedNetworkProxy;
  /** web_fetch 允许访问本机回环地址；只有开启时才带 */
  webFetchAllowLoopback?: true;
  /** full 档命中保护底线（rm -rf、git push 等）仍要人确认；只有开启时才带，运行中由 set-confirm-dangerous-actions 切换 */
  confirmDangerousActions?: true;
  role: Role;
  /** 会话工作目录：工作区仓库根或 worktree（Main 由记录推导） */
  cwd: string;
  /** pi 会话 jsonl 的绝对路径（Main 决定；不存在时新建，存在时续写） */
  sessionFile: string;
  /**
   * 会话的聊天附件副本目录（绝对路径，Main 决定）：对 agent 是只读根——读文件 / 搜索工具可读（档位会话也可），
   * write / edit 等改文件的工具一律拦下
   */
  attachmentsDir?: string;
  /** API key 只在这一跳从 Main 交给 worker */
  model: ResolvedModelSpec;
  /** 已解析的 skill 目录或 SKILL.md 路径 */
  skills: string[];
  mcpServers: AgentMcpServer[];
  /** 角色挂载的插件（pi 包目录或扩展文件）的绝对路径；缺失按 `[]`，兼容旧消息 */
  plugins?: string[];
  /** 插件 id 与路径的对应（见 {@link PluginRefSpec}）；只有挂了插件的会话才带 */
  pluginRefs?: PluginRefSpec[];
  /** 插件可见的模型服务；只有挂了插件的会话才带（见 {@link PluginProviderSpec}） */
  pluginProviders?: PluginProviderSpec[];
  /** Main reads the selected file on every spawn; worker never accesses its source path. */
  instructionFile?: { name: string; content: string };
  /** 由编排派发的 worker 会话：加 ask_coordinator / report_done，背后是 Main 的 WorkerHost */
  worker: boolean;
  /** dispatch_task 的角色枚举（orchestrator 策略的会话用） */
  roles: AgentRoleOption[];
  /** dispatch_task 可选的工作流（orchestrator 策略的会话用）；缺省视为空 */
  workflows?: AgentWorkflowOption[];
  /**
   * bash 工具用的 shell（Main 解析：settings.json 的 `preferences.shellPath`，或 Windows 上探测到的 Git Bash）；
   * 缺省时由 pi 自己找，Windows 上可能取到 PATH 上的 WSL bash.exe
   */
  shellPath?: string;
  /**
   * 上下文自动压缩策略：缺省为 Magic Context，禁用 pi 原生自动压缩及隐式回退。
   * 显式 `native` 使用原生压缩，`off` 关闭自动压缩；Magic 失败后保留输入并等待显式恢复。
   * Main 在加载（包括显式恢复重载）时读取已保存的设置；运行中的会话不热切换
   */
  compactionStrategy?: CompactionStrategy;
  compactionTimeoutMs?: number;
  /** 用户设定的自动压缩阈值（token）；缺省按模型窗口自动决定。Main 在 spawn 时读取设置 */
  compactionThresholdTokens?: number;
  /**
   * 会话所在工作区没有 git（`vcs: 'none'`），编排原地进行：orchestrator 的提示词追加非 git 模式说明，
   * 派发的 worker 换用不提交的契约。Main 每次 spawn 时按工作区决定
   */
  inPlace?: boolean;
  /**
   * 计划模式：会话记录里开着时才带（true），不分角色；派发出的 worker 会话永远不带。
   * 开启时主 agent 写计划（write_plan）和 Markdown 文档（write_doc），dispatch_task 被拒绝；
   * 其他角色只能写/改 Markdown 文档，改其他文件的工具被拦截，非只读命令和 MCP 工具要人确认。运行中由 set-plan-mode 切换
   */
  planMode?: boolean;
  /** 会话档位（渠道插件会话）：来自会话记录，普通会话不带 */
  profile?: SessionProfile;
  /** 档位会话的输出语言名（如 `Simplified Chinese`）：取自界面语言，普通会话不带 */
  profileLanguage?: string;
  /**
   * group 档位禁止读写的绝对路径（Main 算：userData、pi agentDir、家目录下的凭据目录与文件）；
   * 只有 group 会话带
   */
  groupSensitivePaths?: string[];
  /** 项目记忆（§7.15）：只给需要注入的非档位会话带；缺省 = 不注入、不注册工具 */
  memory?: SpawnMemorySpec;
}

/**
 * host-invoke 的目标：编排工具背后的 OrchestrationHost、worker 工具背后的 WorkerHost，
 * 或 fynvra_config 背后的 Main 配置宿主（所有会话都有）。
 */
export type HostKind = 'orchestration' | 'worker' | 'config' | 'telegram' | 'memory' | 'browser';

/** 配置 Fynvra 的 agent 工具名（与 agent-runtime 的 CONFIG_TOOL_NAME 相同） */
export const CONFIG_TOOL_NAME = 'fynvra_config';
const SECRET_MASK = '***';

/**
 * fynvra_config 的参数可能带 MCP env / headers 明文：展示（会话事件、历史投影）前把值换成掩码，只留键名。
 * 其他工具原样返回。
 */
export function redactToolArgs(toolName: string, args: unknown): unknown {
  if (toolName !== CONFIG_TOOL_NAME) return args;
  const record = asRecord(args);
  const server = asRecord(record?.server);
  if (!record || !server) return args;
  const masked: Record<string, unknown> = { ...server };
  for (const key of ['env', 'headers'] as const) {
    if (server[key] !== undefined) masked[key] = maskSecretFields(server[key]);
  }
  return { ...record, server: masked };
}

function maskSecretFields(raw: unknown): unknown {
  if (Array.isArray(raw)) {
    return raw.map((item) => {
      const field = asRecord(item);
      return field
        ? { key: field.key, ...(field.value !== undefined ? { value: SECRET_MASK } : {}) }
        : SECRET_MASK;
    });
  }
  const map = asRecord(raw);
  return map ? Object.fromEntries(Object.keys(map).map((key) => [key, SECRET_MASK])) : SECRET_MASK;
}

/** Host 调用结果的线上形态（agent-runtime 的 HostResult）：失败带 error，成功时其余字段原样透传。 */
export type HostCallResult =
  | ({ ok: true } & Record<string, unknown>)
  | { ok: false; error: string };

export type LogLevel = 'info' | 'warn' | 'error';

/** 待审批请求有效期：worker 超时按 deny，Main 据此校验 expiresAt。 */
export const APPROVAL_TIMEOUT_MS = 10 * 60_000;

/** 审批门挂起的工具调用；Main 不加载 agent-runtime，展示内容由 worker 分类生成。 */
export interface AgentApprovalRequest {
  requestId: string;
  toolCallId: string;
  toolName: string;
  kind: ApprovalKind;
  title: string;
  /** 命令全文 / 文件路径 / 参数预览 */
  detail: string;
  /** 命中的保护底线（如 git push）：任何档位都要人确认。 */
  protectedAction?: string;
  /** epoch ms：worker 到期按 deny 结束 */
  expiresAt: number;
}

/** Main → worker。 */
export type AgentCommand =
  | { type: 'spawn-session'; identity: SessionIdentity; spec: SpawnSessionSpec }
  /**
   * 会话运行中到达时排到当前回合之后（followUp）。可以带图片（用户粘贴的），带图片时 text 可以是空串，
   * 不带图片时 text 不能为空
   */
  | { type: 'prompt'; identity: SessionIdentity; text: string; images?: ChatImage[] }
  /**
   * 会话运行中插话（当前工具调用结束后送达）；空闲时等同 prompt。图片规则同 prompt：
   * 带图片时 text 可以是空串，不带图片时 text 不能为空
   */
  | { type: 'steer'; identity: SessionIdentity; text: string; images?: ChatImage[] }
  | { type: 'retry-compaction'; identity: SessionIdentity; requestId: string }
  /** 手动压缩空闲会话；结果回同一 requestId 的 compaction-recovery-result，Stop 经 abort 取消 */
  | { type: 'compact'; identity: SessionIdentity; requestId: string }
  /** 撤回运行中以 steer 排队、尚未被模型读到的输入；结果回同一 requestId 的 queue-taken-back */
  | { type: 'take-back-queued'; identity: SessionIdentity; requestId: string }
  | { type: 'abort'; identity: SessionIdentity }
  | { type: 'dispose-session'; identity: SessionIdentity }
  | {
      type: 'respond-approval';
      identity: SessionIdentity;
      requestId: string;
      decision: ApprovalDecision;
    }
  /** Main 回传 OrchestrationHost / WorkerHost 的调用结果 */
  | { type: 'host-result'; identity: SessionIdentity; callId: string; result: HostCallResult }
  /**
   * 换会话的模型 / 思考档位（spec 同 spawn-session）：worker 先注册 provider 再调 pi 的 setModel，
   * 下一次 prompt 起生效，pi 的会话历史保留
   */
  | { type: 'set-model'; identity: SessionIdentity; model: ResolvedModelSpec }
  /**
   * 换会话审批档位：worker 调 gate.setMode，下一次工具调用起按新档位，运行中也可切换。
   * allowSession 记忆保留；从 full 切回更严档位清空，不自动答复已有请求。
   */
  | { type: 'set-approval-mode'; identity: SessionIdentity; mode: ApprovalMode }
  /**
   * 切换计划模式（不分角色，不发给派发出的 worker 会话）：worker 更新会话的开关，
   * 下一次工具调用起按新状态，运行中也可切换
   */
  | { type: 'set-plan-mode'; identity: SessionIdentity; enabled: boolean }
  /** 切换「危险操作需要确认」：下一次工具调用起按新值，运行中也可切换 */
  | { type: 'set-confirm-dangerous-actions'; identity: SessionIdentity; enabled: boolean }
  /**
   * 为刚结束的一轮生成一条输入框灰字建议：只带 Main 记下的 settled 轮次 id，不带对话正文 / 模型配置。
   * worker 只在会话当前空闲且 generation 未变时生成；结果必须回同一 requestId 与 roundId
   */
  | {
      type: 'suggest-reply';
      identity: SessionIdentity;
      requestId: string;
      roundId: number;
      /** worker 侧的轮次计数（每正常 settle 一次 +1）：生成前后都要与发送时一致 */
      round: number;
    }
  /** 用户已开始新一轮 / 换模型 / 切会话了：中止仍在途的建议请求 */
  | { type: 'cancel-suggestion'; identity: SessionIdentity; requestId: string }
  /** 查模型的思考档位（进程级，不带 identity）；worker 回同一 requestId 的 models-described */
  | { type: 'describe-models'; requestId: string; models: ModelQuery[] }
  /**
   * 独立的文本补全（进程级，不带 identity）：无工具、不重试，按 timeoutMs 中止；档位明确指定才传给模型。
   * worker 回同一 requestId 的 text-completed。key 只在这一跳随 model 下发
   */
  | {
      type: 'complete-text';
      requestId: string;
      model: ResolvedModelSpec;
      thinking?: ThinkingLevel;
      systemPrompt: string;
      prompt: string;
      maxTokens: number;
      timeoutMs: number;
    }
  /** 同步本机 `agy` 可执行文件路径与可用模型清单（进程级，不带 identity） */
  | { type: 'set-agy-config'; binaryPath?: string; models: AgyModelEntry[] }
  /** 同步本机官方 `pi` CLI 可执行文件路径（进程级，不带 identity） */
  | { type: 'set-pi-ultra-config'; binaryPath?: string }
  /** 关闭全部会话后退出进程（进程级，不带 identity） */
  | { type: 'shutdown' };

/** worker → Main。 */
export type AgentWorkerEvent =
  /** 已接上 parentPort，可以接收命令（进程级） */
  | { type: 'ready' }
  /** `seq` 按 identity 从 1 递增，与 `event.seq` 相同 */
  | { type: 'session-event'; identity: SessionIdentity; seq: number; event: FynvraSessionEvent }
  | { type: 'session-status'; identity: SessionIdentity; status: SessionStatus }
  /** dispose-session 的回执：worker 已关闭（或本就不持有）该会话，Main 可删其工作目录 */
  | { type: 'session-disposed'; identity: SessionIdentity }
  | {
      type: 'compaction-recovery-result';
      identity: SessionIdentity;
      requestId: string;
      result: { ok: true } | { ok: false; error: string };
    }
  /** take-back-queued 的结果：texts 是被撤回输入的原文，按原顺序 */
  | {
      type: 'queue-taken-back';
      identity: SessionIdentity;
      requestId: string;
      result: { ok: true; texts: string[] } | { ok: false; error: string };
    }
  | {
      type: 'host-invoke';
      identity: SessionIdentity;
      callId: string;
      kind: HostKind;
      method: string;
      input: unknown;
    }
  /** 调用方已放弃（工具被中止或等待超时），Main 应中止对应的 host 调用 */
  | { type: 'host-cancel'; identity: SessionIdentity; callId: string }
  /**
   * 审批门在等人确认：Main 登记并推 sessions:approval-request。
   * 随后同一 requestId 的 approval_request 会话事件关联工具调用。
   */
  | { type: 'approval-request'; identity: SessionIdentity; request: AgentApprovalRequest }
  /**
   * 端点因 max_tokens 超范围拒绝请求，会话已降到它报的上限并静默重发：Main 把 maxOutput 写回该会话模型的设置
   * （只降不升、不超过窗口），之后的会话一开始就用对的值。不推给 Renderer
   */
  | { type: 'model-limits-learned'; identity: SessionIdentity; modelId: string; maxOutput: number }
  /** `fatal`：worker 已不再持有该会话（如创建失败），下次使用前 Main 必须重新 spawn */
  | { type: 'session-error'; identity: SessionIdentity; error: string; fatal: boolean }
  /** 建议请求的结果：text 为空表示没有明确建议或生成失败；Main 只认仍挂在表里的 requestId */
  | {
      type: 'suggestion-result';
      identity: SessionIdentity;
      requestId: string;
      roundId: number;
      round: number;
      text: string;
    }
  /** describe-models 的回答（进程级） */
  | { type: 'models-described'; requestId: string; result: ModelsDescribedResult }
  /** complete-text 的回答（进程级）；错误文本不带密钥 */
  | { type: 'text-completed'; requestId: string; result: TextCompletedResult }
  /** 诊断日志（进程级） */
  | { type: 'log'; level: LogLevel; message: string }
  /** 插件按名字找了一个模型服务（进程级；同一进程内每个「插件 + 名字」只报一次） */
  | { type: 'plugin-provider-lookup'; pluginId: string; name: string };

// Record 键强制穷举联合类型：chat.ts / core 加了成员而这里没加会编译失败。
const SESSION_STATUS_SET: Record<SessionStatus, true> = {
  idle: true,
  running: true,
  'waiting-approval': true,
  error: true,
};
const APPROVAL_DECISION_SET: Record<ApprovalDecision, true> = {
  allow: true,
  allowSession: true,
  deny: true,
};
const APPROVAL_KIND_SET: Record<ApprovalKind, true> = {
  command: true,
  'file-edit': true,
  'file-write': true,
  mcp: true,
  network: true,
  plugin: true,
};
const HOST_KIND_SET: Record<HostKind, true> = {
  orchestration: true,
  worker: true,
  config: true,
  telegram: true,
  memory: true,
  browser: true,
};
const LOG_LEVEL_SET: Record<LogLevel, true> = { info: true, warn: true, error: true };

function memberOf<T extends string>(set: Record<T, true>, value: unknown): value is T {
  return typeof value === 'string' && Object.hasOwn(set, value);
}

export function isSessionStatus(value: unknown): value is SessionStatus {
  return memberOf(SESSION_STATUS_SET, value);
}

export function isApprovalDecision(value: unknown): value is ApprovalDecision {
  return memberOf(APPROVAL_DECISION_SET, value);
}

/** Main → worker 消息收窄；不合法返回 null。 */
export function parseAgentCommand(raw: unknown): AgentCommand | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (record.type === 'shutdown') return { type: 'shutdown' };
  if (record.type === 'set-agy-config') {
    const { binaryPath, models } = record;
    if (!isOptional(binaryPath, isNonEmptyString) || !Array.isArray(models)) return null;
    const parsedModels = parseAgyModelEntries(models);
    if (parsedModels.length !== models.length) return null;
    return {
      type: 'set-agy-config',
      ...(binaryPath !== undefined ? { binaryPath: binaryPath as string } : {}),
      models: parsedModels,
    };
  }
  if (record.type === 'set-pi-ultra-config') {
    const { binaryPath } = record;
    if (!isOptional(binaryPath, isNonEmptyString)) return null;
    return {
      type: 'set-pi-ultra-config',
      ...(binaryPath !== undefined ? { binaryPath: binaryPath as string } : {}),
    };
  }
  if (record.type === 'describe-models') {
    const models = parseList(record.models, parseModelQuery);
    return isNonEmptyString(record.requestId) && models
      ? { type: 'describe-models', requestId: record.requestId, models }
      : null;
  }
  if (record.type === 'complete-text') return parseCompleteText(record);
  const identity = parseIdentity(record.identity);
  if (!identity) return null;
  switch (record.type) {
    case 'spawn-session': {
      const spec = parseSpawnSessionSpec(record.spec);
      return spec ? { type: 'spawn-session', identity, spec } : null;
    }
    case 'set-model': {
      const model = parseModelSpec(record.model);
      return model ? { type: 'set-model', identity, model } : null;
    }
    case 'set-approval-mode':
      return isApprovalMode(record.mode)
        ? { type: 'set-approval-mode', identity, mode: record.mode }
        : null;
    case 'set-plan-mode':
      return isBoolean(record.enabled)
        ? { type: 'set-plan-mode', identity, enabled: record.enabled }
        : null;
    case 'set-confirm-dangerous-actions':
      return isBoolean(record.enabled)
        ? { type: 'set-confirm-dangerous-actions', identity, enabled: record.enabled }
        : null;
    case 'suggest-reply': {
      const { requestId, roundId, round } = record;
      return isNonEmptyString(requestId) && isPositiveInteger(roundId) && isPositiveInteger(round)
        ? { type: 'suggest-reply', identity, requestId, roundId, round }
        : null;
    }
    case 'cancel-suggestion':
      return isNonEmptyString(record.requestId)
        ? { type: 'cancel-suggestion', identity, requestId: record.requestId }
        : null;
    case 'prompt': {
      const { text } = record;
      if (typeof text !== 'string') return null;
      if (record.images === undefined) return text ? { type: 'prompt', identity, text } : null;
      const images = parseChatImages(record.images);
      return images ? { type: 'prompt', identity, text, images } : null;
    }
    case 'steer': {
      const { text } = record;
      if (typeof text !== 'string') return null;
      if (record.images === undefined) return text ? { type: 'steer', identity, text } : null;
      const images = parseChatImages(record.images);
      return images ? { type: 'steer', identity, text, images } : null;
    }
    case 'retry-compaction':
      return isNonEmptyString(record.requestId)
        ? { type: 'retry-compaction', identity, requestId: record.requestId }
        : null;
    case 'compact':
      return isNonEmptyString(record.requestId)
        ? { type: 'compact', identity, requestId: record.requestId }
        : null;
    case 'take-back-queued':
      return isNonEmptyString(record.requestId)
        ? { type: 'take-back-queued', identity, requestId: record.requestId }
        : null;
    case 'abort':
      return { type: 'abort', identity };
    case 'dispose-session':
      return { type: 'dispose-session', identity };
    case 'respond-approval': {
      const { requestId, decision } = record;
      if (!isNonEmptyString(requestId) || !isApprovalDecision(decision)) return null;
      return { type: 'respond-approval', identity, requestId, decision };
    }
    case 'host-result': {
      const result = parseHostCallResult(record.result);
      if (!isNonEmptyString(record.callId) || !result) return null;
      return { type: 'host-result', identity, callId: record.callId, result };
    }
    default:
      return null;
  }
}

/** worker → Main 消息收窄；不合法返回 null。 */
export function parseAgentWorkerEvent(raw: unknown): AgentWorkerEvent | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (record.type === 'ready') return { type: 'ready' };
  if (record.type === 'log') {
    const { level, message } = record;
    return memberOf(LOG_LEVEL_SET, level) && typeof message === 'string'
      ? { type: 'log', level, message }
      : null;
  }
  if (record.type === 'plugin-provider-lookup') {
    const { pluginId, name } = record;
    return isRegistryId(pluginId) && isPluginProviderName(name)
      ? { type: 'plugin-provider-lookup', pluginId, name }
      : null;
  }
  if (record.type === 'models-described') {
    const result = parseModelsDescribedResult(record.result);
    return isNonEmptyString(record.requestId) && result
      ? { type: 'models-described', requestId: record.requestId, result }
      : null;
  }
  if (record.type === 'text-completed') {
    const result = parseTextCompletedResult(record.result);
    return isNonEmptyString(record.requestId) && result
      ? { type: 'text-completed', requestId: record.requestId, result }
      : null;
  }
  const identity = parseIdentity(record.identity);
  if (!identity) return null;
  switch (record.type) {
    case 'session-event': {
      const { seq } = record;
      const event = parseSessionEvent(record.event);
      if (!isPositiveInteger(seq) || !event || event.seq !== seq) return null;
      return { type: 'session-event', identity, seq, event };
    }
    case 'compaction-recovery-result': {
      const result = parseHostCallResult(record.result);
      return isNonEmptyString(record.requestId) && result
        ? {
            type: 'compaction-recovery-result',
            identity,
            requestId: record.requestId,
            result: result.ok ? { ok: true } : { ok: false, error: result.error },
          }
        : null;
    }
    case 'queue-taken-back': {
      if (!isNonEmptyString(record.requestId)) return null;
      const result = asRecord(record.result);
      if (result?.ok === false && typeof result.error === 'string') {
        return {
          type: 'queue-taken-back',
          identity,
          requestId: record.requestId,
          result: { ok: false, error: result.error },
        };
      }
      const { texts } = result ?? {};
      if (result?.ok !== true || !Array.isArray(texts)) return null;
      if (!texts.every((text) => typeof text === 'string')) return null;
      return {
        type: 'queue-taken-back',
        identity,
        requestId: record.requestId,
        result: { ok: true, texts: [...texts] },
      };
    }
    case 'session-status':
      return isSessionStatus(record.status)
        ? { type: 'session-status', identity, status: record.status }
        : null;
    case 'session-disposed':
      return { type: 'session-disposed', identity };
    case 'host-invoke': {
      const { callId, kind, method } = record;
      if (!isNonEmptyString(callId) || !memberOf(HOST_KIND_SET, kind)) return null;
      if (!isNonEmptyString(method)) return null;
      return { type: 'host-invoke', identity, callId, kind, method, input: record.input };
    }
    case 'host-cancel':
      return isNonEmptyString(record.callId)
        ? { type: 'host-cancel', identity, callId: record.callId }
        : null;
    case 'model-limits-learned': {
      const { modelId, maxOutput } = record;
      return isNonEmptyString(modelId) && isPositiveInteger(maxOutput)
        ? { type: 'model-limits-learned', identity, modelId, maxOutput }
        : null;
    }
    case 'session-error': {
      const { error, fatal } = record;
      return typeof error === 'string' && typeof fatal === 'boolean'
        ? { type: 'session-error', identity, error, fatal }
        : null;
    }
    case 'suggestion-result': {
      const { requestId, roundId, round, text } = record;
      return isNonEmptyString(requestId) &&
        isPositiveInteger(roundId) &&
        isPositiveInteger(round) &&
        typeof text === 'string' &&
        text.length <= MAX_REPLY_SUGGESTION_CHARS
        ? { type: 'suggestion-result', identity, requestId, roundId, round, text }
        : null;
    }
    case 'approval-request': {
      const request = parseApprovalRequest(record.request);
      return request ? { type: 'approval-request', identity, request } : null;
    }
    default:
      return null;
  }
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 可选字段：缺省（undefined）放行，有值时必须通过 guard（null 也不合法）。 */
function isOptional<T>(value: unknown, guard: (value: unknown) => value is T): boolean {
  return value === undefined || guard(value);
}

function parseIdentity(raw: unknown): SessionIdentity | null {
  const record = asRecord(raw);
  if (!record) return null;
  const { sessionId, generation } = record;
  return isNonEmptyString(sessionId) && isPositiveInteger(generation)
    ? { sessionId, generation }
    : null;
}

function parseApprovalRequest(raw: unknown): AgentApprovalRequest | null {
  const record = asRecord(raw);
  if (!record) return null;
  const { requestId, toolCallId, toolName, kind, title, detail, protectedAction, expiresAt } =
    record;
  if (!isNonEmptyString(requestId) || !isString(toolCallId) || !isNonEmptyString(toolName)) {
    return null;
  }
  if (!memberOf(APPROVAL_KIND_SET, kind) || !isString(title) || !isString(detail)) return null;
  if (!isOptional(protectedAction, isString)) return null;
  if (!isFiniteNumber(expiresAt) || expiresAt <= 0) return null;
  return {
    requestId,
    toolCallId,
    toolName,
    kind,
    title,
    detail,
    ...(protectedAction !== undefined ? { protectedAction: protectedAction as string } : {}),
    expiresAt,
  };
}

function parseHostCallResult(raw: unknown): HostCallResult | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (record.ok === true) return { ...record, ok: true };
  if (record.ok === false && isString(record.error)) return { ok: false, error: record.error };
  return null;
}

function parseStringList(raw: unknown): string[] | null {
  return Array.isArray(raw) && raw.every(isString) ? [...raw] : null;
}

function parseStringMap(raw: unknown): Record<string, string> | null {
  const record = asRecord(raw);
  if (!record || !Object.values(record).every(isString)) return null;
  return { ...(record as Record<string, string>) };
}

/** 列表里任一元素不合法，整个列表作废。 */
function parseList<T>(raw: unknown, parseItem: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(raw)) return null;
  const items: T[] = [];
  for (const entry of raw) {
    const item = parseItem(entry);
    if (item === null) return null;
    items.push(item);
  }
  return items;
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function parseEfforts(record: Record<string, unknown>): ReasoningEfforts | null {
  const result = parseReasoningEfforts(record, { strict: true });
  // 服务保存时已去重，跨进程的重复声明不再接受。
  const raw = record.reasoningEfforts;
  return Array.isArray(raw) && result?.reasoningEfforts?.length !== raw.length ? null : result;
}

function parseModelSpec(raw: unknown): ResolvedModelSpec | null {
  const record = asRecord(raw);
  if (!record) return null;
  const { providerId, api, baseUrl, apiKey, modelId, thinking, fastMode, reasoning } = record;
  const { contextWindow, maxOutput } = record;
  if (!isNonEmptyString(providerId) || !isNonEmptyString(api) || !isNonEmptyString(modelId)) {
    return null;
  }
  if (!isOptional(baseUrl, isNonEmptyString) || !isOptional(apiKey, isNonEmptyString)) return null;
  const level = normalizeThinkingLevel(thinking);
  const efforts = parseEfforts(record);
  if (
    !efforts ||
    (thinking !== undefined && !level) ||
    !isOptional(fastMode, isBoolean) ||
    !isOptional(reasoning, isBoolean)
  ) {
    return null;
  }
  return {
    providerId,
    api,
    modelId,
    ...efforts,
    ...(baseUrl !== undefined ? { baseUrl: baseUrl as string } : {}),
    ...(apiKey !== undefined ? { apiKey: apiKey as string } : {}),
    ...(level ? { thinking: level } : {}),
    ...(fastMode === true ? { fastMode: true } : {}),
    ...(reasoning !== undefined ? { reasoning: reasoning as boolean } : {}),
    // 非法的窗口值只丢弃这一项，不作废整个 spec
    ...(isPositiveInteger(contextWindow) ? { contextWindow } : {}),
    ...(isPositiveInteger(maxOutput) ? { maxOutput } : {}),
  };
}

function isIntegerIn(value: unknown, min: number, max: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
}

function parseCompleteText(
  record: Record<string, unknown>
): Extract<AgentCommand, { type: 'complete-text' }> | null {
  const { requestId, systemPrompt, prompt, maxTokens, timeoutMs, thinking } = record;
  const model = parseModelSpec(record.model);
  if (!isNonEmptyString(requestId) || !model) return null;
  if (thinking !== undefined && !isThinkingLevel(thinking)) return null;
  if (!isString(systemPrompt) || systemPrompt.length > COMPLETE_TEXT_SYSTEM_PROMPT_MAX) return null;
  if (!isString(prompt) || prompt.length > COMPLETE_TEXT_PROMPT_MAX) return null;
  if (!isIntegerIn(maxTokens, 1, COMPLETE_TEXT_MAX_TOKENS)) return null;
  if (!isIntegerIn(timeoutMs, 1, COMPLETE_TEXT_TIMEOUT_MAX_MS)) return null;
  return {
    type: 'complete-text',
    requestId,
    model,
    ...(thinking !== undefined ? { thinking } : {}),
    systemPrompt,
    prompt,
    maxTokens,
    timeoutMs,
  };
}

function parseTextCompletedResult(raw: unknown): TextCompletedResult | null {
  const record = asRecord(raw);
  if (record?.ok === true) return isString(record.text) ? { ok: true, text: record.text } : null;
  if (record?.ok === false)
    return isString(record.error) ? { ok: false, error: record.error } : null;
  return null;
}

function parseMemorySpec(raw: unknown): SpawnMemorySpec | null {
  const record = asRecord(raw);
  if (!record || !isString(record.index) || record.index.length > MEMORY_INDEX_MAX_CHARS) {
    return null;
  }
  return isBoolean(record.write) ? { index: record.index, write: record.write } : null;
}

function parseModelQuery(raw: unknown): ModelQuery | null {
  const record = asRecord(raw);
  if (!record) return null;
  const { api, modelId, reasoning } = record;
  if (!isNonEmptyString(api) || !isNonEmptyString(modelId)) return null;
  const efforts = parseEfforts(record);
  if (!efforts || !isOptional(reasoning, isBoolean) || !isOptional(record.isRelay, isBoolean))
    return null;
  return {
    api,
    modelId,
    ...efforts,
    ...(reasoning !== undefined ? { reasoning: reasoning as boolean } : {}),
    ...(typeof record.isRelay === 'boolean' ? { isRelay: record.isRelay } : {}),
  };
}

/**
 * 档位都是 fynvra 认识的（含 max，别名 none 归一为 off）、归一后不重复；默认档位必须在可选集合里；
 * 只有远程声明才可能有额外档位。
 */
function parseThinkingCapability(raw: unknown): ModelThinkingCapability | null {
  const record = asRecord(raw);
  if (
    !record ||
    !Array.isArray(record.thinkingLevels) ||
    record.thinkingLevels.length > MAX_REASONING_EFFORTS
  )
    return null;
  const thinkingLevels = parseList(
    record.thinkingLevels,
    (level) => normalizeThinkingLevel(level) ?? null
  );
  if (!thinkingLevels || new Set(thinkingLevels).size !== thinkingLevels.length) return null;
  if (record.source !== 'remote' && !thinkingLevels.every(isStandardThinkingLevel)) return null;
  const capability: ModelThinkingCapability = { thinkingLevels };
  if (record.defaultThinking !== undefined) {
    const defaultThinking = normalizeThinkingLevel(record.defaultThinking);
    if (!defaultThinking || !thinkingLevels.includes(defaultThinking)) return null;
    capability.defaultThinking = defaultThinking;
  }
  if (record.source !== undefined) {
    if (!isThinkingSource(record.source)) return null;
    capability.source = record.source;
  }
  return capability;
}

function parseModelsDescribedResult(raw: unknown): ModelsDescribedResult | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (record.ok === false)
    return isString(record.error) ? { ok: false, error: record.error } : null;
  if (record.ok !== true) return null;
  const models = parseList(record.models, parseThinkingCapability);
  return models ? { ok: true, models } : null;
}

function parseMcpServer(raw: unknown): AgentMcpServer | null {
  const record = asRecord(raw);
  if (!record || !isNonEmptyString(record.name)) return null;
  const { command, url } = record;
  if (!isOptional(command, isNonEmptyString) || !isOptional(url, isNonEmptyString)) return null;
  if (command === undefined && url === undefined) return null;
  const server: AgentMcpServer = { name: record.name };
  if (command !== undefined) server.command = command as string;
  if (url !== undefined) server.url = url as string;
  if (record.args !== undefined) {
    const args = parseStringList(record.args);
    if (!args) return null;
    server.args = args;
  }
  for (const key of ['env', 'headers'] as const) {
    if (record[key] === undefined) continue;
    const map = parseStringMap(record[key]);
    if (!map) return null;
    server[key] = map;
  }
  return server;
}

function parseRoleOption(raw: unknown): AgentRoleOption | null {
  const record = asRecord(raw);
  if (!record || !isNonEmptyString(record.id) || !isNonEmptyString(record.name)) return null;
  const { description } = record;
  if (!isOptional(description, isString)) return null;
  return {
    id: record.id,
    name: record.name,
    ...(description !== undefined ? { description: description as string } : {}),
  };
}

function parseWorkflowOption(raw: unknown): AgentWorkflowOption | null {
  const record = asRecord(raw);
  if (!record || !isNonEmptyString(record.id) || !isNonEmptyString(record.name)) return null;
  const { description, summary } = record;
  if (!isOptional(description, isString) || !isOptional(summary, isString)) return null;
  const steps = parseList(record.steps, (item) => {
    const step = asRecord(item);
    if (!step || !isNonEmptyString(step.name) || !isNonEmptyString(step.roleId)) return null;
    return { name: step.name, roleId: step.roleId };
  });
  if (!steps) return null;
  return {
    id: record.id,
    name: record.name,
    ...(description !== undefined ? { description: description as string } : {}),
    steps,
    ...(summary !== undefined ? { summary: summary as string } : {}),
  };
}

/** 非法条目丢弃，不让整条 spawn 失效；超出上限的截掉 */
function parsePluginProviders(raw: unknown): PluginProviderSpec[] {
  if (!Array.isArray(raw)) return [];
  const providers: PluginProviderSpec[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (providers.length >= MAX_PLUGIN_PROVIDERS) break;
    const provider = parsePluginProvider(item);
    if (!provider || seen.has(provider.id)) continue;
    seen.add(provider.id);
    providers.push(provider);
  }
  return providers;
}

function parsePluginProvider(raw: unknown): PluginProviderSpec | null {
  const record = asRecord(raw);
  if (!record) return null;
  const { id, name, api, baseUrl, apiKey } = record;
  if (!isPluginProviderName(id)) return null;
  if (
    !isNonEmptyString(api) ||
    !isNonEmptyString(baseUrl) ||
    !isNonEmptyString(apiKey) ||
    !Array.isArray(record.models)
  ) {
    return null;
  }
  const models: PluginProviderSpec['models'] = [];
  const modelIds = new Set<string>();
  for (const entry of record.models) {
    if (models.length >= MAX_PLUGIN_PROVIDER_MODELS) break;
    const model = asRecord(entry);
    if (!model || !isNonEmptyString(model.id) || modelIds.has(model.id)) continue;
    const efforts = parseEfforts(model);
    if (!efforts || !isOptional(model.reasoning, isBoolean)) continue;
    modelIds.add(model.id);
    models.push({
      id: model.id,
      ...efforts,
      ...(model.reasoning !== undefined ? { reasoning: model.reasoning as boolean } : {}),
      ...(isPositiveInteger(model.contextWindow) ? { contextWindow: model.contextWindow } : {}),
      ...(isPositiveInteger(model.maxOutput) ? { maxOutput: model.maxOutput } : {}),
    });
  }
  if (models.length === 0) return null;
  return { id, name: isNonEmptyString(name) ? name : id, api, baseUrl, apiKey, models };
}

/** 非法条目丢弃；超出上限的截掉 */
function parsePluginRefs(raw: unknown): PluginRefSpec[] {
  if (!Array.isArray(raw)) return [];
  const refs: PluginRefSpec[] = [];
  for (const item of raw) {
    if (refs.length >= MAX_PLUGIN_REFS) break;
    const record = asRecord(item);
    if (!record || !isRegistryId(record.id) || !isNonEmptyString(record.path)) continue;
    refs.push({ id: record.id, path: record.path });
  }
  return refs;
}

function parseSpawnSessionSpec(raw: unknown): SpawnSessionSpec | null {
  const record = asRecord(raw);
  if (!record) return null;
  const networkProxy =
    record.networkProxy === undefined ? undefined : parseResolvedNetworkProxy(record.networkProxy);
  if (networkProxy === null) return null;
  if (record.webFetchAllowLoopback !== undefined && record.webFetchAllowLoopback !== true) {
    return null;
  }
  if (record.confirmDangerousActions !== undefined && record.confirmDangerousActions !== true) {
    return null;
  }
  const role = parseRole(record.role);
  const model = parseModelSpec(record.model);
  const skills = parseStringList(record.skills);
  const mcpServers = parseList(record.mcpServers, parseMcpServer);
  const plugins = record.plugins === undefined ? [] : parseStringList(record.plugins);
  const roles = parseList(record.roles, parseRoleOption);
  // 缺省视为空；给了就必须合法
  const workflows =
    record.workflows === undefined ? [] : parseList(record.workflows, parseWorkflowOption);
  const { cwd, sessionFile, worker, shellPath, inPlace, planMode } = record;
  const compactionStrategy =
    record.compactionStrategy === undefined
      ? undefined
      : isCompactionStrategy(record.compactionStrategy)
        ? record.compactionStrategy
        : null;
  if (compactionStrategy === null || !isOptional(record.compactionTimeoutMs, isCompactionTimeoutMs))
    return null;
  if (!isOptional(record.compactionThresholdTokens, isCompactionThresholdTokens)) return null;
  const instructionFile =
    record.instructionFile === undefined ? undefined : asRecord(record.instructionFile);
  if (
    instructionFile !== undefined &&
    (!instructionFile ||
      !isNonEmptyString(instructionFile.name) ||
      !isString(instructionFile.content))
  )
    return null;
  if (!role.ok || !model || !skills || !mcpServers || !plugins || !roles || !workflows) return null;
  if (!isNonEmptyString(cwd) || !isNonEmptyString(sessionFile) || typeof worker !== 'boolean') {
    return null;
  }
  if (!isOptional(record.attachmentsDir, isNonEmptyString)) return null;
  if (!isOptional(shellPath, isNonEmptyString) || !isOptional(inPlace, isBoolean)) return null;
  if (!isOptional(planMode, isBoolean)) return null;
  const { profile } = record;
  if (
    profile !== undefined &&
    profile !== 'triage' &&
    profile !== 'restricted' &&
    profile !== 'group'
  ) {
    return null;
  }
  if (!isOptional(record.profileLanguage, isNonEmptyString)) return null;
  const groupSensitivePaths =
    record.groupSensitivePaths === undefined
      ? undefined
      : parseStringList(record.groupSensitivePaths);
  if (groupSensitivePaths === null) return null;
  const memory = record.memory === undefined ? undefined : parseMemorySpec(record.memory);
  if (memory === null) return null;
  return {
    ...(networkProxy ? { networkProxy } : {}),
    ...(record.webFetchAllowLoopback === true ? { webFetchAllowLoopback: true as const } : {}),
    ...(record.confirmDangerousActions === true ? { confirmDangerousActions: true as const } : {}),
    role: role.role,
    cwd,
    sessionFile,
    ...(record.attachmentsDir !== undefined
      ? { attachmentsDir: record.attachmentsDir as string }
      : {}),
    model,
    skills,
    mcpServers,
    ...(plugins.length > 0 ? { plugins } : {}),
    ...(record.pluginRefs !== undefined ? { pluginRefs: parsePluginRefs(record.pluginRefs) } : {}),
    ...(record.pluginProviders !== undefined
      ? { pluginProviders: parsePluginProviders(record.pluginProviders) }
      : {}),
    worker,
    roles,
    ...(workflows.length > 0 ? { workflows } : {}),
    ...(instructionFile
      ? {
          instructionFile: {
            name: instructionFile.name as string,
            content: instructionFile.content as string,
          },
        }
      : {}),
    ...(shellPath !== undefined ? { shellPath: shellPath as string } : {}),
    ...(compactionStrategy ? { compactionStrategy } : {}),
    ...(record.compactionTimeoutMs !== undefined
      ? { compactionTimeoutMs: record.compactionTimeoutMs as number }
      : {}),
    ...(record.compactionThresholdTokens !== undefined
      ? { compactionThresholdTokens: record.compactionThresholdTokens as number }
      : {}),
    ...(inPlace === true ? { inPlace: true } : {}),
    ...(planMode === true ? { planMode: true } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(record.profileLanguage !== undefined
      ? { profileLanguage: record.profileLanguage as string }
      : {}),
    ...(groupSensitivePaths ? { groupSensitivePaths } : {}),
    ...(memory ? { memory } : {}),
  };
}

type EventBodyParsers = {
  [K in FynvraSessionEventBody['type']]: (
    record: Record<string, unknown>
  ) => Extract<FynvraSessionEventBody, { type: K }> | null;
};

// 映射类型强制穷举：core 新增事件变体而这里没加解析会编译失败。
const EVENT_BODY_PARSERS: EventBodyParsers = {
  context_runtime: ({ snapshot }) => {
    const parsed = parseContextRuntime(snapshot);
    return parsed ? { type: 'context_runtime', snapshot: parsed } : null;
  },
  compaction: ({ state }) => {
    const parsed = parseCompactionState(state);
    return parsed ? { type: 'compaction', state: parsed } : null;
  },
  retry: ({ state }) => {
    const parsed = parseRetryState(state);
    return parsed ? { type: 'retry', state: parsed } : null;
  },
  text_delta: ({ delta }) => (isString(delta) ? { type: 'text_delta', delta } : null),
  thinking_delta: ({ delta }) => (isString(delta) ? { type: 'thinking_delta', delta } : null),
  tool_start: ({ toolCallId, toolName, args, parentToolCallId }) => {
    if (!isString(toolCallId) || !isString(toolName)) return null;
    if (!isOptional(parentToolCallId, isString)) return null;
    return {
      type: 'tool_start',
      toolCallId,
      toolName,
      args,
      ...(parentToolCallId !== undefined ? { parentToolCallId: parentToolCallId as string } : {}),
    };
  },
  tool_end: (record) => {
    const { toolCallId, toolName, isError, output, outputTruncated } = record;
    const { durationMs, parentToolCallId } = record;
    if (!isString(toolCallId) || !isString(toolName) || !isString(output)) return null;
    if (typeof isError !== 'boolean' || typeof outputTruncated !== 'boolean') return null;
    if (!isOptional(durationMs, isFiniteNumber) || !isOptional(parentToolCallId, isString)) {
      return null;
    }
    return {
      type: 'tool_end',
      toolCallId,
      toolName,
      isError,
      output,
      outputTruncated,
      ...(durationMs !== undefined ? { durationMs: durationMs as number } : {}),
      ...(parentToolCallId !== undefined ? { parentToolCallId: parentToolCallId as string } : {}),
    };
  },
  message_end: ({ role, text, stopReason, errorMessage }) => {
    if ((role !== 'user' && role !== 'assistant') || !isString(text)) return null;
    if (!isOptional(stopReason, isString) || !isOptional(errorMessage, isString)) return null;
    return {
      type: 'message_end',
      role,
      text,
      ...(stopReason !== undefined ? { stopReason: stopReason as string } : {}),
      ...(errorMessage !== undefined ? { errorMessage: errorMessage as string } : {}),
    };
  },
  agent_settled: ({ aborted }) =>
    typeof aborted === 'boolean' ? { type: 'agent_settled', aborted } : null,
  tool_notice: ({ toolCallId, toolName, kind }) => {
    if (!isNonEmptyString(toolCallId) || toolCallId.length > 256 || !isString(toolName)) {
      return null;
    }
    // 固定标签 + 类别白名单：通知不接收命令、路径、MCP 名称或任意动作描述。
    const kinds: Record<string, string> = {
      bash: 'command',
      powershell: 'command',
      run_checks: 'command',
      write: 'file-write',
      edit: 'file-edit',
      apply_patch: 'file-edit',
      mcp: 'mcp',
    };
    if (!Object.hasOwn(kinds, toolName) || kinds[toolName] !== kind) return null;
    if (kind !== 'command' && kind !== 'file-write' && kind !== 'file-edit' && kind !== 'mcp') {
      return null;
    }
    return { type: 'tool_notice', toolCallId, toolName, kind };
  },
  approval_request: ({ requestId, toolCallId, toolName, args, reason }) => {
    if (!isNonEmptyString(requestId) || !isString(toolCallId) || !isString(toolName)) return null;
    if (!isOptional(reason, isString)) return null;
    return {
      type: 'approval_request',
      requestId,
      toolCallId,
      toolName,
      args,
      ...(reason !== undefined ? { reason: reason as string } : {}),
    };
  },
  usage: (record) => {
    const { provider, model, input, output, cacheRead, cacheWrite, totalTokens, cost } = record;
    if (!isString(provider) || !isString(model)) return null;
    const numbers = [input, output, cacheRead, cacheWrite, totalTokens, cost];
    if (!numbers.every(isFiniteNumber)) return null;
    return {
      type: 'usage',
      provider,
      model,
      input: input as number,
      output: output as number,
      cacheRead: cacheRead as number,
      cacheWrite: cacheWrite as number,
      totalTokens: totalTokens as number,
      cost: cost as number,
    };
  },
  error: ({ source, message }) => {
    if (source !== 'model' && source !== 'compaction' && source !== 'host') return null;
    return isString(message) ? { type: 'error', source, message } : null;
  },
  warning: ({ source, reason }) => {
    if (source !== 'magic-context') return null;
    return reason === 'startup' ||
      reason === 'runtime' ||
      reason === 'context' ||
      reason === 'budget'
      ? { type: 'warning', source, reason }
      : null;
  },
  command: ({ text }) => (isString(text) ? { type: 'command', text } : null),
  command_end: ({ aborted }) =>
    typeof aborted === 'boolean' ? { type: 'command_end', aborted } : null,
  notice: ({ level, text }) => {
    if (level !== 'info' && level !== 'warning' && level !== 'error') return null;
    return isString(text) ? { type: 'notice', level, text } : null;
  },
};

function parseSessionEvent(raw: unknown): FynvraSessionEvent | null {
  const record = asRecord(raw);
  if (!record || !isPositiveInteger(record.seq)) return null;
  const { type } = record;
  if (typeof type !== 'string' || !Object.hasOwn(EVENT_BODY_PARSERS, type)) return null;
  const parse = EVENT_BODY_PARSERS[type as FynvraSessionEventBody['type']] as (
    record: Record<string, unknown>
  ) => FynvraSessionEventBody | null;
  const body = parse(record);
  return body ? { ...body, seq: record.seq } : null;
}
