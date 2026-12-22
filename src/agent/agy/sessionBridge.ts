import { AsyncLocalStorage } from 'node:async_hooks';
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
import type { AgentSession, AgentSessionEvent, Skill } from '@earendil-works/pi-coding-agent';
import {
  APPROVAL_TIMEOUT_DEFAULT_MS,
  type ApprovalRequestFn,
  approvalKindOf,
  describeToolCall,
  GROUP_SAFETY_PROMPT,
} from '@fynvra/agent-runtime';
import type { ApprovalMode } from '@fynvra/core';
import { AGY_API_ID, AGY_MCP_SERVER_NAME } from '@shared/agy/constants';
import {
  agyHostTools,
  type ExposableTool,
  FYNVRA_TOOL_CALL,
  FYNVRA_TOOL_SEARCH,
  isExposedToAgy,
  parseLazyToolCall,
  searchLazyTools,
  toMcpToolResultContent,
} from '@shared/agy/hostTools';
import { agyPermissionOutcome, decideAgyPermission } from '@shared/agy/permission';
import { buildAgyPrompt, formatAskQuestionArgs } from '@shared/agy/promptBuilder';
import {
  type AgyAppendSkill,
  agySkillReadRoots,
  fynvraSystemAppend,
} from '@shared/agy/systemAppend';
import {
  normalizeAgyToolArgs,
  normalizeAgyToolName,
  stopReasonFromAgy,
} from '@shared/agy/translator';
import type {
  AgyContextUsage,
  AgyPromptContentBlock,
  AgyPromptMessage,
  AgyToolCard,
} from '@shared/agy/types';
import { errorMessage } from '@shared/guards';
import type { SpawnSessionSpec } from '@shared/types/agent';
import { ensureAgyGroupEnvironment, resolveAgyGroupPaths } from './groupConfig';
import { type HostMcpCallResult, type HostMcpRegistration, registerHostMcpRoute } from './hostMcp';
import { resolveAgyContextTokens } from './protocol';
import { closeAgySession, getOrOpenAgySession } from './registry';
import { type AgySession, type AgyTurnResult, openAgySession } from './session';
import { createAgySessionStore } from './sessionStore';
import { getAgyWorkerConfig } from './workerConfig';

export interface AgySessionBridge {
  isInAgentTurn(): boolean;
  runStreamTurn(input: {
    model: Model<Api>;
    context: TranscriptContext;
    options?: SimpleStreamOptions;
    stream: AssistantMessageEventStream;
  }): Promise<void>;
}

type SessionAgentMessage = AgentSession['messages'][number];
type SessionAgentTool = AgentSession['agent']['state']['tools'][number];
type SessionToolResult = Awaited<ReturnType<SessionAgentTool['execute']>>;

export interface AgyBridgeAttachment {
  onModelChanged(api: string, modelId?: string): void;
  getContextWindow(): number | undefined;
  dispose(): Promise<void>;
}

export interface AttachAgyBridgeOptions {
  session: AgentSession;
  sessionId: string;
  agentDir: string;
  spec: SpawnSessionSpec;
  skills: readonly Skill[];
  getApprovalMode: () => ApprovalMode;
  getPlanMode: () => boolean;
  getConfirmDangerousActions: () => boolean;
  requestApproval: ApprovalRequestFn;
  onContextUpdated?: () => void;
}

interface SettledToolPair {
  toolCall: ToolCall;
  toolResult: ToolResultMessage;
}

interface ActiveTurnToolTracker {
  order: string[];
  pairs: Map<string, SettledToolPair>;
  openNativeIds: Map<string, { name: string }>;
  finishedNativeIds: Set<string>;
}

const bridgeStorage = new AsyncLocalStorage<AgySessionBridge>();

