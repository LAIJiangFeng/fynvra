import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { versionAtLeast } from '@shared/agy/catalog';
import {
  AGY_MIN_VERSION,
  AGY_STEER_MIN_VERSION,
  CLI_THINKING_LEVELS,
  type CliThinkingLevel,
} from '@shared/agy/constants';
import { agySessionModeFor } from '@shared/agy/permission';
import {
  contextUsageOf,
  emptyTranslatorState,
  holdsTurn,
  reduceAgyUpdate,
} from '@shared/agy/translator';
import {
  FLOW_TIMER_MS,
  type FlowEvent,
  initialTurnFlow,
  stepTurnFlow,
  type TurnFlow,
} from '@shared/agy/turnFlow';
import type {
  AgyConfigOption,
  AgyContextUsage,
  AgyModeInfo,
  AgyPermissionRequest,
  AgyPromptContentBlock,
  AgyTranslatorEffect,
  AgyTranslatorState,
  AgyTurnUsage,
} from '@shared/agy/types';
import { asRecord, errorMessage } from '@shared/guards';
import type { ResolvedNetworkProxy } from '@shared/networkProxy';
import { AgyRpcError, createAgyRpcConnection } from './connection';
import { agyChildEnv, agyCommandArgs, resolveAgyBinary } from './launch';
import { startAgyProcess } from './process';
import {
  agyTurnUsage,
  configValue,
  parseConfigOptions,
  parseInitialize,
  parsePermissionRequest,
  parseSessionSetup,
} from './protocol';
import type { AgySessionStore } from './sessionStore';

