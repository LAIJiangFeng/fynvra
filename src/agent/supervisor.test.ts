import type {
  ApprovalGateRequest,
  ApprovalDecision as RuntimeApprovalDecision,
  ApprovalKind as RuntimeApprovalKind,
} from '@fynvra/agent-runtime';
import type { ApprovalMode, FynvraSessionEvent, FynvraSessionEventBody, Role } from '@fynvra/core';
import type {
  AgentWorkerEvent,
  ModelQuery,
  ResolvedModelSpec,
  SessionIdentity,
  SpawnSessionSpec,
} from '@shared/types/agent';
import type {
  ApprovalDecision,
  ApprovalKind,
  ChatImage,
  ModelThinkingCapability,
} from '@shared/types/chat';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  type OpenSession,
  type OpenSessionInput,
  SessionSupervisor,
  type SupervisedSession,
  type SupervisorOptions,
} from './supervisor';

/**
 * 可脚本化的假会话，事件由测试手动发出。prompt 的时序与 pi 一致：空闲时开始一轮，
 * 直到 agent_settled 才 resolve；运行中到达的 prompt 只排队、立即 resolve。
 */
class FakeSession implements SupervisedSession {
  warnings: string[] = [];
  prompts: string[] = [];
  /** 每次 prompt 带的图片，与 prompts 一一对应（没带时为 undefined） */
  promptImages: (ChatImage[] | undefined)[] = [];
  steers: string[] = [];
  /** 每次 steer 带的图片，与 steers 一一对应（没带时为 undefined） */
  steerImages: (ChatImage[] | undefined)[] = [];
  retryCompaction = vi.fn(async () => {});
  compact = vi.fn(async () => {});
  takeBackQueued = vi.fn(async () => ['queued']);
  aborts = 0;
  disposals = 0;
  idle = true;
  models: ResolvedModelSpec[] = [];
  approvalModes: ApprovalMode[] = [];
  /** 回合开始前的校验（抛错模拟缺 API key 等） */
  promptImpl: (text: string) => Promise<void> = async () => {};
  /** 换模型（抛错模拟注册 / 鉴权失败，挂起模拟慢的注册） */
  setModelImpl: (spec: ResolvedModelSpec) => Promise<void> = async () => {};
  /** 换审批档位（抛错模拟会话没有审批门） */
  setApprovalModeImpl: (mode: ApprovalMode) => void = () => {};
  #listener: ((event: FynvraSessionEvent) => void) | undefined;
  #seq = 0;
  #settleRun: (() => void) | undefined;

  subscribe(listener: (event: FynvraSessionEvent) => void) {
    this.#listener = listener;
    return {
      unsubscribe: () => {
        this.#listener = undefined;
      },
      emit: (event: FynvraSessionEventBody) => this.emit(event),
    };
  }

  emit(event: FynvraSessionEventBody): void {
    this.#seq += 1;
    if (event.type === 'agent_settled') this.idle = true;
    this.#listener?.({ ...event, seq: this.#seq } as FynvraSessionEvent);
    if (event.type === 'agent_settled') {
      this.#settleRun?.();
      this.#settleRun = undefined;
    }
  }

  async prompt(text: string, images?: ChatImage[]): Promise<void> {
    this.prompts.push(text);
    this.promptImages.push(images);
    await this.promptImpl(text);
    if (!this.idle) return;
    this.idle = false;
    await new Promise<void>((resolve) => {
      this.#settleRun = resolve;
    });
  }

  async steer(text: string, images?: ChatImage[]): Promise<void> {
    this.steers.push(text);
    this.steerImages.push(images);
  }

  async setModel(spec: ResolvedModelSpec): Promise<void> {
    await this.setModelImpl(spec);
    this.models.push(spec);
  }

  setApprovalMode(mode: ApprovalMode): void {
    this.setApprovalModeImpl(mode);
    this.approvalModes.push(mode);
  }

  async abort(): Promise<void> {
    this.aborts += 1;
    if (!this.idle) this.emit({ type: 'agent_settled', aborted: true });
  }

  isIdle(): boolean {
    return this.idle;
  }

  async dispose(): Promise<void> {
    this.disposals += 1;
  }
}

const workerRole: Role = {
  id: 'worker',
  name: 'Worker',
  skillIds: [],
  mcpServerIds: [],
  tools: 'all',
  approvalMode: 'auto-edits',
};
const orchestratorRole: Role = { ...workerRole, id: 'orchestrator', tools: 'orchestrator' };

function spec(patch: Partial<SpawnSessionSpec> = {}): SpawnSessionSpec {
  return {
    role: workerRole,
    cwd: '/repo',
    sessionFile: '/data/agent/sessions/s1.jsonl',
    model: { providerId: 'anthropic', api: 'anthropic-messages', modelId: 'm', apiKey: 'k' },
    skills: [],
    mcpServers: [],
    worker: false,
    roles: [],
    ...patch,
  };
}

const id1: SessionIdentity = { sessionId: 's1', generation: 1 };

