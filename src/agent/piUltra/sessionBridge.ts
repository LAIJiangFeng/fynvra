import { randomUUID } from 'node:crypto';
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  getSystemMessageText,
  type ImageContent,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type SystemMessage,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
  type ToolResultMessage,
  type TranscriptContext,
  type Usage,
  validateToolArguments,
} from '@earendil-works/pi-ai';
import type { AgentSession, AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { AGY_API_ID } from '@shared/agy/constants';
import { buildPriorConversationDigest, trailingUserMessages } from '@shared/agy/promptBuilder';
import type { AgyPromptMessage } from '@shared/agy/types';
import { asRecord, errorMessage } from '@shared/guards';
import { findPiUltraModel, resolvePiUltraThinkingLevel } from '@shared/piUltra/catalog';
import { PI_ULTRA_API_ID } from '@shared/piUltra/constants';
import type { SpawnSessionSpec } from '@shared/types/agent';
import {
  type PiUltraBridgedToolDef,
  type PiUltraBridgeRegistration,
  type PiUltraBridgeToolResult,
  registerPiUltraBridgeRoute,
} from './bridgeServer';
import { ensurePiUltraBridgeExtension } from './extension';
import { resolvePiBinary } from './launch';
import { runWithPiUltraTurnRunner } from './provider';
import { closePiUltraSession, getOrOpenPiUltraSession } from './registry';
import { openPiUltraRpcSession, type PiUltraContextUsage, type PiUltraRpcSession } from './session';
import { getPiUltraWorkerConfig } from './workerConfig';

type SessionAgentMessage = AgentSession['agent']['state']['messages'][number];
type SessionAgentTool = AgentSession['agent']['state']['tools'][number];
type SessionToolResult = {
  content: Array<{ type: 'text'; text: string } | ImageContent>;
  details: unknown;
};

/** 在单轮 RPC 执行中已完成的工具调用/结果对 */
interface SettledToolPair {
  toolCall: ToolCall;
  toolResult: ToolResultMessage;
}

interface ActiveTurnToolTracker {
  order: string[];
  pairs: Map<string, SettledToolPair>;
  startedIds: Set<string>;
  endedIds: Set<string>;
}

/** 挂载 Pi Ultra 会话桥的入参 */
export interface AttachPiUltraBridgeOptions {
  session: AgentSession;
  sessionId: string;
  agentDir: string;
  spec: SpawnSessionSpec;
  onContextUpdated?(): void;
}

/** 挂载后返回的生命周期控制句柄 */
export interface PiUltraBridgeAttachment {
  onModelChanged(api: string | undefined, modelId?: string): void;
  getContextUsage(): PiUltraContextUsage | undefined;
  dispose(): Promise<void>;
}

function zeroUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function parseUsageRecord(raw: unknown): Usage | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const costRec = asRecord(rec.cost);
  return {
    input: num(rec.input),
    output: num(rec.output),
    cacheRead: num(rec.cacheRead),
    cacheWrite: num(rec.cacheWrite),
    totalTokens: num(rec.totalTokens),
    cost: {
      input: num(costRec?.input),
      output: num(costRec?.output),
      cacheRead: num(costRec?.cacheRead),
      cacheWrite: num(costRec?.cacheWrite),
      total: num(costRec?.total),
    },
  };
}

/** 将工具原始返回块清洗为可持久化到 JSONL 与发往前端的 text/image 列表 */
function toTextAndImages(raw: unknown): Array<TextContent | ImageContent> {
  if (!Array.isArray(raw)) return [{ type: 'text', text: '' }];
  const blocks: Array<TextContent | ImageContent> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.type === 'text' && typeof rec.text === 'string') {
      blocks.push({ type: 'text', text: rec.text });
    } else if (
      rec.type === 'image' &&
      typeof rec.data === 'string' &&
      typeof rec.mimeType === 'string'
    ) {
      blocks.push({ type: 'image', data: rec.data, mimeType: rec.mimeType });
    }
  }
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
}

/** 提取序列化干净的 JSON Schema，避免 TypeBox Symbol 或异常对象影响扩展注册 */
function sanitizeToolParameters(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') {
    try {
      const cloned = JSON.parse(JSON.stringify(raw)) as unknown;
      if (cloned && typeof cloned === 'object' && !Array.isArray(cloned)) {
        return cloned as Record<string, unknown>;
      }
    } catch {
      // 回退为空对象 Schema
    }
  }
  return { type: 'object', properties: {} };
}

