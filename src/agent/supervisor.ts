import { randomUUID } from 'node:crypto';
import type {
  ApprovalGateRequest,
  ApprovalPolicyHooks,
  BrowserHost,
  ConfigHost,
  MemoryHost,
  OrchestrationHost,
  WorkerHost,
} from '@fynvra/agent-runtime';
import type { ApprovalMode, FynvraSessionEvent, FynvraSessionEventBody } from '@fynvra/core';
import { errorMessage } from '@shared/guards';
import {
  type AgentCommand,
  type AgentWorkerEvent,
  APPROVAL_TIMEOUT_MS,
  type HostKind,
  type LogLevel,
  type ModelQuery,
  type ModelsDescribedResult,
  type ResolvedModelSpec,
  redactToolArgs,
  type SessionIdentity,
  type SpawnSessionSpec,
  type TextCompletedResult,
} from '@shared/types/agent';
import {
  type ApprovalDecision,
  type ChatImage,
  type ModelThinkingCapability,
  normalizeReplySuggestion,
  type SessionStatus,
} from '@shared/types/chat';
import { ApprovalBroker } from './approvals';
import {
  browserHostProxy,
  configHostProxy,
  createHostInvoker,
  type HostCall,
  type HostInvoker,
  type HostInvokerOptions,
  memoryHostProxy,
  orchestrationHostProxy,
  type TriageHost,
  triageHostProxy,
  workerHostProxy,
} from './hostProxy';

/** supervisor 托管的会话：pi AgentSession 经 createRoleSession / subscribeNormalized 包装后的最小面 */
export interface SupervisedSession {
  /** skill / MCP 等配置问题，转成 log 交给 Main */
  readonly warnings: readonly string[];
  /** 订阅归一化事件（seq 从 1 递增）；emit 把宿主事件注入同一条 seq 序列 */
  subscribe(listener: (event: FynvraSessionEvent) => void): SessionEvents;
  /** 空闲时开始新一轮；运行中排到当前回合之后。images 是用户粘贴的图片，交给 pi 规整后随消息发出 */
  prompt(text: string, images?: ChatImage[]): Promise<void>;
  /** 运行中插话；images 同 prompt */
  steer(text: string, images?: ChatImage[]): Promise<void>;
  /** 换模型 / 思考档位：下一次请求起生效，会话历史保留；失败抛错 */
  setModel(spec: ResolvedModelSpec): Promise<void>;
  /** 换审批档位：下一次工具调用起生效；不自动答复待审批请求。 */
  setApprovalMode(mode: ApprovalMode): void;
  /**
   * 可选：切换计划模式（不分角色，派发出的 worker 会话除外），下一次 run / 工具调用起按新状态。
   * 生产会话（piSession）实现；脚本化测试会话可以不实现（supervisor 记一条日志后忽略）
   */
  setPlanMode?(enabled: boolean): void;
  /** 可选：切换「危险操作需要确认」，下一次工具调用起生效；未实现时忽略 */
  setConfirmDangerousActions?(enabled: boolean): void;
  retryCompaction?(): Promise<void>;
  /** 可选：手动压缩空闲会话；Stop 取消时正常返回，失败抛错（错误事件已由会话自己发出） */
  compact?(): Promise<void>;
  /** 可选：撤回运行中以 steer 排队、尚未被模型读到的输入，按原顺序返回原文；未实现时当没有 */
  takeBackQueued?(): Promise<string[]>;
  abort(): Promise<void>;
  /** 没有进行中的回合、重试或排队消息 */
  isIdle(): boolean;
  /**
   * 可选：为刚结束的一轮生成一条输入框灰字建议。生产会话（piSession）实现为独立的小模型请求；
   * 脚本化测试会话可以不实现（supervisor 会当空结果处理）。调用前后 supervisor 都会核对会话仍空闲
   */
  suggestReply?(input: { roundId: number; signal: AbortSignal }): Promise<string>;
  dispose(): Promise<void>;
}

export interface SessionEvents {
  unsubscribe(): void;
  emit(event: FynvraSessionEventBody): void;
}

