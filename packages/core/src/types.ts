/**
 * Fynvra 领域模型（docs/ARCHITECTURE.md §4）与会话事件（§5）。字段名是跨包契约：改动前先改 ARCHITECTURE.md。
 * @packageDocumentation
 */

import type { WorkflowStep } from './workflows/workflow';

/** 审批档位：supervised 审批命令、写入/编辑与 MCP；auto-edits 自动放行编辑；full 放行普通操作。保护命令任何档位都需确认。 */
export type ApprovalMode = 'supervised' | 'auto-edits' | 'full';

/** 会话可用工具集：`all` pi 默认工具 + worker 工具；`readonly` 只读工具；`orchestrator` 只读 + 编排工具。 */
export type ToolPolicy = 'all' | 'readonly' | 'orchestrator';

/**
 * pi 原生思考档位，由低到高；各模型另可声明自己的 HTTP effort。
 * OpenAI 把「关闭」叫 `none`：外部输入经 `normalizeThinkingLevel` 归一为 `off`。
 */
export type StandardThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ThinkingLevel = StandardThinkingLevel | `effort:${string}`;

/** 角色 = 系统提示词 + 技能 + MCP + 模型 / 思考档位 + 工具策略 + 审批档位，每个 agent 会话挂一个。 */
export interface Role {
  /** slug；内置：`'orchestrator'` | `'worker'`。 */
  id: string;
  /** 展示名。 */
  name: string;
  /** 一句话用途说明。 */
  description?: string;
  /** 内置角色标记，由 id 决定；配置可覆盖，id 固定且不可删除。 */
  builtin?: boolean;
  /** 追加到 pi 系统提示词之后（`before_agent_start`）。 */
  systemPrompt?: string;
  /** 固定模型；缺省时由会话决定。 */
  model?: { providerId: string; modelId: string; thinking?: ThinkingLevel };
  /** 启用的技能 id。 */
  skillIds: string[];
  /** Absent: follow global; null: none; ID: use that instruction file. */
  instructionFileId?: string | null;
  /** 启用的 MCP 服务器 id。 */
  mcpServerIds: string[];
  /** 启用的插件 id；缺省等价于 `[]`（旧角色文件没有该字段）。 */
  pluginIds?: string[];
  /** 工具策略。 */
  tools: ToolPolicy;
  /** 审批档位。 */
  approvalMode: ApprovalMode;
  /** 从角色市场安装时记下的市场 id 与版本；导出和复制时去掉。 */
  market?: { id: string; version: string };
}

/**
 * 工作区的版本控制：`git` 是仓库根目录，编排用 worktree；`none` 是普通目录（不是 git 仓库，
 * 或按普通目录挂入的仓库子目录），worker 直接在目录里改（{@link Dispatch.mode} 为 `in-place`）。
 */
export type WorkspaceVcs = 'git' | 'none';

/** 挂入的本地目录。 */
export interface Workspace {
  id: string;
  /** 展示名。 */
  name: string;
  /** 目录绝对路径（git 工作区是仓库根目录）。 */
  repoPath: string;
  vcs: WorkspaceVcs;
  /** 默认分支（如 `main`）；普通目录没有。 */
  defaultBranch?: string;
  /** Fynvra 一键初始化的仓库：派发和合并前自动提交主检出目录里未提交的改动 */
  autoCommit?: boolean;
  /** 独立 Bot 的私有工作区：界面列表隐藏，只供该 Bot 使用 */
  hidden?: true;
  /** 独立 Bot 私有工作区对应的 Bot id */
  botId?: string;
}

/** agent 会话的元数据引用；会话正文的权威源是 pi jsonl。 */
export interface SessionRef {
  id: string;
  workspaceId: string;
  roleId: string;
  /** 会话工作目录：仓库根目录或 worktree 路径。 */
  cwd: string;
  /** worker 会话绑定的 worktree。 */
  worktreeId?: string;
  /** 派发它的 orchestrator 会话。 */
  parentSessionId?: string;
  /** 会话档位：只由 Main 写入，缺省为普通会话。 */
  profile?: SessionProfile;
  /** 会话所属的 Bot：只由 Main 写入；缺省为普通会话。 */
  bot?: SessionBotRef;
}