/** 从 `TranscriptContext.messages` 的 `SystemMessage` 中拼装最新系统提示词 */
function extractSystemPromptText(
  contextMessages: readonly Message[],
  fallbackSystemPrompt: string
): string {
  const sysParts: string[] = [];
  for (const msg of contextMessages) {
    if (msg.role === 'system') {
      const text = getSystemMessageText(msg as SystemMessage);
      if (text.trim()) sysParts.push(text.trim());
    }
  }
  return sysParts.length > 0 ? sysParts.join('\n\n') : fallbackSystemPrompt;
}

/** 检查自上一次 `PI_ULTRA_API_ID` 助手响应之后是否存在其他模型回复，需要注入上下文摘要 */
function needsPriorHistoryDigest(
  messages: readonly Message[],
  rpcSessionHasHistory: boolean
): boolean {
  if (!rpcSessionHasHistory) {
    return messages.some((msg) => msg.role === 'assistant');
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== 'assistant') continue;
    return msg.api !== PI_ULTRA_API_ID;
  }
  return false;
}

/** 从末尾连续 user 消息中抽取文本和图片列表，供 `pi --mode rpc` 的 `prompt` 命令使用 */
function buildRpcPromptInput(
  messages: readonly Message[],
  rpcSessionHasHistory: boolean
): { message: string; images: ImageContent[] } {
  const promptMessages = messages as unknown as readonly AgyPromptMessage[];
  const trailingUsers = trailingUserMessages(promptMessages);
  const images: ImageContent[] = [];
  const textParts: string[] = [];

  for (let i = 0; i < trailingUsers.length; i += 1) {
    const user = trailingUsers[i];
    const blocks = Array.isArray(user?.content) ? user.content : [];
    const chunks: string[] = [];
    for (const block of blocks) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        chunks.push(block.text);
      } else if (
        block.type === 'image' &&
        typeof block.data === 'string' &&
        typeof block.mimeType === 'string'
      ) {
        images.push({ type: 'image', data: block.data, mimeType: block.mimeType });
      }
    }
    const text = chunks.join('\n').trim();
    if (trailingUsers.length <= 1) {
      if (text) textParts.push(text);
    } else if (text) {
      textParts.push(`[User message ${i + 1}/${trailingUsers.length}]\n${text}`);
    }
  }

  let body = textParts.join('\n\n').trim();
  const isSlashCommand = trailingUsers.length === 1 && body.startsWith('/');
  if (!isSlashCommand && needsPriorHistoryDigest(messages, rpcSessionHasHistory)) {
    const digest = buildPriorConversationDigest(promptMessages);
    if (digest) {
      body = body ? `${digest}\n\n${body}` : digest;
    }
  }

  if (!body) {
    body = images.length > 0 ? '(see attached image)' : 'Continue.';
  }
  return { message: body, images };
}

/**
 * 将 `Google AI Ultra (Pi CLI)` RPC 桥接到交互式 `AgentSession`：
 * - 通过 `AsyncLocalStorage` 拦截当前回合的 `streamPiUltra` 请求；
 * - 启动回环 HTTP 路由，向官方 `pi --mode rpc` `-e` 扩展动态同步 `systemPrompt`（含 Plan 模式）与宿主全部工具（经 `beforeToolCall` / `ApprovalGate` 审批）；
 * - 实时流式推送 `thinking` 与 `text`，并将已执行工具补齐写入 Fynvra `.jsonl` 会话存储；
 * - 对接停止/中止信号并清理生命周期内的子进程资源。
 */