/** 让排队的微任务 / 已 resolve 的 promise 回调跑完 */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function setup(
  open?: OpenSession,
  describeModels?: (queries: ModelQuery[]) => Promise<ModelThinkingCapability[]>
) {
  const posted: AgentWorkerEvent[] = [];
  const sessions: FakeSession[] = [];
  const inputs: OpenSessionInput[] = [];
  const supervisor = new SessionSupervisor({
    post: (event) => posted.push(event),
    ...(describeModels ? { describeModels } : {}),
    openSession:
      open ??
      (async (input) => {
        inputs.push(input);
        const session = new FakeSession();
        sessions.push(session);
        return session;
      }),
    approvalTimeoutMs: 1_000,
  });
  const of = <T extends AgentWorkerEvent['type']>(type: T) =>
    posted.filter((event): event is Extract<AgentWorkerEvent, { type: T }> => event.type === type);
  return { posted, sessions, inputs, supervisor, of };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('SessionSupervisor compaction recovery', () => {
  it('does not start a queued recovery when Stop arrives while the original session is opening', async () => {
    const opening = Promise.withResolvers<SupervisedSession>();
    const session = new FakeSession();
    const env = setup(() => opening.promise);
    env.supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    env.supervisor.handle({ type: 'retry-compaction', identity: id1, requestId: 'cancelled' });
    env.supervisor.handle({ type: 'abort', identity: id1 });
    opening.resolve(session);
    await settle();
    expect(session.retryCompaction).not.toHaveBeenCalled();
    expect(session.aborts).toBe(1);
    expect(env.of('compaction-recovery-result')).toMatchObject([
      {
        requestId: 'cancelled',
        result: { ok: false, error: 'Compaction recovery was cancelled.' },
      },
    ]);
    await env.supervisor.shutdown();
  });
  it('settles manual failures and recognizes a resumed pending user turn without another IPC prompt', async () => {
    const env = setup();
    env.supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    await settle();
    const session = env.sessions[0];
    if (!session) throw new Error('missing session');
    session.retryCompaction.mockRejectedValueOnce(new Error('compaction failed'));
    env.supervisor.handle({ type: 'retry-compaction', identity: id1, requestId: 'failed' });
    await settle();
    expect(env.of('session-status').at(-1)?.status).toBe('error');
    expect(env.of('session-event').at(-1)?.event).toMatchObject({
      type: 'error',
      source: 'compaction',
    });
    env.supervisor.handle({ type: 'retry-compaction', identity: id1, requestId: 'success' });
    await settle();
    expect(env.of('session-status').at(-1)?.status).toBe('idle');
    session.emit({ type: 'message_end', role: 'user', text: 'retained input' });
    expect(env.of('session-status').at(-1)?.status).toBe('running');
    session.emit({ type: 'agent_settled', aborted: false });
    expect(env.of('session-status').at(-1)?.status).toBe('idle');
    env.supervisor.handle({
      type: 'retry-compaction',
      identity: { ...id1, generation: 0 },
      requestId: 'stale',
    });
    await settle();
    expect(session.retryCompaction).toHaveBeenCalledTimes(2);
    await env.supervisor.shutdown();
  });
  it('runs a manual compaction on an idle session and reports the result', async () => {
    const env = setup();
    env.supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    await settle();
    const session = env.sessions[0];
    if (!session) throw new Error('missing session');
    env.supervisor.handle({ type: 'compact', identity: id1, requestId: 'ok' });
    await settle();
    expect(session.compact).toHaveBeenCalledTimes(1);
    expect(env.of('session-status').at(-1)?.status).toBe('idle');
    session.compact.mockRejectedValueOnce(new Error('compaction failed'));
    env.supervisor.handle({ type: 'compact', identity: id1, requestId: 'failed' });
    await settle();
    expect(env.of('session-status').at(-1)?.status).toBe('error');
    session.idle = false;
    env.supervisor.handle({ type: 'compact', identity: id1, requestId: 'busy' });
    await settle();
    expect(session.compact).toHaveBeenCalledTimes(2);
    expect(env.of('compaction-recovery-result')).toMatchObject([
      { requestId: 'ok', result: { ok: true } },
      { requestId: 'failed', result: { ok: false, error: 'compaction failed' } },
      { requestId: 'busy', result: { ok: false } },
    ]);
    await env.supervisor.shutdown();
  });
  it('takes back queued inputs and rejects a stale generation', async () => {
    const env = setup();
    env.supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    await settle();
    env.supervisor.handle({ type: 'take-back-queued', identity: id1, requestId: 'ok' });
    env.supervisor.handle({
      type: 'take-back-queued',
      identity: { ...id1, generation: 0 },
      requestId: 'stale',
    });
    await settle();
    expect(env.sessions[0]?.takeBackQueued).toHaveBeenCalledTimes(1);
    expect(env.of('queue-taken-back')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ requestId: 'ok', result: { ok: true, texts: ['queued'] } }),
        expect.objectContaining({
          requestId: 'stale',
          result: expect.objectContaining({ ok: false }),
        }),
      ])
    );
    await env.supervisor.shutdown();
  });
});

