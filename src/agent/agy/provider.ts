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
  AGY_API_ID,
  AGY_CONTEXT_WINDOW,
  AGY_MAX_OUTPUT,
  AGY_PLACEHOLDER_API_KEY,
  AGY_PROVIDER_NAME,
  AGY_RUNTIME_PROVIDER_ID,
} from '@shared/agy/constants';
import type { AgyModelEntry } from '@shared/agy/types';
import { getAgyBridge } from './sessionBridge';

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
    if (mapped) {
      map[level] = mapped;
    } else {
      map[level] = null;
    }
  }
  return map;
}

/**
 * Custom `pi` stream adapter routing `AgentSession` turns to the session's active `agy acp` bridge.
 * Rejects stateless / compaction / summary requests that invoke `streamSimple` outside `Agent`.
 */
export function streamAgy(
  model: Model<Api>,
  context: TranscriptContext,
  options?: SimpleStreamOptions
): AssistantMessageEventStream {
  const bridge = getAgyBridge();
  if (!bridge?.isInAgentTurn()) {
    throw new Error('agy-acp only supports interactive AgentSession turns');
  }

  const stream = createAssistantMessageEventStream();
  void bridge.runStreamTurn({ model, context, options, stream });
  return stream;
}

/**
 * Register or refresh the runtime provider for `agy-cli` in `ModelRuntime`.
 */
export function registerAgyProvider(
  runtime: ModelRuntime,
  models: readonly AgyModelEntry[],
  fallbackModelId?: string
): void {
  const list = [...models];
  if (fallbackModelId && !list.some((entry) => entry.id === fallbackModelId)) {
    list.push({
      id: fallbackModelId,
      name: fallbackModelId,
      thinkingLevels: [],
    });
  }

  runtime.registerProvider(AGY_RUNTIME_PROVIDER_ID, {
    name: AGY_PROVIDER_NAME,
    baseUrl: 'http://agy-cli.invalid',
    apiKey: AGY_PLACEHOLDER_API_KEY,
    api: AGY_API_ID,
    streamSimple: streamAgy,
    models: list.map((entry) => {
      const hasThinking = entry.thinkingLevels.length > 0;
      return {
        id: entry.id,
        name: entry.name,
        api: AGY_API_ID,
        reasoning: hasThinking,
        ...(hasThinking ? { thinkingLevelMap: buildThinkingLevelMap(entry.thinkingLevels) } : {}),
        input: ['text', 'image'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: AGY_CONTEXT_WINDOW,
        maxTokens: AGY_MAX_OUTPUT,
      };
    }),
  });
}
