import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type FauxProviderHandle,
  fauxAssistantMessage,
  fauxProvider,
  type Message,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { FynvraSessionEvent, ThinkingLevel } from '@fynvra/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createModelRegistry } from './models';
import { createPiSessionFactory } from './piSession';

// 真实的 pi 会话（faux 模型）：单独成文件，不受其他用例对 createRoleSession 的 mock 影响。
describe('createPiSessionFactory switching the model of a live pi session', () => {
  let tmp = '';
  let faux: FauxProviderHandle;
  let runtime: ModelRuntime;

  beforeAll(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'fynvra-pi-session-model-'));
    await mkdir(join(tmp, 'repo'), { recursive: true });
    faux = fauxProvider({
      provider: 'fynvra-faux',
      models: [
        { id: 'faux-a', contextWindow: 128_000 },
        { id: 'faux-b', reasoning: true, contextWindow: 256_000 },
        { id: 'faux-max', reasoning: true },
      ],
    });
    runtime = await ModelRuntime.create({
      authPath: join(tmp, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false,
    });
    runtime.registerNativeProvider(faux.provider);
  });

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it('sends the next prompt to the new model with the new thinking level and keeps the history', async () => {
    const sessionFile = join(tmp, 'agent', 'sessions', 's1.jsonl');
    const open = createPiSessionFactory({
      agentDir: join(tmp, 'agent'),
      resolveModel: async (spec) => ({
        runtime,
        model: faux.getModel(spec.modelId) as Model<string>,
        windowSource: spec.modelId === 'faux-a' ? 'estimated' : 'catalog',
        ...(spec.thinking ? { thinking: spec.thinking } : {}),
      }),
    });
    const session = await open({
      identity: { sessionId: 's1', generation: 1 },
      spec: {
        role: {
          id: 'worker',
          name: 'Worker',
          skillIds: [],
          mcpServerIds: [],
          tools: 'readonly',
          approvalMode: 'full',
        },
        cwd: join(tmp, 'repo'),
        sessionFile,
        compactionStrategy: 'native',
        model: { providerId: 'fynvra-faux', api: faux.api, modelId: 'faux-a' },
        skills: [],
        mcpServers: [],
        worker: false,
        roles: [],
      },
      host: null,
      workerHost: null,
    });
    const events: FynvraSessionEvent[] = [];
    session.subscribe((event) => events.push(event));
    const requests: { model: string; reasoning?: string; messages: Message[] }[] = [];
    const answer =
      (text: string) =>
      (
        context: { messages: Message[] },
        options: SimpleStreamOptions | undefined,
        _state: unknown,
        model: Model<string>
      ) => {
        requests.push({
          model: model.id,
          ...(options?.reasoning ? { reasoning: options.reasoning } : {}),
          messages: context.messages.filter(({ role }) => role === 'user' || role === 'assistant'),
        });
        return fauxAssistantMessage(text);
      };
    faux.setResponses([answer('from A'), answer('from B')]);
    try {
      await session.prompt('first question');
      const latest = () => events.findLast((e) => e.type === 'context_runtime')?.snapshot.context;
      expect(latest()).toMatchObject({ source: 'sdk', windowSource: 'estimated' });
      await session.setModel({
        providerId: 'fynvra-faux',
        api: faux.api,
        modelId: 'faux-b',
        thinking: 'high',
      });
      expect(latest()).toMatchObject({
        tokens: null,
        contextWindow: 256_000,
        source: 'unknown',
        windowSource: 'catalog',
      });
      const next = events.length;
      await session.prompt('second question');
      const updates = events.slice(next).filter((event) => event.type === 'context_runtime');
      const live = updates.findIndex((e) => e.snapshot.context.source === 'live');
      expect(live).toBeGreaterThan(0);
      expect(updates.slice(0, live).every((e) => e.snapshot.context.tokens === null)).toBe(true);
      expect(latest()?.source).toBe('sdk');
    } finally {
      await session.dispose();
    }

    const contexts = events.filter((event) => event.type === 'context_runtime');
    expect(contexts[0]?.snapshot).toMatchObject({
      effectiveStrategy: 'native',
      compactionTimeoutMs: 600_000,
      context: { contextWindow: 128_000 },
    });
    expect(contexts.at(-1)?.snapshot.context.contextWindow).toBe(256_000);
    expect(contexts.at(-1)?.snapshot.context.tokens).not.toBeNull();
    expect(requests.map(({ messages: _messages, ...request }) => request)).toEqual([
      { model: 'faux-a' },
      { model: 'faux-b', reasoning: 'high' },
    ]);
    // 切换模型时 pi 可能追加系统消息，只核对第二轮的对话历史与顺序。
    expect(requests[1]?.messages).toMatchObject([
      { role: 'user', content: [{ type: 'text', text: 'first question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'from A' }] },
      { role: 'user', content: [{ type: 'text', text: 'second question' }] },
    ]);
    // pi 在 jsonl 里记下切换：重启后续写时 pi 也能读到
    const entries = (await readFile(sessionFile, 'utf8'))
      .trim()
      .split('\n')
      .map(
        (line) => JSON.parse(line) as { type: string; modelId?: string; thinkingLevel?: string }
      );
    expect(
      entries.filter((entry) => entry.type === 'model_change').map((entry) => entry.modelId)
    ).toEqual(['faux-a', 'faux-b']);
    expect(
      entries.filter((entry) => entry.type === 'thinking_level_change').at(-1)?.thinkingLevel
    ).toBe('high');
  });

  it('同一中转模型的两个真实会话在换档和恢复后仍各自发送原始 effort', async () => {
    const registry = createModelRegistry(runtime);
    const open = createPiSessionFactory({
      agentDir: join(tmp, 'agent'),
      resolveModel: registry.resolve,
    });
    const model = {
      providerId: 'fynvra-relay',
      api: 'openai-responses',
      baseUrl: 'https://relay.invalid/v1',
      apiKey: 'k',
      modelId: 'gpt-6.3-astra',
      reasoningEfforts: ['medium', 'max', 'max+', 'max++'],
    };
    const spawn = (sessionId: string, thinking: ThinkingLevel) =>
      open({
        identity: { sessionId, generation: 1 },
        spec: {
          role: {
            id: 'worker',
            name: 'Worker',
            skillIds: [],
            mcpServerIds: [],
            tools: 'readonly',
            approvalMode: 'full',
          },
          cwd: join(tmp, 'repo'),
          sessionFile: join(tmp, 'agent', 'sessions', `${sessionId}.jsonl`),
          compactionStrategy: 'native',
          model: { ...model, thinking },
          skills: [],
          mcpServers: [],
          worker: false,
          roles: [],
        },
        host: null,
        workerHost: null,
      });
    const requests: unknown[] = [];
    const stream = runtime.streamSimple.bind(runtime);
    const intercept = vi
      .spyOn(runtime, 'streamSimple')
      .mockImplementation((selected, context, options) =>
        stream(selected, context, {
          ...options,
          onPayload: (payload) => {
            requests.push(payload);
            throw new Error('请求已截获');
          },
        })
      );
    let a = await spawn('extra-a', 'effort:max+');
    const b = await spawn('extra-b', 'effort:max++');
    try {
      await a.prompt('first');
      await b.prompt('second');
      await a.setModel({ ...model, thinking: 'max' });
      await a.prompt('third');
      await a.setModel({ ...model, thinking: 'effort:max++' });
      await a.prompt('fourth');
      await b.prompt('fifth');
      await a.dispose();
      a = await spawn('extra-a', 'effort:max++');
      await a.prompt('last');
      expect(requests).toEqual(
        ['max+', 'max++', 'max', 'max++', 'max++', 'max++'].map((effort) =>
          expect.objectContaining({ reasoning: expect.objectContaining({ effort }) })
        )
      );
    } finally {
      intercept.mockRestore();
      await a.dispose();
      await b.dispose();
    }
  });

  it("switches to pi's max level and pi sends and records max", async () => {
    const sessionFile = join(tmp, 'agent', 'sessions', 's2.jsonl');
    // 像 claude-fable-5-1 / gpt-6-sol 那样显式映射了 max 的推理模型（models.ts 照搬目录里的映射）
    const modelOf = (modelId: string) => {
      const model = faux.getModel(modelId) as Model<string>;
      return modelId === 'faux-max' ? { ...model, thinkingLevelMap: { max: 'max' } } : model;
    };
    const open = createPiSessionFactory({
      agentDir: join(tmp, 'agent'),
      resolveModel: async (spec) => ({
        runtime,
        model: modelOf(spec.modelId),
        ...(spec.thinking ? { thinking: spec.thinking } : {}),
      }),
    });
    const session = await open({
      identity: { sessionId: 's2', generation: 1 },
      spec: {
        role: {
          id: 'worker',
          name: 'Worker',
          skillIds: [],
          mcpServerIds: [],
          tools: 'readonly',
          approvalMode: 'full',
        },
        cwd: join(tmp, 'repo'),
        sessionFile,
        compactionStrategy: 'native',
        model: { providerId: 'fynvra-faux', api: faux.api, modelId: 'faux-b', thinking: 'high' },
        skills: [],
        mcpServers: [],
        worker: false,
        roles: [],
      },
      host: null,
      workerHost: null,
    });
    const reasoning: (string | undefined)[] = [];
    faux.setResponses([
      (_context, options) => {
        reasoning.push(options?.reasoning);
        return fauxAssistantMessage('at max');
      },
    ]);
    try {
      await session.setModel({
        providerId: 'fynvra-faux',
        api: faux.api,
        modelId: 'faux-max',
        thinking: 'max',
      });
      await session.prompt('think hard');
    } finally {
      await session.dispose();
    }

    expect(reasoning).toEqual(['max']);
    const levels = (await readFile(sessionFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; thinkingLevel?: string })
      .filter((entry) => entry.type === 'thinking_level_change')
      .map((entry) => entry.thinkingLevel);
    expect(levels.at(-1)).toBe('max');
  });
});