/** 会话的 Bot 归属：`chat` 只有群会话才有（每个群 / 私聊一个会话）。 */
export interface SessionBotRef {
  id: string;
  chat?: { pluginId: string; chatId: string };
}

/** 预设 Bot 头像 id。 */
export type BotAvatarPresetId =
  | 'assistant'
  | 'conductor'
  | 'builder'
  | 'reviewer'
  | 'tester'
  | 'guardian';

/** Bot 头像：Fynvra 预设小精灵，或上传后经 Main 重编码的 PNG data URL。 */
export type BotAvatar =
  | { kind: 'preset'; id: BotAvatarPresetId; color: string }
  | { kind: 'image'; dataUrl: string; color: string };

/** Bot 自己的一份配置：新建时可从角色复制，之后与角色互不影响。各字段含义同 Role */
export type BotConfig = Pick<
  Role,
  | 'systemPrompt'
  | 'model'
  | 'skillIds'
  | 'instructionFileId'
  | 'mcpServerIds'
  | 'pluginIds'
  | 'tools'
  | 'approvalMode'
>;

/** Bot：拥有独立配置的智能体，可绑定工作区并允许在群聊里使用。 */
export interface Bot {
  id: string;
  /** 显示名，1–40 字符（只在 Fynvra 里显示）。 */
  name: string;
  /** Bot 自己的独立配置。 */
  config: BotConfig;
  /** 关联的工作区；缺省时在打开或新建会话前懒建私有工作区。 */
  workspaceId?: string;
  /** 头像；缺省时由 `defaultBotAvatar` 按 Bot 推导。 */
  avatar?: BotAvatar;
  /** 允许在飞书 / Telegram 群聊里使用（点名或作为默认 Bot）。 */
  groups?: true;
}

/** 群聊类型：群或私聊。 */
export type BotChatType = 'group' | 'p2p';

/** 已允许的群 / 私聊；`botIds` 表示哪些 Bot 在这个群（或私聊）里工作。 */
export interface BotChat {
  pluginId: string;
  chatId: string;
  type: BotChatType;
  title: string;
  botIds: string[];
}

/** 发过消息但还没被允许的群 / 私聊。 */
export interface BotCandidate {
  pluginId: string;
  chatId: string;
  type: BotChatType;
  title: string;
  lastSeenAt: number;
}

/** Bot 定时任务的触发规则（按本机本地时间）。 */
export type BotScheduleWhen =
  | { kind: 'daily'; time: string; weekdays?: number[] }
  | { kind: 'interval'; minutes: number };

/** Bot 定时任务的推送目标。 */
export interface BotScheduleDeliver {
  desktop: boolean;
  chats: { pluginId: string; chatId: string }[];
}

/** Bot 定时任务最近一次运行结果。 */
export type BotScheduleStatus = 'ok' | 'failed' | 'skipped';

/** Bot 定时任务（§7.17）。 */
export interface BotSchedule {
  id: string;
  botId: string;
  /** 名称，1–40 字。 */
  name: string;
  /** 提示词，1–8000 字。 */
  prompt: string;
  when: BotScheduleWhen;
  deliver: BotScheduleDeliver;
  enabled: boolean;
  lastRunAt?: number;
  lastStatus?: BotScheduleStatus;
  lastSessionId?: string;
}

/**
 * 会话档位（只由 Main 写入）：triage / restricted 是已停用的旧渠道档位，只用来标识旧会话（只读，不能继续对话）；
 * group 是 Bot 群会话与它派出的 worker：照常用角色能力，加安全提示词与执行兜底，审批档位取角色自己的。
 */
export type SessionProfile = 'triage' | 'restricted' | 'group';

/** 任务状态。合法迁移见 `canTransitionTask`。 */
export type TaskStatus =
  | 'todo'
  | 'in-progress'
  | 'in-review'
  | 'completed'
  | 'failed'
  | 'abandoned';

/** 一次编排：命名空间 + coordinator 收件箱，本身不调度 worker。 */
export interface Run {
  id: string;
  workspaceId: string;
  /** 主 agent（orchestrator）会话 id。 */
  coordinatorSessionId: string;
  /** 用户需求的一句话目标。 */
  objective: string;
  /** 创建时间（epoch ms）。 */
  createdAt: number;
}

