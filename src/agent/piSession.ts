import { dirname } from 'node:path';
import { isContextOverflow, type Message } from '@earendil-works/pi-ai';
import { type AgentSession, loadSkills, SessionManager } from '@earendil-works/pi-coding-agent';
import {
  type ApprovalGate,
  createRoleSession,
  type McpServerConfig,
  piModelSelection,
  type ResolvedModel,
  subscribeNormalized,
} from '@fynvra/agent-runtime';
import type { MagicContextFallbackReason, ThinkingLevel } from '@fynvra/core';
import { AGY_API_ID } from '@shared/agy/constants';
import { supportsFastMode, withFastServiceTier } from '@shared/modelFast';
import { commandEnvironment } from '@shared/networkProxy';
import { PI_ULTRA_API_ID } from '@shared/piUltra/constants';
import type {
  AgentMcpServer,
  PluginProviderSpec,
  PluginRefSpec,
  ResolvedModelSpec,
} from '@shared/types/agent';
import { normalizeReplySuggestion, splitChatFiles } from '@shared/types/chat';
import { compactionStrategyOf, compactionTimeoutMsOf } from '@shared/types/settings';
import { closeAgySession } from './agy/registry';
import { attachAgyBridgeToSession } from './agy/sessionBridge';
import { createCompactionChainExtension } from './compaction/methods';
import { createContextRecovery } from './contextRecovery';
import { createMagicContextCompaction } from './magicContext';
import { installMaxTokensRetry } from './maxTokensRetry';
import type { WorkerResolvedModel } from './models';
import { closePiUltraSession } from './piUltra/registry';
import { attachPiUltraBridgeToSession } from './piUltra/sessionBridge';
import { createSessionSettings, roleWithShellPrompt } from './shell';
import { createSnapcompactExtension } from './snapcompact/snapcompact';
import type { CompleteTextInput, OpenSession } from './supervisor';

/** dispose 前先中止进行中的回合（pi 的 bash 是独立进程组，只在中止时整树结束），最多等这么久 */
const ABORT_BEFORE_DISPOSE_MS = 5_000;

/** 建议请求只带最近几段纯文本，总预算固定；最新的一段优先保留 */
const SUGGESTION_MAX_MESSAGES = 8;
const SUGGESTION_MAX_TOTAL_CHARS = 8_000;
const SUGGESTION_MAX_MESSAGE_CHARS = 2_000;
/**
 * 辅助请求的显式小输出上限。不传 reasoning：Anthropic 的非思考分支不会再加 2048 思考预算，
 * OpenAI 等其他适配器也按各自的非思考 / 模型默认路径处理；辅助请求仍会产生正常 token 费用
 */
const SUGGESTION_MAX_TOKENS = 256;
const SUGGESTION_INSTRUCTION =
  '[suggestion task] Write only the human user’s most likely next message now, or output an empty response.';
const SUGGESTION_SYSTEM_PROMPT = [
  'You predict the next short message the human user will type in the conversation.',
  'Use only the recent conversation; follow the language of the most recent user messages.',
  'Output exactly that next user message: one concise line, no markdown, no quotes, no numbering, no explanations, no multiple options.',
  'Do not answer the assistant’s question or continue the assistant’s reply. Do not repeat or summarize the assistant message. Do not reply with a generic “continue”.',
  'Do not suggest approving destructive or irreversible actions such as deleting, publishing, paying, or changing permissions/roles, unless the user already clearly asked for it.',
  'If no likely user message is evident, output nothing.',
].join(' ');

const EMPTY_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const;

