import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import {
  type InlineExtension,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type { ResolvedModel } from '@fynvra/agent-runtime';
import { createRoleSession, subscribeNormalized } from '@fynvra/agent-runtime';
import type { ContextRuntimeSnapshot, FynvraSessionEvent } from '@fynvra/core';
import { AGY_API_ID, AGY_RUNTIME_PROVIDER_ID } from '@shared/agy/constants';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectHistory } from '../main/services/sessions/history';
import { createCompactionChainExtension } from './compaction/methods';
import { createContextRecovery } from './contextRecovery';

interface Extra {
  /** Stand-in for magic.assertReady(): may switch the gate to fallback and throw, like piSession. */
  magicReady?: (fallBack: () => void) => AbortSignal;
  /** Install the compaction method chain as the session's compaction hook. */
  chain?: boolean;
  /** Chain active only during a manual compaction (the off strategy's wiring in piSession). */
  manualChain?: boolean;
  extensions?: InlineExtension[];
  beforeOpen?: (manager: SessionManager) => void;
  compactionDisabled?: () => boolean;
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function setup(
  seed = true,
  maxRetries = 0,
  strategy: 'native' | 'magic-context' | 'off' = 'native',
  extra: Extra = {}
) {
  const dir = await mkdtemp(join(tmpdir(), 'fynvra-context-'));
  const faux = fauxProvider({
    provider: 'context-test',
    // Text-only, so the chain reaches shake/soft (snapcompact needs image input).
    models: [{ id: 'context-test', contextWindow: 10_000, maxTokens: 1000, input: ['text'] }],
  });
  const runtime = await ModelRuntime.create({
    authPath: join(dir, 'auth.json'),
    modelsPath: null,
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(faux.provider);
  const manager = SessionManager.open(join(dir, 'session.jsonl'), dir, dir);
  if (seed)
    for (let i = 0; i < 6; i++) {
      manager.appendMessage({
        role: 'user',
        content: `old-${i} ${'history '.repeat(4000)}`,
        timestamp: i,
      });
      const answer = fauxAssistantMessage(`old-answer-${i}`);
      answer.usage = { ...answer.usage, input: 9000, output: 20, totalTokens: 9020 };
      manager.appendMessage(answer);
    }
  extra.beforeOpen?.(manager);
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const resolved = { runtime, model: faux.getModel() };
  let current = manager;
  let chainActive = () => true;
  const options: Parameters<typeof createRoleSession>[0] = {
    role: {
      id: 'worker',
      name: 'worker',
      tools: 'readonly',
      approvalMode: 'full',
      skillIds: [],
      mcpServerIds: [],
    },
    cwd: dir,
    agentDir: dir,
    host: null,
    model: resolved,
    sessionManager: manager,
    resourcePaths: { skills: [], mcpServers: [] },
    extensions: [
      ...(extra.chain || extra.manualChain
        ? [
            createCompactionChainExtension({
              getModel: () => resolved,
              getSessionManager: () => current,
              active: () => chainActive(),
            }),
          ]
        : []),
      ...(extra.extensions ?? []),
    ],
    settingsManager: SettingsManager.inMemory({
      compaction: {
        enabled: strategy !== 'magic-context',
        reserveTokens: 2000,
        keepRecentTokens: 500,
      },
      retry: { enabled: maxRetries > 0, maxRetries, baseDelayMs: 1000 },
    }),
  };
  const created = await createRoleSession(options);
  const monitored = monitor(created, strategy, extra.magicReady, extra.compactionDisabled);
  if (extra.manualChain) chainActive = () => monitored.recovery.manualCompacting();
  return {
    ...monitored,
    manager,
    faux,
    dir,
    reopen: async () => {
      await monitored.dispose();
      const restoredManager = SessionManager.open(join(dir, 'session.jsonl'), dir, dir);
      current = restoredManager;
      return {
        ...monitor(
          await createRoleSession({ ...options, sessionManager: restoredManager }),
          strategy,
          extra.magicReady,
          extra.compactionDisabled
        ),
        manager: restoredManager,
      };
    },
  };
}
function monitor(
  created: Awaited<ReturnType<typeof createRoleSession>>,
  strategy: 'native' | 'magic-context' | 'off' = 'native',
  magicReady?: Extra['magicReady'],
  compactionDisabled?: Extra['compactionDisabled']
) {
  const session = created.session;
  const events: FynvraSessionEvent[] = [];
  const recovery = createContextRecovery({
    session,
    strategy,
    timeoutMs: 30_000,
    contextWindow: () => session.model?.contextWindow ?? 0,
    log: () => {},
    ...(magicReady ? { magicReady: () => magicReady(() => recovery.fallBack()) } : {}),
    ...(compactionDisabled ? { compactionDisabled } : {}),
  });
  const subscription = subscribeNormalized(
    session,
    (event) => {
      events.push(event);
      recovery.onEvent(event);
    },
    { compactionTimeoutMs: 30_000 }
  );
  recovery.bind(subscription);
  const dispose = async () => {
    recovery.dispose();
    await created.dispose();
    subscription.unsubscribe();
  };
  cleanup.push(dispose);
  const latest = (): ContextRuntimeSnapshot => {
    const event = events.findLast((event) => event.type === 'context_runtime');
    if (event?.type !== 'context_runtime') throw new Error('missing snapshot');
    return event.snapshot;
  };
  return { recovery, session, events, latest, dispose };
}
const flush = async () => {
  for (let i = 0; i < 100; i++) await Promise.resolve();
};

/** A recovery lock written by an earlier Fynvra version (fail-closed compaction). */
function legacyLock(options: { written?: string; pending?: string[] }) {
  return (manager: SessionManager) => {
    if (options.written) {
      manager.appendMessage({ role: 'user', content: options.written, timestamp: 100 });
    }
    manager.appendCustomEntry('fynvra-context-recovery', {
      blocked: true,
      resume: Boolean(options.written),
      pending: (options.pending ?? []).map((text) => ({ text })),
    });
  };
}
const usersIn = (manager: SessionManager, text: string) =>
  manager
    .getEntries()
    .filter(
      (e) => e.type === 'message' && e.message.role === 'user' && JSON.stringify(e).includes(text)
    );
const compactionsIn = (manager: SessionManager) =>
  manager.getEntries().filter((e) => e.type === 'compaction');
const FAILED = 'Context compaction failed; the conversation is kept. Send a message to try again.';

describe('Pi 上下文快照', () => {
  it('一次读取实际路由的用量和窗口，阈值使用同一窗口及 SDK 预留量', async () => {
    const env = await setup(true);
    vi.spyOn(env.session, 'routedModel', 'get').mockReturnValue({
      model: { ...env.faux.getModel(), contextWindow: 32_000 },
    });
    const read = vi.spyOn(env.session, 'getContextUsage');
    env.recovery.publish();
    expect(read).toHaveBeenCalledTimes(1);
    expect(env.latest().context).toEqual({
      tokens: 9020,
      source: 'sdk',
      contextWindow: 32_000,
      windowSource: 'sdk',
      compactionThresholdTokens: 30_000,
    });
    for (const contextWindow of [NaN, -1, 0, 1.5, Infinity]) {
      read.mockReturnValue({ tokens: 45, contextWindow, percent: 100 });
      env.recovery.publish();
      expect(env.latest().context).toMatchObject({
        tokens: 45,
        contextWindow: 10_000,
        compactionThresholdTokens: 8000,
      });
    }
    for (const tokens of [NaN, -1, 1.5, Infinity, null]) {
      read.mockReturnValue({ tokens, contextWindow: 32_000, percent: null });
      env.recovery.publish();
      expect(env.latest().context).toMatchObject({
        tokens: null,
        source: 'unknown',
        contextWindow: 32_000,
      });
    }
    read.mockReturnValue({ tokens: 0, contextWindow: 32_000, percent: 0 });
    env.recovery.publish();
    expect(env.latest().context).toMatchObject({ tokens: 0, source: 'sdk' });
  });

  it('压缩开始即丢弃旧值，成功后临时使用 Pi 的估算，直至新回复校准', async () => {
    const env = await setup(true);
    let estimated: number | undefined;
    env.session.subscribe((e) => {
      if (e.type === 'compaction_end') estimated = e.result?.estimatedTokensAfter;
    });
    env.faux.setResponses([fauxAssistantMessage('摘要'), fauxAssistantMessage('新回复')]);
    await env.recovery.compact();
    const running = env.events.find(
      (e) => e.type === 'context_runtime' && e.snapshot.compaction?.phase === 'running'
    );
    expect(running).toMatchObject({ snapshot: { context: { tokens: null, source: 'unknown' } } });
    expect(estimated).toBeGreaterThan(0);
    expect(env.session.getContextUsage()?.tokens).toBeNull();
    expect(env.latest().context).toMatchObject({ tokens: estimated, source: 'compaction' });
    env.recovery.publish();
    expect(env.latest().context.tokens).toBe(estimated);
    const reopened = await env.reopen();
    expect(reopened.latest().context).toMatchObject({ tokens: null, source: 'unknown' });
    await reopened.recovery.prompt('下一轮');
    expect(reopened.latest().context).toMatchObject({
      tokens: reopened.session.getContextUsage()?.tokens,
      source: 'sdk',
    });
  });

  it('重新打开切换模型后尚无新回复的会话时不沿用旧占用', async () => {
    const env = await setup(false, 0, 'native', {
      beforeOpen(manager) {
        manager.appendModelChange('other', 'old');
        const reply = fauxAssistantMessage('旧回复');
        reply.usage = { ...reply.usage, input: 120, totalTokens: 120 };
        manager.appendMessage(reply);
        manager.appendModelChange('context-test', 'context-test');
      },
    });
    expect(env.latest().context).toMatchObject({ tokens: null, source: 'unknown' });
    env.faux.setResponses([fauxAssistantMessage('已切换')]);
    await env.recovery.prompt('继续');
    expect(env.latest().context.source).toBe('sdk');
  });
});

describe('compaction failures end the turn without locking the session', () => {
  it('a timeout aborts downstream, rejects late summaries and sends no oversized request', async () => {
    const env = await setup(true, 2);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let signal: AbortSignal | undefined;
    const late = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
    env.faux.setResponses([
      fauxAssistantMessage('', { stopReason: 'error', errorMessage: '503 unavailable' }),
      (_context, options) => {
        signal = options?.signal;
        return late.promise;
      },
    ]);
    const run = env.recovery.prompt('new-input');
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(signal).toBeDefined();
    const operation = env.latest().compaction;
    expect(operation?.phase).toBe('running');
    await vi.advanceTimersByTimeAsync(29_000);
    expect(signal?.aborted).toBe(true);
    late.resolve(fauxAssistantMessage('late summary'));
    await run;
    expect(env.latest()).toMatchObject({
      recoveryRequired: false,
      compaction: { phase: 'cancelled', cancelSource: 'timeout', startedAt: operation?.startedAt },
    });
    expect(compactionsIn(env.manager)).toHaveLength(0);
    expect(env.faux.state.callCount).toBe(2); // No oversized request after the failed compaction.
    expect(env.events.some((e) => e.type === 'error' && e.message === FAILED)).toBe(true);
    vi.useRealTimers();
    // The next message triggers compaction again.
    env.faux.setResponses([fauxAssistantMessage('valid summary'), fauxAssistantMessage('answer')]);
    await env.recovery.prompt('next-input');
    expect(compactionsIn(env.manager)).toHaveLength(1);
    expect(usersIn(env.manager, 'next-input')).toHaveLength(1);
    expect(env.latest()).toMatchObject({ recoveryRequired: false, pendingPromptCount: 0 });
    const seqs = env.events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    const file = await readFile(join(env.dir, 'session.jsonl'), 'utf8');
    expect(file).toContain('old-answer-0');
    expect(file).not.toContain('late summary');
  });

  it('reports a final failure after bounded retries; the next message compacts again', async () => {
    const env = await setup(true, 1);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    env.faux.setResponses([
      fauxAssistantMessage('', { stopReason: 'error', errorMessage: '503 unavailable' }),
      fauxAssistantMessage('', { stopReason: 'error', errorMessage: '503 unavailable' }),
    ]);
    const run = env.recovery.prompt('first');
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    await run;
    vi.useRealTimers();
    expect(env.faux.state.callCount).toBe(2);
    expect(env.latest()).toMatchObject({ recoveryRequired: false, pendingPromptCount: 0 });
    expect(env.events.some((e) => e.type === 'error' && e.message === FAILED)).toBe(true);
    env.faux.setResponses([fauxAssistantMessage('summary'), fauxAssistantMessage('answer')]);
    await env.recovery.prompt('second');
    expect(usersIn(env.manager, 'second')).toHaveLength(1);
    expect(compactionsIn(env.manager)).toHaveLength(1);
    expect(env.latest()).toMatchObject({ recoveryRequired: false, pendingPromptCount: 0 });
    await expect(env.recovery.retryCompaction()).rejects.toThrow('No compaction recovery');
  });

  it('stops the tool loop after a failed between-turn compaction instead of sending the old projection', async () => {
    const env = await setup(false);
    const path = join(env.dir, 'large.txt');
    await writeFile(path, Array.from({ length: 100 }, () => 'word '.repeat(90)).join('\n'));
    env.faux.setResponses([
      fauxAssistantMessage(fauxToolCall('read', { path }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'invalid summary response' }),
    ]);
    await env.recovery.prompt('read the file');
    expect(env.latest()).toMatchObject({
      recoveryRequired: false,
      compaction: { phase: 'failed', reason: 'threshold' },
    });
    expect(env.faux.state.callCount).toBe(2);
    expect(compactionsIn(env.manager)).toHaveLength(0);
    env.faux.setResponses([
      fauxAssistantMessage('summary of the completed read'),
      fauxAssistantMessage('recovered'),
    ]);
    await env.recovery.prompt('continue');
    const jsonl = await readFile(join(env.dir, 'session.jsonl'), 'utf8');
    expect(jsonl).toContain('recovered');
    expect(compactionsIn(env.manager)).toHaveLength(1);
    expect(env.latest().recoveryRequired).toBe(false);
  });

  it('Stop cancels without automatic resurrection and leaves the old transcript intact', async () => {
    const env = await setup();
    const late = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
    let signal: AbortSignal | undefined;
    env.faux.setResponses([
      (_context, options) => {
        signal = options?.signal;
        return late.promise;
      },
    ]);
    const run = env.recovery.prompt('stopped input');
    await flush();
    expect(signal).toBeDefined();
    const abort = env.recovery.abort();
    expect(signal?.aborted).toBe(true);
    late.resolve(fauxAssistantMessage('cancelled result'));
    await Promise.all([run, abort]);
    expect(env.latest()).toMatchObject({
      recoveryRequired: false,
      compaction: { phase: 'cancelled', cancelSource: 'user' },
    });
    expect(compactionsIn(env.manager)).toHaveLength(0);
    expect(env.faux.state.callCount).toBe(1);
    expect(env.events.some((e) => e.type === 'error' && e.message === FAILED)).toBe(false);
  });

  it('Stop during pre-prompt compaction cancels the stopped input and inputs queued meanwhile', async () => {
    const env = await setup();
    const late = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
    const requests: string[] = [];
    const respond = (text: string) => (context: { messages: unknown }) => {
      requests.push(JSON.stringify(context.messages));
      return fauxAssistantMessage(text);
    };
    env.faux.setResponses([
      // 挂起的是发送前压缩的摘要请求，first-q7 尚未写入历史
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return late.promise;
      },
      respond('summary'),
      respond('next answer'),
    ]);
    const run = env.recovery.prompt('first-q7');
    await flush();
    expect(env.latest().pendingPromptCount).toBe(1);
    // 压缩期间 steer/followUp 都只留在宿主 pending，不进 pi 队列
    const steered = env.recovery.prompt('steered-q7', undefined, true);
    const follow = env.recovery.prompt('follow-q7');
    await flush();
    expect(env.latest().pendingPromptCount).toBe(3);
    const abort = env.recovery.abort();
    late.resolve(fauxAssistantMessage('cancelled result'));
    await Promise.all([run, steered, follow, abort]);
    expect(env.latest()).toMatchObject({ recoveryRequired: false, pendingPromptCount: 0 });
    await env.recovery.prompt('next');
    const messages = env.manager
      .getEntries()
      .flatMap((e) => (e.type === 'message' ? [e.message] : []));
    expect(messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: [{ text: 'next answer' }],
    });
    expect(usersIn(env.manager, 'next')).toHaveLength(1);
    // pi 在被中止的 preflight 后仍把 first-q7 写入历史，并以 aborted 收尾、不请求模型；它只出现一次，不随 next 重发
    expect(usersIn(env.manager, 'first-q7')).toHaveLength(1);
    const first = messages.findIndex(
      (m) => m.role === 'user' && JSON.stringify(m).includes('first-q7')
    );
    expect(messages[first + 1]).toMatchObject({ role: 'assistant', stopReason: 'aborted' });
    expect(usersIn(env.manager, 'steered-q7')).toHaveLength(0);
    expect(usersIn(env.manager, 'follow-q7')).toHaveLength(0);
    expect(requests.some((r) => r.includes('steered-q7') || r.includes('follow-q7'))).toBe(false);
    const restored = await env.reopen();
    expect(restored.latest().pendingPromptCount).toBe(0);
  });

  it('Stop cancels inputs handed to the pi steer and follow-up queues', async () => {
    // 无历史：不触发发送前压缩，挂起的就是 first-q7 的 LLM 请求
    const env = await setup(false);
    const steer = vi.spyOn(env.session, 'steer');
    const followUp = vi.spyOn(env.session, 'prompt');
    const late = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
    const requests: string[] = [];
    env.faux.setResponses([
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return late.promise;
      },
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage('next answer');
      },
    ]);
    const run = env.recovery.prompt('first-q7');
    await flush();
    expect(env.latest().pendingPromptCount).toBe(0);
    const steered = env.recovery.prompt('steered-q7', undefined, true);
    await flush();
    expect(env.latest().pendingPromptCount).toBe(1);
    const follow = env.recovery.prompt('follow-q7');
    await flush();
    expect(env.latest().pendingPromptCount).toBe(2);
    expect(steer).toHaveBeenCalledWith('steered-q7', undefined);
    expect(followUp).toHaveBeenCalledWith(
      'follow-q7',
      expect.objectContaining({ streamingBehavior: 'followUp' })
    );
    const abort = env.recovery.abort();
    late.resolve(fauxAssistantMessage('cancelled result'));
    await Promise.all([run, steered, follow, abort]);
    expect(env.latest()).toMatchObject({ recoveryRequired: false, pendingPromptCount: 0 });
    await env.recovery.prompt('next');
    const users = env.manager
      .getEntries()
      .filter((e) => e.type === 'message' && e.message.role === 'user');
    expect(users).toHaveLength(2);
    expect(
      env.manager
        .getEntries()
        .some(
          (e) =>
            e.type === 'message' &&
            e.message.role === 'assistant' &&
            JSON.stringify(e.message.content).includes('next answer')
        )
    ).toBe(true);
    expect(usersIn(env.manager, 'first-q7')).toHaveLength(1);
    expect(usersIn(env.manager, 'next')).toHaveLength(1);
    expect(requests.some((r) => r.includes('steered-q7') || r.includes('follow-q7'))).toBe(false);
    const restored = await env.reopen();
    expect(restored.latest().pendingPromptCount).toBe(0);
  });