/** 一项工作。每次尝试是一个 {@link Dispatch}。 */
export interface Task {
  id: string;
  runId: string;
  title: string;
  /** 任务书正文（Markdown）。 */
  spec: string;
  /** 执行角色；未指定时为 `'worker'`。 */
  roleId: string;
  status: TaskStatus;
  /** 前置任务 id。 */
  dependsOn: string[];
  /** 派发时指定的模型（`modelId` 或 `providerId/modelId`）；缺省按角色 / 主 agent 的模型。 */
  model?: string;
  /** 派发时指定的思考档位；缺省按模型 / 角色 / 主 agent 的默认。 */
  thinking?: ThinkingLevel;
  /** 派发的 Fast 请求（不是生效状态）：true 按协议支持开启，false 关闭继承，缺省保持原默认。 */
  fastMode?: boolean;
  /** 合并时固定的 worker 差异范围；不依赖 worktree 目录或分支仍存在。 */
  mergedDiff?: { baseCommit: string; headCommit: string };
  /** open_pull_request 成功时写入；PR 只开不合并，本地分支保留。旧快照缺省。 */
  pullRequest?: { url: string; branch: string; base: string; headCommit: string };
  /** 按工作流派发时的定义快照与进度；普通任务没有。`roleId` 是最近启动的节点的角色。 */
  workflow?: TaskWorkflow;
}

/** 工作流任务的一条节点结算记录。 */
export interface TaskWorkflowHistoryEntry {
  /** 节点 id */
  nodeId: string;
  dispatchId: string;
  outcome: 'succeeded' | 'failed';
  /** worker 的总结，截断到 2000 字 */
  summary: string;
  /** 结算时间（epoch ms） */
  at: number;
  /** 多份分工时是哪一份（从 0 开始）；单份没有 */
  part?: number;
}

/**
 * 工作流节点在本轮的运行状态。`assigning`：已就绪，等派发该任务的编排者用 assign_workflow_node 分工；
 * `running`：已分工，还有份在等待 / 运行 / 待合并；`passed` 要求每一份都通过且已合回集成 worktree。
 */
export type TaskWorkflowNodeStatus =
  | 'waiting'
  | 'assigning'
  | 'running'
  | 'passed'
  | 'failed'
  | 'cancelled';

/** 一份分工的运行状态。 */
export type TaskWorkflowPartStatus = 'waiting' | 'running' | 'passed' | 'failed' | 'cancelled';

/**
 * 节点在哪里运行：`integration` 是任务的集成 worktree（普通目录即工作区目录），
 * `isolated` 是从集成 worktree 当前 HEAD 分出的节点 worktree，通过后合回集成 worktree。
 */
export type TaskWorkflowPlacement = 'integration' | 'isolated';

/**
 * 节点的一份分工：一个该节点角色的 worker。编排者不在（或旧快照）时自动分成一份，标题与说明为空串。
 */
export interface TaskWorkflowPart {
  title: string;
  /** 这一份的说明（负责范围、归属文件），写进它的任务书 */
  spec: string;
  status: TaskWorkflowPartStatus;
  /** 本轮的尝试；waiting 时没有 */
  dispatchId?: string;
  placement?: TaskWorkflowPlacement;
  /** 隔离份的 worktree */
  worktreeId?: string;
  /** 隔离份通过后是否已合回集成 worktree；集成份没有该字段 */
  merged?: boolean;
  /** failed：失败原因（worker 总结、合并冲突、启动失败），截断到 2000 字 */
  failure?: string;
}

/** 一个节点的运行状态（按 `steps` 顺序，一个节点一条）。 */
export interface TaskWorkflowNodeState {
  /** 节点 id（`WorkflowStep.id`） */
  id: string;
  status: TaskWorkflowNodeStatus;
  /** 本轮的分工（running 起才有） */
  parts?: TaskWorkflowPart[];
  /** waiting / assigning / running：写进分配通知与任务书的退回 / 审查反馈 */
  feedback?: string;
  /** failed：失败原因（各份失败的汇总），截断到 2000 字 */
  failure?: string;
}