export interface AgyMcpServerSpec {
  name: string;
  type: 'http';
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface OpenAgySessionOptions {
  fynvraSessionId: string;
  cwd: string;
  binaryPath?: string;
  /** 群会话隔离的 `--gemini-dir` 根目录 */
  geminiDir?: string;
  /** 群会话隔离的 `--app-data-dir` 子目录名 */
  appDataDir?: string;
  networkProxy?: ResolvedNetworkProxy;
  mcpServers: AgyMcpServerSpec[];
  systemAppend?: string;
  allowedReadRoots?: readonly string[];
  sessionStore: AgySessionStore;
  onContextUsage?: (context: AgyContextUsage) => void;
  onPermissionRequest: (
    request: AgyPermissionRequest,
    signal: AbortSignal
  ) => Promise<{ outcome: 'cancelled' } | { outcome: 'selected'; optionId: string }>;
}

export interface AgyTurnResult {
  stopReason: unknown;
  state: AgyTranslatorState;
  usage: AgyTurnUsage;
  servedReadChars: number;
}

export interface AgySession {
  readonly sessionId: string;
  readonly version: string;
  canSteer(): boolean;
  isTurnActive(): boolean;
  isAlive(): boolean;
  getContextUsage(): AgyContextUsage | undefined;
  getContextWindow(): number | undefined;
  setContextUsageListener(listener: ((context: AgyContextUsage) => void) | undefined): void;
  consumeFreshFlags(): { isFresh: boolean; inlineSystemAppend: boolean };
  resetSession(systemAppend?: string): Promise<void>;
  alignSession(opts: {
    modelId: string;
    thinkingLevel?: CliThinkingLevel;
    planMode: boolean;
  }): Promise<void>;
  turn(opts: {
    prompt: AgyPromptContentBlock[];
    signal?: AbortSignal;
    onUpdate: (event: {
      update: unknown;
      state: AgyTranslatorState;
      effects: AgyTranslatorEffect[];
    }) => void;
  }): Promise<AgyTurnResult>;
  steer(prompt: AgyPromptContentBlock[]): Promise<void>;
  close(): Promise<void>;
}

function normalizeFsPath(target: string): string {
  const cleaned = target.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function tryRealpath(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

function isWithinRoot(realTarget: string, realRoot: string): boolean {
  const normTarget = normalizeFsPath(realTarget);
  const normRoot = normalizeFsPath(realRoot);
  return (
    normTarget === normRoot ||
    normTarget.startsWith(`${normRoot}${process.platform === 'win32' ? '\\' : '/'}`)
  );
}

function sliceTextLines(text: string, line?: number, limit?: number): string {
  if (line === undefined && limit === undefined) return text;
  const lines = text.split(/\r?\n/);
  const start = line !== undefined && Number.isFinite(line) && line >= 1 ? Math.floor(line) - 1 : 0;
  const end =
    limit !== undefined && Number.isFinite(limit) && limit >= 0
      ? start + Math.floor(limit)
      : lines.length;
  return lines.slice(start, end).join('\n');
}

export async function openAgySession(options: OpenAgySessionOptions): Promise<AgySession> {
  const binary = resolveAgyBinary(options.binaryPath);
  if (!binary.path) {
    throw new Error('agy CLI is not installed');
  }

  const realCwd = tryRealpath(options.cwd) ?? resolve(options.cwd);
  const allowedRoots = [
    realCwd,
    ...(options.allowedReadRoots ?? []).map(tryRealpath).filter((p): p is string => Boolean(p)),
  ];

  const proc = startAgyProcess({
    binaryPath: binary.path,
    cwd: options.cwd,
    env: agyChildEnv(options.networkProxy),
    args: agyCommandArgs({
      ...(options.geminiDir ? { geminiDir: options.geminiDir } : {}),
      ...(options.appDataDir ? { appDataDir: options.appDataDir } : {}),
    }),
  });
  const conn = createAgyRpcConnection(proc.stdout, proc.stdin);

  let alive = true;
  let closed = false;
  let agySessionId = '';
  let version = '';
  let configOptions: AgyConfigOption[] = [];
  let availableModes: AgyModeInfo[] = [];
  let currentModeId: string | undefined;
  let isFresh = false;
  let inlineSystemAppend = false;
  let latestContextUsed: number | undefined;
  let latestContextSize: number | undefined;
  let supportsSystemAppend = false;
  let contextUsageListener = options.onContextUsage;

  interface ActiveTurn {
    flow: TurnFlow;
    state: AgyTranslatorState;
    servedReads: string[];
    servedReadChars: number;
    signal?: AbortSignal;
    timer?: ReturnType<typeof setTimeout>;
    cancelTimer?: ReturnType<typeof setTimeout>;
    lastResponse?: unknown;
    onUpdate: (event: {
      update: unknown;
      state: AgyTranslatorState;
      effects: AgyTranslatorEffect[];
    }) => void;
    resolve(result: AgyTurnResult): void;
    reject(error: Error): void;
  }

  let activeTurn: ActiveTurn | undefined;

  void proc.exited.then((exitState) => {
    alive = false;
    if (closed) return;
    const msg =
      proc.stderrTail() ||
      exitState.error?.message ||
      `agy exited unexpectedly (code=${exitState.code ?? 'null'})`;
    conn.close(new Error(msg));
    if (activeTurn) {
      const turn = activeTurn;
      activeTurn = undefined;
      if (turn.timer) clearTimeout(turn.timer);
      if (turn.cancelTimer) clearTimeout(turn.cancelTimer);
      turn.reject(new Error(msg));
    }
  });

  conn.setRequestHandler(async (method, params) => {
    if (method === 'fs/read_text_file') {
      const req = asRecord(params);
      const rawPath = typeof req?.path === 'string' ? req.path : '';
      if (!rawPath) throw new AgyRpcError(-32602, 'Missing file path');
      const abs = isAbsolute(rawPath) ? rawPath : resolve(options.cwd, rawPath);
      const realTarget = tryRealpath(abs);
      if (!realTarget) throw new AgyRpcError(-32602, `File not found: ${rawPath}`);
      if (!allowedRoots.some((root) => isWithinRoot(realTarget, root))) {
        throw new AgyRpcError(-32602, 'Access denied outside workspace');
      }
      const line = typeof req?.line === 'number' ? req.line : undefined;
      const limit = typeof req?.limit === 'number' ? req.limit : undefined;
      const content = sliceTextLines(readFileSync(realTarget, 'utf8'), line, limit);
      if (activeTurn) {
        activeTurn.servedReads.push(rawPath, abs, realTarget);
        activeTurn.servedReadChars += content.length;
      }
      return { content };
    }

    if (method === 'session/request_permission') {
      const req = parsePermissionRequest(params);
      if (!req) throw new AgyRpcError(-32602, 'Invalid permission request');
      const controller = new AbortController();
      const parentSignal = activeTurn?.signal;
      const onParentAbort = () => controller.abort();
      parentSignal?.addEventListener('abort', onParentAbort, { once: true });
      try {
        const outcome = await options.onPermissionRequest(req, controller.signal);
        return { outcome };
      } finally {
        parentSignal?.removeEventListener('abort', onParentAbort);
      }
    }

    throw new AgyRpcError(-32601, `Method not supported: ${method}`);
  });

  const settleActiveTurn = (stopReasonOverride?: unknown) => {
    const turn = activeTurn;
    if (!turn) return;
    activeTurn = undefined;
    if (turn.timer) clearTimeout(turn.timer);
    if (turn.cancelTimer) clearTimeout(turn.cancelTimer);
    const resp = asRecord(turn.lastResponse);
    const stopReason = stopReasonOverride ?? resp?.stopReason ?? 'end_turn';
    const turnContext =
      turn.state.context ??
      (latestContextUsed !== undefined
        ? {
            used: latestContextUsed,
            ...(latestContextSize !== undefined ? { size: latestContextSize } : {}),
          }
        : undefined);
    const usage = agyTurnUsage(turn.lastResponse, turnContext);
    if (usage.contextWindow === undefined && latestContextSize !== undefined) {
      usage.contextWindow = latestContextSize;
    }
    turn.resolve({
      stopReason,
      state: turn.state,
      usage,
      servedReadChars: turn.servedReadChars,
    });
  };

  const dispatchFlowEvent = (turn: ActiveTurn, event: FlowEvent) => {
    const { flow, timer } = stepTurnFlow(turn.flow, event);
    turn.flow = flow;
    if (flow.closed) {
      settleActiveTurn();
      return;
    }
    if (turn.timer) clearTimeout(turn.timer);
    turn.timer = undefined;
    if (timer !== 'none') {
      turn.timer = setTimeout(() => {
        if (activeTurn === turn) dispatchFlowEvent(turn, { type: 'quiet' });
      }, FLOW_TIMER_MS[timer]);
    }
  };

  conn.setNotificationHandler((method, params) => {
    if (method !== 'session/update') return;
    const root = asRecord(params);
    if (!root || root.sessionId !== agySessionId) return;
    const update = asRecord(root.update);
    if (!update) return;

    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      configOptions = parseConfigOptions(update.configOptions);
    }
    if (
      update.sessionUpdate === 'current_mode_update' &&
      typeof update.currentModeId === 'string'
    ) {
      currentModeId = update.currentModeId;
    }
    if (update.sessionUpdate === 'usage_update') {
      const parsed = contextUsageOf(update);
      if (parsed) {
        if (parsed.size !== undefined) latestContextSize = parsed.size;
        latestContextUsed = parsed.used;
        contextUsageListener?.({
          used: latestContextUsed,
          ...(latestContextSize !== undefined ? { size: latestContextSize } : {}),
        });
      }
    }

    const turn = activeTurn;
    if (!turn) return;

    const { state, effects } = reduceAgyUpdate(turn.state, update, turn.servedReads);
    turn.state = state;
    if (effects.length > 0 || update.sessionUpdate === 'usage_update') {
      turn.onUpdate({ update, state, effects });
    }
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
    if (kind) {
      dispatchFlowEvent(turn, {
        type: 'update',
        kind,
        background: holdsTurn(state.tools),
      });
    }
  });

  /** 在当前存活的 ACP 连接上新建会话，重置会话状态与持久化映射以解除旧会话锁定 */
  const createFreshSession = async (nextSystemAppend?: string): Promise<void> => {
    const effectiveAppend = nextSystemAppend ?? options.systemAppend;
    const createParams: Record<string, unknown> = {
      cwd: options.cwd,
      mcpServers: options.mcpServers,
    };
    if (supportsSystemAppend && effectiveAppend) {
      createParams._meta = {
        antigravity: { systemPrompt: { append: effectiveAppend } },
      };
    }
    const newRaw = await conn.request('session/new', createParams);
    const setup = parseSessionSetup(newRaw);
    if (!setup) {
      throw new Error('agy session/new did not return a sessionId');
    }
    options.sessionStore.set(options.fynvraSessionId, options.cwd, setup.sessionId);
    agySessionId = setup.sessionId;
    configOptions = setup.configOptions;
    availableModes = setup.availableModes;
    currentModeId = setup.currentModeId;
    isFresh = true;
    inlineSystemAppend = !supportsSystemAppend && Boolean(effectiveAppend);
    latestContextUsed = undefined;
    latestContextSize = undefined;
  };

  try {
    const initRaw = await conn.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'fynvra', version: '0.1.0' },
      clientCapabilities: { fs: { readTextFile: true } },
    });
    const init = parseInitialize(initRaw);
    version = init.version;
    supportsSystemAppend = init.supportsSystemAppend;
    if (!versionAtLeast(version, AGY_MIN_VERSION)) {
      throw new Error(
        `agy CLI ${version || 'unknown'} is below required version ${AGY_MIN_VERSION}`
      );
    }
    if (options.mcpServers.length > 0 && !init.supportsHttpMcp) {
      throw new Error('agy CLI does not support HTTP MCP servers');
    }