export interface OpenSessionInput {
  identity: SessionIdentity;
  spec: SpawnSessionSpec;
  /** 仅 `tools: 'orchestrator'` 的角色有：编排工具的调用经 host-invoke 转给 Main */
  host: OrchestrationHost | null;
  /** 仅 `spec.worker` 的会话有：ask_coordinator / report_done 经 host-invoke 转给 Main */
  workerHost: WorkerHost | null;
  /** 所有会话都有：fynvra_config 经 host-invoke（kind: 'config'）转给 Main 的配置宿主 */
  configHost?: ConfigHost | null;
  /** 仅 `spec.profile === 'triage'` 的会话有：triage_report 经 host-invoke（kind: 'telegram'）转给 Main */
  triageHost?: TriageHost | null;
  /** spec 带 memory 且不是档位会话时才有：project_memory_* 经 host-invoke（kind: 'memory'）转给 Main */
  memoryHost?: MemoryHost | null;
  /** 普通非档位会话都有：browser_inspect 经 host-invoke（kind: 'browser'）转给 Main */
  browserHost?: BrowserHost | null;
  /** 审批门的人工审批通道；supervisor 提供，缺失时需审批的工具调用一律拒绝。 */
  approval?: ApprovalPolicyHooks;
  /** 端点拒绝 max_tokens 后会话已降到它报的上限并静默重发：报给 Main 写回设置，不在界面上显示 */
  onMaxOutputLearned?(modelId: string, maxOutput: number): void;
}

export type OpenSession = (input: OpenSessionInput) => Promise<SupervisedSession>;

export interface SupervisorOptions {
  post(event: AgentWorkerEvent): void;
  openSession: OpenSession;
  /** describe-models：按 pi 内置目录算模型的思考档位，结果与 queries 一一对应 */
  describeModels?: (queries: ModelQuery[]) => Promise<ModelThinkingCapability[]>;
  /** complete-text：独立的无工具文本补全，返回模型文本；失败抛错，signal 到时中止 */
  completeText?: (input: CompleteTextInput, signal: AbortSignal) => Promise<string>;
  onAgyConfig?: (config: {
    binaryPath?: string;
    models: import('@shared/agy/types').AgyModelEntry[];
  }) => void;
  onPiUltraConfig?: (config: { binaryPath?: string }) => void;
  onShutdown?: () => Promise<void>;
  hostCalls?: HostInvokerOptions;
  /** 审批等待上限，默认 10 分钟，超时按 deny。 */
  approvalTimeoutMs?: number;
}

export type CompleteTextInput = Omit<
  Extract<AgentCommand, { type: 'complete-text' }>,
  'type' | 'requestId' | 'timeoutMs'
>;

interface ManagedSession {
  identity: SessionIdentity;
  /** 创建完成（失败为 null）；同一会话的命令都排在它之后，换模型也接在它上面 */
  opening: Promise<SupervisedSession | null>;
  session?: SupervisedSession;
  stopEpoch: number;
  stopping: boolean;
  runs: Set<Promise<void>>;
  events: SessionEvents | null;
  status: SessionStatus;
  /** 本轮出过错：settle 后报 error 而不是 idle */
  failed: boolean;
  closed: boolean;
  /** Stop / settlement invalidate approval continuations before they can release a tool. */
  approvalEpoch: number;
  /** 当前 generation 里正常结束的回合数：建议请求用它核对还是同一轮 */
  settledRounds: number;
}

interface RunningSuggestion {
  sessionId: string;
  controller: AbortController;
}

/** 建议请求最多等这么久（Main 另有 10 s 总上限）；超时按空结果，不重试 */
const SUGGESTION_TIMEOUT_MS = 8_000;

/**
 * Agent worker 进程里的多会话托管。
 * 命令先由入口经 parseAgentCommand 收窄；identity 的 generation 必须与当前会话一致，过期的命令丢弃。
 */
export class SessionSupervisor {
  readonly #post: (event: AgentWorkerEvent) => void;
  readonly #open: OpenSession;
  readonly #describeModels: SupervisorOptions['describeModels'];
  readonly #completeText: SupervisorOptions['completeText'];
  readonly #onAgyConfig: SupervisorOptions['onAgyConfig'];
  readonly #onPiUltraConfig: SupervisorOptions['onPiUltraConfig'];
  readonly #onShutdown: SupervisorOptions['onShutdown'];
  readonly #invoker: HostInvoker;
  readonly #approvals = new ApprovalBroker();
  readonly #approvalTimeoutMs: number;
  readonly #sessions = new Map<string, ManagedSession>();
  // 旧会话退出时仍会按会话 ID 关闭 agy，重开必须等它释放完。
  readonly #closing = new Map<string, Promise<void>>();
  /** 在途建议：requestId → 中止器；同一会话至多一条（新请求 / 新一轮会取消旧的） */
  readonly #suggestions = new Map<string, RunningSuggestion>();
  #shutdown: Promise<void> | null = null;

  constructor(options: SupervisorOptions) {
    this.#post = options.post;
    this.#open = options.openSession;
    this.#describeModels = options.describeModels;
    this.#completeText = options.completeText;
    this.#onAgyConfig = options.onAgyConfig;
    this.#onPiUltraConfig = options.onPiUltraConfig;
    this.#onShutdown = options.onShutdown;
    this.#invoker = createHostInvoker(options.post, options.hostCalls);
    const timeout = options.approvalTimeoutMs;
    this.#approvalTimeoutMs =
      timeout !== undefined && Number.isFinite(timeout) && timeout > 0
        ? Math.min(Math.max(1, Math.floor(timeout)), 2 ** 31 - 1)
        : APPROVAL_TIMEOUT_MS;
  }