  it('无恢复锁时进程未调 abort 崩溃重启后清零残留 pending 且不重复投递 steer', async () => {
    const env = await setup(false);
    const late = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
    const requests: string[] = [];
    env.faux.setResponses([
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return late.promise;
      },
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage('重启后回复');
      },
    ]);
    const run = env.recovery.prompt('first-crash');
    await flush();
    const steered = env.recovery.prompt('steered-crash', undefined, true);
    const follow = env.recovery.prompt('follow-crash');
    await flush();
    expect(env.latest()).toMatchObject({ recoveryRequired: false, pendingPromptCount: 2 });

    // 模拟进程意外崩溃：未调用 abort()，仅触发宿主清理前的持久化状态后直接重启会话。
    env.recovery.dispose();
    late.resolve(fauxAssistantMessage('崩溃前中断'));
    await Promise.all([run, steered, follow]);

    const lastCheckpoint = env.manager
      .getEntries()
      .findLast((e) => e.type === 'custom' && e.customType === 'fynvra-context-recovery');
    expect(lastCheckpoint).toMatchObject({
      data: {
        blocked: false,
        pending: [{ text: 'steered-crash' }, { text: 'follow-crash' }],
      },
    });

    const restored = await env.reopen();
    expect(restored.latest()).toMatchObject({
      recoveryRequired: false,
      pendingPromptCount: 0,
    });