describe('SessionSupervisor spawn and prompt', () => {
  it('一次停止使打开期间等待的 prompt 和 steer 失效，下一轮仍可用', async () => {
    const opening = Promise.withResolvers<SupervisedSession>();
    const session = new FakeSession();
    const env = setup(() => opening.promise);
    env.supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    env.supervisor.handle({ type: 'prompt', identity: id1, text: '旧轮' });
    env.supervisor.handle({ type: 'steer', identity: id1, text: '旧轮跟随' });
    env.supervisor.handle({ type: 'abort', identity: id1 });
    opening.resolve(session);
    await settle();
    expect(session.prompts).toEqual([]);
    expect(session.steers).toEqual([]);
    expect(env.of('session-event').map(({ event }) => event)).toContainEqual(
      expect.objectContaining({ type: 'agent_settled', aborted: true })
    );
    env.supervisor.handle({ type: 'prompt', identity: id1, text: '新轮' });
    await settle();
    expect(session.prompts).toEqual(['新轮']);
    await env.supervisor.shutdown();
  });

  it('queues a prompt behind a slow spawn and reports running', async () => {
    let finishOpen: (session: FakeSession) => void = () => {};
    const session = new FakeSession();
    const { supervisor, of } = setup(
      () =>
        new Promise((resolve) => {
          finishOpen = resolve;
        })
    );
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    supervisor.handle({ type: 'prompt', identity: id1, text: 'Fix the build' });
    await settle();
    expect(session.prompts).toEqual([]);

    finishOpen(session);
    await settle();
    expect(session.prompts).toEqual(['Fix the build']);
    expect(of('session-status')).toEqual([
      { type: 'session-status', identity: id1, status: 'running' },
    ]);
  });

  it('forwards normalized events with identity and seq, and settles to idle', async () => {
    const { supervisor, sessions, of } = setup();
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    supervisor.handle({ type: 'prompt', identity: id1, text: 'hi' });
    await settle();
    const session = sessions[0] as FakeSession;
    session.emit({ type: 'text_delta', delta: 'Hel' });
    session.emit({ type: 'message_end', role: 'assistant', text: 'Hello' });
    session.emit({ type: 'agent_settled', aborted: false });

    expect(of('session-event')).toEqual([
      {
        type: 'session-event',
        identity: id1,
        seq: 1,
        event: { type: 'text_delta', delta: 'Hel', seq: 1 },
      },
      {
        type: 'session-event',
        identity: id1,
        seq: 2,
        event: { type: 'message_end', role: 'assistant', text: 'Hello', seq: 2 },
      },
      {
        type: 'session-event',
        identity: id1,
        seq: 3,
        event: { type: 'agent_settled', aborted: false, seq: 3 },
      },
    ]);
    expect(of('session-status').map((event) => event.status)).toEqual(['running', 'idle']);
  });

  it('reports error after a run that produced an error event', async () => {
    const { supervisor, sessions, of } = setup();
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    supervisor.handle({ type: 'prompt', identity: id1, text: 'hi' });
    await settle();
    const session = sessions[0] as FakeSession;
    session.emit({ type: 'error', source: 'model', message: '401 invalid x-api-key' });
    session.emit({ type: 'agent_settled', aborted: false });
    expect(of('session-status').map((event) => event.status)).toEqual(['running', 'error']);

    // 下一轮重新开始计算
    supervisor.handle({ type: 'prompt', identity: id1, text: 'again' });
    await settle();
    session.emit({ type: 'agent_settled', aborted: false });
    expect(of('session-status').map((event) => event.status)).toEqual([
      'running',
      'error',
      'running',
      'idle',
    ]);
  });

  it('turns a prompt that fails before the run into an error event and status', async () => {
    const { supervisor, sessions, of } = setup();
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    await settle();
    (sessions[0] as FakeSession).promptImpl = async () => {
      throw new Error('No API key found for provider');
    };
    supervisor.handle({ type: 'prompt', identity: id1, text: 'hi' });
    await settle();
    expect(of('session-event').map((event) => event.event)).toEqual([
      { type: 'error', source: 'host', message: 'No API key found for provider', seq: 1 },
    ]);
    expect(of('session-status').map((event) => event.status)).toEqual(['running', 'error']);
  });

  it('logs session warnings', async () => {
    const session = new FakeSession();
    session.warnings = ['skill: path does not exist (C:\\skills\\x)'];
    const { supervisor, of } = setup(async () => session);
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    await settle();
    expect(of('log')).toEqual([
      {
        type: 'log',
        level: 'warn',
        message: 'session s1: skill: path does not exist (C:\\skills\\x)',
      },
    ]);
  });

  it('reports a failed spawn as fatal and keeps reporting the session as missing', async () => {
    const { supervisor, of } = setup(async () => {
      throw new Error('no base URL');
    });
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    supervisor.handle({ type: 'prompt', identity: id1, text: 'hi' });
    await settle();
    expect(of('session-error')).toEqual([
      {
        type: 'session-error',
        identity: id1,
        error: 'failed to start the session: no base URL',
        fatal: true,
      },
    ]);
    supervisor.handle({ type: 'prompt', identity: id1, text: 'again' });
    expect(of('session-error').at(-1)).toMatchObject({
      fatal: true,
      error: expect.stringMatching(/not running/),
    });
  });

  it('hands the images of a prompt to the session, also when it queues behind a running turn', async () => {
    const screenshot: ChatImage = { data: 'iVBORw0KGgo=', mimeType: 'image/png' };
    const photo: ChatImage = { data: '/9j/4AAQ', mimeType: 'image/jpeg' };
    const { supervisor, sessions } = setup();
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    supervisor.handle({ type: 'prompt', identity: id1, text: '', images: [screenshot] });
    await settle();
    const session = sessions[0] as FakeSession;
    expect(session.prompts).toEqual(['']);
    expect(session.promptImages).toEqual([[screenshot]]);

    supervisor.handle({ type: 'prompt', identity: id1, text: 'and this one', images: [photo] });
    supervisor.handle({ type: 'prompt', identity: id1, text: 'text only' });
    supervisor.handle({ type: 'steer', identity: id1, text: 'steer text only' });
    supervisor.handle({ type: 'steer', identity: id1, text: 'steer this', images: [photo] });
    await settle();
    expect(session.prompts).toEqual(['', 'and this one', 'text only']);
    expect(session.promptImages).toEqual([[screenshot], [photo], undefined]);
    expect(session.steers).toEqual(['steer text only', 'steer this']);
    expect(session.steerImages).toEqual([undefined, [photo]]);
  });

  it('runs steer as steer while busy and as a prompt while idle', async () => {
    const { supervisor, sessions } = setup();
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    supervisor.handle({ type: 'steer', identity: id1, text: 'start here' });
    await settle();
    const session = sessions[0] as FakeSession;
    expect(session.prompts).toEqual(['start here']);
    supervisor.handle({ type: 'steer', identity: id1, text: 'also check docs' });
    supervisor.handle({ type: 'prompt', identity: id1, text: 'then summarize' });
    await settle();
    expect(session.steers).toEqual(['also check docs']);
    expect(session.prompts).toEqual(['start here', 'then summarize']);
  });

  it('aborts the run and settles to idle', async () => {
    const { supervisor, sessions, of } = setup();
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    supervisor.handle({ type: 'prompt', identity: id1, text: 'long task' });
    await settle();
    const session = sessions[0] as FakeSession;
    supervisor.handle({ type: 'abort', identity: id1 });
    await settle();
    expect(session.aborts).toBe(1);
    expect(of('session-status').map((event) => event.status)).toEqual(['running', 'idle']);
  });
});

