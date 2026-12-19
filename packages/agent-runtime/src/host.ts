import type { Dispatch, Message, MessageType, Task, ThinkingLevel } from '@fynvra/core';

/**
 * Host 调用结果。Host 不向工具抛异常：失败一律 `{ ok: false, error }`，
 * 工具再把它转成给模型的错误文本（工具 execute 永不抛）。
 */
export type HostResult<T extends object = object> =
  | ({ ok: true } & T)
  | { ok: false; error: string };

/** worker 汇报的结果，与 `Dispatch.outcome` 一致 */
export type DispatchOutcome = NonNullable<Dispatch['outcome']>;

/** `wait_for_workers` 的结束条件 */
export type WaitUntil = 'any' | 'all';

export interface DispatchTaskInput {
  title: string;
  spec: string;
  /** 已归一化的角色 id，未指定时为 `'worker'`；给了 `workflowId` 时忽略（各步角色由工作流决定） */
  roleId: string;
  /** 按工作流执行：工作流 id 或不区分大小写的名称；与显式 role 互斥（工具层保证） */
  workflowId?: string;
  /** 必须先完成（合并）的 task id */
  dependsOn: string[];
  /** worker 用的模型：`modelId` 或 `providerId/modelId`；缺省按角色 / 主 agent 的模型 */
  model?: string;
  /** worker 的思考档位；缺省按模型 / 角色 / 主 agent 的默认 */
  thinking?: ThinkingLevel;
  /** Fast 请求：true 仅在协议支持时开启，false 关闭继承；缺省保持原默认 */
  fastMode?: boolean;
}
export interface DispatchTaskOutput {
  task: Task;
  /** 依赖未满足时 Main 只建 Task 并排队，此时没有 Dispatch */
  dispatch?: Dispatch;
}

export interface WorkerEntry {
  task: Task;
  /** 当前（或最近一次）Dispatch；排队中的任务没有 */
  dispatch?: Dispatch;
}
export interface ListWorkersOutput {
  workers: WorkerEntry[];
}

export interface WaitForWorkersInput {
  /** 已 clamp 到 [1000, 900000] */
  timeoutMs: number;
  until: WaitUntil;
}
export interface WaitForWorkersOutput {
  /** 到时仍未满足 `until` */
  timedOut: boolean;
  /**
   * 本次等待期间送达 coordinator 的消息（worker_done / question / escalation ...）。
   * question / escalation 到达时应立即返回，否则阻塞提问的 worker 会和等待中的主 agent 互等。
   */
  messages: Message[];
  /** 仍在运行（未 settle）的 dispatch 数 */
  pending: number;
}

export interface ReadWorkerOutputInput {
  dispatchId: string;
  /** 字符偏移，从 0 开始 */
  cursor: number;
}
export interface ReadWorkerOutputOutput {
  /** 从 cursor 开始的 worker 输出文本（Host 可自行截断，工具会再按自身上限截断） */
  text: string;
  /** 输出总长度（字符），用于计算下一个 cursor */
  total: number;
  /** worker 已 settle，不会再有新输出 */
  done: boolean;
}

export interface SendToWorkerInput {
  dispatchId: string;
  body: string;
}
export interface SendToWorkerOutput {
  messageId: string;
  /** `'reply'`：回答了 worker 挂起的 ask_coordinator；`'instruction'`：普通指示 */
  type: MessageType;
}

export interface DispatchRef {
  dispatchId: string;
}

export interface ReviewDiffOutput {
  branch: string;
  baseCommit: string;
  files: string[];
  /** `git diff --stat` 文本 */
  stat: string;
  /** 完整 diff 文本（工具负责截断） */
  diff: string;
  /**
   * 普通目录（工作区没有 git，Dispatch.mode 为 in-place）：没有 diff，`files` 是 worker 在 report_done
   * 里汇报的改动文件，其余字段为空
   */
  mode?: 'in-place';
}

export interface RunChecksInput {
  dispatchId: string;
  command: string;
}
export interface RunChecksOutput {
  exitCode: number;
  /** stdout + stderr 合并输出（工具保留尾部） */
  output: string;
  durationMs: number;
}

export interface MergeWorktreeOutput {
  merged: boolean;
  /** 合并目标（主 agent 所在分支） */
  targetBranch: string;
  commit?: string;
  /** merged=false 时的冲突文件；Host 已 `merge --abort` */
  conflicts?: string[];
  /** 普通目录：改动已经在目录里，没有可合并的分支，只把任务记为 completed（`targetBranch` 为空） */
  mode?: 'in-place';
}