    await restored.recovery.prompt('崩溃后新消息');
    expect(usersIn(restored.manager, '崩溃后新消息')).toHaveLength(1);
    expect(usersIn(restored.manager, 'steered-crash')).toHaveLength(0);
    expect(usersIn(restored.manager, 'follow-crash')).toHaveLength(0);
    expect(requests.some((r) => r.includes('steered-crash') || r.includes('follow-crash'))).toBe(
      false
    );
  });

  it('停止到达 SDK 输入钩子时，等预处理退出且不启动请求、不重试', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const env = await setup(false, 2, 'off', {
      extensions: [
        {
          name: 'delayed-input',
          factory: (pi) => {
            pi.on('input', async (event) => {
              if (event.text === '旧输入') {
                entered.resolve();
                await release.promise;
              }
            });
          },
        },
      ],
    });
    const old = env.recovery.prompt('旧输入');
    await entered.promise;
    let ended = false;
    const stop = env.recovery.abort().then(() => {
      ended = true;
    });
    await flush();
    expect(ended).toBe(false);
    release.resolve();
    await Promise.all([old, stop]);
    expect(env.events.filter((e) => e.type === 'agent_settled')).toMatchObject([{ aborted: true }]);
    expect(env.faux.state.callCount).toBe(0);
    expect(env.events.some((e) => e.type === 'retry')).toBe(false);
    env.faux.setResponses([fauxAssistantMessage('新回复')]);
    await env.recovery.prompt('新输入');
    expect(env.faux.state.callCount).toBe(1);
  });

  it('takes back steered inputs and re-hands queued follow-ups to pi', async () => {
    const env = await setup(false);
    const late = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
    const requests: string[] = [];
    env.faux.setResponses([
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return late.promise;
      },
      (context) => {
        requests.push(JSON.stringify(context.messages));
        return fauxAssistantMessage('follow answer');
      },
    ]);
    const run = env.recovery.prompt('first-tb');
    await flush();
    const a = env.recovery.prompt('steer-a-tb', undefined, true);
    const f = env.recovery.prompt('follow-f-tb');
    const b = env.recovery.prompt('steer-b-tb', undefined, true);
    await flush();
    expect(env.latest().pendingPromptCount).toBe(3);
    expect(await env.recovery.takeBackQueued()).toEqual(['steer-a-tb', 'steer-b-tb']);
    expect(env.latest().pendingPromptCount).toBe(1);
    late.resolve(fauxAssistantMessage('first answer'));
    await Promise.all([run, a, f, b]);
    await flush();
    expect(usersIn(env.manager, 'follow-f-tb')).toHaveLength(1);
    expect(usersIn(env.manager, 'steer-a-tb')).toHaveLength(0);
    expect(usersIn(env.manager, 'steer-b-tb')).toHaveLength(0);
    expect(requests.some((r) => r.includes('steer-a-tb') || r.includes('steer-b-tb'))).toBe(false);
    expect(env.latest().pendingPromptCount).toBe(0);
  });

  it('cancels downstream on shutdown and discards late results', async () => {
    const env = await setup();
    const late = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
    let signal: AbortSignal | undefined;
    env.faux.setResponses([
      (_context, options) => {
        signal = options?.signal;
        return late.promise;
      },
    ]);
    const run = env.recovery.prompt('closing');
    await flush();
    env.recovery.dispose();
    expect(signal?.aborted).toBe(true);
    const eventCount = env.events.length;
    late.resolve(fauxAssistantMessage('late on shutdown'));
    await run;
    expect(compactionsIn(env.manager)).toHaveLength(0);
    expect(env.events.slice(eventCount).some((e) => e.type === 'context_runtime')).toBe(false);
  });

  it('preserves short turns and the actual context window with explicit native compaction', async () => {
    const env = await setup(false);
    env.faux.setResponses([fauxAssistantMessage('short answer')]);
    await env.recovery.prompt('short input');
    expect(env.latest()).toMatchObject({
      configuredStrategy: 'native',
      effectiveStrategy: 'native',
      recoveryRequired: false,
      pendingPromptCount: 0,
      context: { contextWindow: 10_000, compactionThresholdTokens: 8000 },
    });
    expect(env.events.filter((e) => e.type === 'agent_settled')).toHaveLength(1);
    expect(env.latest().compaction).toBeUndefined();
  });
});