describe('SessionSupervisor generations and lifecycle', () => {
  it('drops commands of an older generation and ignores a spawn that is not newer', async () => {
    const { supervisor, sessions, of } = setup();
    const id2 = { ...id1, generation: 2 };
    supervisor.handle({ type: 'spawn-session', identity: id2, spec: spec() });
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    supervisor.handle({ type: 'spawn-session', identity: id2, spec: spec() });
    supervisor.handle({ type: 'prompt', identity: id1, text: 'stale' });
    await settle();
    expect(sessions).toHaveLength(1);
    expect((sessions[0] as FakeSession).prompts).toEqual([]);
    expect(of('session-error')).toEqual([]);
    expect(of('log').map((event) => event.message)).toEqual([
      expect.stringContaining('generation 1 is not newer than 2'),
      expect.stringContaining('generation 2 is not newer than 2'),
      expect.stringContaining('dropped stale prompt'),
    ]);
  });

  it('replaces the session when a newer generation is spawned', async () => {
    const { supervisor, sessions, of } = setup();
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    await settle();
    const first = sessions[0] as FakeSession;
    supervisor.handle({ type: 'spawn-session', identity: { ...id1, generation: 2 }, spec: spec() });
    await settle();
    expect(first.disposals).toBe(1);
    first.emit({ type: 'text_delta', delta: 'late' });
    expect(of('session-event')).toEqual([]);
    expect(sessions).toHaveLength(2);
  });

  it('disposes a session, fails its pending host calls, and forgets it', async () => {
    const { supervisor, sessions, inputs, of } = setup();
    supervisor.handle({
      type: 'spawn-session',
      identity: id1,
      spec: spec({ role: orchestratorRole }),
    });
    await settle();
    const call = inputs[0]?.host?.listWorkers();
    supervisor.handle({ type: 'dispose-session', identity: id1 });
    await settle();
    await expect(call).resolves.toEqual({ ok: false, error: 'the session was closed' });
    expect((sessions[0] as FakeSession).disposals).toBe(1);
    supervisor.handle({ type: 'prompt', identity: id1, text: 'hi' });
    expect(of('session-error').at(-1)).toMatchObject({ fatal: true });
  });

  it.each([true, false])(
    'acks dispose-session only after dispose() settles (throws: %s)',
    async (throws) => {
      const { supervisor, sessions, of } = setup();
      supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
      await settle();
      const gate = Promise.withResolvers<void>();
      (sessions[0] as FakeSession).dispose = () => gate.promise;
      supervisor.handle({ type: 'dispose-session', identity: id1 });
      await settle();
      expect(of('session-disposed')).toEqual([]);
      const identity = { ...id1, generation: 2 };
      supervisor.handle({ type: 'spawn-session', identity, spec: spec() });
      supervisor.handle({ type: 'prompt', identity, text: '退回反馈' });
      await settle();
      expect(sessions).toHaveLength(1);
      if (throws) gate.reject(new Error('locked'));
      else gate.resolve();
      await settle();
      expect(sessions[1]?.prompts).toEqual(['退回反馈']);
      expect(of('session-disposed')).toEqual([{ type: 'session-disposed', identity: id1 }]);
    }
  );

  it('acks dispose-session at once for an unknown or stale identity', async () => {
    const { supervisor, sessions, of } = setup();
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    await settle();
    const stale = { ...id1, generation: id1.generation + 1 };
    supervisor.handle({ type: 'dispose-session', identity: stale });
    await settle();
    expect(of('session-disposed')).toEqual([{ type: 'session-disposed', identity: stale }]);
    expect((sessions[0] as FakeSession).disposals).toBe(0);
  });

  it('disposes a session that finishes opening after it was closed', async () => {
    let finishOpen: (session: FakeSession) => void = () => {};
    const session = new FakeSession();
    const { supervisor, of } = setup(
      () =>
        new Promise((resolve) => {
          finishOpen = resolve;
        })
    );
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    supervisor.handle({ type: 'dispose-session', identity: id1 });
    finishOpen(session);
    await settle();
    expect(session.disposals).toBe(1);
    session.emit({ type: 'text_delta', delta: 'x' });
    expect(of('session-event')).toEqual([]);
  });

  it('shuts down every session and ignores later commands', async () => {
    const { supervisor, sessions, of } = setup();
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    supervisor.handle({
      type: 'spawn-session',
      identity: { sessionId: 's2', generation: 1 },
      spec: spec(),
    });
    await settle();
    await supervisor.shutdown();
    expect(sessions.map((session) => session.disposals)).toEqual([1, 1]);
    supervisor.handle({
      type: 'spawn-session',
      identity: { sessionId: 's3', generation: 1 },
      spec: spec(),
    });
    await settle();
    expect(sessions).toHaveLength(2);
    expect(of('log').at(-1)?.message).toContain('shutting down');
  });
});

describe('SessionSupervisor hosts', () => {
  it('gives only orchestrator-policy roles an orchestration host', async () => {
    const { supervisor, inputs } = setup();
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    supervisor.handle({
      type: 'spawn-session',
      identity: { sessionId: 's2', generation: 1 },
      spec: spec({ role: orchestratorRole }),
    });
    await settle();
    expect(inputs.map((input) => [input.host !== null, input.workerHost !== null])).toEqual([
      [false, false],
      [true, false],
    ]);
  });

  it('round-trips a worker tool call through host-invoke and host-result', async () => {
    const { supervisor, inputs, of } = setup();
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec({ worker: true }) });
    await settle();
    const report = inputs[0]?.workerHost?.reportDone('succeeded', 'all green', ['a.ts']);
    const invoke = of('host-invoke')[0];
    expect(invoke).toEqual({
      type: 'host-invoke',
      identity: id1,
      callId: '1',
      kind: 'worker',
      method: 'reportDone',
      input: { outcome: 'succeeded', summary: 'all green', filesModified: ['a.ts'] },
    });
    supervisor.handle({ type: 'host-result', identity: id1, callId: '1', result: { ok: true } });
    await expect(report).resolves.toEqual({ ok: true });
  });

  it('logs a host-result that no call is waiting for', () => {
    const { supervisor, of } = setup();
    supervisor.handle({ type: 'host-result', identity: id1, callId: '5', result: { ok: true } });
    expect(of('log')[0]?.message).toContain('dropped host-result 5');
  });
});