export interface OpenPullRequestInput extends DispatchRef {
  title: string;
  summary: string;
  /** 目标分支；缺省为工作区默认分支 */
  base?: string;
  draft?: boolean;
}
export interface OpenPullRequestOutput {
  url: string;
  branch: string;
  base: string;
  headCommit: string;
}

export interface RejectWorkInput {
  dispatchId: string;
  feedback: string;
}
export interface RejectWorkOutput {
  /** 留档的审查反馈消息；工作流重跑后起点节点等待编排者分配（还没有 worker）时没有 */
  messageId?: string;
  /**
   * 工作流任务：从起点重新走完整流程（新 worker 会话与新 dispatch）。
   * 起点节点等待编排者分配时没有 `dispatchId`
   */
  workflowRestarted?: { dispatchId?: string };
}

/** assign_workflow_node 的一份分工 */
export interface WorkflowPartInput {
  title: string;
  /** 这一份的负责范围与归属文件，写进它的任务书 */
  spec: string;
}

/** assign_workflow_node：`taskId` 与 `dispatchId` 二选一（工具层保证） */
export interface AssignWorkflowNodeInput {
  taskId?: string;
  /** 该任务任一尝试的 dispatch id */
  dispatchId?: string;
  nodeId: string;
  /** 至少 1 份；1 份就是单人 */
  parts: WorkflowPartInput[];
}
export interface AssignWorkflowNodeOutput {
  /** 分配后的任务（各份已启动或启动失败） */
  task: Task;
}

/**
 * `dispatchId` 与 `taskId` 二选一（工具层与 Main 都校验）；`taskId` 只用于放弃还没有任何 dispatch 的
 * 工作流任务（如起点节点还在等待分配），且必须 `abandon: true`。
 */
export interface CleanupWorktreeInput {
  dispatchId?: string;
  taskId?: string;
  /** 显式放弃未完成的任务并丢弃 worktree；缺省只清理 completed / abandoned，永不改变 completed。 */
  abandon?: boolean;
}

export interface CleanupWorktreeOutput {
  removedWorktree: boolean;
  deletedBranch: boolean;
  /** 普通目录：没有 worktree 和分支可删，只停掉 worker；它的改动留在目录里 */
  mode?: 'in-place';
}

/**
 * 编排工具背后的宿主接口，方法与 orchestrator 工具一一对应（见 {@link ORCHESTRATION_TOOL_METHODS}）。
 *
 * 工具不直接操作 git / 进程；由 Main 实现（agent worker 进程里是转发到 Main 的代理），
 * `signal` 在模型本轮被中止时触发，阻塞类方法应尽快返回。
 */
export interface OrchestrationHost {
  dispatchTask(
    input: DispatchTaskInput,
    signal?: AbortSignal
  ): Promise<HostResult<DispatchTaskOutput>>;
  listWorkers(signal?: AbortSignal): Promise<HostResult<ListWorkersOutput>>;
  waitForWorkers(
    input: WaitForWorkersInput,
    signal?: AbortSignal
  ): Promise<HostResult<WaitForWorkersOutput>>;
  readWorkerOutput(
    input: ReadWorkerOutputInput,
    signal?: AbortSignal
  ): Promise<HostResult<ReadWorkerOutputOutput>>;
  sendToWorker(
    input: SendToWorkerInput,
    signal?: AbortSignal
  ): Promise<HostResult<SendToWorkerOutput>>;
  reviewDiff(input: DispatchRef, signal?: AbortSignal): Promise<HostResult<ReviewDiffOutput>>;
  runChecks(input: RunChecksInput, signal?: AbortSignal): Promise<HostResult<RunChecksOutput>>;
  mergeWorktree(input: DispatchRef, signal?: AbortSignal): Promise<HostResult<MergeWorktreeOutput>>;
  openPullRequest(
    input: OpenPullRequestInput,
    signal?: AbortSignal
  ): Promise<HostResult<OpenPullRequestOutput>>;
  rejectWork(input: RejectWorkInput, signal?: AbortSignal): Promise<HostResult<RejectWorkOutput>>;
  cleanupWorktree(
    input: CleanupWorktreeInput,
    signal?: AbortSignal
  ): Promise<HostResult<CleanupWorktreeOutput>>;
  assignWorkflowNode(
    input: AssignWorkflowNodeInput,
    signal?: AbortSignal
  ): Promise<HostResult<AssignWorkflowNodeOutput>>;
}

