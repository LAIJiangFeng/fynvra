import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type Api,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type Model,
  type ModelThinkingLevel,
  type SimpleStreamOptions,
  type ThinkingLevelMap,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { nearestThinkingLevel } from '@shared/agy/catalog';
import {
  PI_ULTRA_API_ID,
  PI_ULTRA_CONTEXT_WINDOW,
  PI_ULTRA_MAX_OUTPUT,
  PI_ULTRA_PLACEHOLDER_API_KEY,
  PI_ULTRA_PROVIDER_NAME,
  PI_ULTRA_RUNTIME_PROVIDER_ID,
} from '@shared/piUltra/constants';
import type { PiUltraModelEntry } from '@shared/piUltra/types';

/** 由会话桥接层在回合执行期间注入的流式驱动回调 */
export interface PiUltraStreamTurnRequest {
  model: Model<Api>;
  context: TranscriptContext;
  options?: SimpleStreamOptions;
  stream: AssistantMessageEventStream;
}

export type PiUltraStreamTurnRunner = (req: PiUltraStreamTurnRequest) => Promise<void>;

const piUltraTurnStorage = new AsyncLocalStorage<PiUltraStreamTurnRunner>();

const ALL_THINKING_LEVELS: readonly ModelThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

function buildThinkingLevelMap(supported: readonly string[]): ThinkingLevelMap {
  const map: ThinkingLevelMap = {};
  for (const level of ALL_THINKING_LEVELS) {
    const mapped = nearestThinkingLevel(level, supported);
    map[level] = mapped ?? null;
  }
  return map;
}

/** 在当前异步上下文绑定活跃的 Pi Ultra 回合执行器，供 `streamPiUltra` 路由回来 */
export function runWithPiUltraTurnRunner<T>(runner: PiUltraStreamTurnRunner, fn: () => T): T {
  return piUltraTurnStorage.run(runner, fn);
}

/** 查询当前异步调用链是否正处于交互回合内部 */
export function hasActivePiUltraTurnRunner(): boolean {
  return piUltraTurnStorage.getStore() !== undefined;
}

/**
 * 自定义 `pi` 流式适配器：将交互回合路由给当前 `AgentSession` 的 `pi --mode rpc` 桥接器。
 * 拒绝脱离 `AgentSession` 交互回合的旁路调用（例如无状态自动摘要或压缩）。
 */
export function streamPiUltra(
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions
): AssistantMessageEventStream {
  const runner = piUltraTurnStorage.getStore();
  if (!runner) {
    throw new Error('pi-ultra-rpc 仅支持在交互式 AgentSession 回合内运行');
  }

  const stream = createAssistantMessageEventStream();
  void runner({ model, context, options, stream });
  return stream;
}

/**
 * 在 `ModelRuntime` 中注册或刷新 `Google AI Ultra (Pi CLI)` 运行时模型目录。
 */
export function registerPiUltraProvider(
  runtime: ModelRuntime,
  models: readonly PiUltraModelEntry[],
  fallbackModelId?: string
): void {
  const list: PiUltraModelEntry[] = [...models];
  if (fallbackModelId && !list.some((entry) => entry.id === fallbackModelId)) {
    list.push({
      id: fallbackModelId,
      name: fallbackModelId,
      thinkingLevels: ['low', 'medium', 'high'],
      defaultThinking: 'medium',
    });
  }

  runtime.registerProvider(PI_ULTRA_RUNTIME_PROVIDER_ID, {
    name: PI_ULTRA_PROVIDER_NAME,
    baseUrl: 'http://pi-ultra-cli.invalid',
    apiKey: PI_ULTRA_PLACEHOLDER_API_KEY,
    api: PI_ULTRA_API_ID,
    streamSimple: streamPiUltra,
    models: list.map((entry) => {
      const hasThinking = entry.thinkingLevels.length > 0;
      return {
        id: entry.id,
        name: entry.name,
        api: PI_ULTRA_API_ID,
        reasoning: hasThinking,
        ...(hasThinking ? { thinkingLevelMap: buildThinkingLevelMap(entry.thinkingLevels) } : {}),
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: PI_ULTRA_CONTEXT_WINDOW,
        maxTokens: PI_ULTRA_MAX_OUTPUT,
      };
    }),
  });
}