describe('SessionSupervisor approvals', () => {
  const gateRequest = (patch: Partial<ApprovalGateRequest> = {}): ApprovalGateRequest => ({
    toolCallId: 'call-1',
    toolName: 'bash',
    kind: 'command',
    title: 'bash',
    detail: 'rm -rf build',
    args: { command: 'rm -rf build' },
    protectedAction: 'rm -rf',
    expiresAt: 1_700_000_600_000,
    ...patch,
  });

  /** 会话已 spawn 并在跑一轮；返回工厂交给会话的审批通道 */
  async function running() {
    const env = setup();
    env.supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    env.supervisor.handle({ type: 'prompt', identity: id1, text: 'hi' });
    await settle();
    const approval = env.inputs[0]?.approval;
    if (!approval) throw new Error('the session factory got no approval channel');
    return { ...env, approval };
  }

  it('hands every session an approval channel with the worker timeout', async () => {
    const { approval } = await running();
    expect(approval.timeoutMs).toBe(1_000);
  });

  it('announces the request to Main, then emits approval_request, and waits for the answer', async () => {
    const { supervisor, approval, posted, of } = await running();
    const decision = approval.request(gateRequest(), new AbortController().signal);

    const announced = of('approval-request');
    expect(announced).toEqual([
      {
        type: 'approval-request',
        identity: id1,
        request: {
          requestId: expect.any(String),
          toolCallId: 'call-1',
          toolName: 'bash',
          kind: 'command',
          title: 'bash',
          detail: 'rm -rf build',
          protectedAction: 'rm -rf',
          expiresAt: 1_700_000_600_000,
        },
      },
    ]);
    const requestId = announced[0]?.request.requestId ?? '';
    const event = of('session-event').at(-1);
    expect(event?.event).toMatchObject({
      type: 'approval_request',
      requestId,
      toolCallId: 'call-1',
      toolName: 'bash',
      args: { command: 'rm -rf build' },
      reason: 'protected action: rm -rf',
    });
    // Main 先记下待审批（推审批条），时间线事件随后到达
    expect(posted.indexOf(announced[0] as AgentWorkerEvent)).toBeLessThan(
      posted.indexOf(event as AgentWorkerEvent)
    );
    expect(of('session-status').map((status) => status.status)).toEqual([
      'running',
      'waiting-approval',
    ]);

    supervisor.handle({
      type: 'respond-approval',
      identity: { ...id1, generation: 2 },
      requestId,
      decision: 'allow',
    });
    supervisor.handle({ type: 'respond-approval', identity: id1, requestId, decision: 'allow' });
    await expect(decision).resolves.toBe('allow');
    expect(of('session-status').map((status) => status.status)).toEqual([
      'running',
      'waiting-approval',
      'running',
    ]);
    expect(of('log').map((log) => log.message)).toEqual([
      expect.stringContaining(`no pending approval ${requestId}`),
    ]);
  });

  it('leaves out the reason when no protected action was hit', async () => {
    const { approval, of } = await running();
    void approval.request(
      gateRequest({ protectedAction: undefined }),
      new AbortController().signal
    );
    expect(of('approval-request')[0]?.request).not.toHaveProperty('protectedAction');
    expect(of('session-event').at(-1)?.event).not.toHaveProperty('reason');
  });

  it('drops the pending request when the gate withdraws it', async () => {
    const { supervisor, approval, of } = await running();
    const withdraw = new AbortController();
    const decision = approval.request(gateRequest(), withdraw.signal);
    withdraw.abort();
    await expect(decision).resolves.toBe('deny');
    const requestId = of('approval-request')[0]?.request.requestId ?? '';
    supervisor.handle({ type: 'respond-approval', identity: id1, requestId, decision: 'allow' });
    expect(of('log').at(-1)?.message).toContain(`no pending approval ${requestId}`);
    expect(of('session-status').at(-1)?.status).toBe('running');
  });

  it('denies without asking when the gate has already given up', async () => {
    const { approval, of } = await running();
    const withdraw = new AbortController();
    withdraw.abort();
    await expect(approval.request(gateRequest(), withdraw.signal)).resolves.toBe('deny');
    expect(of('approval-request')).toEqual([]);
  });

  it('denies a pending request when the run is aborted', async () => {
    const { supervisor, approval, of } = await running();
    const decision = approval.request(gateRequest(), new AbortController().signal);
    const requestId = of('approval-request')[0]?.request.requestId ?? '';
    supervisor.handle({ type: 'abort', identity: id1 });
    supervisor.handle({ type: 'respond-approval', identity: id1, requestId, decision: 'allow' });
    await expect(decision).resolves.toBe('deny');
  });

  it.each(['abort', 'settled', 'generation'] as const)(
    'denies an answered request if %s invalidates its continuation',
    async (ending) => {
      const { supervisor, approval, sessions, of } = await running();
      const decision = approval.request(gateRequest(), new AbortController().signal);
      const requestId = of('approval-request')[0]?.request.requestId ?? '';
      supervisor.handle({
        type: 'respond-approval',
        identity: id1,
        requestId,
        decision: 'allowSession',
      });
      if (ending === 'abort') supervisor.handle({ type: 'abort', identity: id1 });
      else if (ending === 'settled') sessions[0]?.emit({ type: 'agent_settled', aborted: false });
      else
        supervisor.handle({
          type: 'spawn-session',
          identity: { ...id1, generation: 2 },
          spec: spec(),
        });
      await expect(decision).resolves.toBe('deny');
    }
  );

  it('denies a pending request when the session is disposed', async () => {
    const { supervisor, approval } = await running();
    const decision = approval.request(gateRequest(), new AbortController().signal);
    supervisor.handle({ type: 'dispose-session', identity: id1 });
    await expect(decision).resolves.toBe('deny');
  });

  it('denies a pending request when the turn settles', async () => {
    const { approval, sessions } = await running();
    const decision = approval.request(gateRequest(), new AbortController().signal);
    sessions[0]?.emit({ type: 'agent_settled', aborted: false });
    await expect(decision).resolves.toBe('deny');
  });

  it.each(['timer', 'late-response'] as const)('denies an expired approval via %s', async (via) => {
    const { supervisor, approval, of } = await running();
    vi.useFakeTimers();
    const decision = approval.request(gateRequest(), new AbortController().signal);
    if (via === 'timer') await vi.advanceTimersByTimeAsync(1_000);
    else {
      // Move the clock without running the timer: an overdue allow must still fail closed.
      vi.setSystemTime(Date.now() + 1_000);
      supervisor.handle({
        type: 'respond-approval',
        identity: id1,
        requestId: of('approval-request')[0]?.request.requestId ?? '',
        decision: 'allow',
      });
    }
    await expect(decision).resolves.toBe('deny');
  });

  it('denies requests for sessions it does not hold', async () => {
    const { supervisor } = setup();
    await expect(supervisor.requestApproval(id1, gateRequest())).resolves.toBe('deny');
  });

  it('uses the same approval kinds and decisions as the Renderer contract', () => {
    expectTypeOf<RuntimeApprovalKind>().toEqualTypeOf<ApprovalKind>();
    expectTypeOf<RuntimeApprovalDecision>().toEqualTypeOf<ApprovalDecision>();
  });
});