export interface PiSessionFactoryOptions {
  /** fynvra 的 pi agentDir（userData/agent），与 PI_CODING_AGENT_DIR 相同 */
  agentDir: string;
  /** 注册 provider 并取 pi 的模型；思考档位按模型的可选集合落定（见 models.ts） */
  resolveModel(spec: ResolvedModelSpec, preferred?: ThinkingLevel): Promise<WorkerResolvedModel>;
  /** 把 spec.pluginProviders 按服务 id 注册给插件查找（见 models.ts 的 exposeProviders）；只在 spec 带了时调用 */
  exposePluginProviders?(providers: readonly PluginProviderSpec[]): Promise<void>;
  /** 登记 spec.pluginRefs（插件 id 与根路径），用于识别插件按名字找了哪些模型服务；只在 spec 带了时调用 */
  registerPlugins?(refs: readonly PluginRefSpec[]): void;
  /** 事件 listener 抛出的异常（被 subscribeNormalized 兜住，不打断 pi 的 jsonl 持久化） */
  onListenerError?: (error: unknown) => void;
  /** 脱敏的压缩生命周期日志（session / generation / operation / deadline / result）。 */
  onContextLog?: (message: string) => void;
  /** 会话用上了一个模型（创建时、换模型后）：入口据此记一条日志，之后的请求都打到这个地址 */
  onModelSelected?: (sessionId: string, model: ResolvedModel) => void;
}

/**
 * 生产用的会话工厂：在 Main 指定的 jsonl 上打开 pi 会话（文件不存在时新建，存在时续写），
 * 按角色经 createRoleSession 组装工具 / 提示词 / skills / MCP，事件统一走 subscribeNormalized。
 * 换模型直接调 pi 的 setModel / setThinkingLevel：pi 在 jsonl 里记一条模型切换，历史照常保留。
 * 审批门由 createRoleSession 按 spec.role.approvalMode（Main 给的会话档位）建好，经 onGate 交回这里，换档位调它的 setMode。
 */