describe('legacy recovery locks from fail-closed versions stay recoverable', () => {
  it('restores the lock and unconsumed input from pi jsonl and resumes exactly once', async () => {
    const env = await setup(true, 0, 'native', {
      beforeOpen: legacyLock({ written: 'already written', pending: ['held across restart'] }),
    });
    expect(env.latest()).toMatchObject({ recoveryRequired: true, pendingPromptCount: 1 });
    // 恢复锁下的输入只由显式恢复处理，撤回不动 pending
    expect(await env.recovery.takeBackQueued()).toEqual([]);
    expect(env.latest()).toMatchObject({ recoveryRequired: true, pendingPromptCount: 1 });
    const restored = await env.reopen();
    expect(restored.latest()).toMatchObject({ recoveryRequired: true, pendingPromptCount: 1 });
    env.faux.setResponses([
      fauxAssistantMessage('summary after restart'),
      fauxAssistantMessage('resumed'),
      fauxAssistantMessage('answer after restart'),
    ]);
    await restored.recovery.retryCompaction();
    expect(usersIn(restored.manager, 'already written')).toHaveLength(1);
    expect(usersIn(restored.manager, 'held across restart')).toHaveLength(1);
    expect(restored.latest()).toMatchObject({ recoveryRequired: false, pendingPromptCount: 0 });
    await expect(restored.recovery.retryCompaction()).rejects.toThrow('No compaction recovery');
  });

  it('keeps durable recovery when unloaded immediately after summary commit, before resumption', async () => {
    const env = await setup(true, 0, 'native', {
      beforeOpen: legacyLock({ written: 'original before resume' }),
    });
    env.faux.setResponses([fauxAssistantMessage('committed summary')]);
    const unsubscribe = env.session.subscribe((event) => {
      if (event.type === 'compaction_end' && event.result && !event.aborted) env.recovery.dispose();
    });
    await env.recovery.retryCompaction();
    unsubscribe();
    expect(compactionsIn(env.manager)).toHaveLength(1);
    const restored = await env.reopen();
    expect(restored.latest()).toMatchObject({ recoveryRequired: true, pendingPromptCount: 0 });
    const compact = vi.spyOn(restored.session, 'compact');
    env.faux.setResponses([fauxAssistantMessage('resumed after reload')]);
    await restored.recovery.retryCompaction();
    expect(compact).not.toHaveBeenCalled();
    expect(compactionsIn(restored.manager)).toHaveLength(1);
    const history = projectHistory(await readFile(join(env.dir, 'session.jsonl'), 'utf8'), 's1');
    expect(
      history.filter((m) => m.role === 'user' && m.text === 'original before resume')
    ).toHaveLength(1);
    expect(restored.latest()).toMatchObject({ recoveryRequired: false, pendingPromptCount: 0 });
  });

  it('Stop during legacy recovery keeps the lock for a later explicit retry', async () => {
    const env = await setup(true, 0, 'native', {
      beforeOpen: legacyLock({ written: 'stopped resumed input' }),
    });
    const entered = Promise.withResolvers<void>();
    const late = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
    env.faux.setResponses([
      fauxAssistantMessage('committed summary'),
      () => {
        entered.resolve();
        return late.promise;
      },
    ]);
    const attempt = env.recovery.retryCompaction().catch(() => undefined);
    await entered.promise;
    const stopped = env.recovery.abort();
    late.resolve(fauxAssistantMessage('late interrupted answer'));
    await Promise.all([attempt, stopped]);
    expect(env.latest().recoveryRequired).toBe(true);
    env.faux.setResponses([fauxAssistantMessage('explicitly resumed')]);
    const compact = vi.spyOn(env.session, 'compact');
    await env.recovery.retryCompaction();
    expect(compact).not.toHaveBeenCalled();
    const history = projectHistory(await readFile(join(env.dir, 'session.jsonl'), 'utf8'), 's1');
    expect(
      history.filter((m) => m.role === 'user' && m.text === 'stopped resumed input')
    ).toHaveLength(1);
    expect(env.latest().recoveryRequired).toBe(false);
  });

  it('handles Stop in the public compact allocation gap without committing', async () => {
    const env = await setup(true, 0, 'native', {
      beforeOpen: legacyLock({ pending: ['pending'] }),
    });
    env.faux.setResponses([fauxAssistantMessage('must not commit')]);
    const attempt = env.recovery.retryCompaction().catch(() => undefined);
    const stop = env.recovery.abort();
    await Promise.all([attempt, stop]);
    expect(compactionsIn(env.manager)).toHaveLength(0);
    expect(env.latest()).toMatchObject({
      recoveryRequired: true,
      compaction: { phase: 'cancelled', cancelSource: 'user' },
    });
  });
});