describe('SessionSupervisor model switch', () => {
  const modelB: ResolvedModelSpec = {
    providerId: 'fynvra-b',
    api: 'openai-responses',
    modelId: 'gpt-5.5',
    apiKey: 'k-b',
    thinking: 'xhigh',
  };

  async function idleSession() {
    const env = setup();
    env.supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    await settle();
    return { ...env, session: env.sessions[0] as FakeSession };
  }

  it('hands set-model to the pi session without touching the status', async () => {
    const { supervisor, session, of } = await idleSession();
    supervisor.handle({ type: 'set-model', identity: id1, model: modelB });
    await settle();
    expect(session.models).toEqual([modelB]);
    expect(of('session-status')).toEqual([]);
    expect(of('session-error')).toEqual([]);
  });

  it('switches before a prompt that arrives after set-model, even while the switch is slow', async () => {
    const { supervisor, session } = await idleSession();
    let finishSwitch: () => void = () => {};
    session.setModelImpl = () =>
      new Promise<void>((resolve) => {
        finishSwitch = resolve;
      });
    supervisor.handle({ type: 'set-model', identity: id1, model: modelB });
    supervisor.handle({ type: 'prompt', identity: id1, text: 'use the new model' });
    await settle();
    expect(session.prompts).toEqual([]);

    finishSwitch();
    await settle();
    expect(session.models).toEqual([modelB]);
    expect(session.prompts).toEqual(['use the new model']);
  });

  it('queues set-model behind a slow spawn', async () => {
    let finishOpen: (session: FakeSession) => void = () => {};
    const session = new FakeSession();
    const { supervisor } = setup(
      () =>
        new Promise((resolve) => {
          finishOpen = resolve;
        })
    );
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    supervisor.handle({ type: 'set-model', identity: id1, model: modelB });
    await settle();
    finishOpen(session);
    await settle();
    expect(session.models).toEqual([modelB]);
  });

  it('clears an error status after a successful switch', async () => {
    const { supervisor, session, of } = await idleSession();
    supervisor.handle({ type: 'prompt', identity: id1, text: 'hi' });
    await settle();
    session.emit({ type: 'error', source: 'model', message: '401 invalid key' });
    session.emit({ type: 'agent_settled', aborted: false });
    await settle();
    supervisor.handle({ type: 'set-model', identity: id1, model: modelB });
    await settle();
    expect(of('session-status').map((event) => event.status)).toEqual(['running', 'error', 'idle']);
  });

  it('closes the session and reports it as fatal when the switch fails', async () => {
    const { supervisor, session, of } = await idleSession();
    session.setModelImpl = async () => {
      throw new Error('No API key for fynvra-b/gpt-5.5');
    };
    supervisor.handle({ type: 'set-model', identity: id1, model: modelB });
    supervisor.handle({ type: 'prompt', identity: id1, text: 'after the failed switch' });
    await settle();
    // worker 里的会话与 Main 的记录对不上了：关掉它，Main 下次使用前按记录重新 spawn
    expect(of('session-error')[0]).toEqual({
      type: 'session-error',
      identity: id1,
      error: 'failed to switch the model: No API key for fynvra-b/gpt-5.5',
      fatal: true,
    });
    expect(session.disposals).toBe(1);
    expect(session.prompts).toEqual([]);
    supervisor.handle({ type: 'prompt', identity: id1, text: 'again' });
    expect(of('session-error').at(-1)).toMatchObject({
      fatal: true,
      error: expect.stringMatching(/not running/),
    });
  });

  it('applies a switch that races with a running turn and logs it', async () => {
    const { supervisor, session, of } = await idleSession();
    supervisor.handle({ type: 'prompt', identity: id1, text: 'long task' });
    await settle();
    supervisor.handle({ type: 'set-model', identity: id1, model: modelB });
    await settle();
    expect(session.models).toEqual([modelB]);
    expect(of('log').map((event) => event.message)).toEqual([
      expect.stringContaining('during a turn'),
    ]);
  });

  it('drops set-model of an older generation and reports one for an unknown session', async () => {
    const { supervisor, session, of } = await idleSession();
    supervisor.handle({ type: 'spawn-session', identity: { ...id1, generation: 2 }, spec: spec() });
    supervisor.handle({ type: 'set-model', identity: id1, model: modelB });
    supervisor.handle({
      type: 'set-model',
      identity: { sessionId: 'ghost', generation: 1 },
      model: modelB,
    });
    await settle();
    expect(session.models).toEqual([]);
    expect(of('session-error')).toEqual([
      {
        type: 'session-error',
        identity: { sessionId: 'ghost', generation: 1 },
        error: 'the session is not running in the agent worker',
        fatal: true,
      },
    ]);
  });
});