export function createPiSessionFactory(options: PiSessionFactoryOptions): OpenSession {
  return async ({
    identity,
    spec,
    host,
    workerHost,
    configHost,
    triageHost,
    memoryHost,
    browserHost,
    approval,
    onMaxOutputLearned,
  }) => {
    // 角色档位是隐式偏好，不能当作用户显式选择交给新模型。
    const resolve = (next: ResolvedModelSpec) =>
      options.resolveModel(next, spec.role.model?.thinking);
    const model = await resolve(spec.model);
    // 插件在 createRoleSession 里加载，此前先让它们按服务 id 找得到模型服务
    if (spec.pluginRefs?.length) options.registerPlugins?.(spec.pluginRefs);
    if (spec.pluginProviders) await options.exposePluginProviders?.(spec.pluginProviders);
    const sessionManager = SessionManager.open(
      spec.sessionFile,
      dirname(spec.sessionFile),
      spec.cwd
    );
    // Create the Magic routing entry before bindExtensions: the plugin may
    // recover a deferred historian run during session_start.
    let activeModel = model;
    const strategy = compactionStrategyOf(spec);
    let magicFailed = false;
    let recoveryGate: ReturnType<typeof createContextRecovery> | undefined;
    let pendingFallback: MagicContextFallbackReason | undefined;
    let emitFallback: ((reason: MagicContextFallbackReason) => void) | undefined;
    const magic =
      strategy === 'magic-context'
        ? createMagicContextCompaction(() => activeModel, {
            onFallback: (reason) => {
              magicFailed = true;
              recoveryGate?.fallBack();
              // agy-acp 与 pi-ultra-rpc 均由外部 CLI 管理上下文，不发射 magic-context 回退警告事件。
              if (
                activeModel.model?.api === AGY_API_ID ||
                activeModel.model?.api === PI_ULTRA_API_ID
              ) {
                return;
              }
              if (emitFallback) emitFallback(reason);
              else pendingFallback ??= reason;
            },
          })
        : undefined;
    const timeoutMs = compactionTimeoutMsOf(spec);
    const logContext = (message: string) =>
      options.onContextLog?.(
        `session=${identity.sessionId} generation=${identity.generation} ${message}`
      );
    // Native always compacts through the method chain; Magic only after it stopped; off only
    // during a manual compaction (never pi's default summary).
    const compactionChain = createCompactionChainExtension({
      getModel: () => activeModel,
      getSessionManager: () => sessionManager,
      active: () =>
        activeModel.model?.api !== AGY_API_ID &&
        activeModel.model?.api !== PI_ULTRA_API_ID &&
        (strategy === 'native' || magicFailed || recoveryGate?.manualCompacting() === true),
      log: logContext,
    });
    // Snapcompact re-attaches archived frames whatever the strategy: older entries may carry them.
    const extensions = [magic?.extension, compactionChain, createSnapcompactExtension()].filter(
      (ext) => ext !== undefined
    );
    magic?.attach(sessionManager.getSessionId());
    let gate: ApprovalGate | undefined;
    let currentApprovalMode = spec.role.approvalMode;
    // 计划模式的实时开关：spawn 时按 spec 初始化，运行中由 set-plan-mode 改写；createRoleSession 每次 run / dispatch_task 读取
    let planMode = spec.planMode === true;
    // 「危险操作需要确认」：spawn 时按 spec，运行中由 set-confirm-dangerous-actions 改写；审批门每次工具调用读取
    let confirmDangerousActions = spec.confirmDangerousActions === true;
    let created: Awaited<ReturnType<typeof createRoleSession>>;
    try {
      created = await createRoleSession({
        role: roleWithShellPrompt(spec.role, spec.shellPath),
        cwd: spec.cwd,
        // 聊天附件副本目录：只读可访问
        ...(spec.attachmentsDir ? { readonlyRoots: [spec.attachmentsDir] } : {}),
        model,
        sessionManager,
        host,
        workerHost,
        configHost: configHost ?? null,
        ...(spec.profile
          ? {
              profile: spec.profile,
              triageHost: triageHost ?? null,
              ...(spec.profileLanguage ? { profileLanguage: spec.profileLanguage } : {}),
              ...(spec.groupSensitivePaths
                ? { groupSensitivePaths: spec.groupSensitivePaths }
                : {}),
            }
          : {}),
        // 项目记忆：只有 spec 带了、不是档位会话且有宿主时才装配
        ...(spec.memory && !spec.profile && memoryHost
          ? {
              memory: { host: memoryHost, index: spec.memory.index, write: spec.memory.write },
            }
          : {}),
        browserHost: spec.profile ? null : (browserHost ?? null),
        // 操作通知不依赖人工审批；钩子缺省时工具仍按角色权限执行。
        ...(approval
          ? {
              approval: {
                ...approval,
                confirmProtected: () => confirmDangerousActions,
                onGate: (built: ApprovalGate) => {
                  gate = built;
                  approval.onGate?.(built);
                },
              },
            }
          : {}),
        resourcePaths: {
          skills: spec.skills,
          mcpServers: spec.mcpServers.map(toMcpServerConfig),
          extensions: spec.plugins ?? [],
          ...(spec.instructionFile ? { instructionFile: spec.instructionFile } : {}),
        },
        agentDir: options.agentDir,
        roles: spec.roles,
        ...(spec.workflows && spec.workflows.length > 0 ? { workflows: spec.workflows } : {}),
        ...(spec.inPlace ? { inPlace: true } : {}),
        planMode: () => planMode,
        ...(extensions.length ? { extensions } : {}),
        settingsManager: createSessionSettings(
          spec.shellPath,
          strategy,
          spec.compactionThresholdTokens
        ),
        ...(spec.networkProxy
          ? {
              commandEnv: (env: NodeJS.ProcessEnv) =>
                commandEnvironment(env, spec.networkProxy, process.platform === 'win32'),
            }
          : {}),
        ...(spec.webFetchAllowLoopback ? { webFetch: { allowLoopback: true } } : {}),
      });
    } catch (error) {
      magic?.dispose();
      throw error;
    }
    const { session } = created;
    const loadedSkills =
      !spec.profile && spec.skills.length > 0
        ? loadSkills({
            cwd: spec.cwd,
            agentDir: options.agentDir,
            skillPaths: spec.skills,
            includeDefaults: false,
          }).skills
        : [];
    const agyBridge = !spec.profile
      ? attachAgyBridgeToSession({
          session,
          sessionId: identity.sessionId,
          agentDir: options.agentDir,
          spec,
          skills: loadedSkills,
          getApprovalMode: () => currentApprovalMode,
          getPlanMode: () => planMode,
          getConfirmDangerousActions: () => confirmDangerousActions,
          requestApproval: approval?.request ?? (async () => 'deny'),
          onContextUpdated: () => recoveryGate?.publish(),
        })
      : undefined;
    const piUltraBridge = !spec.profile
      ? attachPiUltraBridgeToSession({
          session,
          sessionId: identity.sessionId,
          agentDir: options.agentDir,
          spec,
          onContextUpdated: () => recoveryGate?.publish(),
        })
      : undefined;
    const recovery = createContextRecovery({
      session,
      strategy,
      ...(magic ? { magicReady: () => magic.assertReady() } : {}),
      compactionDisabled: () =>
        activeModel.model?.api === AGY_API_ID || activeModel.model?.api === PI_ULTRA_API_ID,
      timeoutMs,
      // 外部 CLI 未提供自己的用量前，宿主账单或投影都不能代表它的实际占用。
      externalContext: () => {
        if (activeModel.model?.api !== PI_ULTRA_API_ID) return undefined;
        const usage = piUltraBridge?.getContextUsage();
        const tokens = usage?.tokens ?? null;
        return {
          tokens,
          source: tokens === null ? 'unknown' : usage?.estimated ? 'compaction' : 'cli',
          contextWindow: usage?.contextWindow ?? activeModel.model.contextWindow,
          windowSource: usage ? 'cli' : 'estimated',
        };
      },
      contextWindow: () => {
        if (activeModel.model?.api === AGY_API_ID) {
          const reported = agyBridge?.getContextWindow();
          if (reported && Number.isSafeInteger(reported) && reported > 0) return reported;
        }
        return activeModel.model?.contextWindow ?? 0;
      },
      windowSource: () => activeModel.windowSource,
      log: logContext,
      mcpServers: spec.mcpServers.map((server) => server.name),
    });
    recoveryGate = recovery;
    // Magic stopped during startup, before the gate existed.
    if (magicFailed) recovery.fallBack();
    // An overflow under Magic stops Magic; pi then compacts with the fallback chain and retries.
    // agy-acp 的 usage.input + cacheRead 记录多步累计计费和而非单点窗口占用，必须跳过溢出检测。
    const unsubscribeMagicOverflow = magic
      ? session.subscribe((event) => {
          if (
            event.type === 'message_end' &&
            event.message.role === 'assistant' &&
            activeModel.model?.api !== AGY_API_ID &&
            activeModel.model?.api !== PI_ULTRA_API_ID &&
            event.message.api !== AGY_API_ID &&
            event.message.api !== PI_ULTRA_API_ID &&
            isContextOverflow(event.message, activeModel.model?.contextWindow)
          ) {
            magic.suspend('context');
          }
        })
      : undefined;
    dropEmptyUserText(session);
    // 端点拒绝 max_tokens 时降到它报的上限并静默重发一次；本会话后续请求（含压缩）都按新上限，Main 写回设置
    installMaxTokensRetry(session.agent, (model, maxOutput) => {
      const current = activeModel.model;
      if (
        current.provider === model.provider &&
        current.id === model.id &&
        current.maxTokens > maxOutput
      ) {
        activeModel = { ...activeModel, model: { ...current, maxTokens: maxOutput } };
      }
      onMaxOutputLearned?.(model.id, maxOutput);
    });
    const setFastMode = installFastMode(session, spec.model.fastMode === true);
    // 换模型后建议请求也要用新模型：闭包里保存当前解析结果，不改会话的 thinking / Fast
    options.onModelSelected?.(identity.sessionId, model);
    let listener: ((event: import('@fynvra/core').FynvraSessionEvent) => void) | undefined;
    const retrySettings = session.settingsManager.getRetrySettings();
    const subscription = subscribeNormalized(
      session,
      (event) => {
        try {
          listener?.(event);
        } finally {
          recovery.onEvent(event);
        }
      },
      {
        compactionTimeoutMs: timeoutMs,
        compactionMaxAttempts: retrySettings.enabled ? retrySettings.maxRetries + 1 : 1,
        ...(options.onListenerError ? { onListenerError: options.onListenerError } : {}),
      }
    );
    recovery.bind(subscription);
    return {
      warnings: [...created.warnings, ...(magic?.warnings ?? [])],
      subscribe: (nextListener) => {
        listener = nextListener;
        recovery.publish();
        // Non-blocking notice: the session already continues on the fallback chain.
        const emitWarning = (reason: MagicContextFallbackReason) =>
          subscription.emit({ type: 'warning', source: 'magic-context', reason });
        emitFallback = emitWarning;
        if (pendingFallback) {
          const reason = pendingFallback;
          pendingFallback = undefined;
          if (activeModel.model?.api !== AGY_API_ID && activeModel.model?.api !== PI_ULTRA_API_ID) {
            emitWarning(reason);
          }
        }
        return {
          unsubscribe: () => {
            if (emitFallback === emitWarning) emitFallback = undefined;
            listener = undefined;
          },
          emit: subscription.emit,
        };
      },
      prompt: (text, images) => recovery.prompt(text, images),
      steer: (text, images) => recovery.prompt(text, images, true),
      retryCompaction: () => recovery.retryCompaction(),
      compact: () => recovery.compact(),
      takeBackQueued: () => recovery.takeBackQueued(),
      setModel: async (next) => {
        const resolved = await resolve(next);
        const selection = piModelSelection(resolved, resolved.thinking);
        // pi 先按新模型 clamp 当前档位；再显式设上已按可选集合落定的档位（含 max；不支持推理时没有）
        magic?.interrupt();
        await session.setModel(selection.model);
        if (selection.thinking) session.setThinkingLevel(selection.thinking);
        // Fast 与模型 / 档位独立：下一次请求起按新切换的值；不支持的协议在请求时也不会带字段
        setFastMode(next.fastMode === true);
        if (
          activeModel.model?.provider !== resolved.model?.provider ||
          activeModel.model?.id !== resolved.model?.id ||
          activeModel.model?.api !== resolved.model?.api
        ) {
          recovery.modelChanged();
        }
        activeModel = resolved;
        agyBridge?.onModelChanged(resolved.model?.api, resolved.model?.id);
        piUltraBridge?.onModelChanged(resolved.model?.api, resolved.model?.id);
        if (resolved.model?.api !== AGY_API_ID) {
          void closeAgySession(identity.sessionId);
        }
        if (resolved.model?.api !== PI_ULTRA_API_ID) {
          void closePiUltraSession(identity.sessionId);
        }
        options.onModelSelected?.(identity.sessionId, resolved);
        recovery.syncAutoCompaction();
        recovery.publish();
      },
      setApprovalMode: (mode) => {
        if (!gate) throw new Error('this session has no approval gate to switch');
        currentApprovalMode = mode;
        gate.setMode(mode);
      },
      setPlanMode: (enabled) => {
        planMode = enabled;
      },
      setConfirmDangerousActions: (enabled) => {
        confirmDangerousActions = enabled;
      },
      abort: () => {
        magic?.interrupt();
        return recovery.abort();
      },
      isIdle: () => recovery.isIdle(),
      suggestReply: ({ signal }) =>
        activeModel.model?.api === AGY_API_ID || activeModel.model?.api === PI_ULTRA_API_ID
          ? Promise.resolve('')
          : suggestReply(session, activeModel, signal),
      dispose: async () => {
        // Invalidate before waiting for Pi: background historian/ctx work must
        // not publish while session_shutdown is draining.
        magic?.dispose();
        recovery.dispose();
        try {
          if (!session.isIdle) await withTimeout(session.abort(), ABORT_BEFORE_DISPOSE_MS);
          await created.dispose();
        } finally {
          await agyBridge?.dispose();
          await piUltraBridge?.dispose();
          unsubscribeMagicOverflow?.();
          subscription.unsubscribe();
        }
      },
    };
  };
}