export function getAgyBridge(): AgySessionBridge | undefined {
  return bridgeStorage.getStore();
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

function toTextAndImages(content: unknown): (TextContent | ImageContent)[] {
  if (!Array.isArray(content)) return [{ type: 'text', text: '' }];
  const blocks: (TextContent | ImageContent)[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const row = item as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
    if (row.type === 'text' && typeof row.text === 'string') {
      blocks.push({ type: 'text', text: row.text });
    } else if (row.type === 'image' && typeof row.data === 'string') {
      blocks.push({
        type: 'image',
        data: row.data,
        mimeType: typeof row.mimeType === 'string' ? row.mimeType : 'image/png',
      });
    }
  }
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
}

function hasNonAgyAssistant(messages: readonly Message[]): boolean {
  return messages.some((msg) => msg.role === 'assistant' && msg.api !== AGY_API_ID);
}

/** 判断错误是否为 agy 因未答复的原生提问而拒绝媒体/图片附件的锁定报错 */
export function isAgyPendingQuestionError(error: unknown): boolean {
  const message = errorMessage(error);
  return /pending question/i.test(message) || /media attachments can't answer/i.test(message);
}

function appendSkillsList(skills: readonly Skill[]): AgyAppendSkill[] {
  return skills.map((skill) => ({
    name: skill.name,
    description: skill.description,
    filePath: skill.filePath,
    disableModelInvocation: skill.disableModelInvocation,
  }));
}

/**
 * Attach the `agy acp` bridge to an interactive `AgentSession`:
 * - Tracks `AsyncLocalStorage` context during `prompt()` calls so `streamAgy` reaches this session.
 * - Exposes Fynvra's role/orchestration/MCP/plugin tools via a loopback HTTP MCP route.
 * - Normalizes live `agy` & host tool events to `subscribeNormalized` and settles `.jsonl` tool turns.
 */
export function attachAgyBridgeToSession(options: AttachAgyBridgeOptions): AgyBridgeAttachment {
  const { session, sessionId, agentDir, spec } = options;
  const isGroup = spec.profile === 'group';
  const sessionStore = createAgySessionStore(agentDir);
  const appendSkills = appendSkillsList(options.skills);
  // 群会话禁止 `fs/read_text_file` 越过空工作目录读取工作区、技能或附件，一律走 Fynvra `mcp_fynvra_read`。
  const allowedReadRoots = isGroup ? [] : agySkillReadRoots(appendSkills);
  const specCompactionEnabled = spec.compactionStrategy === 'native';

  let mcpRoute: HostMcpRegistration | undefined;
  let mcpRoutePromise: Promise<HostMcpRegistration> | undefined;
  let turnDepth = 0;
  let activeTracker: ActiveTurnToolTracker | undefined;
  const activeAssistantRef: { current?: AssistantMessage } = {};
  let reportedContextWindow: number | undefined;
  let currentModelId: string | undefined = session.model?.id;
  let lastTurnAssistant: AssistantMessage | undefined;
  const pendingSettledBatches: SettledToolPair[][] = [];
  const syntheticListeners = new Set<(event: AgentSessionEvent) => void>();

  const syncCompactionOverride = (api: string | undefined) => {
    const enabled = api === AGY_API_ID ? false : specCompactionEnabled;
    // 优先经正式开关持久化，避免仅写内存 override 时被后续 SettingsManager.save() 覆盖。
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
        // Keep agent loop resilient to listener errors
      }
    }
  };

  // Intercept `session.subscribe` so host-emitted tool events for `agy` turns reach `subscribeNormalized`.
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

    // Settle completed tool pairs right before `AgentSession._handleAgentEvent` persists `event.message`.
    originalSubscribe((event) => {
      if (event.type !== 'message_end' || event.message.role !== 'assistant') return;
      const batch = pendingSettledBatches.shift();
      if (!batch || batch.length === 0) return;

      const assistantMsg = event.message as AssistantMessage;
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
      const msgs = session.agent.state.messages;
      const targetIdx = msgs.lastIndexOf(event.message);
      if (targetIdx >= 0) {
        msgs.splice(targetIdx, 0, ...toInsert);
      } else {
        msgs.push(...toInsert);
      }
    });
  }

  const exposableTools = (): SessionAgentTool[] =>
    session.agent.state.tools.filter((tool) => isExposedToAgy(tool.name, { group: isGroup }));

  const currentHostToolSet = () => {
    const tools: ExposableTool[] = exposableTools().map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
    return agyHostTools(tools, undefined, { group: isGroup });
  };

  const recordTrackerOrder = (id: string) => {
    if (activeTracker && !activeTracker.order.includes(id)) {
      activeTracker.order.push(id);
    }
  };

  const executeHostToolCall = async (
    rawName: string,
    rawArgs: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<HostMcpCallResult> => {
    if (rawName === FYNVRA_TOOL_SEARCH) {
      return {
        content: [
          { type: 'text', text: searchLazyTools(currentHostToolSet().lazy, rawArgs.query) },
        ],
      };
    }

    let targetName = rawName;
    let targetArgs = rawArgs;
    if (rawName === FYNVRA_TOOL_CALL) {
      const parsed = parseLazyToolCall(rawArgs);
      if ('error' in parsed) {
        return { content: [{ type: 'text', text: parsed.error }], isError: true };
      }
      targetName = parsed.name;
      targetArgs = parsed.arguments;
    }

    if (!isExposedToAgy(targetName, { group: isGroup })) {
      return {
        content: [
          { type: 'text', text: `Tool "${targetName}" is not exposed through Fynvra MCP.` },
        ],
        isError: true,
      };
    }

    const tool = exposableTools().find((candidate) => candidate.name === targetName);
    if (!tool) {
      return {
        content: [{ type: 'text', text: `Unknown tool: ${targetName}` }],
        isError: true,
      };
    }

    const toolCallId = `agy-host-${randomUUID()}`;
    const prepared = tool.prepareArguments ? tool.prepareArguments(targetArgs) : targetArgs;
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
    } catch (error) {
      const msg = errorMessage(error);
      return { content: [{ type: 'text', text: msg }], isError: true };
    }

    const toolCall: ToolCall = {
      ...rawCall,
      arguments: validatedArgs as ToolCall['arguments'],
    };

    emitSyntheticEvent({
      type: 'tool_execution_start',
      toolCallId,
      toolName: tool.name,
      args: validatedArgs,
    });
    recordTrackerOrder(toolCallId);

    const assistantMessage: AssistantMessage =
      activeAssistantRef.current ??
      ({
        role: 'assistant',
        content: [toolCall],
        api: AGY_API_ID,
        provider: spec.model.providerId,
        model: spec.model.modelId,
        usage: zeroUsage(),
        stopReason: 'toolUse',
        timestamp: Date.now(),
      } satisfies AssistantMessage);

    const hookContext = {
      messages: session.agent.state.messages,
      tools: session.agent.state.tools,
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
            details: after.details ?? result.details,
          };
          isError = after.isError ?? false;
        }
      }
    } catch (error) {
      result = {
        content: [{ type: 'text', text: errorMessage(error) }],
        details: {},
      };
      isError = true;
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    emitSyntheticEvent({
      type: 'tool_execution_end',
      toolCallId,
      toolName: tool.name,
      result,
      isError,
    });

    activeTracker?.pairs.set(toolCallId, {
      toolCall,
      toolResult: {
        role: 'toolResult',
        toolCallId,
        toolName: tool.name,
        content: toTextAndImages(result.content),
        isError,
        timestamp: Date.now(),
        durationMs,
      },
    });

    return {
      content: toMcpToolResultContent(result.content),
      ...(isError ? { isError: true } : {}),
    };
  };

  const ensureHostMcpRoute = (): Promise<HostMcpRegistration> => {
    if (mcpRoute) return Promise.resolve(mcpRoute);
    if (mcpRoutePromise) return mcpRoutePromise;
    mcpRoutePromise = registerHostMcpRoute({
      listTools: () => currentHostToolSet().eager,
      callTool: executeHostToolCall,
    }).then((reg) => {
      mcpRoute = reg;
      return reg;
    });
    return mcpRoutePromise;
  };

  const handlePermission = async (
    request: Parameters<typeof decideAgyPermission>[0]['request'],
    signal: AbortSignal
  ): Promise<{ outcome: 'cancelled' } | { outcome: 'selected'; optionId: string }> => {
    const decision = decideAgyPermission({
      request,
      roleTools: spec.role.tools,
      isWorker: spec.worker,
      isGroup,
      approvalMode: options.getApprovalMode(),
      planMode: options.getPlanMode(),
      confirmDangerousActions: options.getConfirmDangerousActions(),
      workspaceRoot: spec.cwd,
      ownMcpTools: exposableTools()
        .map((t) => t.name)
        .concat([FYNVRA_TOOL_SEARCH, FYNVRA_TOOL_CALL]),
    });
    if (decision.kind === 'selected') {
      return { outcome: 'selected', optionId: decision.optionId };
    }
    if (decision.kind === 'cancelled') {
      return { outcome: 'cancelled' };
    }

    const rawName = request.toolCall.name ?? request.toolCall.title ?? 'tool';
    const toolName = normalizeAgyToolName(rawName);
    const args = normalizeAgyToolArgs(toolName, request.toolCall.rawInput);
    const kind = approvalKindOf(toolName, args) ?? 'command';
    const described = describeToolCall(toolName, kind, args);
    const choice = await options.requestApproval(
      {
        toolCallId: request.toolCall.toolCallId,
        toolName,
        kind,
        title: described.title,
        detail: described.detail,
        args,
        ...(decision.protectedAction ? { protectedAction: decision.protectedAction } : {}),
        expiresAt: Date.now() + APPROVAL_TIMEOUT_DEFAULT_MS,
      },
      signal
    );
    return agyPermissionOutcome(choice, request.options);
  };

  const handleContextUsage = (ctx: AgyContextUsage) => {
    let changed = false;
    if (ctx.size && ctx.size > 0 && ctx.size !== reportedContextWindow) {
      reportedContextWindow = ctx.size;
      changed = true;
    }
    if (!activeAssistantRef.current && lastTurnAssistant && ctx.used > 0) {
      const nextUsed = Math.round(ctx.used);
      if (lastTurnAssistant.usage.totalTokens !== nextUsed) {
        lastTurnAssistant.usage = { ...lastTurnAssistant.usage, totalTokens: nextUsed };
        changed = true;
      }
    }
    if (changed) options.onContextUpdated?.();
  };

  const getAgySession = async (systemAppendText: string): Promise<AgySession> => {
    const route = await ensureHostMcpRoute();
    const { binaryPath } = getAgyWorkerConfig();
    const groupPaths = isGroup ? resolveAgyGroupPaths(agentDir, sessionId) : undefined;
    const agyCwd = groupPaths ? groupPaths.workspaceDir : spec.cwd;
    const agySession = await getOrOpenAgySession(sessionId, agyCwd, () => {
      // 仅在真正启动新 agy 进程前写群配置，避免每轮覆盖 agy 自身写入 config.json 的状态。
      const groupEnv = isGroup ? ensureAgyGroupEnvironment(agentDir, sessionId) : undefined;
      return openAgySession({
        fynvraSessionId: sessionId,
        cwd: agyCwd,
        binaryPath,
        ...(groupEnv ? { geminiDir: groupEnv.geminiDir, appDataDir: groupEnv.appDataDir } : {}),
        networkProxy: spec.networkProxy,
        mcpServers: [
          {
            name: AGY_MCP_SERVER_NAME,
            type: 'http',
            url: route.url,
            headers: route.headers,
          },
        ],
        systemAppend: systemAppendText,
        allowedReadRoots,
        sessionStore,
        onContextUsage: handleContextUsage,
        onPermissionRequest: handlePermission,
      });
    });
    agySession.setContextUsageListener(handleContextUsage);
    return agySession;
  };

  const recordNativeCards = (tracker: ActiveTurnToolTracker, cards: readonly AgyToolCard[]) => {
    for (const card of cards) {
      if (card.id.startsWith('agy-host-')) continue;
      if (!tracker.order.includes(card.id)) tracker.order.push(card.id);
      if (card.status !== 'completed' && card.status !== 'failed') continue;
      const toolCall: ToolCall = {
        type: 'toolCall',
        id: card.id,
        name: card.name,
        arguments: card.args as ToolCall['arguments'],
      };
      const isError = card.status === 'failed';
      tracker.pairs.set(card.id, {
        toolCall,
        toolResult: {
          role: 'toolResult',
          toolCallId: card.id,
          toolName: card.name,
          content: [{ type: 'text', text: card.output ?? '' }],
          isError,
          timestamp: Date.now(),
        },
      });
    }
  };

  const bridge: AgySessionBridge = {
    isInAgentTurn: () => turnDepth > 0,
    async runStreamTurn({ model, context, options: streamOptions, stream }) {
      // pi 在关闭思考时省略 reasoning；无思考选项的模型则不应设置任何档位。
      const thinkingLevel =
        streamOptions?.reasoning ?? (model.reasoning ? session.thinkingLevel : undefined);
      const assistantMsg: AssistantMessage = {
        role: 'assistant',
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: zeroUsage(),
        stopReason: 'pending',
        timestamp: Date.now(),
        ...(thinkingLevel ? { thinkingLevel } : {}),
      };
      activeAssistantRef.current = assistantMsg;
      const tracker: ActiveTurnToolTracker = {
        order: [],
        pairs: new Map(),
        openNativeIds: new Map(),
        finishedNativeIds: new Set(),
      };
      activeTracker = tracker;

      let thinkingBlock: ThinkingContent | undefined;
      let thinkingIndex = -1;
      let textBlock: TextContent | undefined;
      let textIndex = -1;
      let started = false;

      const ensureStarted = () => {
        if (started) return;
        started = true;
        stream.push({ type: 'start', partial: assistantMsg });
      };

      const closeOpenBlocks = () => {
        if (thinkingBlock && thinkingIndex >= 0) {
          stream.push({
            type: 'thinking_end',
            contentIndex: thinkingIndex,
            content: thinkingBlock.thinking,
            partial: assistantMsg,
          });
          thinkingBlock = undefined;
          thinkingIndex = -1;
        }
        if (textBlock && textIndex >= 0) {
          stream.push({
            type: 'text_end',
            contentIndex: textIndex,
            content: textBlock.text,
            partial: assistantMsg,
          });
          textBlock = undefined;
          textIndex = -1;
        }
      };

      const flushDanglingNativeTools = (aborted: boolean) => {
        for (const [id, info] of tracker.openNativeIds) {
          tracker.finishedNativeIds.add(id);
          emitSyntheticEvent({
            type: 'tool_execution_end',
            toolCallId: id,
            toolName: info.name,
            result: { content: [{ type: 'text', text: '' }], details: {} },
            isError: aborted,
          });
        }
        tracker.openNativeIds.clear();
      };

      try {
        ensureStarted();

        const systemTexts = context.messages
          .filter((msg): msg is SystemMessage => msg.role === 'system')
          .map(getSystemMessageText)
          .filter(Boolean);
        const rawSystemPrompt =
          systemTexts.length > 0 ? systemTexts.join('\n\n') : (session.systemPrompt ?? '');
        const eagerToolNames = currentHostToolSet().eager.map((t) => t.name);
        const systemAppend = fynvraSystemAppend(
          rawSystemPrompt,
          appendSkills,
          isGroup
            ? {
                group: {
                  cwd: spec.cwd,
                  exposedTools: eagerToolNames,
                  safetyPrompt: GROUP_SAFETY_PROMPT,
                },
              }
            : undefined
        );

        const agySession = await getAgySession(systemAppend);
        await agySession.alignSession({
          modelId: model.id,
          thinkingLevel,
          planMode: options.getPlanMode(),
        });
        const { isFresh, inlineSystemAppend } = agySession.consumeFreshFlags();

        const promptMessages: AgyPromptMessage[] = context.messages
          .filter((msg) => msg.role !== 'system')
          .map((msg) => ({
            role: msg.role,
            content: 'content' in msg ? msg.content : '',
          }));
        const promptBlocks = buildAgyPrompt({
          messages: promptMessages,
          interactionMode: options.getPlanMode() ? 'plan' : 'default',
          includeInstructions: isFresh,
          includeRuntimeInfo: isFresh,
          // Worker 卸载后若 ACP 恢复失败，新会话也需要原任务和反馈上下文。
          includePriorHistory: isFresh && (spec.worker || hasNonAgyAssistant(context.messages)),
          modelLabel: model.name || model.id,
          roleTools: spec.role.tools,
          isWorker: spec.worker,
          isGroup,
          fynvraTools: eagerToolNames,
          ...(inlineSystemAppend ? { systemAppend } : {}),
        });

        const runTurn = (prompt: AgyPromptContentBlock[]): Promise<AgyTurnResult> =>
          agySession.turn({
            prompt,
            signal: streamOptions?.signal,
            onUpdate: ({ effects }) => {
              for (const effect of effects) {
                if (effect.type === 'thinking') {
                  if (!thinkingBlock) {
                    thinkingBlock = { type: 'thinking', thinking: '' };
                    thinkingIndex = assistantMsg.content.length;
                    assistantMsg.content.push(thinkingBlock);
                    stream.push({
                      type: 'thinking_start',
                      contentIndex: thinkingIndex,
                      partial: assistantMsg,
                    });
                  }
                  thinkingBlock.thinking += effect.delta;
                  stream.push({
                    type: 'thinking_delta',
                    contentIndex: thinkingIndex,
                    delta: effect.delta,
                    partial: assistantMsg,
                  });
                } else if (effect.type === 'text') {
                  if (!textBlock) {
                    textBlock = { type: 'text', text: '' };
                    textIndex = assistantMsg.content.length;
                    assistantMsg.content.push(textBlock);
                    stream.push({
                      type: 'text_start',
                      contentIndex: textIndex,
                      partial: assistantMsg,
                    });
                  }
                  textBlock.text += effect.delta;
                  stream.push({
                    type: 'text_delta',
                    contentIndex: textIndex,
                    delta: effect.delta,
                    partial: assistantMsg,
                  });
                } else if (effect.type === 'tool') {
                  if (!tracker.order.includes(effect.id)) {
                    tracker.order.push(effect.id);
                  }
                  if (
                    !tracker.openNativeIds.has(effect.id) &&
                    !tracker.finishedNativeIds.has(effect.id)
                  ) {
                    tracker.openNativeIds.set(effect.id, { name: effect.name });
                    emitSyntheticEvent({
                      type: 'tool_execution_start',
                      toolCallId: effect.id,
                      toolName: effect.name,
                      args: effect.args,
                    });
                  }
                  if (effect.status === 'completed' || effect.status === 'failed') {
                    if (tracker.openNativeIds.has(effect.id)) {
                      tracker.openNativeIds.delete(effect.id);
                      tracker.finishedNativeIds.add(effect.id);
                      emitSyntheticEvent({
                        type: 'tool_execution_end',
                        toolCallId: effect.id,
                        toolName: effect.name,
                        result: {
                          content: [{ type: 'text', text: effect.output ?? '' }],
                          details: {},
                        },
                        isError: effect.status === 'failed',
                      });
                    }
                  }
                }
              }
            },
          });

        let turnResult: AgyTurnResult;
        try {
          turnResult = await runTurn(promptBlocks);
        } catch (error) {
          if (
            !isAgyPendingQuestionError(error) ||
            streamOptions?.signal?.aborted ||
            assistantMsg.content.length > 0 ||
            tracker.order.length > 0
          ) {
            throw error;
          }
          // 旧 ACP 会话被 pending question 锁死时，在同连接新建会话并携带历史摘要与全部用户图文重试一次
          await agySession.resetSession(systemAppend);
          await agySession.alignSession({
            modelId: model.id,
            thinkingLevel,
            planMode: options.getPlanMode(),
          });
          const resetFlags = agySession.consumeFreshFlags();
          const retryPromptBlocks = buildAgyPrompt({
            messages: promptMessages,
            interactionMode: options.getPlanMode() ? 'plan' : 'default',
            includeInstructions: true,
            includeRuntimeInfo: true,
            includePriorHistory: true,
            modelLabel: model.name || model.id,
            roleTools: spec.role.tools,
            isWorker: spec.worker,
            isGroup,
            fynvraTools: currentHostToolSet().eager.map((t) => t.name),
            ...(resetFlags.inlineSystemAppend ? { systemAppend } : {}),
          });
          turnResult = await runTurn(retryPromptBlocks);
        }

        recordNativeCards(tracker, turnResult.state.tools);
        const stopReason = stopReasonFromAgy(turnResult.stopReason);
        flushDanglingNativeTools(stopReason === 'aborted');
        let askFallbackLength = 0;
        // 若 agy 通过 ask_question 结束且未产出正文，将问题与选项作为文本块兜底推入气泡
        if (turnResult.state.text.trim() === '') {
          const askFallback = turnResult.state.tools
            .filter((card) => card.name === 'ask_question' && card.status === 'completed')
            .map((card) => formatAskQuestionArgs(card.args))
            .filter(Boolean)
            .join('\n\n');
          if (askFallback) {
            askFallbackLength = askFallback.length;
            if (!textBlock) {
              textBlock = { type: 'text', text: '' };
              textIndex = assistantMsg.content.length;
              assistantMsg.content.push(textBlock);
              stream.push({
                type: 'text_start',
                contentIndex: textIndex,
                partial: assistantMsg,
              });
            }
            textBlock.text += askFallback;
            stream.push({
              type: 'text_delta',
              contentIndex: textIndex,
              delta: askFallback,
              partial: assistantMsg,
            });
          }
        }
        closeOpenBlocks();

        const settledBatch: SettledToolPair[] = [];
        for (const id of tracker.order) {
          const pair = tracker.pairs.get(id);
          if (pair) settledBatch.push(pair);
        }

        if (turnResult.usage.contextWindow && turnResult.usage.contextWindow > 0) {
          reportedContextWindow = turnResult.usage.contextWindow;
        }

        let turnDeltaChars =
          turnResult.state.text.length +
          askFallbackLength +
          turnResult.state.thinking.length +
          (turnResult.servedReadChars ?? 0);
        for (const pair of settledBatch) {
          turnDeltaChars += JSON.stringify(pair.toolCall.arguments ?? {}).length;
          for (const block of pair.toolResult.content) {
            if (block.type === 'text') turnDeltaChars += block.text.length;
          }
        }
        const effectiveSteps = Math.max(
          turnResult.state.steps ?? 1,
          settledBatch.length > 0 ? 2 : 1
        );
        const contextTokens = resolveAgyContextTokens({
          usage: turnResult.usage,
          steps: effectiveSteps,
          turnDeltaChars,
        });

        assistantMsg.usage = {
          input: turnResult.usage.input,
          output: turnResult.usage.output,
          cacheRead: turnResult.usage.cacheRead,
          cacheWrite: turnResult.usage.cacheWrite,
          totalTokens: contextTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
        lastTurnAssistant = assistantMsg;

        if (settledBatch.length > 0) {
          pendingSettledBatches.push(settledBatch);
        }

        if (stopReason === 'stop' || stopReason === 'length') {
          assistantMsg.stopReason = stopReason;
          stream.push({ type: 'done', reason: stopReason, message: assistantMsg });
          stream.end(assistantMsg);
        } else {
          assistantMsg.stopReason = stopReason;
          if (stopReason === 'error') {
            assistantMsg.errorMessage = `agy stopped with reason: ${String(turnResult.stopReason ?? 'error')}`;
          }
          stream.push({ type: 'error', reason: stopReason, error: assistantMsg });
          stream.end(assistantMsg);
        }
      } catch (error) {
        flushDanglingNativeTools(streamOptions?.signal?.aborted === true);
        closeOpenBlocks();
        const reason = streamOptions?.signal?.aborted ? 'aborted' : 'error';
        assistantMsg.stopReason = reason;
        if (reason === 'error') {
          assistantMsg.errorMessage = errorMessage(error);
        }
        stream.push({ type: 'error', reason, error: assistantMsg });
        stream.end(assistantMsg);
      } finally {
        if (activeTracker === tracker) activeTracker = undefined;
        activeAssistantRef.current = undefined;
      }
    },
  };

  const wrapWithBridge = <TArgs extends unknown[], TReturn>(
    fn: (...args: TArgs) => Promise<TReturn>
  ): ((...args: TArgs) => Promise<TReturn>) => {
    return (...args: TArgs) =>
      bridgeStorage.run(bridge, async () => {
        turnDepth += 1;
        try {
          return await fn(...args);
        } finally {
          turnDepth -= 1;
        }
      });
  };

  if (typeof session.agent?.prompt === 'function') {
    session.agent.prompt = wrapWithBridge(
      session.agent.prompt.bind(session.agent)
    ) as typeof session.agent.prompt;
  }
  if (typeof session.agent?.continue === 'function') {
    session.agent.continue = wrapWithBridge(
      session.agent.continue.bind(session.agent)
    ) as typeof session.agent.continue;
  }

  return {
    onModelChanged(api, modelId) {
      syncCompactionOverride(api);
      if (api !== AGY_API_ID || (modelId && modelId !== currentModelId)) {
        reportedContextWindow = undefined;
        lastTurnAssistant = undefined;
      }
      currentModelId = modelId;
    },
    getContextWindow: () => reportedContextWindow,
    async dispose() {
      mcpRoute?.close();
      mcpRoute = undefined;
      mcpRoutePromise = undefined;
      await closeAgySession(sessionId);
    },
  };
}