describe('Magic Context falls back to the compaction chain', () => {
  it('switches a stopped Magic session to the chain without locking it', async () => {
    let ready = true;
    const env = await setup(false, 0, 'magic-context', {
      magicReady: (fallBack) => {
        if (ready) return new AbortController().signal;
        fallBack();
        throw new Error('Magic Context is unavailable.');
      },
    });
    expect(env.latest()).toMatchObject({
      configuredStrategy: 'magic-context',
      effectiveStrategy: 'magic-context',
    });
    expect(env.latest().context.compactionThresholdTokens).toBeUndefined();
    expect(env.session.autoCompactionEnabled).toBe(false);
    env.faux.setResponses([
      fauxAssistantMessage('magic answer'),
      fauxAssistantMessage('fallback answer'),
    ]);
    await env.recovery.prompt('while magic works');
    // Magic stops at the next request: the request continues instead of being blocked.
    ready = false;
    await env.recovery.prompt('after magic stopped');
    expect(env.faux.state.callCount).toBe(2);
    expect(env.session.autoCompactionEnabled).toBe(true);
    expect(env.latest()).toMatchObject({
      configuredStrategy: 'magic-context',
      effectiveStrategy: 'native',
      recoveryRequired: false,
      pendingPromptCount: 0,
      context: { compactionThresholdTokens: 8000 },
    });
    const jsonl = await readFile(join(env.dir, 'session.jsonl'), 'utf8');
    expect(jsonl).toContain('after magic stopped');
    expect(jsonl).toContain('fallback answer');
    expect(env.events.some((e) => e.type === 'error')).toBe(false);
  });

  it('recovers an old blocked Magic checkpoint through the method chain', async () => {
    const env = await setup(true, 0, 'magic-context', {
      chain: true,
      magicReady: (fallBack) => {
        fallBack();
        throw new Error('Magic Context is unavailable.');
      },
      beforeOpen: legacyLock({ pending: ['held before upgrade'] }),
    });
    expect(env.latest()).toMatchObject({ recoveryRequired: true, pendingPromptCount: 1 });
    // Shake has nothing to elide; the first soft summary fails for good, the aggressive pass works
    // (one summary request per history window).
    const respond = (context: { messages: unknown[] }) =>
      fauxAssistantMessage(
        JSON.stringify(context.messages).includes('<conversation>')
          ? 'chain summary'
          : 'answer after recovery'
      );
    env.faux.setResponses([
      fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'invalid summary request' }),
      ...Array.from({ length: 40 }, () => respond),
    ]);
    await env.recovery.retryCompaction();
    expect(JSON.stringify(compactionsIn(env.manager))).toContain('chain summary');
    const jsonl = await readFile(join(env.dir, 'session.jsonl'), 'utf8');
    expect(jsonl).toContain('answer after recovery');
    expect(env.latest()).toMatchObject({
      effectiveStrategy: 'native',
      recoveryRequired: false,
      pendingPromptCount: 0,
    });
  });
});