/**
 * Fast 是每个会话自己的请求选项，不改共享的 provider / model：在 SDK 的 onPayload 上再包一层，
 * 保留扩展的 before_provider_request 变换，只在开关打开且协议支持时补 service_tier。
 * 只包本会话的 agent，并发会话互不影响；关闭或切到不支持的协议后原样返回。
 */
function installFastMode(session: AgentSession, initial: boolean): (enabled: boolean) => void {
  let enabled = initial;
  const original = session.agent.onPayload;
  session.agent.onPayload = async (payload, model) => {
    const next = await original?.(payload, model);
    if (!enabled || !supportsFastMode(model.api)) return next;
    return withFastServiceTier(next === undefined ? payload : next);
  };
  return (value) => {
    enabled = value;
  };
}

/**
 * 独立的辅助生成：直接调 ModelRuntime，不经过 AgentSession.prompt，不写 jsonl、不用工具、不派 worker。
 * 只在这轮已 settle（调用方已确认空闲）且最近有纯文本对话时调用；超时 / 取消 / 任何错误都由调用方当空结果处理。
 */
async function suggestReply(
  session: AgentSession,
  model: ResolvedModel,
  signal: AbortSignal
): Promise<string> {
  if (!session.isIdle) return '';
  const recent = recentConversation(session.messages);
  if (recent.length === 0) return '';
  const answer = await model.runtime.completeSimple(
    model.model,
    {
      systemPrompt: SUGGESTION_SYSTEM_PROMPT,
      messages: [
        ...recent.map(({ role, text }): Message => {
          if (role === 'user') return { role: 'user', content: text, timestamp: 0 };
          return {
            role: 'assistant',
            content: [{ type: 'text', text }],
            api: model.model.api,
            provider: model.model.provider,
            model: model.model.id,
            usage: EMPTY_USAGE,
            stopReason: 'stop',
            timestamp: 0,
          };
        }),
        { role: 'user', content: SUGGESTION_INSTRUCTION, timestamp: 0 },
      ],
    },
    { maxTokens: SUGGESTION_MAX_TOKENS, maxRetries: 0, signal }
  );
  if (answer.stopReason !== 'stop') return '';
  const text = answer.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  return normalizeReplySuggestion(text);
}

