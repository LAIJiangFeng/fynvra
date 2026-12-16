import { randomUUID } from 'node:crypto';
import type { AssistantMessage, ImageContent } from '@earendil-works/pi-ai';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import type { NormalizedSubscription } from '@fynvra/agent-runtime';
import type { CompactionState, ContextRuntimeSnapshot, FynvraSessionEvent } from '@fynvra/core';
import { AGY_API_ID } from '@shared/agy/constants';
import { asRecord } from '@shared/guards';
import { PI_ULTRA_API_ID } from '@shared/piUltra/constants';
import type { ChatImage } from '@shared/types/chat';
import { parseChatImages, stripImageHints } from '@shared/types/chat';
import type { CompactionStrategy } from '@shared/types/settings';
import { resolveAgyContextTokens } from './agy/protocol';
import { type SlashCommandRun, startExtensionCommand } from './slashCommands';
import { parseWrapupResult } from './wrapupResult';

const CHECKPOINT = 'fynvra-context-recovery';
const LIVE_INTERVAL_MS = 150;
const BLOCKED = 'Context recovery required. Retry context recovery before continuing.';
const COMPACTION_FAILED =
  'Context compaction failed; the conversation is kept. Send a message to try again.';

type Context = ContextRuntimeSnapshot['context'];
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function isAssistantMessage(
  msg: AgentSession['messages'][number] | undefined
): msg is AssistantMessage {
  return Boolean(msg && msg.role === 'assistant');
}

function hasUsage(msg: AgentSession['messages'][number]): msg is AssistantMessage {
  if (!isAssistantMessage(msg) || msg.stopReason === 'aborted' || msg.stopReason === 'error')
    return false;
  const u = msg.usage;
  const total = u && (u.totalTokens || u.input + u.output + u.cacheRead + u.cacheWrite);
  return count(total) && total > 0;
}

function messageContentChars(msg: AgentSession['messages'][number]): number {
  let chars = 0;
  if (!('content' in msg) || !Array.isArray(msg.content)) return 0;
  for (const part of msg.content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      chars += part.text.length;
    } else if (part.type === 'thinking' && typeof part.thinking === 'string') {
      chars += part.thinking.length;
    } else if (part.type === 'toolCall') {
      chars += JSON.stringify(part.arguments ?? {}).length;
    }
  }
  return chars;
}

/** 旧 AGY 记录曾把多步累计账单当作占用；仅在读取时修正，不改账单和历史。 */
function effectiveContextTokens(session: AgentSession, raw: number | null): number | null {
  if (!count(raw)) return null;

  const messages = session.messages;
  const lastIndex = messages.findLastIndex(hasUsage);
  if (lastIndex < 0) return raw;

  const lastAssistant = messages[lastIndex] as AssistantMessage;
  if (lastAssistant.api !== AGY_API_ID) return raw;

  let zeroToolCalls = 0;
  let turnDeltaChars = messageContentChars(lastAssistant);
  for (let i = lastIndex - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role === 'user' || msg.role === 'compactionSummary') break;
    if (
      isAssistantMessage(msg) &&
      msg.api === AGY_API_ID &&
      msg.stopReason === 'toolUse' &&
      msg.usage.totalTokens === 0
    ) {
      zeroToolCalls += 1;
      turnDeltaChars += messageContentChars(msg);
    } else if (msg.role === 'toolResult') {
      turnDeltaChars += messageContentChars(msg);
    }
  }

  const { input, output, cacheRead, cacheWrite, totalTokens } = lastAssistant.usage;
  const billingSum = input + output + cacheRead + cacheWrite;
  if (zeroToolCalls > 0 && billingSum > 0 && totalTokens >= billingSum) {
    return resolveAgyContextTokens({
      usage: { input, output, cacheRead, cacheWrite, totalTokens },
      steps: zeroToolCalls + 1,
      turnDeltaChars,
    });
  }
  return raw;
}