/** 启动意图：已决定启动、会话还没落库的一份（先落库意图再启动，崩溃恢复用）。 */
export interface TaskWorkflowLaunch {
  nodeId: string;
  /** 哪一份（`parts` 下标） */
  part: number;
  /** 预先分配的 dispatch id：store 里已有它就说明已经启动过，不再重复启动 */
  dispatchId: string;
  placement: TaskWorkflowPlacement;
  /** 隔离份已建好的 worktree（建好就落库，恢复时复用） */
  worktreeId?: string;
}

/** 派发时快照进 Task 的工作流定义，加上推进状态。 */
export interface TaskWorkflow {
  id: string;
  name: string;
  steps: WorkflowStep[];
  maxRounds: number;
  /** 已回退次数 */
  rounds: number;
  /** 各节点的运行状态，与 `steps` 一一对应 */
  nodes: TaskWorkflowNodeState[];
  /** 待启动的节点 */
  launches: TaskWorkflowLaunch[];
  /** 集成 worktree（git 工作区）；普通目录没有 */
  worktreeId?: string;
  /** 最近 30 条节点结算 */
  history: TaskWorkflowHistoryEntry[];
}

/**
 * 一次权威的任务尝试：一个 worker 会话 + 一个 worktree。`settledAt` 有值即已结算。
 * 普通目录工作区（`vcs: 'none'`）的尝试 `mode` 为 `in-place`：worker 直接在工作区目录里干活，
 * 没有 worktree 和分支，`worktreeId` 与 `branch` 为空串。
 */
export interface Dispatch {
  id: string;
  taskId: string;
  workerSessionId: string;
  worktreeId: string;
  branch: string;
  /** 缺省是 worktree 模式。 */
  mode?: 'in-place';
  /**
   * 工作流节点 id；只有工作流引擎为节点起的尝试才有。同一任务下 `(nodeId, part)` 互不相同的节点尝试可以同时未结算。
   */
  nodeId?: string;
  /** 节点分工的序号（从 0 开始）；只有多份分工的节点尝试才有，缺省视为单份（0）。 */
  part?: number;
  /** 开始时间（epoch ms）。 */
  startedAt: number;
  /** 结算时间（epoch ms）；缺省表示仍在进行。 */
  settledAt?: number;
  outcome?: 'succeeded' | 'failed';
  /** worker 的 `report_done` 总结。 */
  summary?: string;
  /** worker 报告的改动文件。 */
  filesModified?: string[];
}

/** fynvra 托管的 git worktree。 */
export interface Worktree {
  id: string;
  workspaceId: string;
  /** worktree 目录绝对路径。 */
  path: string;
  /** 检出的分支（`fynvra/<slug>`）。 */
  branch: string;
  /** 创建时指定的基准引用（如 `main`）。 */
  baseRef: string;
  /** 创建时 `baseRef` 解析出的提交。 */
  baseCommit: string;
}

/** 收件箱消息类型。 */
export type MessageType =
  | 'worker_done'
  | 'question'
  | 'reply'
  | 'escalation'
  | 'heartbeat'
  | 'instruction';

/** 收件箱消息（worker → coordinator，coordinator → worker）。 */
export interface Message {
  id: string;
  runId: string;
  /** 关联的尝试。 */
  dispatchId?: string;
  /** 发送方会话 id。 */
  from: string;
  /** 接收方会话 id。 */
  to: string;
  type: MessageType;
  subject?: string;
  body: string;
  /** 回复的消息 id（`reply` 指向对应的 `question`）。 */
  replyTo?: string;
  /** 创建时间（epoch ms）。 */
  createdAt: number;
  /** 确认时间（epoch ms）；缺省表示未确认。 */
  ackedAt?: number;
}

/** Magic Context 暂停原因；沿用既有事件枚举，供固定恢复提示使用，不包含 provider 原文。 */
export type MagicContextFallbackReason = 'startup' | 'runtime' | 'context' | 'budget';