/**
 * complete-text：无工具、不重试；明确指定的档位不支持时拒绝请求，不降档。
 * 模型报错或被中止时抛错，否则返回拼接的文本（触到 maxTokens 也返回已生成的部分）
 */
export async function completeText(
  model: ResolvedModel,
  input: Omit<CompleteTextInput, 'model'>,
  signal: AbortSignal
): Promise<string> {
  if (model.model.api === AGY_API_ID || model.model.api === PI_ULTRA_API_ID) {
    throw new Error(`${model.model.api} does not support stateless text completion`);
  }
  const { model: requestModel, thinking } = piModelSelection(model, input.thinking);
  const answer = await model.runtime.completeSimple(
    requestModel,
    {
      systemPrompt: input.systemPrompt,
      messages: [{ role: 'user', content: input.prompt, timestamp: Date.now() }],
    },
    {
      maxTokens: input.maxTokens,
      maxRetries: 0,
      signal,
      // SDK 以省略 reasoning 表示关闭思考。
      ...(thinking && thinking !== 'off' ? { reasoning: thinking } : {}),
    }
  );
  if (answer.stopReason === 'error' || answer.stopReason === 'aborted') {
    throw new Error(answer.errorMessage || `the model request ended with ${answer.stopReason}`);
  }
  return answer.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

type PlainConversationMessage = { role: string; content?: unknown };

/**
 * 最近几条 user / assistant 纯文本，按新到旧取到固定预算后再恢复顺序：
 * 最新消息先占预算；assistant 超长保留结论（尾部），user 超长保留开头。工具调用、thinking、图片、
 * user 消息里的文档附件块不进建议上下文（建议看用户说的话，不看文件内容）。
 */
function recentConversation(
  messages: readonly PlainConversationMessage[]
): { role: 'user' | 'assistant'; text: string }[] {
  const selected: { role: 'user' | 'assistant'; text: string }[] = [];
  let total = 0;
  for (
    let index = messages.length - 1;
    index >= 0 && selected.length < SUGGESTION_MAX_MESSAGES;
    index--
  ) {
    const message = messages[index];
    if (!message) continue;
    const role =
      message.role === 'user' ? 'user' : message.role === 'assistant' ? 'assistant' : null;
    if (!role) continue;
    const raw = messageText(message.content);
    const text = (role === 'user' ? splitChatFiles(raw).text : raw).trim();
    if (!text) continue;
    const clipped = clipMessage(text, role === 'assistant');
    const cost = clipped.length + 8;
    if (total + cost > SUGGESTION_MAX_TOTAL_CHARS) break;
    selected.push({ role, text: clipped });
    total += cost;
  }
  return selected.reverse();
}

/** 只取文本块；图片、thinking、工具调用与自定义消息都不算对话正文 */
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    const { type, text } = block as { type?: unknown; text?: unknown };
    if (type === 'text' && typeof text === 'string') parts.push(text);
  }
  return parts.join('\n');
}