interface PendingInput {
  text: string;
  images?: ChatImage[];
  submitted: boolean;
  /** 来自 prompt(..., true)（运行中以 steer 交给宿主），可被 takeBackQueued 撤回。 */
  steer?: boolean;
}
interface Options {
  session: AgentSession;
  strategy: CompactionStrategy;
  timeoutMs: number;
  contextWindow(): number;
  windowSource?(): Context['windowSource'];
  /** 完全由外部运行时管理时，整份替代宿主读数，不混用两边的窗口和占用。 */
  externalContext?(): Context | undefined;
  log(message: string): void;
  /** Readiness plus the Magic cancellation generation; never authorizes native compaction. */
  magicReady?(): AbortSignal;
  /** This session's MCP server names, so `/mcp login <unknown>` fails at once. */
  mcpServers?: readonly string[];
  /** Delay before a silent slash command gets a "still running" hint (tests). */
  commandHintMs?: number;
  /** 实时判断当前模型是否由外部运行时接管上下文并禁用宿主压缩（如 agy-acp）。 */
  compactionDisabled?(): boolean;
}

/** Host-owned gate around public SDK APIs. No listener throws and no private SDK state is mutated. */
export function createContextRecovery({
  session,
  strategy,
  timeoutMs,
  contextWindow,
  windowSource,
  externalContext,
  log,
  magicReady,
  mcpServers,
  commandHintMs,
  compactionDisabled,
}: Options) {
  let events: Pick<NormalizedSubscription, 'emit' | 'cancelCompaction'> | undefined;
  let effective = strategy;
  const usesMagic = strategy === 'magic-context';
  // Magic stopped for this session: pass context through and compact with the fallback chain.
  let magicFallback = false;
  const isDisabled = () => compactionDisabled?.() === true;
  const effectiveStrategy = (): CompactionStrategy => (isDisabled() ? 'off' : effective);
  const magicActive = () => usesMagic && !magicFallback && !isDisabled();
  // 兼容未实现 setAutoCompactionEnabled 的测试桩，优先走公开开关 API。
  const setAutoCompaction = (enabled: boolean) => {
    if (typeof session.setAutoCompactionEnabled === 'function') {
      session.setAutoCompactionEnabled(enabled);
      return;
    }
    session.settingsManager?.setCompactionEnabled?.(enabled);
  };
  let compaction: CompactionState | undefined;
  const compacting = () => compaction?.phase === 'running' || compaction?.phase === 'backoff';
  let compactedTokens: number | undefined;
  let waitingForModel = false;
  let requestModel: AgentSession['model'];
  let liveTokens: number | undefined;
  let liveTimer: ReturnType<typeof setTimeout> | undefined;
  let lastContext: Context | undefined;
  let retry: ContextRuntimeSnapshot['retry'];
  let blocked = false;
  let stopped = false;
  // A failed compaction ends the current turn (no auto-continuation with the oversized context);
  // the next submitted input clears it and triggers compaction again.
  let turnStopped = false;
  let stopSource: NonNullable<CompactionState['cancelSource']> = 'user';
  let disposed = false;
  let recovering = false;
  let recoveryFailed = false;
  let lastAssistantAborted = false;
  let recoveryAbort: AbortController | undefined;
  let magicPrepared = false;
  let running = false;
  /** A manual native compaction is in flight: the off strategy's method chain is active only then. */
  let manualCompacting = false;
  /** The running Magic `/ctx-wrapup`, reported as a manual compaction operation. */
  let wrapup: CompactionState | undefined;
  let resume = false;
  let resumeCompactionId: string | undefined;
  let lastCompactionId: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending: PendingInput[] = [];
  /** Extension commands Fynvra is running instead of a prompt; Stop releases them at once. */
  const commands = new Set<SlashCommandRun>();
  let drained: Promise<void> = Promise.resolve();
  /** drain 循环正在提交、尚未被消费的输入；撤回时不能动它。 */
  let current: PendingInput | undefined;
  /** 运行中正在交给 pi 队列的提交；撤回前要等它们入队，否则清空后才入队会被重复投递。 */
  const handing = new Set<Promise<void>>();
  const syncAutoCompaction = () =>
    setAutoCompaction(!isDisabled() && !turnStopped && effective === 'native');

  // 若初始模型禁用压缩（如 agy-acp），立即同步关闭 SDK 自动压缩。
  if (isDisabled()) syncAutoCompaction();

  // 恢复时按当时选择的模型比较，虚拟模型的回复本身只记录物理路由。
  let selection: { provider: string; modelId: string } | undefined;
  for (const entry of session.sessionManager.getBranch()) {
    if (entry.type === 'model_change') selection = entry;
    if (selection && entry.type === 'message' && hasUsage(entry.message)) {
      waitingForModel =
        selection.provider !== session.model?.provider || selection.modelId !== session.model?.id;
    }
    if (entry.type === 'compaction') {
      lastCompactionId = entry.id;
      // The SDK committed before we could write our next checkpoint (including process exit).
      if (blocked) resumeCompactionId = entry.id;
      continue;
    }
    if (entry.type === 'message' && entry.message.role === 'user') {
      const content = entry.message.content;
      const text =
        typeof content === 'string'
          ? content
          : content
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('');
      const index = pending.findIndex(
        (input) => input.text === (input.images?.length ? stripImageHints(text) : text)
      );
      if (pending.length) {
        pending.splice(Math.max(index, 0), 1);
        resume = true;
      }
      continue;
    }
    if (entry.type !== 'custom' || entry.customType !== CHECKPOINT) continue;
    const data = asRecord(entry.data);
    if (!data || typeof data.blocked !== 'boolean' || !Array.isArray(data.pending)) continue;
    blocked = data.blocked;
    resumeCompactionId =
      typeof data.resumeCompactionId === 'string' && data.resumeCompactionId === lastCompactionId
        ? data.resumeCompactionId
        : undefined;
    resume = data.resume === true;
    pending.length = 0;
    for (const item of data.pending) {
      const input = asRecord(item);
      if (!input || typeof input.text !== 'string') continue;
      const images = input.images === undefined ? undefined : parseChatImages(input.images);
      if (images === null) continue;
      pending.push({ text: input.text, ...(images ? { images } : {}), submitted: false });
    }
  }
  // 无持久恢复锁时，未消费的排队输入由渲染端保留；进程异常退出重启后不在宿主恢复或重新投递。
  if (!blocked) {
    pending.length = 0;
    resume = false;
    resumeCompactionId = undefined;
  }
  function checkpoint() {
    if (disposed) return;
    session.sessionManager.appendCustomEntry(CHECKPOINT, {
      // The live provider gate may open after compact(), but durable recovery ends only after resumption.
      blocked: blocked || recovering,
      ...(resumeCompactionId ? { resumeCompactionId } : {}),
      resume,
      pending: pending.map(({ text, images }) => ({ text, ...(images ? { images } : {}) })),
    });
  }
  function resolveWindow(actual: number | undefined) {
    const fallback = contextWindow();
    const fromSdk = count(actual) && actual > 0;
    const window = fromSdk ? actual : count(fallback) ? fallback : 0;
    const origin = fromSdk && actual !== fallback ? 'sdk' : windowSource?.();
    return { contextWindow: window, ...(origin ? { windowSource: origin } : {}) };
  }
  function sdkContext(): Context {
    const usage = session.getContextUsage();
    const tokens = effectiveContextTokens(session, usage?.tokens ?? null);
    return {
      // AGY 的窗口优先取桥上报的 size；普通 Pi 使用 SDK 本次实际路由的窗口。
      ...resolveWindow(isDisabled() ? undefined : usage?.contextWindow),
      tokens,
      source: tokens === null ? 'unknown' : 'sdk',
    };
  }
  function displayContext(): Context {
    const external = externalContext?.();
    if (external) return external;
    if (liveTokens !== undefined && lastContext) {
      // 路由在 prepareRequest 时确定，getContextUsage 在回复结束前仍指向上一次路由。
      const model = requestModel;
      const routed =
        model && (model.provider !== session.model?.provider || model.id !== session.model?.id);
      const window = routed ? resolveWindow(model.contextWindow) : lastContext;
      return { ...window, tokens: liveTokens, source: 'live' };
    }
    const context = sdkContext();
    if (compacting() || (waitingForModel && context.tokens !== null)) {
      return { ...context, tokens: null, source: 'unknown' };
    }
    if (context.tokens !== null) compactedTokens = undefined;
    return compactedTokens === undefined
      ? context
      : { ...context, tokens: compactedTokens, source: 'compaction' };
  }
  function snapshot(): ContextRuntimeSnapshot {
    const context = displayContext();
    lastContext = context;
    const currentStrategy = effectiveStrategy();
    const { reserveTokens } = session.settingsManager.getCompactionSettings(session.model);
    return {
      configuredStrategy: strategy,
      effectiveStrategy: currentStrategy,
      compactionTimeoutMs: timeoutMs,
      context: {
        ...context,
        ...(currentStrategy === 'native' && context.contextWindow > 0
          ? { compactionThresholdTokens: Math.max(0, context.contextWindow - reserveTokens) }
          : {}),
      },
      ...(compaction ? { compaction } : {}),
      ...(retry ? { retry } : {}),
      recoveryRequired: blocked || recovering,
      pendingPromptCount: pending.length,
    };
  }
  function publish() {
    if (!disposed && events) events.emit({ type: 'context_runtime', snapshot: snapshot() });
  }
  function clearLive() {
    clearTimeout(liveTimer);
    liveTimer = undefined;
    liveTokens = undefined;
    requestModel = undefined;
  }
  function matchesRequest(message: AssistantMessage) {
    const model = requestModel ?? session.model;
    return message.provider === model?.provider && message.model === model?.id;
  }
  // 在归一化订阅之前获取原生事件中独有的字段；压缩结果由归一化生命周期统一发布。
  const unsubscribeUsage = session.subscribe((event) => {
    if (disposed) return;
    if (event.type === 'message_end' && waitingForModel && hasUsage(event.message)) {
      if (matchesRequest(event.message)) waitingForModel = false;
    }
    if (isDisabled()) return;
    if (event.type === 'compaction_end') {
      const after = event.result?.estimatedTokensAfter;
      if (!event.aborted && count(after) && compacting()) compactedTokens = after;
      return;
    }
    if (event.type === 'turn_end' && (event.toolResults?.length || liveTokens !== undefined)) {
      clearLive();
      queueMicrotask(publish);
      return;
    }
    if (event.type !== 'message_update' || stopped || !isAssistantMessage(event.message)) return;
    if (compacting() || (waitingForModel && !matchesRequest(event.message))) return;
    const { api, usage } = event.message;
    if (api === AGY_API_ID || api === PI_ULTRA_API_ID || !usage) return;
    const { input, cacheRead, cacheWrite } = usage;
    if (!count(input) || !count(cacheRead) || !count(cacheWrite)) return;
    const tokens = input + cacheRead + cacheWrite;
    if (!count(tokens) || tokens === 0 || tokens === liveTokens) return;
    // 首次即时显示，后续仅合并最新输入。输出、累计账单和逐字增量均不参与计算。
    const first = liveTokens === undefined;
    liveTokens = tokens;
    if (first) {
      publish();
    } else if (!liveTimer) {
      liveTimer = setTimeout(() => {
        liveTimer = undefined;
        if (lastContext?.tokens !== liveTokens) publish();
      }, LIVE_INTERVAL_MS);
    }
  });
  function writeLog(message: string) {
    try {
      log(message);
    } catch {
      /* A disconnected diagnostic channel must not bypass cancellation. */
    }
  }
  /** End the Magic wrapup operation the way the SDK lifecycle ends a native one. */
  function endWrapup(patch: Partial<CompactionState>) {
    if (!wrapup) return;
    const endedAt = Date.now();
    const state = {
      ...wrapup,
      ...patch,
      endedAt,
      durationMs: Math.max(0, endedAt - wrapup.startedAt),
    };
    wrapup = undefined;
    events?.emit({ type: 'compaction', state });
  }
  function cancelWrapup(source: NonNullable<CompactionState['cancelSource']>) {
    if (!wrapup) return;
    stopCommands();
    endWrapup({
      phase: 'cancelled',
      cancelSource: source,
      errorMessage:
        source === 'timeout'
          ? 'Compaction timed out. Retry compaction to resume.'
          : 'Compaction cancelled.',
    });
  }
  function clearTimer() {
    clearTimeout(timer);
    timer = undefined;
  }
  function cancel(source: NonNullable<CompactionState['cancelSource']>) {
    stopped = true;
    clearLive();
    stopSource = source;
    clearTimer();
    recoveryAbort?.abort();
    // Cancel the downstream request/backoff first. SDK checks this same signal before appendCompaction.
    session.abortCompaction();
    session.clearQueue();
    const aborted = session.abort();
    void aborted.catch(() => undefined);
    events?.cancelCompaction(source);
    cancelWrapup(source);
    return aborted;
  }
  function requestBlocked() {
    return (
      disposed ||
      stopped ||
      turnStopped ||
      (blocked && !(magicActive() && recovering && !recoveryFailed))
    );
  }
  /** Requests and automatic compaction stay off until the next input, so the turn cannot loop. */
  function stopTurn() {
    turnStopped = true;
    syncAutoCompaction();
  }
  function gateError() {
    return new Error(turnStopped && !stopped && !blocked ? COMPACTION_FAILED : BLOCKED);
  }
  /** Compaction deadline outside explicit recovery: end this compaction and turn, not the session. */
  function timeoutCompaction() {
    clearTimer();
    stopTurn();
    session.abortCompaction();
    events?.cancelCompaction('timeout');
    cancelWrapup('timeout');
  }
  function overThreshold() {
    const { tokens, contextWindow } = sdkContext();
    const { reserveTokens } = session.settingsManager.getCompactionSettings(session.model);
    return tokens == null || tokens > contextWindow - reserveTokens;
  }
  if (usesMagic) {
    const transform = session.agent.transformContext;
    session.agent.transformContext = async (messages, signal) => {
      if (requestBlocked()) throw gateError();
      // 挂起的 Magic 钩子或外部接管上下文的模型（如 agy-acp）直接放行，不触发 Magic 就绪检查或回退。
      const passThrough = async () => (transform ? transform(messages, signal) : messages);
      if (magicFallback || isDisabled()) return passThrough();
      try {
        if (!magicReady || !transform) throw new Error(BLOCKED);
        const generation = magicReady();
        const result = await transform(messages, signal);
        // SDK extension errors can be swallowed. The vendor reports them to our gate;
        // check again after hooks, and reject transformations from an interrupted generation.
        if (generation.aborted || signal?.aborted || requestBlocked()) throw gateError();
        magicReady();
        if (recovering) magicPrepared = true;
        return result;
      } catch (error) {
        // Magic stopped during this request: continue on the fallback chain instead of locking.
        if ((magicFallback || isDisabled()) && !signal?.aborted && !requestBlocked()) {
          return passThrough();
        }
        throw error;
      }
    };
  }
  const prepare = session.agent.prepareRequest;
  session.agent.prepareRequest = async (request, signal) => {
    if (requestBlocked()) throw gateError();
    const result = await prepare?.(request, signal);
    // prepareRequest/prepareNextTurn may have attempted compaction and returned the old projection.
    if (requestBlocked() || signal?.aborted) throw gateError();
    requestModel = result?.model ?? request.model;
    return result || undefined;
  };

  function onEvent(event: FynvraSessionEvent) {
    // compact() awaits abort() before allocating its controller; Stop may arrive in that gap.
    if (event.type === 'compaction' && event.state.phase === 'running' && (stopped || disposed)) {
      cancel(stopSource);
    }
    if (disposed) return;
    if (magicActive() && recovering) {
      // Normalized provider errors are final: transient attempts settle only after SDK retries.
      if (
        event.type === 'error' ||
        (event.type === 'agent_settled' && (event.aborted || lastAssistantAborted))
      ) {
        recoveryFailed = true;
      }
    }
    if (event.type === 'compaction') {
      compaction = event.state;
      if (compaction.phase === 'running' || compaction.phase === 'backoff') {
        clearLive();
        compactedTokens = undefined;
        if (!timer) {
          writeLog(
            `operation=${compaction.operationId} start reason=${compaction.reason} deadline=${compaction.deadlineAt}`
          );
          timer = setTimeout(
            () => (recovering ? cancel('timeout') : timeoutCompaction()),
            Math.max(0, compaction.deadlineAt - Date.now())
          );
        }
      } else {
        clearTimer();
        writeLog(
          `operation=${compaction.operationId} end phase=${compaction.phase} durationMs=${compaction.durationMs ?? 0} source=${compaction.cancelSource ?? 'sdk'}`
        );
        // Magic 持有上下文时，或外部上下文模型（agy-acp）由扩展防御性取消原生压缩时，不视为原生失败。
        const expectedCancel =
          (effective === 'magic-context' || isDisabled()) && compaction.cancelSource === 'sdk';
        if (compaction.phase === 'succeeded' && recovering) {
          resumeCompactionId = session.sessionManager
            .getBranch()
            .findLast((entry) => entry.type === 'compaction')?.id;
          checkpoint();
        }
        // A failed compaction does not lock the session (oh-my-pi): the history is intact, pi
        // does not auto-continue the turn, and the next message triggers compaction again.
        if (compaction.phase !== 'succeeded' && !expectedCancel) {
          resumeCompactionId = undefined;
          if (compaction.cancelSource !== 'user' && compaction.cancelSource !== 'shutdown') {
            stopTurn();
            // Fixed text: provider errors may echo prompt content.
            events?.emit({ type: 'error', source: 'compaction', message: COMPACTION_FAILED });
          }
        }
      }
      publish();
    } else if (event.type === 'retry') {
      retry = event.state;
      publish();
    } else if (event.type === 'agent_settled') {
      clearLive();
      publish();
    } else if (event.type === 'message_end') {
      if (event.role === 'user') {
        const exact = pending.findIndex(
          (input) =>
            input.submitted &&
            input.text === (input.images?.length ? stripImageHints(event.text) : event.text)
        );
        const index = exact >= 0 ? exact : pending.findIndex((input) => input.submitted);
        if (index >= 0) pending.splice(index, 1);
        resume = true;
        // SDK persists message_end synchronously after listener delivery. Never throw in the listener.
        queueMicrotask(() => {
          if (!disposed) {
            checkpoint();
            publish();
          }
        });
      } else {
        clearLive();
        if (magicActive() && recovering) {
          // Observe cancellation here, but let the SDK finish retries before deciding the outcome.
          lastAssistantAborted = event.stopReason === 'aborted';
        }
        queueMicrotask(publish);
      }
    }
  }
  async function submit(input: PendingInput, steer = false) {
    input.submitted = true;
    if (turnStopped) {
      turnStopped = false;
      syncAutoCompaction();
    }
    const command = startCommand(input.text);
    if (command) {
      // The command consumes its input at once: a reload must not run it (e.g. a sign-in) again.
      const index = pending.indexOf(input);
      if (index >= 0) pending.splice(index, 1);
      checkpoint();
      publish();
      await runCommand(command, input.text);
      return;
    }
    const images: ImageContent[] | undefined = input.images?.map((image) => ({
      type: 'image',
      ...image,
    }));
    if (steer && session.isStreaming) {
      await session.steer(input.text, images);
      return;
    }
    await session.prompt(input.text, {
      streamingBehavior: 'followUp',
      ...(images ? { images } : {}),
      preflightResult: (result) => {
        // SDK 在输入钩子返回后才创建本轮的控制器，此前发送的 abort 不能取消它。
        if (stopped && result === 'started') void session.abort().catch(() => undefined);
        if (result === 'handled') {
          const index = pending.indexOf(input);
          if (index >= 0) pending.splice(index, 1);
          checkpoint();
        }
      },
    });
  }
  function startCommand(text: string) {
    return startExtensionCommand(
      session,
      text,
      (level, notice) => events?.emit({ type: 'notice', level, text: notice }),
      { ...(mcpServers ? { mcpServers } : {}), ...(commandHintMs ? { hintMs: commandHintMs } : {}) }
    );
  }
  async function runCommand(command: SlashCommandRun, text: string) {
    events?.emit({ type: 'command', text });
    commands.add(command);
    let aborted = true;
    try {
      await command.done;
    } finally {
      // stopCommands() already removed a stopped command.
      aborted = !commands.delete(command);
    }
    // A command typed during a turn must not settle it; that turn's agent_settled will.
    if (!session.isStreaming) events?.emit({ type: 'command_end', aborted });
  }
  async function drain(duringRecovery = false) {
    const allowed = () => !blocked || (duringRecovery && magicActive() && !recoveryFailed);
    if (running || (recovering && !duringRecovery) || !allowed() || stopped || disposed) return;
    running = true;
    const { promise, resolve } = Promise.withResolvers<void>();
    drained = promise;
    try {
      while (pending.length && allowed() && !stopped && !disposed) {
        const input = pending[0];
        if (!input) break;
        current = input;
        await submit(input);
        current = undefined;
        // A rejected preflight must not silently consume an acknowledged input.
        if (pending.includes(input)) break;
      }
      if (allowed() && !stopped && !recoveryFailed) resume = false;
    } catch (error) {
      if (compacting()) cancel('exception');
      throw error;
    } finally {
      current = undefined;
      resolve();
      running = false;
      for (const input of pending) input.submitted = false;
      checkpoint();
      publish();
    }
  }
  /** Stop running commands; their handlers finish in the background with output dropped. */
  function stopCommands() {
    for (const command of commands) command.stop();
    commands.clear();
  }
  return {
    bind(subscription: Pick<NormalizedSubscription, 'emit' | 'cancelCompaction'>) {
      events = subscription;
      publish();
    },
    onEvent,
    publish,
    modelChanged() {
      clearLive();
      compactedTokens = undefined;
      waitingForModel = true;
    },
    /**
     * Magic stopped for this session (any reason): do not lock. Pass context through and let pi
     * compact with the fallback chain (threshold before the next request, overflow with retry).
     * Lasts for the session's lifetime; a new Magic binding is created only on reload.
     */
    fallBack() {
      if (disposed || !usesMagic || magicFallback) return;
      magicFallback = true;
      effective = 'native';
      syncAutoCompaction();
      writeLog('magic-context stopped; switched to the compaction fallback chain');
      publish();
    },
    async prompt(text: string, images?: ChatImage[], steer = false) {
      const input: PendingInput = {
        text,
        ...(images?.length ? { images } : {}),
        submitted: false,
        ...(steer ? { steer } : {}),
      };
      pending.push(input);
      checkpoint();
      publish();
      if (blocked || recovering) return;
      stopped = false;
      if (running && !session.isCompacting) {
        const handed = submit(input, steer);
        const tracked = handed.then(
          () => undefined,
          () => undefined
        );
        handing.add(tracked);
        void tracked.finally(() => handing.delete(tracked));
        await handed;
      } else await drain();
    },
    /**
     * 撤回运行中以 steer 排队、尚未被模型读到的输入，按原顺序返回原文（对应 pi 的 dequeue）。
     * 恢复锁下的输入只由显式恢复处理，不撤回。
     */
    async takeBackQueued(): Promise<string[]> {
      if (disposed || blocked || recovering) return [];
      await Promise.all(handing);
      if (disposed || blocked || recovering) return [];
      session.clearQueue();
      const texts: string[] = [];
      const requeue: PendingInput[] = [];
      for (let i = 0; i < pending.length; ) {
        const input = pending[i];
        if (!input || input === current) {
          i++;
          continue;
        }
        if (input.steer) {
          texts.push(input.text);
          pending.splice(i, 1);
          continue;
        }
        // clearQueue 也清掉了之前以 followUp 交给 pi 的输入（如 Main 发来的 prompt），要重新交回。
        if (input.submitted) requeue.push(input);
        i++;
      }
      for (const input of requeue) {
        // 运行已结束时交给 drain 重新投递，避免这里启动并等待一整轮。
        if (session.isStreaming) await submit(input);
        else input.submitted = false;
      }
      checkpoint();
      publish();
      if (!running && requeue.some((input) => !input.submitted)) {
        void drain().catch(() => writeLog('take-back requeue failed'));
      }
      return texts;
    },
    async retryCompaction() {
      if (recovering || running || !session.isIdle) throw new Error('The session is busy.');
      if (!blocked) throw new Error('No compaction recovery is required.');
      recovering = true;
      recoveryFailed = false;
      lastAssistantAborted = false;
      const controller = new AbortController();
      recoveryAbort = controller;
      magicPrepared = false;
      stopped = false;
      let completed = false;
      publish();
      try {
        // A previous attempt may have committed the summary before exit/Stop. Reuse that boundary;
        // compacting the already compacted projection again can fail with "session too small".
        if (magicActive()) {
          // Main reloads the plugin before this explicit operation. Do not treat an old
          // native checkpoint (or plugin readiness alone) as successful compaction.
          if (!magicReady) throw new Error(BLOCKED);
          try {
            magicReady();
          } catch (error) {
            // An unready plugin switches the session to the fallback chain (handled below).
            if (!magicFallback) throw error;
          }
        }
        // After a Magic fallback, compact only when needed: a small session has nothing to compact.
        // 外部接管上下文的模型（如 agy-acp）不调用宿主压缩，直接解除遗留恢复锁并继续待处理输入。
        if (
          !isDisabled() &&
          !magicActive() &&
          !resumeCompactionId &&
          (!usesMagic || overThreshold())
        ) {
          await session.compact();
          if (compaction?.phase !== 'succeeded') return;
        }
        if (stopped || disposed) return;
        // Native needs a committed summary. Magic validates context before any provider request;
        // its durable lock remains set through validation and any interrupted run's resumption.
        if (!magicActive()) blocked = false;
        checkpoint();
        if (magicActive() && pending.length === 0 && !resume) {
          // An idle/startup failure has no interrupted task to resume. Validate the actual
          // projection (even when empty) through the same guarded hooks, without inventing
          // an input, replacing agent history, or starting a provider turn.
          const transform = session.agent.transformContext;
          if (!transform) throw new Error(BLOCKED);
          await transform(session.messages, controller.signal);
        } else if (pending.length === 0 && resume) {
          await session.sendCustomMessage(
            {
              customType: 'fynvra-compaction-resume',
              content: magicActive()
                ? 'Resume the interrupted turn from the existing conversation using Magic Context. Do not repeat completed work.'
                : 'Context compaction completed. Resume the interrupted turn from the existing conversation.',
              display: false,
            },
            { triggerTurn: true }
          );
          if (!stopped && !recoveryFailed && (!blocked || (magicActive() && magicPrepared))) {
            resume = false;
          }
        }
        await drain(true);
        completed =
          (!blocked || (magicActive() && magicPrepared)) &&
          !recoveryFailed &&
          !stopped &&
          !disposed &&
          pending.length === 0 &&
          !resume;
      } catch {
        blocked = true;
        if (compacting()) cancel('exception');
        throw new Error(BLOCKED);
      } finally {
        blocked = !completed;
        if (completed) resumeCompactionId = undefined;
        recoveryAbort = undefined;
        recovering = false;
        checkpoint();
        publish();
      }
    },
    /**
     * Manual compaction of an idle session. Healthy Magic runs its own `/ctx-wrapup` as a manual
     * compaction operation (no command echo or plugin text, a counted outcome); native, off
     * and a Magic fallback compact through the method chain (reason `manual`). Stop resolves quietly.
     */
    async compact() {
      if (blocked || recovering || running || commands.size > 0 || !session.isIdle)
        throw new Error('The session is busy.');
      if (isDisabled()) throw new Error('agy-acp does not support context compaction');
      stopped = false;
      if (magicActive()) {
        if (!magicReady) throw new Error(BLOCKED);
        try {
          magicReady();
        } catch (error) {
          // An unready plugin switches the session to the fallback chain (handled below).
          if (!magicFallback) throw error;
        }
      }
      if (magicActive()) {
        // The plugin's status texts are collected, not shown: the result is a counted outcome.
        const texts: string[] = [];
        const command = startExtensionCommand(session, '/ctx-wrapup', (_level, text) =>
          texts.push(text)
        );
        if (!command) throw new Error('Magic Context has no /ctx-wrapup command.');
        const startedAt = Date.now();
        const state: CompactionState = {
          operationId: `compaction-${randomUUID()}`,
          reason: 'manual',
          phase: 'running',
          startedAt,
          deadlineAt: startedAt + timeoutMs,
          attempt: 1,
          maxAttempts: 1,
        };
        wrapup = state;
        commands.add(command);
        events?.emit({ type: 'compaction', state });
        try {
          await command.done;
        } finally {
          commands.delete(command);
        }
        // Stop, timeout or shutdown already ended the operation.
        if (wrapup !== state) return;
        const result = parseWrapupResult(texts);
        endWrapup(
          result.ok
            ? { phase: 'succeeded', outcome: result.outcome }
            : { phase: 'failed', errorMessage: result.errorMessage }
        );
        if (!result.ok) throw new Error(COMPACTION_FAILED);
        return;
      }
      const before = compaction;
      manualCompacting = true;
      try {
        await session.compact();
      } catch (error) {
        if (stopped || disposed) return;
        // onEvent already reported the failed operation with this fixed text.
        if (compaction !== before && compaction?.phase !== 'succeeded')
          throw new Error(COMPACTION_FAILED);
        throw error;
      } finally {
        manualCompacting = false;
      }
    },
    manualCompacting() {
      return manualCompacting;
    },
    syncAutoCompaction,
    async abort() {
      stopCommands();
      const aborted = cancel('user');
      // 无恢复锁时，Stop 连同尚未写入 pi 历史的输入一起取消（与 clearQueue 一致），否则渲染端会一直排队。
      if (!blocked && !recovering && pending.length) {
        pending.length = 0;
        checkpoint();
        publish();
      }
      await Promise.all([aborted, drained, ...handing]);
      // 输入钩子可能在第一次 clearQueue 之后才把旧 steer 交给 SDK。
      session.clearQueue();
    },
    dispose() {
      if (disposed) return;
      unsubscribeUsage();
      stopCommands();
      cancel('shutdown');
      checkpoint();
      disposed = true;
    },
    isIdle() {
      return !running && !recovering && commands.size === 0 && session.isIdle;
    },
  };
}