/** 编排工具名 → OrchestrationHost 方法名（一一对应） */
export const ORCHESTRATION_TOOL_METHODS = {
  dispatch_task: 'dispatchTask',
  list_workers: 'listWorkers',
  wait_for_workers: 'waitForWorkers',
  read_worker_output: 'readWorkerOutput',
  send_to_worker: 'sendToWorker',
  review_diff: 'reviewDiff',
  run_checks: 'runChecks',
  merge_worktree: 'mergeWorktree',
  open_pull_request: 'openPullRequest',
  reject_work: 'rejectWork',
  cleanup_worktree: 'cleanupWorktree',
  assign_workflow_node: 'assignWorkflowNode',
} as const satisfies Record<string, keyof OrchestrationHost>;

export type OrchestrationToolName = keyof typeof ORCHESTRATION_TOOL_METHODS;

/** worker 工具背后的宿主接口 */
export interface WorkerHost {
  /**
   * 向 coordinator 提问并阻塞等待答复（Inbox: question → reply）。
   * 超时返回 `{ ok: true, answer: null }`，不是错误。
   */
  askCoordinator(
    question: string,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<HostResult<{ answer: string | null }>>;
  /** 汇报完成（Inbox: worker_done，并 settle 当前 Dispatch） */
  reportDone(
    outcome: DispatchOutcome,
    summary: string,
    filesModified?: string[]
  ): Promise<HostResult>;
}

/**
 * fynvra_config 背后的宿主（Main 的配置宿主）：入参是归一化后的工具参数（含 action），
 * 成功时 `result` 是给模型看的 JSON 结果（不含 env / headers 的值）
 */
export interface ConfigHost {
  configure(
    input: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<HostResult<{ result?: unknown }>>;
}

/** 项目记忆的类别 */
export type MemoryCategory =
  | 'profile'
  | 'rule'
  | 'workflow'
  | 'pitfall'
  | 'architecture'
  | 'reference';

/** project_memory_write 的入参（已按 action 校验并规范化） */
export interface MemoryWriteInput {
  action: 'add' | 'update' | 'delete';
  id?: number;
  category?: MemoryCategory;
  content?: string;
  files?: string[];
  quote?: string;
  evidence?: string;
  scope?: 'global';
  taskId?: string;
}

/** project_memory_search 的入参：ids 表示展开细节；query 与 ids 都不给时按类别或全部列出 */
export interface MemorySearchInput {
  scope?: 'global';
  query?: string;
  ids?: number[];
  category?: MemoryCategory;
  limit?: number;
}

/** 工作历史的只读过滤条件，不接受会话 id 或路径。 */
export interface MemoryHistoryInput {
  query?: string;
  from?: string;
  to?: string;
  limit?: number;
}

/** project_memory_feedback 的入参 */
export interface MemoryFeedbackInput {
  id: number;
  verdict: 'useful' | 'outdated';
  note?: string;
}

/** project_memory_* 工具背后的宿主（Main 的记忆服务，host-invoke kind 'memory'，method 与方法名相同）；成功时 result 是给模型看的 JSON 结果 */
export interface MemoryHost {
  history(
    input: MemoryHistoryInput,
    signal?: AbortSignal
  ): Promise<HostResult<{ result?: unknown }>>;
  write(input: MemoryWriteInput, signal?: AbortSignal): Promise<HostResult<{ result?: unknown }>>;
  search(input: MemorySearchInput, signal?: AbortSignal): Promise<HostResult<{ result?: unknown }>>;
  feedback(
    input: MemoryFeedbackInput,
    signal?: AbortSignal
  ): Promise<HostResult<{ result?: unknown }>>;
}

export interface BrowserInspectInput {
  url?: string;
  reload?: boolean;
  screenshot?: boolean;
  includeText?: boolean;
  includeConsole?: boolean;
  waitMs?: number;
}

export interface BrowserInspectConsoleItem {
  level: 'error' | 'warning';
  message: string;
  sourceId?: string;
  lineNumber?: number;
}

export interface BrowserInspectOutput {
  hasPage: boolean;
  url: string;
  title: string;
  loading: boolean;
  loadError?: string;
  viewport?: { width: number; height: number };
  text?: string;
  consoleLogs?: BrowserInspectConsoleItem[];
  screenshot?: { data: string; mimeType: 'image/png' | 'image/jpeg' };
  screenshotNote?: string;
}

/** browser_inspect 背后的宿主（Main 的 BrowserService，host-invoke kind 'browser'，method 'inspect'） */
export interface BrowserHost {
  inspect(
    input: BrowserInspectInput,
    signal?: AbortSignal
  ): Promise<HostResult<BrowserInspectOutput>>;
}