function clipMessage(text: string, keepTail: boolean): string {
  if (text.length <= SUGGESTION_MAX_MESSAGE_CHARS) return text;
  const slice = keepTail
    ? text.slice(text.length - (SUGGESTION_MAX_MESSAGE_CHARS - 1))
    : text.slice(0, SUGGESTION_MAX_MESSAGE_CHARS - 1);
  return keepTail ? `…${slice}` : `${slice}…`;
}

/**
 * 只有图片、没有文字的 user 消息，pi 照样在图片前放一个空的 text 块（jsonl 里也这样记）。
 * Anthropic、OpenAI Chat Completions 的消息转换会滤掉空文本块，OpenAI Responses、Google 的不滤，
 * 而 Gemini 拒绝空的 text part；这条消息之后每一轮都在上下文里，一旦被拒，整个会话都发不出去。
 * 所以在 pi 把消息交给 provider 之前（agent 的 convertToLlm）去掉 user 消息里的空文本块；
 * 只有空文本的消息原样保留，不造出没有内容的消息。
 */
function dropEmptyUserText(session: AgentSession): void {
  const { agent } = session;
  const convert = agent.convertToLlm.bind(agent);
  agent.convertToLlm = async (messages) => withoutEmptyUserText(await convert(messages));
}

function withoutEmptyUserText(messages: Message[]): Message[] {
  return messages.map((message) => {
    if (message.role !== 'user' || typeof message.content === 'string') return message;
    const content = message.content.filter(
      (block) => block.type !== 'text' || block.text.trim() !== ''
    );
    return content.length === message.content.length || content.length === 0
      ? message
      : { ...message, content };
  });
}

/**
 * Main 解析好的服务器 → pi 的 McpServerConfig。设置里的 http / sse 都映射为 pi 的 `http`（pi 没有单独的 sse 类型）。
 * 协议消息不带传输方式，按有无 url 区分；这里显式写上 `type`，不依赖 pi 的推断。
 */
export function toMcpServerConfig(server: AgentMcpServer): McpServerConfig {
  if (server.url) {
    return {
      name: server.name,
      type: 'http',
      url: server.url,
      ...(server.headers ? { headers: server.headers } : {}),
    };
  }
  return {
    name: server.name,
    type: 'stdio',
    command: server.command ?? '',
    ...(server.args ? { args: server.args } : {}),
    ...(server.env ? { env: server.env } : {}),
  };
}

async function withTimeout(task: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    task.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}
