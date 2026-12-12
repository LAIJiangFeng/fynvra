import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { ImageContent } from '@earendil-works/pi-ai';
import { asRecord, errorMessage } from '@shared/guards';
import type { ResolvedNetworkProxy } from '@shared/networkProxy';
import { PI_ULTRA_CLI_PROVIDER_ID } from '@shared/piUltra/constants';
import type { PiUltraSupportedThinkingLevel } from '@shared/piUltra/types';
import { piUltraRpcArgs } from './launch';
import { killPiProcessTree, spawnPiCliProcess } from './process';

const MAX_STDERR_CHARS = 32 * 1024;
const ABORT_SETTLE_TIMEOUT_MS = 2_000;
const COMMAND_TIMEOUT_MS = 15_000;

export interface PiUltraContextUsage {
  tokens: number | null;
  contextWindow: number;
  estimated?: boolean;
}

/** 传递给 RPC `prompt` 命令的参数 */
export interface PiUltraRpcTurnInput {
  modelId: string;
  thinking: PiUltraSupportedThinkingLevel;
  message: string;
  images: ImageContent[];
  signal?: AbortSignal;
  onEvent: (event: Record<string, unknown>) => void;
  onContextUsage?: (usage: PiUltraContextUsage) => void;
}

/** 单轮 RPC 对话结束后的汇总状态 */
export interface PiUltraRpcTurnResult {
  aborted: boolean;
  errorMessage?: string;
}

/** 打开 `pi --mode rpc` 子进程会话的参数 */
export interface OpenPiUltraRpcSessionOptions {
  fynvraSessionId: string;
  agentDir: string;
  cwd: string;
  binaryPath: string;
  modelId: string;
  thinking: PiUltraSupportedThinkingLevel;
  bridgeExtensionPath: string;
  bridgeUrl: string;
  bridgeToken: string;
  networkProxy?: ResolvedNetworkProxy;
}

/** 受管理的官方 `pi --mode rpc` 长连接子进程封装 */
export interface PiUltraRpcSession {
  readonly rpcSessionFile: string;
  hasExistingHistory(): boolean;
  isAlive(): boolean;
  runTurn(input: PiUltraRpcTurnInput): Promise<PiUltraRpcTurnResult>;
  close(): Promise<void>;
}

/** 构造在磁盘中唯一且安全可读写的 RPC 会话文件路径 */
export function resolvePiUltraRpcSessionFile(agentDir: string, fynvraSessionId: string): string {
  const safeId = fynvraSessionId.replace(/[^A-Za-z0-9_.-]/g, '_');
  return join(agentDir, 'sessions', 'pi-ultra-rpc', `${safeId}.jsonl`);
}