export function attachPiUltraBridgeToSession(
  options: AttachPiUltraBridgeOptions
): PiUltraBridgeAttachment {
  const { session, sessionId, agentDir, spec } = options;
  const specCompactionEnabled = spec.compactionStrategy === 'native';

  let bridgeRoute: PiUltraBridgeRegistration | undefined;
  let bridgeRoutePromise: Promise<PiUltraBridgeRegistration> | undefined;
  let latestSystemPrompt = session.agent?.state?.systemPrompt ?? '';
  let activeTracker: ActiveTurnToolTracker | undefined;
  const activeAssistantRef: { current?: AssistantMessage } = {};
  const pendingSettledBatches: SettledToolPair[][] = [];
  const syntheticListeners = new Set<(event: AgentSessionEvent) => void>();
  let reported: { modelId: string; usage?: PiUltraContextUsage } | undefined;

  const contextReporter = (modelId: string) => {
    if (reported?.modelId !== modelId) reported = { modelId };
    const current = reported;
    return (usage: PiUltraContextUsage) => {
      // 切走又切回同一模型也不能接受旧回包。
      if (current !== reported) return;
      const previous = current.usage;
      if (
        previous?.tokens === usage.tokens &&
        previous.contextWindow === usage.contextWindow &&
        previous.estimated === usage.estimated
      )
        return;
      current.usage = usage;
      options.onContextUpdated?.();
    };
  };

  const syncCompactionOverride = (api: string | undefined) => {
    const disabledByCli = api === PI_ULTRA_API_ID || api === AGY_API_ID;
    const enabled = disabledByCli ? false : specCompactionEnabled;
    if (typeof session.setAutoCompactionEnabled === 'function') {
      session.setAutoCompactionEnabled(enabled);
      return;
    }
    session.settingsManager?.setCompactionEnabled?.(enabled);
    session.settingsManager?.applyOverrides?.({ compaction: { enabled } });
  };
  syncCompactionOverride(session.model?.api);

  const emitSyntheticEvent = (event: AgentSessionEvent) => {
    for (const listener of [...syntheticListeners]) {
      try {
        listener(event);
      } catch {
        // 避免单个监听器异常阻断回合事件流
      }
    }
  };

  if (typeof session.subscribe === 'function') {
    const originalSubscribe = session.subscribe.bind(session);
    session.subscribe = (listener) => {
      syntheticListeners.add(listener);
      const unsub = originalSubscribe(listener);
      return () => {
        syntheticListeners.delete(listener);
        unsub();
      };
    };

    // 在 AgentSession 持久化当前 AssistantMessage 前，按顺序插入本轮完成的工具调用与结果对
    originalSubscribe((event) => {
      if (event.type !== 'message_end' || event.message.role !== 'assistant') return;
      const assistantMsg = event.message as AssistantMessage;
      if (assistantMsg.api !== PI_ULTRA_API_ID) return;
      const batch = pendingSettledBatches.shift();
      if (!batch || batch.length === 0) return;

      const toInsert: SessionAgentMessage[] = [];
      for (const pair of batch) {
        const toolAssistant: AssistantMessage = {
          role: 'assistant',
          content: [pair.toolCall],
          api: assistantMsg.api,
          provider: assistantMsg.provider,
          model: assistantMsg.model,
          usage: zeroUsage(),
          stopReason: 'toolUse',
          timestamp: pair.toolResult.timestamp,
        };
        session.sessionManager.appendMessage(toolAssistant);
        session.sessionManager.appendMessage(pair.toolResult);
        toInsert.push(toolAssistant, pair.toolResult);
      }
      const msgs = session.agent?.state?.messages;
      if (Array.isArray(msgs)) {
        const targetIdx = msgs.lastIndexOf(event.message);
        if (targetIdx >= 0) {
          msgs.splice(targetIdx, 0, ...toInsert);
        } else {
          msgs.push(...toInsert);
        }
      }
    });
  }

  const recordTrackerOrder = (tracker: ActiveTurnToolTracker, id: string) => {
    if (!tracker.order.includes(id)) tracker.order.push(id);
  };

  const listBridgedTools = (): PiUltraBridgedToolDef[] => {
    const tools = session.agent?.state?.tools ?? [];
    return tools.map((tool) => ({
      name: tool.name,
      label: typeof tool.label === 'string' && tool.label ? tool.label : tool.name,
      description: tool.description ?? '',
      parameters: sanitizeToolParameters(tool.parameters),
    }));
  };

  const executeHostToolCall = async (
    request: { toolCallId?: string; name: string; args: Record<string, unknown> },
    signal: AbortSignal
  ): Promise<PiUltraBridgeToolResult> => {
    const tools = session.agent?.state?.tools ?? [];
    const tool = tools.find((candidate: SessionAgentTool) => candidate.name === request.name);
    if (!tool) {
      return {
        content: [{ type: 'text', text: `Unknown tool: ${request.name}` }],
        details: {},
        isError: true,
      };
    }

    const toolCallId = request.toolCallId ?? `pi-ultra-host-${randomUUID()}`;
    const prepared = tool.prepareArguments ? tool.prepareArguments(request.args) : request.args;
    const rawCall: ToolCall = {
      type: 'toolCall',
      id: toolCallId,
      name: tool.name,
      arguments: (prepared && typeof prepared === 'object'
        ? prepared
        : {}) as ToolCall['arguments'],
    };

    let validatedArgs: Record<string, unknown>;
    try {
      validatedArgs = validateToolArguments(tool, rawCall) as Record<string, unknown>;
    } catch (err) {
      return {
        content: [{ type: 'text', text: errorMessage(err) }],
        details: {},
        isError: true,
      };
    }

    const toolCall: ToolCall = {
      ...rawCall,
      arguments: validatedArgs as ToolCall['arguments'],
    };

    const tracker = activeTracker;
    if (tracker) {
      recordTrackerOrder(tracker, toolCallId);
      if (!tracker.startedIds.has(toolCallId)) {
        tracker.startedIds.add(toolCallId);
        emitSyntheticEvent({
          type: 'tool_execution_start',
          toolCallId,
          toolName: tool.name,
          args: validatedArgs,
        });
      }
    } else {
      emitSyntheticEvent({
        type: 'tool_execution_start',
        toolCallId,
        toolName: tool.name,
        args: validatedArgs,
      });
    }

    const assistantMessage: AssistantMessage =
      activeAssistantRef.current ??
      ({
        role: 'assistant',
        content: [toolCall],
        api: PI_ULTRA_API_ID,
        provider: spec.model.providerId,
        model: spec.model.modelId,
        usage: zeroUsage(),
        stopReason: 'toolUse',
        timestamp: Date.now(),
      } satisfies AssistantMessage);

    const hookContext = {
      messages: session.agent?.state?.messages ?? [],
      tools: session.agent?.state?.tools ?? [],
    };

    let result: SessionToolResult;
    let isError = false;
    const startedAt = Date.now();

    try {
      const before = await session.agent.beforeToolCall?.(
        {
          assistantMessage,
          toolCall,
          args: validatedArgs,
          context: hookContext,
        },
        signal
      );
      if (before?.block) {
        result = {
          content: [{ type: 'text', text: before.reason || 'Tool execution was blocked.' }],
          details: {},
        };
        isError = true;
      } else {
        result = await tool.execute(toolCallId, validatedArgs, signal);
        const after = await session.agent.afterToolCall?.(
          {
            assistantMessage,
            toolCall,
            args: validatedArgs,
            result,
            isError: false,
            context: hookContext,
          },
          signal
        );
        if (after) {
          result = {
            content: after.content ?? result.content,
            details: after.details ?? result.details ?? {},
          };
          isError = after.isError ?? false;
        }
      }
    } catch (err) {
      result = {
        content: [{ type: 'text', text: errorMessage(err) }],
        details: {},
      };
      isError = true;
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    const cleanedContent = toTextAndImages(result.content);
    if (!tracker?.endedIds.has(toolCallId)) {
      tracker?.endedIds.add(toolCallId);
      emitSyntheticEvent({
        type: 'tool_execution_end',
        toolCallId,
        toolName: tool.name,
        result: { content: result.content, details: result.details ?? {} },
        isError,
      });
    }

    tracker?.pairs.set(toolCallId, {
      toolCall,
      toolResult: {
        role: 'toolResult',
        toolCallId,
        toolName: tool.name,
        content: cleanedContent,
        isError,
        timestamp: Date.now(),
        durationMs,
      },
    });

    return {
      content: cleanedContent.map((block) =>
        block.type === 'image'
          ? { type: 'image', data: block.data, mimeType: block.mimeType }
          : { type: 'text', text: block.text }
      ),
      ...(result.details && typeof result.details === 'object'
        ? { details: result.details as Record<string, unknown> }
        : {}),
      ...(isError ? { isError: true } : {}),
    };
  };

  const ensureBridgeRoute = (): Promise<PiUltraBridgeRegistration> => {
    if (bridgeRoute) return Promise.resolve(bridgeRoute);
    if (bridgeRoutePromise) return bridgeRoutePromise;
    bridgeRoutePromise = registerPiUltraBridgeRoute({
      getBootstrap: () => ({
        systemPrompt: latestSystemPrompt || session.agent?.state?.systemPrompt || '',
        tools: listBridgedTools(),
      }),
      callTool: executeHostToolCall,
    }).then((reg) => {
      bridgeRoute = reg;
      return reg;
    });
    return bridgeRoutePromise;
  };

  const runStreamTurn = async ({
    model,
    context,
    options: streamOptions,
    stream,
  }: {
    model: Model<Api>;
    context: TranscriptContext;
    options?: SimpleStreamOptions;
    stream: AssistantMessageEventStream;
  }) => {
    latestSystemPrompt = extractSystemPromptText(
      context.messages,
      session.agent?.state?.systemPrompt ?? ''
    );

    const assistantMsg: AssistantMessage = {
      role: 'assistant',
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: zeroUsage(),
      stopReason: 'pending',
      timestamp: Date.now(),
    };
    activeAssistantRef.current = assistantMsg;
    const tracker: ActiveTurnToolTracker = {
      order: [],
      pairs: new Map(),
      startedIds: new Set(),
      endedIds: new Set(),
    };
    activeTracker = tracker;

    let startedEmitted = false;
    let activeThinkingBlock: ThinkingContent | undefined;
    let activeThinkingIndex = -1;
    let activeTextBlock: TextContent | undefined;
    let activeTextIndex = -1;
    let finalUsage: Usage | undefined;
    let lastRpcStopReason: string | undefined;
    let lastRpcErrorMessage: string | undefined;

    const ensureStart = () => {
      if (startedEmitted) return;
      startedEmitted = true;
      stream.push({ type: 'start', partial: assistantMsg });
    };

    const closeThinkingIfOpen = () => {
      if (!activeThinkingBlock || activeThinkingIndex < 0) return;
      stream.push({
        type: 'thinking_end',
        contentIndex: activeThinkingIndex,
        content: activeThinkingBlock.thinking,
        partial: assistantMsg,
      });
      activeThinkingBlock = undefined;
      activeThinkingIndex = -1;
    };

    const closeTextIfOpen = () => {
      if (!activeTextBlock || activeTextIndex < 0) return;
      stream.push({
        type: 'text_end',
        contentIndex: activeTextIndex,
        content: activeTextBlock.text,
        partial: assistantMsg,
      });
      activeTextBlock = undefined;
      activeTextIndex = -1;
    };

    const handleRpcEvent = (event: Record<string, unknown>) => {
      if (event.type === 'message_update') {
        const sub = asRecord(event.assistantMessageEvent);
        if (!sub || typeof sub.type !== 'string') return;

        if (sub.type === 'thinking_start') {
          ensureStart();
          closeTextIfOpen();
          closeThinkingIfOpen();
          activeThinkingBlock = { type: 'thinking', thinking: '' };
          activeThinkingIndex = assistantMsg.content.length;
          assistantMsg.content.push(activeThinkingBlock);
          stream.push({
            type: 'thinking_start',
            contentIndex: activeThinkingIndex,
            partial: assistantMsg,
          });
          return;
        }
        if (sub.type === 'thinking_delta') {
          const delta = typeof sub.delta === 'string' ? sub.delta : '';
          if (!delta) return;
          ensureStart();
          closeTextIfOpen();
          if (!activeThinkingBlock) {
            activeThinkingBlock = { type: 'thinking', thinking: '' };
            activeThinkingIndex = assistantMsg.content.length;
            assistantMsg.content.push(activeThinkingBlock);
            stream.push({
              type: 'thinking_start',
              contentIndex: activeThinkingIndex,
              partial: assistantMsg,
            });
          }
          activeThinkingBlock.thinking += delta;
          stream.push({
            type: 'thinking_delta',
            contentIndex: activeThinkingIndex,
            delta,
            partial: assistantMsg,
          });
          return;
        }
        if (sub.type === 'thinking_end') {
          if (activeThinkingBlock) {
            if (typeof sub.content === 'string') activeThinkingBlock.thinking = sub.content;
            closeThinkingIfOpen();
          }
          return;
        }

        if (sub.type === 'text_start') {
          ensureStart();
          closeThinkingIfOpen();
          closeTextIfOpen();
          activeTextBlock = { type: 'text', text: '' };
          activeTextIndex = assistantMsg.content.length;
          assistantMsg.content.push(activeTextBlock);
          stream.push({
            type: 'text_start',
            contentIndex: activeTextIndex,
            partial: assistantMsg,
          });
          return;
        }
        if (sub.type === 'text_delta') {
          const delta = typeof sub.delta === 'string' ? sub.delta : '';
          if (!delta) return;
          ensureStart();
          closeThinkingIfOpen();
          if (!activeTextBlock) {
            activeTextBlock = { type: 'text', text: '' };
            activeTextIndex = assistantMsg.content.length;
            assistantMsg.content.push(activeTextBlock);
            stream.push({
              type: 'text_start',
              contentIndex: activeTextIndex,
              partial: assistantMsg,
            });
          }
          activeTextBlock.text += delta;
          stream.push({
            type: 'text_delta',
            contentIndex: activeTextIndex,
            delta,
            partial: assistantMsg,
          });
          return;
        }
        if (sub.type === 'text_end') {
          if (activeTextBlock) {
            if (typeof sub.content === 'string') activeTextBlock.text = sub.content;
            closeTextIfOpen();
          }
        }
        return;
      }

      if (event.type === 'tool_execution_start') {
        const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : '';
        const toolName = typeof event.toolName === 'string' ? event.toolName : '';
        if (!toolCallId || !toolName) return;
        recordTrackerOrder(tracker, toolCallId);
        if (tracker.startedIds.has(toolCallId)) return;
        tracker.startedIds.add(toolCallId);
        emitSyntheticEvent({
          type: 'tool_execution_start',
          toolCallId,
          toolName,
          args: asRecord(event.args) ?? {},
        });
        return;
      }

      if (event.type === 'tool_execution_end') {
        const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : '';
        const toolName = typeof event.toolName === 'string' ? event.toolName : '';
        if (!toolCallId || !toolName || tracker.endedIds.has(toolCallId)) return;
        tracker.endedIds.add(toolCallId);
        const resultRec = asRecord(event.result);
        const cleanedContent = toTextAndImages(resultRec?.content);
        const isError = event.isError === true;
        emitSyntheticEvent({
          type: 'tool_execution_end',
          toolCallId,
          toolName,
          result: { content: cleanedContent, details: resultRec?.details ?? {} },
          isError,
        });
        if (!tracker.pairs.has(toolCallId)) {
          tracker.pairs.set(toolCallId, {
            toolCall: {
              type: 'toolCall',
              id: toolCallId,
              name: toolName,
              arguments: {} as ToolCall['arguments'],
            },
            toolResult: {
              role: 'toolResult',
              toolCallId,
              toolName,
              content: cleanedContent,
              isError,
              timestamp: Date.now(),
            },
          });
        }
        return;
      }

      if (event.type === 'message_end') {
        const msg = asRecord(event.message);
        if (msg?.role !== 'assistant') return;
        const parsedUsage = parseUsageRecord(msg.usage);
        if (parsedUsage) finalUsage = parsedUsage;
        if (typeof msg.stopReason === 'string') lastRpcStopReason = msg.stopReason;
        if (typeof msg.errorMessage === 'string' && msg.errorMessage.trim()) {
          lastRpcErrorMessage = msg.errorMessage.trim();
        }
      }
    };

    try {
      const catalogEntry = findPiUltraModel(model.id);
      if (!catalogEntry) throw new Error(`Google AI Ultra 试点目录中没有模型 ${model.id}`);
      const effectiveThinking = resolvePiUltraThinkingLevel(
        catalogEntry,
        streamOptions?.reasoning ?? session.thinkingLevel
      );
      assistantMsg.thinkingLevel = effectiveThinking;
      const { binaryPath: customBinaryPath } = getPiUltraWorkerConfig();
      const resolvedBinary = resolvePiBinary(customBinaryPath);
      if (resolvedBinary.source === 'none' || !resolvedBinary.path) {
        throw new Error('未找到可用的本机官方 pi CLI 可执行文件');
      }
      const binaryPath = resolvedBinary.path;
      const onContextUsage = contextReporter(model.id);
      const route = await ensureBridgeRoute();
      const bridgeExtensionPath = ensurePiUltraBridgeExtension(agentDir);

      const rpcSession: PiUltraRpcSession = await getOrOpenPiUltraSession(
        sessionId,
        spec.cwd,
        binaryPath,
        () =>
          openPiUltraRpcSession({
            fynvraSessionId: sessionId,
            agentDir,
            cwd: spec.cwd,
            binaryPath,
            modelId: model.id,
            thinking: effectiveThinking,
            bridgeExtensionPath,
            bridgeUrl: route.bridgeUrl,
            bridgeToken: route.bridgeToken,
            networkProxy: spec.networkProxy,
          })
      );

      const promptInput = buildRpcPromptInput(context.messages, rpcSession.hasExistingHistory());
      const result = await rpcSession.runTurn({
        modelId: model.id,
        thinking: effectiveThinking,
        message: promptInput.message,
        images: promptInput.images,
        signal: streamOptions?.signal,
        onEvent: handleRpcEvent,
        onContextUsage,
      });

      closeThinkingIfOpen();
      closeTextIfOpen();
      ensureStart();

      if (finalUsage) assistantMsg.usage = finalUsage;

      const settledBatch: SettledToolPair[] = [];
      for (const id of tracker.order) {
        const pair = tracker.pairs.get(id);
        if (pair) settledBatch.push(pair);
      }
      if (settledBatch.length > 0) {
        pendingSettledBatches.push(settledBatch);
      }

      if (result.aborted) {
        assistantMsg.stopReason = 'aborted';
        stream.push({ type: 'error', reason: 'aborted', error: assistantMsg });
        return;
      }

      const errorText =
        result.errorMessage ??
        (lastRpcStopReason === 'error'
          ? (lastRpcErrorMessage ?? 'Google AI Ultra (Pi CLI) 请求失败')
          : undefined);
      if (errorText) {
        assistantMsg.stopReason = 'error';
        assistantMsg.errorMessage = errorText;
        stream.push({ type: 'error', reason: 'error', error: assistantMsg });
        return;
      }

      assistantMsg.stopReason = 'stop';
      stream.push({ type: 'done', reason: 'stop', message: assistantMsg });
    } catch (err) {
      closeThinkingIfOpen();
      closeTextIfOpen();
      ensureStart();
      const reason = streamOptions?.signal?.aborted ? 'aborted' : 'error';
      assistantMsg.stopReason = reason;
      if (reason === 'error') {
        assistantMsg.errorMessage = errorMessage(err);
      }
      stream.push({ type: 'error', reason, error: assistantMsg });
    } finally {
      if (activeAssistantRef.current === assistantMsg) {
        activeAssistantRef.current = undefined;
      }
      if (activeTracker === tracker) {
        activeTracker = undefined;
      }
      stream.end(assistantMsg);
    }
  };

  if (typeof session.agent?.prompt === 'function') {
    const originalPrompt = session.agent.prompt.bind(session.agent);
    session.agent.prompt = ((...args: Parameters<typeof originalPrompt>) =>
      runWithPiUltraTurnRunner(runStreamTurn, () =>
        originalPrompt(...args)
      )) as typeof originalPrompt;
  }

  if (typeof session.agent?.continue === 'function') {
    const originalContinue = session.agent.continue.bind(session.agent);
    session.agent.continue = (() =>
      runWithPiUltraTurnRunner(runStreamTurn, () => originalContinue())) as typeof originalContinue;
  }

  return {
    onModelChanged(api, modelId = session.model?.id) {
      syncCompactionOverride(api);
      if (api !== PI_ULTRA_API_ID || modelId !== reported?.modelId) reported = undefined;
      if (api !== PI_ULTRA_API_ID) {
        void closePiUltraSession(sessionId);
      }
    },
    getContextUsage: () => reported?.usage,
    async dispose() {
      reported = undefined;
      bridgeRoute?.close();
      bridgeRoute = undefined;
      bridgeRoutePromise = undefined;
      await closePiUltraSession(sessionId);
    },
  };
}