describe('SessionSupervisor approval mode switch', () => {
  async function runningSession() {
    const env = setup();
    env.supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    env.supervisor.handle({ type: 'prompt', identity: id1, text: 'long task' });
    await settle();
    return { ...env, session: env.sessions[0] as FakeSession };
  }

  it('switches the gate of a running session right away, without ending the turn', async () => {
    const { supervisor, session, of } = await runningSession();
    supervisor.handle({ type: 'set-approval-mode', identity: id1, mode: 'full' });
    await settle();
    expect(session.approvalModes).toEqual(['full']);
    expect(of('session-status').map((event) => event.status)).toEqual(['running']);
    expect(of('session-error')).toEqual([]);
    expect(session.aborts).toBe(0);
    expect(of('log').map((event) => event.message)).toEqual([
      expect.stringMatching(/s1: approval mode full/),
    ]);

    // 这一轮还在跑：后面的事件照常转发，结束后照常 settle
    session.emit({ type: 'text_delta', delta: 'still going' });
    session.emit({ type: 'agent_settled', aborted: false });
    expect(of('session-status').map((event) => event.status)).toEqual(['running', 'idle']);
  });

  it('queues the switch behind a slow spawn', async () => {
    let finishOpen: (session: FakeSession) => void = () => {};
    const session = new FakeSession();
    const { supervisor } = setup(
      () =>
        new Promise((resolve) => {
          finishOpen = resolve;
        })
    );
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    supervisor.handle({ type: 'set-approval-mode', identity: id1, mode: 'supervised' });
    await settle();
    expect(session.approvalModes).toEqual([]);
    finishOpen(session);
    await settle();
    expect(session.approvalModes).toEqual(['supervised']);
  });

  it('applies switches in the order they arrive, after a model switch that came first', async () => {
    const { supervisor, session } = await runningSession();
    const order: string[] = [];
    let finishSwitch: () => void = () => {};
    session.setModelImpl = () =>
      new Promise<void>((resolve) => {
        finishSwitch = resolve;
      });
    session.setApprovalModeImpl = (mode) => order.push(mode);
    supervisor.handle({
      type: 'set-model',
      identity: id1,
      model: { providerId: 'p', api: 'anthropic-messages', modelId: 'm2' },
    });
    supervisor.handle({ type: 'set-approval-mode', identity: id1, mode: 'full' });
    supervisor.handle({ type: 'set-approval-mode', identity: id1, mode: 'auto-edits' });
    await settle();
    expect(order).toEqual([]);
    finishSwitch();
    await settle();
    expect(order).toEqual(['full', 'auto-edits']);
  });

  it('closes the session and reports it as fatal when the gate cannot be switched', async () => {
    const { supervisor, session, of } = await runningSession();
    session.setApprovalModeImpl = () => {
      throw new Error('this session has no approval gate to switch');
    };
    supervisor.handle({ type: 'set-approval-mode', identity: id1, mode: 'supervised' });
    await settle();
    // 审批门可能还停在更宽松的旧档位：不能留着它继续跑，Main 下次使用前按记录重新 spawn
    expect(of('session-error')).toEqual([
      {
        type: 'session-error',
        identity: id1,
        error: 'failed to switch the approval mode: this session has no approval gate to switch',
        fatal: true,
      },
    ]);
    expect(session.disposals).toBe(1);
    session.emit({ type: 'text_delta', delta: 'after the failed switch' });
    expect(of('session-event')).toEqual([]);
  });

  it('drops a switch of an older generation and reports one for an unknown session', async () => {
    const { supervisor, session, of } = await runningSession();
    supervisor.handle({ type: 'spawn-session', identity: { ...id1, generation: 2 }, spec: spec() });
    supervisor.handle({ type: 'set-approval-mode', identity: id1, mode: 'full' });
    supervisor.handle({
      type: 'set-approval-mode',
      identity: { sessionId: 'ghost', generation: 1 },
      mode: 'full',
    });
    await settle();
    expect(session.approvalModes).toEqual([]);
    expect(of('session-error')).toEqual([
      {
        type: 'session-error',
        identity: { sessionId: 'ghost', generation: 1 },
        error: 'the session is not running in the agent worker',
        fatal: true,
      },
    ]);
  });
});

describe('SessionSupervisor describe-models', () => {
  const queries: ModelQuery[] = [
    { api: 'anthropic-messages', modelId: 'claude-opus-5-5' },
    { api: 'openai-completions', modelId: 'local', reasoning: true },
  ];

  it('answers with the capabilities of every queried model, in order', async () => {
    const describeModels = vi.fn(async (models: ModelQuery[]) =>
      models.map(
        (query): ModelThinkingCapability =>
          query.reasoning === undefined
            ? { thinkingLevels: ['low', 'medium'], defaultThinking: 'medium' }
            : { thinkingLevels: [] }
      )
    );
    const { supervisor, of } = setup(undefined, describeModels);
    supervisor.handle({ type: 'describe-models', requestId: 'describe-1', models: queries });
    await settle();
    expect(describeModels).toHaveBeenCalledWith(queries);
    expect(of('models-described')).toEqual([
      {
        type: 'models-described',
        requestId: 'describe-1',
        result: {
          ok: true,
          models: [
            { thinkingLevels: ['low', 'medium'], defaultThinking: 'medium' },
            { thinkingLevels: [] },
          ],
        },
      },
    ]);
  });

  it('answers with an error instead of leaving Main waiting', async () => {
    const failing = setup(undefined, async () => {
      throw new Error('the model catalog failed to load');
    });
    failing.supervisor.handle({ type: 'describe-models', requestId: 'd-1', models: queries });
    const missing = setup();
    missing.supervisor.handle({ type: 'describe-models', requestId: 'd-2', models: queries });
    await settle();
    expect(failing.of('models-described')).toEqual([
      {
        type: 'models-described',
        requestId: 'd-1',
        result: { ok: false, error: 'the model catalog failed to load' },
      },
    ]);
    expect(missing.of('models-described')[0]?.result).toMatchObject({ ok: false });
  });
});