interface PendingCommand {
  reject: (err: Error) => void;
  resolve: (data: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveTurnState {
  onEvent: (event: Record<string, unknown>) => void;
  settledByAbort: boolean;
  finish: (result: PiUltraRpcTurnResult) => void;
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function checkNativeThinking(
  model: Record<string, unknown> | null,
  level: PiUltraSupportedThinkingLevel
) {
  const map = asRecord(model?.thinkingLevelMap);
  const mapped = map?.[level];
  // 老 CLI 可能不带映射；有映射时，普通档可省略，超高档必须明确声明。
  const supported =
    mapped === undefined
      ? level !== 'xhigh'
      : typeof mapped === 'string' && mapped.toLowerCase() === level;
  if (
    model?.reasoning === false ||
    (model?.thinkingLevelMap !== undefined && (!map || !supported))
  ) {
    throw new Error(`pi CLI 模型 ${String(model?.id)} 不支持思考档位 ${level}`);
  }
}

/** 启动并管理单个会话的官方 `pi --mode rpc` 子进程 */
export async function openPiUltraRpcSession(
  options: OpenPiUltraRpcSessionOptions
): Promise<PiUltraRpcSession> {
  const rpcSessionFile = resolvePiUltraRpcSessionFile(options.agentDir, options.fynvraSessionId);
  mkdirSync(dirname(rpcSessionFile), { recursive: true });
  const initialHistoryExists = existsSync(rpcSessionFile) && statSync(rpcSessionFile).size > 0;

  const args = piUltraRpcArgs({
    modelId: options.modelId,
    thinking: options.thinking,
    sessionFile: rpcSessionFile,
    bridgeExtensionPath: options.bridgeExtensionPath,
  });

  const child: ChildProcess = spawnPiCliProcess(options.binaryPath, args, {
    cwd: options.cwd,
    networkProxy: options.networkProxy,
    extraEnv: {
      FYNVRA_PI_ULTRA_BRIDGE_URL: options.bridgeUrl,
      FYNVRA_PI_ULTRA_BRIDGE_TOKEN: options.bridgeToken,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let alive = true;
  let closed = false;
  let activeModelId = options.modelId;
  let activeThinking = options.thinking;
  let checkedModel: Record<string, unknown> | null = null;
  let preparingTurn = false;
  let turnInFlight: ActiveTurnState | undefined;
  let reportUsage: PiUltraRpcTurnInput['onContextUsage'];
  let contextWindow: number | undefined;
  let statsRevision = 0;
  let needsAgentStats = false;
  let stderrTail = '';
  let lastExtensionError: string | undefined;
  const pendingCommands = new Map<string, PendingCommand>();

  const appendStderr = (text: string) => {
    stderrTail += text;
    if (stderrTail.length > MAX_STDERR_CHARS) {
      stderrTail = stderrTail.slice(-MAX_STDERR_CHARS);
    }
  };

  child.stderr?.on('data', (chunk: Buffer | string) => {
    appendStderr(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
  });

  const failAll = (reason: string) => {
    alive = false;
    reportUsage = undefined;
    for (const [id, pending] of pendingCommands.entries()) {
      clearTimeout(pending.timer);
      pendingCommands.delete(id);
      pending.reject(new Error(reason));
    }
    if (turnInFlight) {
      const turn = turnInFlight;
      turnInFlight = undefined;
      turn.finish({
        aborted: turn.settledByAbort,
        ...(turn.settledByAbort ? {} : { errorMessage: reason }),
      });
    }
  };

  child.on('error', (err) => {
    failAll(`pi --mode rpc 启动失败：${err.message}`);
  });

  child.on('exit', (code, signal) => {
    if (closed) {
      alive = false;
      return;
    }
    const detail = stderrTail.trim();
    const prefix = `pi --mode rpc 进程意外退出 (code=${String(code)}, signal=${String(signal)})`;
    failAll(detail ? `${prefix}: ${detail}` : prefix);
  });

  if (!child.stdout || !child.stdin) {
    killPiProcessTree(child);
    throw new Error('pi --mode rpc 子进程标准输入输出不可用');
  }
  const stdout = child.stdout;
  const stdin = child.stdin;

  const rl = createInterface({
    input: stdout,
    crlfDelay: Infinity,
  });

  const publishUsage = (tokens: number | null, estimated = false) => {
    if (!contextWindow) return;
    try {
      reportUsage?.({ tokens, contextWindow, ...(estimated ? { estimated } : {}) });
    } catch {
      // 上下文展示失败不能中断对话。
    }
  };

  const refreshUsage = async (estimate?: number) => {
    if (!reportUsage) return;
    const revision = ++statsRevision;
    try {
      const data = asRecord(await sendCommand({ type: 'get_session_stats' }));
      if (revision !== statsRevision || !reportUsage) return;
      // tokens.total 是累计计费量，只有 contextUsage 描述当前窗口。
      const usage = asRecord(data?.contextUsage);
      if (!usage) return;
      const tokens = tokenCount(usage.tokens);
      if (tokens === undefined && usage.tokens !== null) return;
      contextWindow = tokenCount(usage.contextWindow) || contextWindow;
      publishUsage(tokens ?? estimate ?? null, tokens === undefined && estimate !== undefined);
    } catch {
      // 旧 CLI 不支持统计或响应超时，不影响本轮及后续提示词。
    }
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    const record = asRecord(parsed);
    if (!record || typeof record.type !== 'string') return;

    if (record.type === 'response') {
      const cmdId = typeof record.id === 'string' ? record.id : '';
      const pending = cmdId ? pendingCommands.get(cmdId) : undefined;
      if (!pending) return;
      clearTimeout(pending.timer);
      pendingCommands.delete(cmdId);
      if (record.success === true) {
        pending.resolve(record.data);
      } else {
        const msg =
          typeof record.error === 'string' && record.error.trim().length > 0
            ? record.error.trim()
            : `RPC command ${String(record.command ?? '')} failed`;
        pending.reject(new Error(msg));
      }
      return;
    }

    if (record.type === 'extension_error') {
      const extErr = typeof record.error === 'string' ? record.error : 'Pi bridge extension error';
      lastExtensionError = extErr;
    }

    // Pi 可能在 agent_end 之后才开始自动压缩，此时当前提示词已经结束。
    if (record.type === 'compaction_start' || record.type === 'auto_compaction_start') {
      needsAgentStats = false;
      statsRevision++;
      publishUsage(null);
    } else if (record.type === 'compaction_end' || record.type === 'auto_compaction_end') {
      needsAgentStats = false;
      const estimate = tokenCount(asRecord(record.result)?.estimatedTokensAfter);
      publishUsage(estimate ?? null, estimate !== undefined);
      void refreshUsage(estimate);
    } else if (record.type === 'turn_start') {
      needsAgentStats = true;
    } else if (record.type === 'turn_end') {
      needsAgentStats = false;
      const message = asRecord(record.message);
      if (
        record.aborted !== true &&
        (!message || message.role === 'assistant') &&
        message?.stopReason !== 'aborted' &&
        message?.stopReason !== 'error'
      ) {
        void refreshUsage();
      }
    }

    if (turnInFlight) {
      turnInFlight.onEvent(record);
      if (record.type === 'message_end') {
        const msg = asRecord(record.message);
        const level = msg?.providerThinkingLevel ?? msg?.thinkingLevel;
        if (msg?.role === 'assistant' && typeof level === 'string' && level !== activeThinking) {
          turnInFlight.finish({
            aborted: turnInFlight.settledByAbort,
            errorMessage: `pi CLI 请求思考档位 ${activeThinking}，实际回报 ${level}`,
          });
          void close();
          return;
        }
      }
      if (record.type === 'agent_end' || record.type === 'agent_settled') {
        const turn = turnInFlight;
        if (needsAgentStats && !lastExtensionError && !record.aborted && !record.willRetry) {
          void refreshUsage();
        }
        turnInFlight = undefined;
        turn.finish({
          aborted: turn.settledByAbort || record.aborted === true,
          ...(lastExtensionError && !turn.settledByAbort
            ? { errorMessage: lastExtensionError }
            : {}),
        });
      }
    }
  });

  const sendCommand = (
    payload: Record<string, unknown>,
    timeoutMs = COMMAND_TIMEOUT_MS
  ): Promise<unknown> => {
    if (!alive || closed || !child.stdin?.writable) {
      return Promise.reject(new Error('pi --mode rpc 子进程已关闭'));
    }
    const id = `cmd-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingCommands.delete(id);
        reject(new Error(`pi --mode rpc 命令超时 (${String(payload.type ?? 'unknown')})`));
      }, timeoutMs);
      timer.unref();
      pendingCommands.set(id, { resolve, reject, timer });
      try {
        stdin.write(`${JSON.stringify({ id, ...payload })}\n`, 'utf8');
      } catch (err) {
        clearTimeout(timer);
        pendingCommands.delete(id);
        reject(err instanceof Error ? err : new Error(errorMessage(err)));
      }
    });
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    alive = false;
    rl.close();
    failAll('pi --mode rpc 会话已关闭');
    killPiProcessTree(child);
  };

  return {
    rpcSessionFile,
    hasExistingHistory: () =>
      initialHistoryExists || (existsSync(rpcSessionFile) && statSync(rpcSessionFile).size > 0),
    isAlive: () => alive && !closed && !child.killed && child.exitCode === null,
    async runTurn(input) {
      if (!alive || closed) {
        return { aborted: false, errorMessage: 'pi --mode rpc 子进程不可用' };
      }
      // 后台统计可能仍在等响应，只有提交准备和正在执行的提示词互斥。
      if (turnInFlight || preparingTurn) {
        return { aborted: false, errorMessage: 'pi --mode rpc 当前已有进行中的回合' };
      }
      if (input.signal?.aborted) {
        return { aborted: true };
      }

      preparingTurn = true;
      statsRevision++;
      needsAgentStats = true;
      reportUsage = undefined;
      lastExtensionError = undefined;
      try {
        const switchingModel = input.modelId !== activeModelId;
        if (switchingModel) {
          const selected = await sendCommand({
            type: 'set_model',
            provider: PI_ULTRA_CLI_PROVIDER_ID,
            modelId: input.modelId,
          });
          checkedModel = asRecord(selected);
        }
        // pi 换模型会重算思考档位，即使与上一轮同档也要重新设置。
        if (switchingModel || input.thinking !== activeThinking) {
          checkNativeThinking(checkedModel, input.thinking);
          await sendCommand({
            type: 'set_thinking_level',
            level: input.thinking,
          });
        }
        // set_thinking_level 成功不返回生效值，启动参数和复用会话也都要在提交前核实。
        const state = asRecord(await sendCommand({ type: 'get_state' }));
        const model = asRecord(state?.model);
        if (model?.provider !== PI_ULTRA_CLI_PROVIDER_ID || model.id !== input.modelId) {
          throw new Error(`pi CLI 未切换到 Google AI Ultra 模型 ${input.modelId}`);
        }
        if (state?.thinkingLevel !== input.thinking) {
          const actual = typeof state?.thinkingLevel === 'string' ? state.thinkingLevel : '未知';
          throw new Error(`pi CLI 请求思考档位 ${input.thinking}，实际回报 ${actual}`);
        }
        checkNativeThinking(model, input.thinking);
        const window = tokenCount(model.contextWindow);
        contextWindow = window || (switchingModel ? undefined : contextWindow);
        const windowChanged = switchingModel || window !== checkedModel?.contextWindow;
        checkedModel = model;
        activeModelId = input.modelId;
        activeThinking = input.thinking;
        if (!input.signal?.aborted) {
          reportUsage = input.onContextUsage;
          if (window && windowChanged) publishUsage(null);
        }
      } catch (err) {
        await close();
        return { aborted: false, errorMessage: errorMessage(err) };
      } finally {
        preparingTurn = false;
      }
      if (input.signal?.aborted) return { aborted: true };

      return new Promise<PiUltraRpcTurnResult>((resolve) => {
        let settled = false;
        let abortTimer: ReturnType<typeof setTimeout> | undefined;

        const finish = (result: PiUltraRpcTurnResult) => {
          if (settled) return;
          settled = true;
          if (result.aborted || result.errorMessage) reportUsage = undefined;
          if (abortTimer) clearTimeout(abortTimer);
          input.signal?.removeEventListener('abort', onAbort);
          if (turnInFlight?.finish === finish) turnInFlight = undefined;
          resolve(result);
        };

        const state: ActiveTurnState = {
          onEvent: input.onEvent,
          settledByAbort: false,
          finish,
        };
        turnInFlight = state;

        const onAbort = () => {
          if (settled) return;
          state.settledByAbort = true;
          reportUsage = undefined;
          void sendCommand({ type: 'abort' }, ABORT_SETTLE_TIMEOUT_MS).catch(() => {});
          abortTimer = setTimeout(() => {
            void close().finally(() => finish({ aborted: true }));
          }, ABORT_SETTLE_TIMEOUT_MS);
          abortTimer.unref();
        };

        input.signal?.addEventListener('abort', onAbort, { once: true });

        void sendCommand({
          type: 'prompt',
          message: input.message,
          ...(input.images.length > 0 ? { images: input.images } : {}),
        }).catch((err) => {
          finish({
            aborted: state.settledByAbort,
            ...(state.settledByAbort ? {} : { errorMessage: errorMessage(err) }),
          });
        });
      });
    },
    close,
  };
}