  /** 处理一条已收窄的命令。永不抛异常，异步失败转成 session-error / log。 */
  handle(command: AgentCommand): void {
    if (this.#shutdown && command.type !== 'shutdown') {
      this.#log('warn', `ignored ${command.type}: the agent worker is shutting down`);
      return;
    }
    switch (command.type) {
      case 'spawn-session':
        this.#spawn(command.identity, command.spec);
        return;
      case 'prompt':
      case 'steer': {
        const managed = this.#current(command.identity);
        if (!managed) {
          this.#reportMissing(command.identity, command.type);
          return;
        }
        const run = this.#run(managed, command.text, command.type, command.images);
        managed.runs.add(run);
        void run.finally(() => managed.runs.delete(run));
        return;
      }
      case 'retry-compaction':
        void this.#retryCompaction(command.identity, command.requestId);
        return;
      case 'compact':
        void this.#compact(command.identity, command.requestId);
        return;
      case 'take-back-queued':
        void this.#takeBackQueued(command.identity, command.requestId);
        return;
      case 'abort':
        this.#abort(command.identity);
        return;
      case 'dispose-session':
        void this.#dispose(command.identity);
        return;
      case 'respond-approval': {
        const { identity, requestId, decision } = command;
        const answered =
          this.#current(identity) !== undefined &&
          this.#approvals.respond(identity.sessionId, requestId, decision);
        if (!answered)
          this.#log('warn', `no pending approval ${requestId} for ${identity.sessionId}`);
        return;
      }
      case 'host-result':
        if (!this.#invoker.settle(command.identity, command.callId, command.result)) {
          this.#log('info', `dropped host-result ${command.callId}: the call is no longer pending`);
        }
        return;
      case 'set-model':
        this.#setModel(command.identity, command.model);
        return;
      case 'set-approval-mode':
        this.#setApprovalMode(command.identity, command.mode);
        return;
      case 'set-plan-mode':
        this.#setPlanMode(command.identity, command.enabled);
        return;
      case 'set-confirm-dangerous-actions':
        this.#setConfirmDangerousActions(command.identity, command.enabled);
        return;
      case 'suggest-reply':
        void this.#suggest(command.identity, command.requestId, command.roundId, command.round);
        return;
      case 'cancel-suggestion': {
        const running = this.#suggestions.get(command.requestId);
        if (running && running.sessionId === command.identity.sessionId) {
          this.#suggestions.delete(command.requestId);
          running.controller.abort();
        }
        return;
      }
      case 'describe-models':
        void this.#describe(command.requestId, command.models);
        return;
      case 'complete-text':
        void this.#complete(command);
        return;
      case 'set-agy-config':
        this.#onAgyConfig?.({
          ...(command.binaryPath ? { binaryPath: command.binaryPath } : {}),
          models: command.models,
        });
        return;
      case 'set-pi-ultra-config':
        this.#onPiUltraConfig?.({
          ...(command.binaryPath ? { binaryPath: command.binaryPath } : {}),
        });
        return;
      case 'shutdown':
        void this.shutdown();
        return;
    }
  }

  /** 关闭全部会话（可重复调用）；之后的命令一律忽略 */
  shutdown(): Promise<void> {
    this.#shutdown ??= (async () => {
      const sessions = [...this.#sessions.values()];
      this.#sessions.clear();
      this.#invoker.cancelAll('the agent worker is shutting down');
      await Promise.allSettled([
        ...this.#closing.values(),
        ...sessions.map((managed) => this.#close(managed)),
      ]);
      await this.#onShutdown?.().catch(() => undefined);
    })();
    return this.#shutdown;
  }

  /**
   * 先向 Main 登记并展示审批，再注入会话事件，等待用户答复。
   * 审批门撤回、超时、回合中止 / 结算、会话关闭均按 deny 结束。
   */
  async requestApproval(
    identity: SessionIdentity,
    request: ApprovalGateRequest,
    signal?: AbortSignal
  ): Promise<ApprovalDecision> {
    const managed = this.#current(identity);
    if (!managed?.events || managed.closed || managed.stopping || signal?.aborted) return 'deny';
    const epoch = managed.approvalEpoch;
    const requestId = randomUUID();
    const decision = this.#approvals.request(
      identity.sessionId,
      requestId,
      this.#approvalTimeoutMs
    );
    const withdraw = () => this.#approvals.cancel(requestId);
    signal?.addEventListener('abort', withdraw, { once: true });
    const { toolCallId, toolName, kind, title, detail, protectedAction, expiresAt } = request;
    try {
      this.#post({
        type: 'approval-request',
        identity,
        request: {
          requestId,
          toolCallId,
          toolName,
          kind,
          title,
          detail,
          ...(protectedAction ? { protectedAction } : {}),
          expiresAt,
        },
      });
      managed.events.emit({
        type: 'approval_request',
        requestId,
        toolCallId,
        toolName,
        args: request.args,
        ...(protectedAction ? { reason: `protected action: ${protectedAction}` } : {}),
      });
      this.#setStatus(managed, 'waiting-approval');
      const result = await decision;
      return this.#current(identity) === managed &&
        !managed.closed &&
        managed.approvalEpoch === epoch &&
        !signal?.aborted
        ? result
        : 'deny';
    } catch {
      // A disconnected approval channel cannot authorize execution.
      return 'deny';
    } finally {
      this.#approvals.cancel(requestId);
      signal?.removeEventListener('abort', withdraw);
      if (
        managed.status === 'waiting-approval' &&
        !this.#approvals.hasPending(identity.sessionId)
      ) {
        this.#setStatus(managed, 'running');
      }
    }
  }

  #spawn(identity: SessionIdentity, spec: SpawnSessionSpec): void {
    const existing = this.#sessions.get(identity.sessionId);
    if (existing && existing.identity.generation >= identity.generation) {
      this.#log(
        'warn',
        `ignored spawn-session for ${identity.sessionId}: generation ${identity.generation} is not newer than ${existing.identity.generation}`
      );
      return;
    }
    const closing = existing ? this.#close(existing) : this.#closing.get(identity.sessionId);
    const managed: ManagedSession = {
      identity,
      opening: Promise.resolve(null),
      stopEpoch: 0,
      stopping: false,
      runs: new Set(),
      events: null,
      status: 'idle',
      failed: false,
      closed: false,
      approvalEpoch: 0,
      settledRounds: 0,
    };
    // Recovery reopens the same jsonl and Magic route: finish disposal/checkpointing first.
    managed.opening = closing
      ? closing.then(() => this.#openManaged(managed, spec))
      : this.#openManaged(managed, spec);
    this.#sessions.set(identity.sessionId, managed);
  }

  async #openManaged(
    managed: ManagedSession,
    spec: SpawnSessionSpec
  ): Promise<SupervisedSession | null> {
    const { identity } = managed;
    if (managed.closed) return null;
    const call =
      (kind: HostKind): HostCall =>
      (method, input, signal) =>
        this.#invoker.invoke(identity, kind, method, input, signal);
    let session: SupervisedSession;
    try {
      session = await this.#open({
        identity,
        spec,
        host:
          spec.role.tools === 'orchestrator' ? orchestrationHostProxy(call('orchestration')) : null,
        workerHost: spec.worker ? workerHostProxy(call('worker')) : null,
        // 档位会话没有 fynvra_config
        configHost: spec.profile ? null : configHostProxy(call('config')),
        triageHost: spec.profile === 'triage' ? triageHostProxy(call('telegram')) : null,
        // 档位会话一律没有记忆（与 agent-runtime 的拦截互为纵深防御）
        memoryHost: spec.memory && !spec.profile ? memoryHostProxy(call('memory')) : null,
        // 档位会话禁用内置浏览器
        browserHost: spec.profile ? null : browserHostProxy(call('browser')),
        approval: {
          request: (request, signal) => this.requestApproval(identity, request, signal),
          timeoutMs: this.#approvalTimeoutMs,
        },
        onMaxOutputLearned: (modelId, maxOutput) => {
          if (managed.closed || this.#current(identity) !== managed) return;
          this.#post({ type: 'model-limits-learned', identity, modelId, maxOutput });
        },
      });
    } catch (error) {
      managed.closed = true;
      if (this.#sessions.get(identity.sessionId) === managed) {
        this.#sessions.delete(identity.sessionId);
      }
      this.#post({
        type: 'session-error',
        identity,
        error: `failed to start the session: ${errorMessage(error)}`,
        fatal: true,
      });
      return null;
    }
    if (managed.closed) {
      // 创建期间已被关闭（dispose / 新 generation / shutdown）
      await session.dispose().catch((error) => this.#log('warn', errorMessage(error)));
      return null;
    }
    managed.session = session;
    managed.events = session.subscribe((event) => this.#onEvent(managed, event));
    for (const warning of session.warnings) {
      this.#log('warn', `session ${identity.sessionId}: ${warning}`);
    }
    return session;
  }

  #onEvent(managed: ManagedSession, event: FynvraSessionEvent): void {
    if (managed.closed) return;
    // SDK 的结算可能早于排队输入和工具等待的清理；取消完成时统一发一次结算。
    if (
      managed.stopping &&
      (event.type === 'agent_settled' ||
        event.type === 'command_end' ||
        event.type === 'error' ||
        event.type === 'text_delta' ||
        event.type === 'thinking_delta' ||
        (event.type === 'message_end' && event.role === 'assistant'))
    )
      return;
    // Held inputs may start another SDK turn after recovery without another IPC prompt.
    if (
      (event.type === 'message_end' && event.role === 'user') ||
      (event.type === 'compaction' && ['running', 'backoff'].includes(event.state.phase))
    ) {
      if (managed.status === 'idle' || managed.status === 'error') {
        managed.failed = false;
        this.#setStatus(managed, 'running');
      }
    }
    if (event.type === 'error') managed.failed = true;
    if (event.type === 'agent_settled') {
      managed.approvalEpoch += 1;
      this.#approvals.cancelSession(managed.identity.sessionId);
    }
    // fynvra_config 的 MCP env / headers 值不出 worker：展示用的参数只留键名
    const shown =
      event.type === 'tool_start' || event.type === 'approval_request'
        ? { ...event, args: redactToolArgs(event.toolName, event.args) }
        : event;
    this.#post({ type: 'session-event', identity: managed.identity, seq: event.seq, event: shown });
    // Startup/background Magic failure can happen without an active SDK run to settle.
    if (event.type === 'warning' && event.source === 'magic-context' && managed.status === 'idle') {
      managed.failed = true;
      this.#setStatus(managed, 'error');
    }
    if (event.type === 'agent_settled') {
      if (!event.aborted) managed.settledRounds += 1;
      this.#setStatus(managed, managed.failed ? 'error' : 'idle');
    }
  }

  async #run(
    managed: ManagedSession,
    text: string,
    mode: 'prompt' | 'steer',
    images?: ChatImage[]
  ): Promise<void> {
    // 新轮 / 插话开始：旧轮的建议请求立即中止，回包即使迟到也不会被采用
    this.#cancelSuggestions(managed.identity.sessionId);
    const epoch = managed.stopEpoch;
    const session = await managed.opening;
    if (!session || managed.closed || epoch !== managed.stopEpoch) return;
    const busy = managed.status === 'running' || managed.status === 'waiting-approval';
    const steering = mode === 'steer' && busy;
    if (!busy) {
      managed.failed = false;
      this.#setStatus(managed, 'running');
    }
    try {
      await (steering ? session.steer(text, images) : session.prompt(text, images));
    } catch (error) {
      if (managed.closed || epoch !== managed.stopEpoch) return;
      managed.failed = true;
      managed.events?.emit({ type: 'error', source: 'host', message: errorMessage(error) });
    }
    // prompt 在回合开始前失败（如缺 API key）时不会有 agent_settled：会话已空闲就在这里收尾
    this.#settleIfIdle(managed, session);
  }

  /**
   * 换模型接在 opening 上：排在这个会话已到达的命令之后，之后到达的 prompt 一定用新模型。
   * 换不成功时 worker 里的会话与 Main 的记录（已是新模型）对不上：关掉它并报 fatal，
   * Main 下次使用前按记录重新 spawn。Main 只在空闲时发 set-model；与回合撞上时照样换，记一条日志。
   */
  #setModel(identity: SessionIdentity, spec: ResolvedModelSpec): void {
    const managed = this.#current(identity);
    if (!managed) {
      this.#reportMissing(identity, 'set-model');
      return;
    }
    // 换模型后旧模型的建议不再适用
    this.#cancelSuggestions(identity.sessionId);
    managed.opening = managed.opening.then(async (session) => {
      if (!session || managed.closed) return session;
      if (managed.status === 'running' || managed.status === 'waiting-approval') {
        this.#log(
          'warn',
          `session ${identity.sessionId}: the model was switched during a turn; the rest of the turn uses the new model`
        );
      }
      try {
        await session.setModel(spec);
      } catch (error) {
        // 正在关闭：交给 #close 释放
        if (managed.closed) return session;
        await this.#abandon(managed, session, `failed to switch the model: ${errorMessage(error)}`);
        return null;
      }
      if (managed.status === 'error') this.#setStatus(managed, 'idle');
      return session;
    });
  }

  /**
   * 换审批档位同样接在 opening 上，运行中也立即生效。
   * 换不成功时审批门可能仍停在更宽松的档位：关掉会话并报 fatal，Main 下次使用前按记录重新 spawn。
   */
  #setApprovalMode(identity: SessionIdentity, mode: ApprovalMode): void {
    const managed = this.#current(identity);
    if (!managed) {
      this.#reportMissing(identity, 'set-approval-mode');
      return;
    }
    managed.opening = managed.opening.then(async (session) => {
      if (!session || managed.closed) return session;
      try {
        session.setApprovalMode(mode);
      } catch (error) {
        await this.#abandon(
          managed,
          session,
          `failed to switch the approval mode: ${errorMessage(error)}`
        );
        return null;
      }
      this.#log('info', `session ${identity.sessionId}: approval mode ${mode}`);
      return session;
    });
  }

  /** 同样接在 opening 上：只是改一个开关，不会失败 */
  #setConfirmDangerousActions(identity: SessionIdentity, enabled: boolean): void {
    const managed = this.#current(identity);
    if (!managed) {
      this.#reportMissing(identity, 'set-confirm-dangerous-actions');
      return;
    }
    managed.opening = managed.opening.then((session) => {
      if (session && !managed.closed) session.setConfirmDangerousActions?.(enabled);
      return session;
    });
  }

  /**
   * 切换计划模式同样接在 opening 上，运行中也立即生效。会话没实现 setPlanMode 时记一条日志后忽略。
   * 换不成功时开关可能与 Main 的记录对不上：关掉会话并报 fatal，Main 下次使用前按记录重新 spawn。
   */
  #setPlanMode(identity: SessionIdentity, enabled: boolean): void {
    const managed = this.#current(identity);
    if (!managed) {
      this.#reportMissing(identity, 'set-plan-mode');
      return;
    }
    managed.opening = managed.opening.then(async (session) => {
      if (!session || managed.closed) return session;
      if (!session.setPlanMode) {
        this.#log(
          'warn',
          `session ${identity.sessionId}: ignored set-plan-mode: the session does not support plan mode`
        );
        return session;
      }
      try {
        session.setPlanMode(enabled);
      } catch (error) {
        await this.#abandon(
          managed,
          session,
          `failed to switch the plan mode: ${errorMessage(error)}`
        );
        return null;
      }
      this.#log('info', `session ${identity.sessionId}: plan mode ${enabled ? 'on' : 'off'}`);
      return session;
    });
  }

  /** worker 里的会话已与 Main 的记录对不上：报 fatal、不再托管并释放它 */
  async #abandon(
    managed: ManagedSession,
    session: SupervisedSession,
    error: string
  ): Promise<void> {
    this.#post({ type: 'session-error', identity: managed.identity, error, fatal: true });
    this.#detach(managed);
    await session.dispose().catch((reason) => this.#log('warn', errorMessage(reason)));
  }

  /**
   * 生成一条建议：先在前后核对会话仍是当前 generation、仍空闲，再调用生产会话的独立小请求。
   * 失败 / 超时 / 被取消都回空文本；Main 还会核对 requestId、generation、轮次与当前状态。
   */
  async #suggest(
    identity: SessionIdentity,
    requestId: string,
    roundId: number,
    round: number
  ): Promise<void> {
    const managed = this.#current(identity);
    if (
      !managed ||
      managed.closed ||
      managed.status !== 'idle' ||
      managed.settledRounds !== round
    ) {
      this.#postSuggestion(identity, requestId, roundId, round, '');
      return;
    }
    // 同一会话只保留一条：新请求取消旧请求
    this.#cancelSuggestions(identity.sessionId);
    const session = await managed.opening;
    if (!session || managed.closed) {
      this.#postSuggestion(identity, requestId, roundId, round, '');
      return;
    }
    // 生成前后都核对：会话可能在这两次检查之间开始了新一轮
    if (
      this.#current(identity) !== managed ||
      managed.status !== 'idle' ||
      managed.settledRounds !== round ||
      !session.isIdle() ||
      !session.suggestReply
    ) {
      this.#postSuggestion(identity, requestId, roundId, round, '');
      return;
    }
    const running: RunningSuggestion = {
      sessionId: identity.sessionId,
      controller: new AbortController(),
    };
    this.#suggestions.set(requestId, running);
    const timer = setTimeout(() => running.controller.abort(), SUGGESTION_TIMEOUT_MS);
    let text = '';
    try {
      text = normalizeReplySuggestion(
        await session.suggestReply({ roundId, signal: running.controller.signal })
      );
    } catch {
      text = '';
    } finally {
      clearTimeout(timer);
    }
    // 被 cancel-suggestion 取消（表项已删）或会话已关闭 / 换 generation：不回报
    if (this.#suggestions.get(requestId) !== running) return;
    this.#suggestions.delete(requestId);
    if (this.#current(identity) !== managed || managed.closed) return;
    if (managed.status !== 'idle' || managed.settledRounds !== round || !session.isIdle()) {
      text = '';
    }
    this.#postSuggestion(identity, requestId, roundId, round, text);
  }

  #postSuggestion(
    identity: SessionIdentity,
    requestId: string,
    roundId: number,
    round: number,
    text: string
  ): void {
    this.#post({
      type: 'suggestion-result',
      identity,
      requestId,
      roundId,
      round,
      text: normalizeReplySuggestion(text),
    });
  }

  /** 中止这个会话所有在途建议；迟到的回包由 Main 的 requestId 检查丢弃 */
  #cancelSuggestions(sessionId: string): void {
    for (const [requestId, running] of this.#suggestions) {
      if (running.sessionId !== sessionId) continue;
      this.#suggestions.delete(requestId);
      running.controller.abort();
    }
  }

  /** 进程级查询：总是回一条 models-described，失败也回，Main 不必等到超时 */
  async #describe(requestId: string, models: ModelQuery[]): Promise<void> {
    let result: ModelsDescribedResult;
    try {
      if (!this.#describeModels) throw new Error('this agent worker cannot describe models');
      result = { ok: true, models: await this.#describeModels(models) };
    } catch (error) {
      result = { ok: false, error: errorMessage(error) };
    }
    this.#post({ type: 'models-described', requestId, result });
  }

  /** 进程级文本补全：总是回一条 text-completed；到 timeoutMs 中止，错误文本去掉 key */
  async #complete(command: Extract<AgentCommand, { type: 'complete-text' }>): Promise<void> {
    const { type: _type, requestId, timeoutMs, ...input } = command;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let result: TextCompletedResult;
    try {
      if (!this.#completeText) throw new Error('this agent worker cannot complete text');
      const text = await this.#completeText(input, controller.signal);
      result = controller.signal.aborted
        ? { ok: false, error: `text completion timed out after ${timeoutMs} ms` }
        : { ok: true, text };
    } catch (error) {
      result = {
        ok: false,
        error: controller.signal.aborted
          ? `text completion timed out after ${timeoutMs} ms`
          : withoutSecret(errorMessage(error), input.model.apiKey),
      };
    } finally {
      clearTimeout(timer);
    }
    this.#post({ type: 'text-completed', requestId, result });
  }

  async #retryCompaction(identity: SessionIdentity, requestId: string): Promise<void> {
    const finish = (error?: string) =>
      this.#post({
        type: 'compaction-recovery-result',
        identity,
        requestId,
        result: error ? { ok: false, error } : { ok: true },
      });
    const managed = this.#current(identity);
    if (!managed) {
      finish('The session is not loaded.');
      return;
    }
    const epoch = managed.approvalEpoch;
    const session = await managed.opening;
    if (!session || managed.closed || managed.approvalEpoch !== epoch) {
      finish('Compaction recovery was cancelled.');
      return;
    }
    if (!session.retryCompaction || !session.isIdle()) {
      finish('The session is not ready for compaction recovery.');
      return;
    }
    this.#cancelSuggestions(identity.sessionId);
    managed.failed = false;
    this.#setStatus(managed, 'running');
    let failure: string | undefined;
    try {
      // The restored session is authoritative: no checkpoint means no manual compaction.
      await session.retryCompaction();
    } catch (error) {
      failure = errorMessage(error);
      managed.failed = true;
      managed.events?.emit({ type: 'error', source: 'compaction', message: failure });
    }
    this.#settleIfIdle(managed, session);
    finish(failure);
  }

  async #compact(identity: SessionIdentity, requestId: string): Promise<void> {
    const finish = (error?: string) =>
      this.#post({
        type: 'compaction-recovery-result',
        identity,
        requestId,
        result: error ? { ok: false, error } : { ok: true },
      });
    const managed = this.#current(identity);
    if (!managed) {
      finish('The session is not loaded.');
      return;
    }
    const epoch = managed.approvalEpoch;
    const session = await managed.opening;
    if (!session || managed.closed || managed.approvalEpoch !== epoch) {
      finish('Compaction was cancelled.');
      return;
    }
    if (!session.compact || !session.isIdle()) {
      finish('The session is busy.');
      return;
    }
    this.#cancelSuggestions(identity.sessionId);
    managed.failed = false;
    this.#setStatus(managed, 'running');
    let failure: string | undefined;
    try {
      await session.compact();
    } catch (error) {
      failure = errorMessage(error);
      managed.failed = true;
    }
    this.#settleIfIdle(managed, session);
    finish(failure);
  }

  async #takeBackQueued(identity: SessionIdentity, requestId: string): Promise<void> {
    const finish = (result: { ok: true; texts: string[] } | { ok: false; error: string }) =>
      this.#post({ type: 'queue-taken-back', identity, requestId, result });
    const managed = this.#current(identity);
    if (!managed) {
      finish({ ok: false, error: 'The session is not loaded.' });
      return;
    }
    const session = await managed.opening;
    if (!session || managed.closed) {
      finish({ ok: false, error: 'The session is closed.' });
      return;
    }
    try {
      finish({ ok: true, texts: (await session.takeBackQueued?.()) ?? [] });
    } catch (error) {
      finish({ ok: false, error: errorMessage(error) });
    }
  }

  #abort(identity: SessionIdentity): void {
    const managed = this.#current(identity);
    if (!managed || managed.stopping) return;
    managed.stopEpoch++;
    managed.stopping = true;
    const runs = [...managed.runs];
    if (runs.length && managed.status === 'idle') this.#setStatus(managed, 'running');
    this.#cancelSuggestions(identity.sessionId);
    managed.approvalEpoch += 1;
    this.#approvals.cancelSession(identity.sessionId);
    const stop = async (session: SupervisedSession | null) => {
      if (!session || managed.closed) return;
      try {
        await Promise.all([session.abort(), ...runs]);
      } finally {
        managed.stopping = false;
      }
      if (
        !managed.closed &&
        session.isIdle() &&
        (runs.length || managed.status === 'running' || managed.status === 'waiting-approval')
      ) {
        managed.events?.emit({ type: 'agent_settled', aborted: true });
      }
    };
    // 已打开的会话立即中止，不等换模型等在途操作；下一条 prompt 则必须等清理完成。
    const stopped = (managed.session ? stop(managed.session) : managed.opening.then(stop)).catch(
      (error) => {
        managed.events?.emit({ type: 'error', source: 'host', message: errorMessage(error) });
      }
    );
    managed.opening = Promise.all([managed.opening, stopped]).then(([session]) => session);
  }

  async #dispose(identity: SessionIdentity): Promise<void> {
    const managed = this.#current(identity);
    if (managed) {
      const closing = this.#close(managed);
      this.#closing.set(identity.sessionId, closing);
      await closing;
      if (this.#closing.get(identity.sessionId) === closing)
        this.#closing.delete(identity.sessionId);
    }
    // Main 等这个回执才删工作目录；没持有该会话（未知 / 过期）也立刻回执
    this.#post({ type: 'session-disposed', identity });
  }

  async #close(managed: ManagedSession): Promise<void> {
    if (managed.closed) return;
    this.#detach(managed);
    const session = await managed.opening;
    if (!session) return;
    try {
      await session.dispose();
    } catch (error) {
      this.#log('warn', `dispose ${managed.identity.sessionId}: ${errorMessage(error)}`);
    }
  }

  /** 不再托管会话：结束 host 调用与待审批，停止转发事件；当前会话从表里移除。 */
  #detach(managed: ManagedSession): void {
    managed.closed = true;
    this.#cancelSuggestions(managed.identity.sessionId);
    this.#invoker.cancelSession(managed.identity, 'the session was closed');
    this.#approvals.cancelSession(managed.identity.sessionId);
    managed.events?.unsubscribe();
    if (this.#sessions.get(managed.identity.sessionId) === managed) {
      this.#sessions.delete(managed.identity.sessionId);
    }
  }

  #settleIfIdle(managed: ManagedSession, session: SupervisedSession): void {
    if (managed.closed || managed.stopping || !session.isIdle()) return;
    if (managed.status === 'running' || managed.status === 'waiting-approval') {
      managed.approvalEpoch += 1;
      this.#approvals.cancelSession(managed.identity.sessionId);
      this.#setStatus(managed, managed.failed ? 'error' : 'idle');
    }
  }

  #setStatus(managed: ManagedSession, status: SessionStatus): void {
    if (managed.closed || managed.status === status) return;
    managed.status = status;
    this.#post({ type: 'session-status', identity: managed.identity, status });
  }

  /** identity 对应的当前会话；generation 不一致视为不存在 */
  #current(identity: SessionIdentity): ManagedSession | undefined {
    const managed = this.#sessions.get(identity.sessionId);
    return managed?.identity.generation === identity.generation ? managed : undefined;
  }

  #reportMissing(identity: SessionIdentity, command: string): void {
    const current = this.#sessions.get(identity.sessionId);
    if (current && current.identity.generation > identity.generation) {
      this.#log(
        'info',
        `dropped stale ${command} for ${identity.sessionId} (generation ${identity.generation} < ${current.identity.generation})`
      );
      return;
    }
    // Main 以为会话在跑而 worker 里没有：报 fatal，Main 下次使用前重新 spawn
    this.#post({
      type: 'session-error',
      identity,
      error: 'the session is not running in the agent worker',
      fatal: true,
    });
  }

  #log(level: LogLevel, message: string): void {
    this.#post({ type: 'log', level, message });
  }
}

/** 错误文本里出现的 key 换成掩码（端点有时把请求头回显在错误里） */
function withoutSecret(message: string, secret: string | undefined): string {
  return secret ? message.split(secret).join('***') : message;
}