describe('SessionSupervisor 项目记忆', () => {
  it('只给带 memory 的非档位会话 MemoryHost，调用走 kind memory', async () => {
    const { supervisor, inputs, of } = setup();
    const memory = { index: '- #1 [rule] 用 pnpm', write: false };
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec({ memory }) });
    supervisor.handle({
      type: 'spawn-session',
      identity: { sessionId: 's2', generation: 1 },
      spec: spec({ memory, profile: 'triage' }),
    });
    supervisor.handle({
      type: 'spawn-session',
      identity: { sessionId: 's3', generation: 1 },
      spec: spec(),
    });
    await settle();
    expect(inputs.map((input) => input.memoryHost != null)).toEqual([true, false, false]);
    const search = inputs[0]?.memoryHost?.search({ query: 'pnpm' });
    expect(of('host-invoke')[0]).toMatchObject({
      identity: id1,
      kind: 'memory',
      method: 'search',
      input: { query: 'pnpm' },
    });
    supervisor.handle({
      type: 'host-result',
      identity: id1,
      callId: '1',
      result: { ok: true, result: 'hit' },
    });
    await expect(search).resolves.toEqual({ ok: true, result: 'hit' });
  });
});

describe('SessionSupervisor 内置浏览器', () => {
  it('普通会话提供 BrowserHost 并走 kind browser，档位会话禁用', async () => {
    const { supervisor, inputs, of } = setup();
    supervisor.handle({ type: 'spawn-session', identity: id1, spec: spec() });
    supervisor.handle({
      type: 'spawn-session',
      identity: { sessionId: 's2', generation: 1 },
      spec: spec({ profile: 'triage' }),
    });
    supervisor.handle({
      type: 'spawn-session',
      identity: { sessionId: 's3', generation: 1 },
      spec: spec({ profile: 'restricted' }),
    });
    await settle();
    expect(inputs.map((input) => input.browserHost != null)).toEqual([true, false, false]);
    const call = inputs[0]?.browserHost?.inspect({ url: 'http://localhost:5173' });
    expect(of('host-invoke')[0]).toMatchObject({
      identity: id1,
      kind: 'browser',
      method: 'inspect',
      input: { url: 'http://localhost:5173' },
    });
    supervisor.handle({
      type: 'host-result',
      identity: id1,
      callId: '1',
      result: {
        ok: true,
        hasPage: true,
        url: 'http://localhost:5173/',
        title: 'App',
        loading: false,
      },
    });
    await expect(call).resolves.toMatchObject({ ok: true, hasPage: true });
  });
});

describe('SessionSupervisor complete-text', () => {
  const command = {
    type: 'complete-text' as const,
    requestId: 'c-1',
    model: { providerId: 'p', api: 'anthropic-messages', modelId: 'm', apiKey: 'sk-secret' },
    systemPrompt: 'sys',
    prompt: 'hello',
    maxTokens: 100,
    timeoutMs: 50,
  };
  const create = (completeText?: SupervisorOptions['completeText']) => {
    const posted: AgentWorkerEvent[] = [];
    const supervisor = new SessionSupervisor({
      post: (event) => posted.push(event),
      openSession: async () => new FakeSession(),
      ...(completeText ? { completeText } : {}),
    });
    return { posted, supervisor };
  };

  it('把补全结果按 requestId 回 text-completed，入参不带 requestId / timeoutMs', async () => {
    const completeText = vi.fn(async () => 'answer');
    const { posted, supervisor } = create(completeText);
    supervisor.handle({ ...command, thinking: 'xhigh' });
    await settle();
    expect(completeText).toHaveBeenCalledWith(
      {
        model: command.model,
        systemPrompt: 'sys',
        prompt: 'hello',
        maxTokens: 100,
        thinking: 'xhigh',
      },
      expect.any(AbortSignal)
    );
    expect(posted).toEqual([
      { type: 'text-completed', requestId: 'c-1', result: { ok: true, text: 'answer' } },
    ]);
  });

  it('到 timeoutMs 中止请求并回超时失败', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const { posted, supervisor } = create(
      (_input, received) =>
        new Promise((_resolve, reject) => {
          signal = received;
          received.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
    supervisor.handle(command);
    await vi.advanceTimersByTimeAsync(50);
    expect(signal?.aborted).toBe(true);
    expect(posted).toEqual([
      {
        type: 'text-completed',
        requestId: 'c-1',
        result: { ok: false, error: 'text completion timed out after 50 ms' },
      },
    ]);
  });

  it('失败时回错误且把 key 换成掩码；没有实现时也回失败', async () => {
    const failing = create(async () => {
      throw new Error('401 bad key sk-secret');
    });
    failing.supervisor.handle(command);
    const missing = create();
    missing.supervisor.handle({ ...command, requestId: 'c-2' });
    await settle();
    expect(failing.posted).toEqual([
      {
        type: 'text-completed',
        requestId: 'c-1',
        result: { ok: false, error: '401 bad key ***' },
      },
    ]);
    expect(missing.posted[0]).toMatchObject({ requestId: 'c-2', result: { ok: false } });
  });
});