/** Transport-only lifecycle metadata; never contains prompts, summaries or credentials. */
export interface CompactionState {
  operationId: string;
  reason: 'manual' | 'threshold' | 'overflow';
  phase: 'running' | 'backoff' | 'succeeded' | 'failed' | 'cancelled';
  startedAt: number;
  deadlineAt: number;
  attempt: number;
  maxAttempts: number;
  endedAt?: number;
  durationMs?: number;
  cancelSource?: 'user' | 'timeout' | 'shutdown' | 'exception' | 'sdk';
  errorMessage?: string;
  /** Magic manual compaction result: counts only, never plugin text. */
  outcome?: { compactedMessages: number; appliesOnNextMessage: boolean };
}
export interface RetryState {
  kind: 'model' | 'summarization';
  phase: 'backoff' | 'running' | 'finished';
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  success?: boolean;
}
export interface ContextRuntimeSnapshot {
  configuredStrategy: 'native' | 'magic-context' | 'off';
  effectiveStrategy: 'native' | 'magic-context' | 'off';
  compactionTimeoutMs: number;
  context: {
    tokens: number | null;
    contextWindow: number;
    /** 按实际管理上下文的 Pi SDK 或 CLI 估算；实时输入与压缩后的临时估算只用于展示。 */
    source: 'sdk' | 'cli' | 'live' | 'compaction' | 'unknown';
    compactionThresholdTokens?: number;
    /** SDK 窗口与模型配置不同时单独标记；推断窗口不能显示为真实上限。 */
    windowSource?: 'settings' | 'catalog' | 'estimated' | 'sdk' | 'cli';
  };
  compaction?: CompactionState;
  retry?: RetryState;
  recoveryRequired: boolean;
  pendingPromptCount: number;
}

/** 历史兼容的单向工具操作通知；不含原始参数、命令或路径，不代表执行授权或成功。 */
export interface ToolOperationNotice {
  toolCallId: string;
  /** 固定内置工具名；MCP 统一为 mcp，避免带出服务器配置。 */
  toolName: string;
  kind: 'command' | 'file-edit' | 'file-write' | 'mcp';
}

/**
 * 归一化后的会话事件（不含 seq），由 agent-runtime 从 pi 会话事件映射而来。
 * Renderer 只持有投影，会话正文权威源是 pi jsonl。
 */
export type FynvraSessionEventBody =
  | { type: 'context_runtime'; snapshot: ContextRuntimeSnapshot }
  | { type: 'compaction'; state: CompactionState }
  | { type: 'retry'; state: RetryState }
  | { type: 'text_delta'; delta: string }
  | { type: 'thinking_delta'; delta: string }
  | {
      type: 'tool_start';
      toolCallId: string;
      toolName: string;
      args: unknown;
      parentToolCallId?: string;
    }
  | {
      type: 'tool_end';
      toolCallId: string;
      toolName: string;
      isError: boolean;
      output: string;
      outputTruncated: boolean;
      durationMs?: number;
      parentToolCallId?: string;
    }
  | {
      type: 'message_end';
      role: 'user' | 'assistant';
      text: string;
      stopReason?: string;
      errorMessage?: string;
    }
  | { type: 'agent_settled'; aborted: boolean }
  | ({ type: 'tool_notice' } & ToolOperationNotice)
  | {
      /** pi 没有审批事件：由宿主审批门（tool_call 拦截）经 agent-runtime 的 emit() 注入。 */
      type: 'approval_request';
      requestId: string;
      toolCallId: string;
      toolName: string;
      args: unknown;
      reason?: string;
    }
  | {
      type: 'usage';
      provider: string;
      model: string;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      totalTokens: number;
      /** 美元，pi 按模型价目计算。 */
      cost: number;
    }
  | {
      /** 非阻塞提示：Magic Context 已把该会话交回 pi 原生压缩；不改变会话状态。 */
      type: 'warning';
      source: 'magic-context';
      reason: MagicContextFallbackReason;
    }
  | { type: 'error'; source: 'model' | 'compaction' | 'host'; message: string }
  | {
      /** Fynvra ran this slash text as a pi extension command instead of a prompt; not in pi jsonl. */
      type: 'command';
      text: string;
    }
  | {
      /** The command finished (or Stop released it) with no agent run active; ephemeral. */
      type: 'command_end';
      aborted: boolean;
    }
  | {
      /** Command output (`ctx.ui.notify` and prompts); ephemeral, not in pi jsonl. */
      type: 'notice';
      level: 'info' | 'warning' | 'error';
      text: string;
    };

/** 每条事件带递增 `seq`（从 1 开始）；消费方丢弃过期 seq。 */
export type FynvraSessionEvent = FynvraSessionEventBody & { seq: number };