    const storedId = options.sessionStore.get(options.fynvraSessionId, options.cwd);
    let resumed = false;
    if (storedId) {
      try {
        const resumeRaw = await conn.request('session/resume', {
          sessionId: storedId,
          cwd: options.cwd,
          mcpServers: options.mcpServers,
        });
        const setup = parseSessionSetup(resumeRaw) ?? {
          sessionId: storedId,
          configOptions: parseConfigOptions(asRecord(resumeRaw)?.configOptions),
          availableModes: [],
        };
        agySessionId = setup.sessionId;
        configOptions = setup.configOptions;
        availableModes = setup.availableModes;
        currentModeId = setup.currentModeId;
        isFresh = false;
        inlineSystemAppend = false;
        resumed = true;
      } catch {
        resumed = false;
      }
    }

    if (!resumed) {
      await createFreshSession(options.systemAppend);
    }
  } catch (error) {
    closed = true;
    alive = false;
    conn.close(error instanceof Error ? error : new Error(errorMessage(error)));
    await proc.kill().catch(() => undefined);
    throw error;
  }

  const setConfig = async (configId: string, value: string): Promise<void> => {
    const previousOptions = configOptions;
    const raw = await conn.request('session/set_config_option', {
      sessionId: agySessionId,
      configId,
      value,
    });
    const row = asRecord(raw);
    if (Array.isArray(row?.configOptions)) {
      configOptions = parseConfigOptions(row.configOptions);
    } else if (configOptions === previousOptions) {
      // 空响应不能覆盖请求期间由 config_option_update 回报的实际值。
      configOptions = configOptions.map((opt) =>
        opt.id === configId ? { ...opt, currentValue: value } : opt
      );
    }
  };

  return {
    get sessionId() {
      return agySessionId;
    },
    get version() {
      return version;
    },
    canSteer: () => versionAtLeast(version, AGY_STEER_MIN_VERSION),
    isTurnActive: () => activeTurn !== undefined,
    isAlive: () => alive && !closed,
    getContextUsage() {
      if (latestContextUsed === undefined) return undefined;
      return {
        used: latestContextUsed,
        ...(latestContextSize !== undefined ? { size: latestContextSize } : {}),
      };
    },
    getContextWindow: () => latestContextSize,
    setContextUsageListener(listener) {
      contextUsageListener = listener;
    },
    consumeFreshFlags() {
      const flags = { isFresh, inlineSystemAppend };
      isFresh = false;
      inlineSystemAppend = false;
      return flags;
    },
    async resetSession(nextSystemAppend) {
      if (!alive || closed) throw new Error('agy session is closed');
      if (activeTurn) throw new Error('agy turn is already in progress');
      await createFreshSession(nextSystemAppend);
    },
    async alignSession({ modelId, thinkingLevel, planMode }) {
      const currentModel = configValue(configOptions, 'model');
      if (currentModel !== modelId) {
        await setConfig('model', modelId);
        const actual = configValue(configOptions, 'model');
        if (actual !== undefined && actual !== modelId) {
          throw new Error(`agy 请求模型 ${modelId}，实际回报 ${actual}`);
        }
        latestContextUsed = undefined;
        latestContextSize = undefined;
      }

      const wantedMode = agySessionModeFor(planMode);
      const modeOption = configOptions.find((opt) => opt.id === 'mode' || opt.category === 'mode');
      if (modeOption?.options.some((opt) => opt.value === wantedMode)) {
        if (modeOption.currentValue !== wantedMode) {
          await setConfig(modeOption.id, wantedMode);
        }
      } else if (
        availableModes.some((mode) => mode.id === wantedMode) &&
        currentModeId !== wantedMode
      ) {
        await conn.request('session/set_mode', { sessionId: agySessionId, modeId: wantedMode });
        currentModeId = wantedMode;
      }

      if (thinkingLevel === undefined) return;
      const thoughtOption = configOptions.find(
        (opt) => opt.id === 'thought_level' || opt.category === 'thought_level'
      );
      if (
        !CLI_THINKING_LEVELS.includes(thinkingLevel) ||
        !thoughtOption?.options.some((opt) => opt.value === thinkingLevel)
      ) {
        throw new Error(`agy 模型 ${modelId} 不支持思考档位 ${thinkingLevel}`);
      }
      if (thoughtOption.currentValue !== thinkingLevel) {
        await setConfig(thoughtOption.id, thinkingLevel);
        const actual = configValue(configOptions, 'thought_level');
        if (actual !== thinkingLevel) {
          throw new Error(`agy 请求思考档位 ${thinkingLevel}，实际回报 ${actual ?? '未知'}`);
        }
      }
    },
    turn({ prompt, signal, onUpdate }) {
      if (!alive || closed) return Promise.reject(new Error('agy session is closed'));
      if (activeTurn) return Promise.reject(new Error('agy turn is already in progress'));
      if (signal?.aborted) {
        return Promise.resolve({
          stopReason: 'cancelled',
          state: emptyTranslatorState(),
          usage: agyTurnUsage(undefined),
          servedReadChars: 0,
        });
      }

      latestContextUsed = undefined;

      return new Promise<AgyTurnResult>((resolvePromise, rejectPromise) => {
        const turn: ActiveTurn = {
          flow: initialTurnFlow(),
          state: emptyTranslatorState(),
          servedReads: [],
          servedReadChars: 0,
          signal,
          onUpdate,
          resolve: (res) => {
            signal?.removeEventListener('abort', onAbort);
            resolvePromise(res);
          },
          reject: (err) => {
            signal?.removeEventListener('abort', onAbort);
            rejectPromise(err);
          },
        };
        activeTurn = turn;

        const onAbort = () => {
          conn.notify('session/cancel', { sessionId: agySessionId });
          if (turn.cancelTimer) return;
          turn.cancelTimer = setTimeout(() => {
            if (activeTurn === turn) settleActiveTurn('cancelled');
          }, 3000);
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        conn
          .requestInOrder('session/prompt', { sessionId: agySessionId, prompt })
          .then((response) => {
            if (activeTurn !== turn) return;
            turn.lastResponse = response;
            const row = asRecord(response);
            const stopReason = row?.stopReason ?? 'end_turn';
            const usage = row?.usage !== undefined;
            dispatchFlowEvent(turn, {
              type: 'response',
              stopReason,
              withUsage: usage,
              background: holdsTurn(turn.state.tools),
            });
          })
          .catch((error: unknown) => {
            if (activeTurn !== turn) return;
            activeTurn = undefined;
            if (turn.timer) clearTimeout(turn.timer);
            if (turn.cancelTimer) clearTimeout(turn.cancelTimer);
            turn.reject(error instanceof Error ? error : new Error(errorMessage(error)));
          });
      });
    },
    async steer(prompt) {
      if (!activeTurn) throw new Error('No active agy turn to steer');
      const turn = activeTurn;
      dispatchFlowEvent(turn, { type: 'steer' });
      const response = await conn.requestInOrder('session/prompt', {
        sessionId: agySessionId,
        prompt,
      });
      if (activeTurn === turn) {
        turn.lastResponse = response;
        const row = asRecord(response);
        dispatchFlowEvent(turn, {
          type: 'response',
          stopReason: row?.stopReason ?? 'end_turn',
          withUsage: row?.usage !== undefined,
          background: holdsTurn(turn.state.tools),
        });
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      alive = false;
      if (activeTurn) {
        const turn = activeTurn;
        activeTurn = undefined;
        if (turn.timer) clearTimeout(turn.timer);
        if (turn.cancelTimer) clearTimeout(turn.cancelTimer);
        turn.reject(new Error('agy session closed'));
      }
      conn.close(new Error('agy session closed'));
      await proc.kill().catch(() => undefined);
    },
  };
}