describe('manual compaction', () => {
  // The chain's soft summary request contains `<conversation>`; anything else is an ordinary turn.
  const chainSummary = () =>
    Array.from(
      { length: 40 },
      () => (context: { messages: unknown[] }) =>
        fauxAssistantMessage(
          JSON.stringify(context.messages).includes('<conversation>') ? 'chain summary' : 'answer'
        )
    );
  type Notifying = { ui: { notify(message: string, type?: 'info' | 'warning' | 'error'): void } };
  const wrapup = (handler: (args: string, ctx: Notifying) => Promise<void>): InlineExtension => ({
    name: 'fake-magic',
    hidden: true,
    factory: (pi) => pi.registerCommand('ctx-wrapup', { description: 'test', handler }),
  });

  it('native compacts through the method chain with reason manual', async () => {
    const env = await setup(true, 0, 'native', { chain: true });
    env.faux.setResponses(chainSummary());
    await env.recovery.compact();
    expect(compactionsIn(env.manager)).toMatchObject([{ fromHook: true }]);
    expect(JSON.stringify(compactionsIn(env.manager))).toContain('chain summary');
    expect(env.latest().compaction).toMatchObject({ phase: 'succeeded', reason: 'manual' });
    expect(env.recovery.isIdle()).toBe(true);
  });

  it('off compacts through the method chain, active only during the manual compaction', async () => {
    const env = await setup(true, 0, 'off', { manualChain: true });
    expect(env.recovery.manualCompacting()).toBe(false);
    env.faux.setResponses(chainSummary());
    await env.recovery.compact();
    // fromHook: the chain answered, not pi's default summary.
    expect(compactionsIn(env.manager)).toMatchObject([{ fromHook: true }]);
    expect(JSON.stringify(compactionsIn(env.manager))).toContain('chain summary');
    expect(env.recovery.manualCompacting()).toBe(false);
  });

  it('a Magic fallback compacts through the method chain', async () => {
    const env = await setup(true, 0, 'magic-context', {
      chain: true,
      magicReady: (fallBack) => {
        fallBack();
        throw new Error('Magic Context is unavailable.');
      },
    });
    env.faux.setResponses(chainSummary());
    await env.recovery.compact();
    expect(compactionsIn(env.manager)).toMatchObject([{ fromHook: true }]);
    expect(env.latest().effectiveStrategy).toBe('native');
  });

  const notifying =
    (text: string, level: 'info' | 'error' = 'info') =>
    async (_args: string, ctx: Notifying) => {
      ctx.ui.notify(text, level);
    };
  const magicEnv = (handler: (args: string, ctx: Notifying) => Promise<void>) =>
    setup(true, 0, 'magic-context', {
      chain: true,
      magicReady: () => new AbortController().signal,
      extensions: [wrapup(handler)],
    });
  // Neither the command echo nor the plugin's text reaches the chat.
  const noChatOutput = (events: FynvraSessionEvent[]) =>
    expect(events.filter((e) => ['command', 'command_end', 'notice'].includes(e.type))).toEqual([]);
  const compactions = (events: FynvraSessionEvent[]) =>
    events.flatMap((e) => (e.type === 'compaction' ? [e.state] : []));

  it('healthy Magic runs /ctx-wrapup as a manual compaction with a counted outcome', async () => {
    const handler = vi.fn(
      notifying(
        '## Magic Wrapup\n\nWrapped up 58 messages into 3 compartments. The compacted history is queued and materializes on your next message.'
      )
    );
    const env = await magicEnv(handler);
    const compact = vi.spyOn(env.session, 'compact');
    await env.recovery.compact();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(compact).not.toHaveBeenCalled();
    const [running, done] = compactions(env.events);
    expect(running).toMatchObject({ reason: 'manual', phase: 'running' });
    expect(done).toMatchObject({
      operationId: running?.operationId,
      reason: 'manual',
      phase: 'succeeded',
      outcome: { compactedMessages: 58, appliesOnNextMessage: true },
    });
    expect(env.latest().compaction).toEqual(done);
    expect(env.latest().recoveryRequired).toBe(false);
    noChatOutput(env.events);
    expect(compactionsIn(env.manager)).toHaveLength(0);
    expect(env.recovery.isIdle()).toBe(true);
  });

  it('nothing to wrap up succeeds with 0 compacted messages', async () => {
    const env = await magicEnv(
      notifying(
        '## Magic Wrapup — Partial\n\nNo runnable wrapup boundary is available yet; wrapped up 0 messages into 0 compartments. Run /ctx-wrapup again to continue.',
        'error'
      )
    );
    await env.recovery.compact();
    expect(env.latest().compaction).toMatchObject({
      phase: 'succeeded',
      outcome: { compactedMessages: 0, appliesOnNextMessage: false },
    });
    noChatOutput(env.events);
    expect(env.events.some((e) => e.type === 'error')).toBe(false);
  });

  it('a failed /ctx-wrapup ends the operation failed with the plugin reason', async () => {
    const env = await magicEnv(async () => {
      throw new Error('database is locked');
    });
    await expect(env.recovery.compact()).rejects.toThrow(FAILED);
    expect(env.latest().compaction).toMatchObject({
      reason: 'manual',
      phase: 'failed',
      errorMessage: '/ctx-wrapup failed: database is locked',
    });
    expect(env.latest().compaction).not.toHaveProperty('outcome');
    noChatOutput(env.events);
    expect(env.latest().recoveryRequired).toBe(false);
    expect(env.recovery.isIdle()).toBe(true);
  });

  it('Stop cancels a running /ctx-wrapup', async () => {
    const env = await magicEnv(() => new Promise(() => {}));
    const run = env.recovery.compact();
    await flush();
    expect(env.recovery.isIdle()).toBe(false);
    expect(env.latest().compaction).toMatchObject({ reason: 'manual', phase: 'running' });
    await env.recovery.abort();
    await expect(run).resolves.toBeUndefined();
    expect(env.recovery.isIdle()).toBe(true);
    expect(compactions(env.events).map((state) => state.phase)).toEqual(['running', 'cancelled']);
    expect(env.latest().compaction).toMatchObject({ phase: 'cancelled', cancelSource: 'user' });
    noChatOutput(env.events);
  });

  it('Stop cancels a native manual compaction without rewriting history', async () => {
    const env = await setup(true, 0, 'native', { chain: true });
    const pending = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
    env.faux.setResponses(Array.from({ length: 40 }, () => () => pending.promise));
    const run = env.recovery.compact();
    await vi.waitFor(() => expect(env.latest().compaction?.phase).toBe('running'));
    await env.recovery.abort();
    pending.resolve(fauxAssistantMessage('late summary'));
    await expect(run).resolves.toBeUndefined();
    expect(compactionsIn(env.manager)).toHaveLength(0);
    expect(env.latest().compaction).toMatchObject({ cancelSource: 'user' });
    expect(env.recovery.isIdle()).toBe(true);
  });

  it('rejects while busy', async () => {
    const env = await setup(true, 0, 'native', { beforeOpen: legacyLock({}) });
    await expect(env.recovery.compact()).rejects.toThrow('busy');
  });
});

describe('agy-acp legacy context occupancy healing', () => {
  it('re-estimates single-point context when reopening a legacy agy-acp multi-tool turn', async () => {
    const env = await setup(false, 0, 'off', {
      beforeOpen: (manager) => {
        manager.appendMessage({
          role: 'user',
          content: 'Inspect the plugin market architecture',
          timestamp: 100,
        });
        for (let i = 1; i <= 15; i += 1) {
          const callId = `legacy-call-${i}`;
          const toolAssistant = fauxAssistantMessage(
            fauxToolCall('read', { path: `src/file-${i}.ts` }, { id: callId }),
            { stopReason: 'toolUse' }
          );
          toolAssistant.api = AGY_API_ID;
          toolAssistant.provider = AGY_RUNTIME_PROVIDER_ID;
          toolAssistant.model = 'gemini-4-carbon';
          toolAssistant.usage = {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          };
          manager.appendMessage(toolAssistant);
          manager.appendMessage({
            role: 'toolResult',
            toolCallId: callId,
            toolName: 'read',
            content: [{ type: 'text', text: 'file contents '.repeat(50) }],
            isError: false,
            timestamp: 100 + i,
          });
        }
        const finalAssistant = fauxAssistantMessage('Here is how the plugin market works.', {
          stopReason: 'stop',
        });
        finalAssistant.api = AGY_API_ID;
        finalAssistant.provider = AGY_RUNTIME_PROVIDER_ID;
        finalAssistant.model = 'gemini-4-carbon';
        finalAssistant.usage = {
          input: 104_000,
          output: 8_300,
          cacheRead: 920_000,
          cacheWrite: 0,
          totalTokens: 1_032_300,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
        manager.appendMessage(finalAssistant);
      },
    });

    const healedTokens = env.latest().context.tokens;
    expect(healedTokens).not.toBeNull();
    expect(healedTokens ?? 0).toBeGreaterThan(0);
    expect(healedTokens ?? 0).toBeLessThan(200_000);
  });

  it('keeps non-agy-acp provider context tokens untouched', async () => {
    const env = await setup(true);
    expect(env.latest().context.tokens).toBe(9020);
  });
});

describe('agy-acp compaction disabled guard', () => {
  it('keeps autoCompactionEnabled off on fallBack() while disabled and syncs when switching models', async () => {
    let disabled = true;
    const env = await setup(false, 0, 'magic-context', {
      compactionDisabled: () => disabled,
    });
    expect(env.session.autoCompactionEnabled).toBe(false);
    expect(env.latest()).toMatchObject({
      configuredStrategy: 'magic-context',
      effectiveStrategy: 'off',
    });
    expect(env.latest().context.compactionThresholdTokens).toBeUndefined();

    // 禁用期间触发 Magic 回退，绝不能打开 SDK 自动压缩
    env.recovery.fallBack();
    expect(env.session.autoCompactionEnabled).toBe(false);
    expect(env.latest()).toMatchObject({
      configuredStrategy: 'magic-context',
      effectiveStrategy: 'off',
    });
    expect(env.latest().context.compactionThresholdTokens).toBeUndefined();

    // 切换回普通模型后应按回退后的 native 策略开启自动压缩
    disabled = false;
    env.recovery.syncAutoCompaction();
    env.recovery.publish();
    expect(env.session.autoCompactionEnabled).toBe(true);
    expect(env.latest()).toMatchObject({
      configuredStrategy: 'magic-context',
      effectiveStrategy: 'native',
      context: { compactionThresholdTokens: 8000 },
    });

    // 再切回 agy-acp 时再次关闭
    disabled = true;
    env.recovery.syncAutoCompaction();
    env.recovery.publish();
    expect(env.session.autoCompactionEnabled).toBe(false);
    expect(env.latest().effectiveStrategy).toBe('off');
    expect(env.latest().context.compactionThresholdTokens).toBeUndefined();
  });

  it('rejects manual compact() when compactionDisabled is true, after the busy check', async () => {
    const env = await setup(false, 0, 'native', {
      compactionDisabled: () => true,
    });
    const compact = vi.spyOn(env.session, 'compact');
    await expect(env.recovery.compact()).rejects.toThrow(
      'agy-acp does not support context compaction'
    );
    expect(compact).not.toHaveBeenCalled();

    const busy = await setup(false, 0, 'native', {
      compactionDisabled: () => true,
      beforeOpen: legacyLock({}),
    });
    await expect(busy.recovery.compact()).rejects.toThrow('busy');
  });

  it('clears legacy recovery lock on retryCompaction() without calling magicReady or compact', async () => {
    const magicReady = vi.fn(() => new AbortController().signal);
    const env = await setup(false, 0, 'magic-context', {
      compactionDisabled: () => true,
      magicReady: () => magicReady(),
      beforeOpen: legacyLock({ pending: ['queued-on-agy'] }),
    });
    const compact = vi.spyOn(env.session, 'compact');
    env.faux.setResponses([fauxAssistantMessage('resumed after legacy lock')]);
    await env.recovery.retryCompaction();
    expect(magicReady).not.toHaveBeenCalled();
    expect(compact).not.toHaveBeenCalled();
    expect(env.latest()).toMatchObject({ recoveryRequired: false, pendingPromptCount: 0 });
    expect(usersIn(env.manager, 'queued-on-agy')).toHaveLength(1);
  });

  it('ignores sdk-cancelled compaction events without stopping turn or emitting error when disabled', async () => {
    const env = await setup(false, 0, 'native', {
      compactionDisabled: () => true,
    });
    const startedAt = Date.now();
    env.recovery.onEvent({
      seq: 1,
      type: 'compaction',
      state: {
        operationId: 'op-agy-guard',
        reason: 'overflow',
        phase: 'running',
        startedAt,
        deadlineAt: startedAt + 30_000,
        attempt: 1,
        maxAttempts: 1,
      },
    });
    env.recovery.onEvent({
      seq: 2,
      type: 'compaction',
      state: {
        operationId: 'op-agy-guard',
        reason: 'overflow',
        phase: 'cancelled',
        cancelSource: 'sdk',
        startedAt,
        endedAt: startedAt + 10,
        durationMs: 10,
        deadlineAt: startedAt + 30_000,
        attempt: 1,
        maxAttempts: 1,
      },
    });
    expect(env.events.some((e) => e.type === 'error')).toBe(false);
    env.faux.setResponses([fauxAssistantMessage('turn continues')]);
    await env.recovery.prompt('still works');
    expect(env.faux.state.callCount).toBe(1);
  });

  it('createCompactionChainExtension cancels session_before_compact for agy-acp even when inactive', async () => {
    let handler: ((event: unknown) => Promise<unknown>) | undefined;
    const ext = createCompactionChainExtension({
      getModel: () => ({ model: { api: AGY_API_ID } }) as unknown as ResolvedModel,
      getSessionManager: () => SessionManager.inMemory(),
      active: () => false,
    });
    const factory = typeof ext === 'function' ? ext : ext.factory;
    factory({
      on: (event: string, fn: (event: unknown) => Promise<unknown>) => {
        if (event === 'session_before_compact') handler = fn;
        return () => {};
      },
    } as never);
    expect(handler).toBeDefined();
    await expect(
      handler?.({ preparation: {}, signal: new AbortController().signal })
    ).resolves.toEqual({ cancel: true });
  });
});
