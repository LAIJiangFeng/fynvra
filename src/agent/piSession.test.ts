import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Message, normalizeContext } from '@earendil-works/pi-ai';
import {
  type AgentSession,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type {
  ApprovalGate,
  ApprovalPolicyHooks,
  ApprovalRequestFn,
  MemoryHost,
  ResolvedModel,
} from '@fynvra/agent-runtime';
import type { FynvraSessionEvent } from '@fynvra/core';
import { AGY_API_ID, AGY_RUNTIME_PROVIDER_ID } from '@shared/agy/constants';
import { PI_ULTRA_API_ID, PI_ULTRA_RUNTIME_PROVIDER_ID } from '@shared/piUltra/constants';
import type { SpawnSessionSpec } from '@shared/types/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeHostMcp } from './agy/hostMcp';
import { closeAllAgySessions } from './agy/registry';
import { setAgyWorkerConfig } from './agy/workerConfig';
import { completeText, createPiSessionFactory, toMcpServerConfig } from './piSession';

const mocks = vi.hoisted(() => ({ createRoleSession: vi.fn() }));

// 只换掉 createRoleSession：断言工厂交给它的参数，不起真实的 pi 会话
vi.mock('@fynvra/agent-runtime', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createRoleSession: mocks.createRoleSession,
}));

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * 假的 pi AgentSession：只有工厂在打开时会碰的 agent.convertToLlm（原样返回），其余方法按用例给。
 */
function fakePiSession<T extends object>(methods: T = {} as T) {
  return {
    agent: { convertToLlm: async (messages: Message[]) => messages },
    messages: [],
    sessionManager: SessionManager.inMemory(),
    getContextUsage: vi.fn<AgentSession['getContextUsage']>(() => undefined),
    settingsManager: SettingsManager.inMemory(),
    subscribe: () => () => {},
    abortCompaction: vi.fn(),
    clearQueue: vi.fn(),
    abort: vi.fn(async () => {}),
    ...methods,
  };
}

describe('createPiSessionFactory', () => {
  it('opens the session with the shell path of the spawn spec in its settings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-session-'));
    dirs.push(dir);
    mocks.createRoleSession.mockResolvedValue({
      session: fakePiSession(),
      warnings: [],
      dispose: vi.fn(),
    });
    const open = createPiSessionFactory({
      agentDir: join(dir, 'agent'),
      resolveModel: async () => ({}) as ResolvedModel,
    });
    const spec: SpawnSessionSpec = {
      role: {
        id: 'worker',
        name: 'Worker',
        skillIds: [],
        mcpServerIds: [],
        tools: 'all',
        approvalMode: 'auto-edits',
      },
      cwd: dir,
      sessionFile: join(dir, 'agent', 'sessions', 'session-1.jsonl'),
      model: { providerId: 'fynvra-test', api: 'anthropic-messages', modelId: 'claude-sonnet-5-5' },
      skills: [],
      mcpServers: [],
      worker: true,
      roles: [],
      shellPath: 'D:\\Software\\Git\\bin\\bash.exe',
    };
    await open({
      identity: { sessionId: 'session-1', generation: 1 },
      spec,
      host: null,
      workerHost: null,
    });

    expect(mocks.createRoleSession).toHaveBeenCalledTimes(1);
    const { settingsManager, inPlace } = mocks.createRoleSession.mock.calls[0]?.[0] ?? {};
    expect(settingsManager?.getShellPath()).toBe('D:\\Software\\Git\\bin\\bash.exe');
    // 仍是 agent-runtime 默认的隔离设置（默认关闭遥测分析）
    expect(settingsManager?.getEnableAnalytics()).toBe(false);
    expect(inPlace).toBeUndefined();

    // 工作区没有 git：inPlace 原样交给 createRoleSession（提示词按它追加）
    await open({
      identity: { sessionId: 'session-2', generation: 1 },
      spec: {
        ...spec,
        inPlace: true,
        networkProxy: { mode: 'manual', url: 'http://127.0.0.1:7890', gitCompatibility: true },
        instructionFile: { name: 'CLAUDE.md', content: 'Selected text' },
      },
      host: null,
      workerHost: null,
    });
    expect(mocks.createRoleSession.mock.calls[0]?.[0]).not.toHaveProperty('commandEnv');
    const incoming = { PI_SESSION_ID: 'keep-session', NO_PROXY: '*', PATH: 'keep-path' };
    const env = mocks.createRoleSession.mock.calls[1]?.[0].commandEnv(incoming);
    expect(env).toMatchObject({
      PI_SESSION_ID: 'keep-session',
      PATH: 'keep-path',
      NO_PROXY: '',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      GIT_CONFIG_COUNT: '3',
    });
    expect(incoming).toEqual({ PI_SESSION_ID: 'keep-session', NO_PROXY: '*', PATH: 'keep-path' });
    expect(mocks.createRoleSession.mock.calls[1]?.[0]).toMatchObject({
      inPlace: true,
      resourcePaths: { instructionFile: { name: 'CLAUDE.md', content: 'Selected text' } },
    });

    await open({
      identity: { sessionId: 'session-3', generation: 1 },
      spec: {
        ...spec,
        shellPath: 'C:\\PowerShell\\pwsh.exe',
        role: { ...spec.role, systemPrompt: 'Keep the role instructions.' },
      },
      host: null,
      workerHost: null,
    });
    const powershell = mocks.createRoleSession.mock.calls[2]?.[0];
    expect(powershell.role.systemPrompt).toBe(
      'Keep the role instructions.\n\nOn this machine the bash tool runs commands with PowerShell 7 via -c; write PowerShell syntax.'
    );
    expect(powershell.settingsManager.getShellPath()).toBe('C:\\PowerShell\\pwsh.exe');
    expect(spec.role.systemPrompt).toBeUndefined();

    // 跟随系统代理：Main 下发解析出的地址，worker 算出的环境里有它，本机直连
    await open({
      identity: { sessionId: 'session-4', generation: 1 },
      spec: {
        ...spec,
        networkProxy: { mode: 'system', url: 'http://127.0.0.1:7890', gitCompatibility: false },
      },
      host: null,
      workerHost: null,
    });
    const system = mocks.createRoleSession.mock.calls[3]?.[0].commandEnv({ https_proxy: 'old' });
    const keys = ['HTTPS_PROXY', 'NO_PROXY', 'GIT_CONFIG_VALUE_0'];
    expect(Object.fromEntries(keys.map((key) => [key, system[key]]))).toEqual({
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost,127.0.0.1,::1',
      GIT_CONFIG_VALUE_0: 'http://127.0.0.1:7890',
    });
  });
});

describe('createPiSessionFactory model switch', () => {
  const role = (thinking?: 'low') => ({
    id: 'worker',
    name: 'Worker',
    skillIds: [],
    mcpServerIds: [],
    tools: 'all' as const,
    approvalMode: 'auto-edits' as const,
    ...(thinking
      ? { model: { providerId: 'anthropic', modelId: 'claude-opus-5-5', thinking } }
      : {}),
  });
  const modelA = { providerId: 'fynvra-a', api: 'anthropic-messages', modelId: 'claude-opus-5-5' };
  const modelB = { providerId: 'fynvra-b', api: 'openai-responses', modelId: 'gpt-5.5' };

  /** 假的 pi AgentSession：记录换模型的调用并转发原生事件 */
  async function openWith(roleThinking?: 'low') {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-session-model-'));
    dirs.push(dir);
    const listeners = new Set<(event: unknown) => void>();
    const piSession = fakePiSession({
      subscribe: (listener: (event: unknown) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      emit(event: unknown) {
        for (const listener of listeners) listener(event);
      },
      setModel: vi.fn(async () => {}),
      setThinkingLevel: vi.fn(),
    });
    mocks.createRoleSession.mockResolvedValue({
      session: piSession,
      warnings: [],
      dispose: vi.fn(),
    });
    // 模拟 models.ts：pi 的模型对象，档位按模型落定（gpt-5.5 没有 minimal）
    const resolveModel = vi.fn(
      async (spec: SpawnSessionSpec['model']) =>
        ({
          model: { id: spec.modelId, provider: spec.providerId },
          ...(spec.thinking && spec.thinking !== 'minimal'
            ? { thinkingLevels: [spec.thinking] }
            : {}),
          ...(spec.thinking && spec.thinking !== 'minimal' ? { thinking: spec.thinking } : {}),
        }) as unknown as ResolvedModel
    );
    const onModelSelected = vi.fn();
    const open = createPiSessionFactory({
      agentDir: join(dir, 'agent'),
      resolveModel,
      onModelSelected,
    });
    const session = await open({
      identity: { sessionId: 'session-1', generation: 1 },
      spec: {
        role: role(roleThinking),
        cwd: dir,
        sessionFile: join(dir, 'agent', 'sessions', 'session-1.jsonl'),
        model: modelA,
        skills: [],
        mcpServers: [],
        worker: false,
        roles: [],
      },
      host: null,
      workerHost: null,
    });
    return { session, piSession, resolveModel, onModelSelected };
  }

  it('按本次输入和缓存节流显示，不把输出或累计账单算入占用，消息落盘后校准', async () => {
    const { session, piSession } = await openWith();
    const events: FynvraSessionEvent[] = [];
    const read = piSession.getContextUsage;
    read.mockReturnValue({ tokens: 70, contextWindow: 60_000, percent: 90 });
    session.subscribe((e) => events.push(e));
    const contexts = () =>
      events.flatMap((e) => (e.type === 'context_runtime' ? [e.snapshot.context] : []));
    await session.setModel({ ...modelA, thinking: 'low' });
    expect(contexts().at(-1)).toMatchObject({ tokens: 70, source: 'sdk', contextWindow: 60_000 });
    const update = (input: number, cacheRead = 20, cacheWrite = 30, api = modelA.api) =>
      piSession.emit({
        type: 'message_update',
        message: {
          role: 'assistant',
          api,
          usage: { input, cacheRead, cacheWrite, output: 600, totalTokens: 999_999 },
        },
        assistantMessageEvent: { type: 'text_delta', delta: 'a' },
      });
    read.mockClear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      update(0, 0, 0);
      update(-1);
      update(12, NaN);
      update(100, 0, 0, AGY_API_ID);
      update(100, 0, 0, PI_ULTRA_API_ID);
      expect(contexts().at(-1)?.tokens).toBe(70);
      update(100);
      for (let i = 100; i <= 200; i++) update(i);
      expect(contexts().at(-1)).toMatchObject({
        tokens: 150,
        source: 'live',
        contextWindow: 60_000,
      });
      await vi.advanceTimersByTimeAsync(250);
      expect(
        contexts()
          .filter((c) => c.source === 'live')
          .map((c) => c.tokens)
      ).toEqual([150, 250]);
      expect(read).not.toHaveBeenCalled();
      update(300);
      piSession.emit({
        type: 'message_end',
        message: { role: 'assistant', content: [], stopReason: 'stop' },
      });
      read.mockReturnValue({ tokens: 477, contextWindow: 64_000, percent: 88 });
      await vi.advanceTimersByTimeAsync(250);
      expect(read).toHaveBeenCalledTimes(1);
      expect(contexts().at(-1)).toMatchObject({
        tokens: 477,
        contextWindow: 64_000,
        source: 'sdk',
      });
      expect(contexts().filter((c) => c.source === 'live')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      await session.dispose();
    }
  });

  it('压缩后只接受有效估算，SDK 校准后不再恢复旧估算', async () => {
    const { session, piSession } = await openWith();
    const events: FynvraSessionEvent[] = [];
    const usage = (tokens: number | null) =>
      piSession.getContextUsage.mockReturnValue({ tokens, contextWindow: 60_000, percent: null });
    const latest = () => events.findLast((e) => e.type === 'context_runtime')?.snapshot.context;
    usage(5500);
    session.subscribe((e) => events.push(e));
    for (const estimatedTokensAfter of [undefined, -1, NaN, 0.5, 777]) {
      piSession.emit({ type: 'compaction_start', reason: 'manual' });
      usage(null);
      piSession.emit({
        type: 'compaction_end',
        reason: 'manual',
        result: { estimatedTokensAfter },
        aborted: false,
      });
      expect(latest()).toMatchObject(
        estimatedTokensAfter === 777
          ? { tokens: 777, source: 'compaction' }
          : { tokens: null, source: 'unknown' }
      );
    }
    usage(800);
    piSession.emit({ type: 'agent_settled', aborted: false });
    expect(latest()).toMatchObject({ tokens: 800, source: 'sdk' });
    usage(null);
    piSession.emit({ type: 'agent_settled', aborted: false });
    expect(latest()).toMatchObject({ tokens: null, source: 'unknown' });
    await session.dispose();
  });

  it('registers the new model and hands it to pi with the settled thinking level', async () => {
    const { session, piSession, resolveModel } = await openWith();
    await session.setModel({ ...modelB, apiKey: 'k-b', thinking: 'xhigh' });

    expect(resolveModel).toHaveBeenLastCalledWith(
      { ...modelB, apiKey: 'k-b', thinking: 'xhigh' },
      undefined
    );
    expect(piSession.setModel).toHaveBeenCalledWith({ id: 'gpt-5.5', provider: 'fynvra-b' });
    expect(piSession.setThinkingLevel).toHaveBeenCalledWith('xhigh');
    // 先换模型再设档位：pi 的 setModel 会按新模型重新 clamp 一次档位
    expect(piSession.setModel.mock.invocationCallOrder[0]).toBeLessThan(
      piSession.setThinkingLevel.mock.invocationCallOrder[0] ?? 0
    );
  });

  it("hands pi's max level to pi when the model settles on it", async () => {
    const { session, piSession } = await openWith();
    await session.setModel({ ...modelB, modelId: 'gpt-6-sol', thinking: 'max' });
    expect(piSession.setThinkingLevel).toHaveBeenCalledWith('max');
  });

  it('reports the model the session uses when it opens and after every switch', async () => {
    const { session, onModelSelected } = await openWith();
    await session.setModel({ ...modelB, thinking: 'xhigh' });
    expect(onModelSelected.mock.calls).toEqual([
      ['session-1', { model: { id: 'claude-opus-5-5', provider: 'fynvra-a' } }],
      [
        'session-1',
        {
          model: { id: 'gpt-5.5', provider: 'fynvra-b' },
          thinking: 'xhigh',
          thinkingLevels: ['xhigh'],
        },
      ],
    ]);
  });

  it("falls back to the role's thinking level when the session has none, like a spawn does", async () => {
    const { session, resolveModel } = await openWith('low');
    expect(resolveModel).toHaveBeenLastCalledWith(modelA, 'low');
    await session.setModel(modelB);
    expect(resolveModel).toHaveBeenLastCalledWith(modelB, 'low');
  });

  it('leaves the level to pi when the model settles on none (no reasoning)', async () => {
    const { session, piSession } = await openWith();
    await session.setModel({ ...modelB, thinking: 'minimal' });
    expect(piSession.setModel).toHaveBeenCalledTimes(1);
    expect(piSession.setThinkingLevel).not.toHaveBeenCalled();
  });

  it('fails without touching pi when the model cannot be registered', async () => {
    const { session, piSession, resolveModel } = await openWith();
    resolveModel.mockRejectedValueOnce(new Error('no base URL'));
    await expect(session.setModel(modelB)).rejects.toThrow('no base URL');
    expect(piSession.setModel).not.toHaveBeenCalled();
  });
});

describe('createPiSessionFactory approval mode switch', () => {
  const spec = (dir: string): SpawnSessionSpec => ({
    role: {
      id: 'worker',
      name: 'Worker',
      skillIds: [],
      mcpServerIds: [],
      tools: 'all',
      approvalMode: 'auto-edits',
    },
    cwd: dir,
    sessionFile: join(dir, 'agent', 'sessions', 'session-1.jsonl'),
    model: { providerId: 'fynvra-test', api: 'anthropic-messages', modelId: 'claude-sonnet-5-5' },
    skills: [],
    mcpServers: [],
    worker: false,
    roles: [],
  });

  async function openWith(
    approval: ApprovalPolicyHooks | undefined,
    extra: Partial<SpawnSessionSpec> = {}
  ) {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-session-approval-mode-'));
    dirs.push(dir);
    const gate = { setMode: vi.fn() };
    // 与真实的 createRoleSession 一样：把审批通道交给审批门，审批门建好后经 onGate 交回宿主
    mocks.createRoleSession.mockImplementation(
      async (options: { approval?: ApprovalPolicyHooks }) => {
        options.approval?.onGate?.(gate as unknown as ApprovalGate);
        return { session: fakePiSession(), warnings: [], dispose: vi.fn() };
      }
    );
    const open = createPiSessionFactory({
      agentDir: join(dir, 'agent'),
      resolveModel: async () => ({}) as ResolvedModel,
    });
    const session = await open({
      identity: { sessionId: 'session-1', generation: 1 },
      spec: { ...spec(dir), ...extra },
      host: null,
      workerHost: null,
      ...(approval ? { approval } : {}),
    });
    return { session, gate };
  }

  it('hands the gate a live confirmDangerousActions getter', async () => {
    const request = vi.fn<ApprovalRequestFn>(async () => 'allow');
    const { session } = await openWith({ request }, { confirmDangerousActions: true });
    const confirm = mocks.createRoleSession.mock.calls.at(-1)?.[0]?.approval?.confirmProtected;
    expect(confirm?.()).toBe(true);
    session.setConfirmDangerousActions?.(false);
    expect(confirm?.()).toBe(false);
    await openWith({ request });
    expect(mocks.createRoleSession.mock.calls.at(-1)?.[0]?.approval?.confirmProtected?.()).toBe(
      false
    );
  });

  it('switches the approval gate that createRoleSession built for the session', async () => {
    const hostOnGate = vi.fn();
    const request = vi.fn<ApprovalRequestFn>(async () => 'allow');
    const { session, gate } = await openWith({ request, timeoutMs: 1_000, onGate: hostOnGate });
    session.setApprovalMode('full');
    session.setApprovalMode('supervised');
    expect(gate.setMode.mock.calls).toEqual([['full'], ['supervised']]);
    // 宿主自己的 onGate 也照样收到；审批通道的其余部分原样交给 createRoleSession
    expect(hostOnGate).toHaveBeenCalledWith(gate);
    const { approval } = mocks.createRoleSession.mock.calls.at(-1)?.[0] ?? {};
    expect(approval).toMatchObject({ request, timeoutMs: 1_000 });
  });

  it('refuses to switch a session that has no approval channel (and so no gate to reach)', async () => {
    const { session, gate } = await openWith(undefined);
    expect(() => session.setApprovalMode('full')).toThrow(/no approval gate/);
    expect(gate.setMode).not.toHaveBeenCalled();
  });
});

describe('createPiSessionFactory prompt', () => {
  const screenshot = { data: 'iVBORw0KGgo=', mimeType: 'image/png' as const };
  const photo = { data: 'UklGRg==', mimeType: 'image/webp' as const };

  async function openSession() {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-session-prompt-'));
    dirs.push(dir);
    const piSession = fakePiSession({
      prompt: vi.fn(
        async (_text: string, options?: { preflightResult?: (result: string) => void }) => {
          options?.preflightResult?.('handled');
        }
      ),
    });
    mocks.createRoleSession.mockResolvedValue({
      session: piSession,
      warnings: [],
      dispose: vi.fn(),
    });
    const open = createPiSessionFactory({
      agentDir: join(dir, 'agent'),
      resolveModel: async () => ({}) as ResolvedModel,
    });
    const session = await open({
      identity: { sessionId: 'session-1', generation: 1 },
      spec: {
        role: {
          id: 'worker',
          name: 'Worker',
          skillIds: [],
          mcpServerIds: [],
          tools: 'all',
          approvalMode: 'auto-edits',
        },
        cwd: dir,
        sessionFile: join(dir, 'agent', 'sessions', 'session-1.jsonl'),
        model: {
          providerId: 'fynvra-test',
          api: 'anthropic-messages',
          modelId: 'claude-sonnet-5-5',
        },
        skills: [],
        mcpServers: [],
        worker: false,
        roles: [],
      },
      host: null,
      workerHost: null,
    });
    return { session, piSession };
  }

  it('hands pasted images to pi as image content, and no images option without them', async () => {
    const { session, piSession } = await openSession();
    await session.prompt('What is wrong here?', [screenshot, photo]);
    await session.prompt('', [screenshot]);
    await session.prompt('text only');
    await session.prompt('an empty list is no images', []);
    expect(piSession.prompt.mock.calls).toMatchObject([
      [
        'What is wrong here?',
        {
          streamingBehavior: 'followUp',
          images: [
            { type: 'image', data: screenshot.data, mimeType: 'image/png' },
            { type: 'image', data: photo.data, mimeType: 'image/webp' },
          ],
        },
      ],
      [
        '',
        {
          streamingBehavior: 'followUp',
          images: [{ type: 'image', data: screenshot.data, mimeType: 'image/png' }],
        },
      ],
      ['text only', { streamingBehavior: 'followUp' }],
      ['an empty list is no images', { streamingBehavior: 'followUp' }],
    ]);
  });

  it('leaves out the empty text block pi puts before the images of a prompt without text', async () => {
    const { piSession } = await openSession();
    const image = { type: 'image' as const, ...screenshot };
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: '' }, image], timestamp: 1 },
      { role: 'user', content: [{ type: 'text', text: ' \n' }, image, image], timestamp: 2 },
      { role: 'user', content: [{ type: 'text', text: 'What is this?' }, image], timestamp: 3 },
      { role: 'user', content: 'plain string', timestamp: 4 },
      // 只有空文本、没有别的内容：原样留着，不造出没有内容的消息
      { role: 'user', content: [{ type: 'text', text: '' }], timestamp: 5 },
    ];
    // 工厂打开会话时换上的转换：pi 每一轮把消息交给 provider 之前都经过它
    expect(await piSession.agent.convertToLlm(messages)).toEqual([
      { role: 'user', content: [image], timestamp: 1 },
      { role: 'user', content: [image, image], timestamp: 2 },
      messages[2],
      messages[3],
      messages[4],
    ]);
  });
});

describe('toMcpServerConfig', () => {
  it('maps a stdio server with its command, args and env', () => {
    expect(
      toMcpServerConfig({
        name: 'github',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_TOKEN: 'ghp_secret' },
      })
    ).toEqual({
      name: 'github',
      type: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_TOKEN: 'ghp_secret' },
    });
  });

  it('maps a remote server (http or sse in the settings) to pi http with its headers', () => {
    expect(
      toMcpServerConfig({
        name: 'context7',
        url: 'https://mcp.context7.com/mcp',
        headers: { Authorization: 'Bearer secret' },
      })
    ).toEqual({
      name: 'context7',
      type: 'http',
      url: 'https://mcp.context7.com/mcp',
      headers: { Authorization: 'Bearer secret' },
    });
  });

  it('leaves out optional fields the server does not have', () => {
    expect(toMcpServerConfig({ name: 'local', command: 'my-mcp' })).toEqual({
      name: 'local',
      type: 'stdio',
      command: 'my-mcp',
    });
    expect(toMcpServerConfig({ name: 'remote', url: 'http://127.0.0.1:3000/mcp' })).toEqual({
      name: 'remote',
      type: 'http',
      url: 'http://127.0.0.1:3000/mcp',
    });
  });
});

describe('createPiSessionFactory 项目记忆', () => {
  it('spec 带 memory 且有宿主时把记忆交给 createRoleSession，档位会话不交', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-memory-'));
    dirs.push(dir);
    mocks.createRoleSession.mockReset();
    mocks.createRoleSession.mockResolvedValue({
      session: fakePiSession(),
      warnings: [],
      dispose: vi.fn(),
    });
    const open = createPiSessionFactory({
      agentDir: join(dir, 'agent'),
      resolveModel: async () => ({}) as ResolvedModel,
    });
    const spec: SpawnSessionSpec = {
      role: {
        id: 'worker',
        name: 'Worker',
        skillIds: [],
        mcpServerIds: [],
        tools: 'all',
        approvalMode: 'auto-edits',
      },
      cwd: dir,
      sessionFile: join(dir, 'agent', 'sessions', 'm1.jsonl'),
      model: { providerId: 'p', api: 'anthropic-messages', modelId: 'm' },
      skills: [],
      mcpServers: [],
      worker: true,
      roles: [],
      memory: { index: '- #1 [rule] 用 pnpm', write: false },
    };
    const memoryHost = {
      write: vi.fn(),
      search: vi.fn(),
      feedback: vi.fn(),
    } as unknown as MemoryHost;
    const base = { host: null, workerHost: null, memoryHost };
    await open({ identity: { sessionId: 'm1', generation: 1 }, spec, ...base });
    await open({
      identity: { sessionId: 'm2', generation: 1 },
      spec: { ...spec, profile: 'group' },
      ...base,
    });
    const { memory: _memory, ...noMemory } = spec;
    await open({ identity: { sessionId: 'm3', generation: 1 }, spec: noMemory, ...base });
    // group：照常带角色的 MCP 与插件，把敏感路径交给护栏，但不带记忆
    await open({
      identity: { sessionId: 'm4', generation: 1 },
      spec: {
        ...spec,
        profile: 'group',
        mcpServers: [{ name: 'docs', command: 'docs-mcp' }],
        plugins: ['/plugins/p'],
        groupSensitivePaths: ['/data/fynvra'],
      },
      ...base,
    });
    const calls = mocks.createRoleSession.mock.calls.map((call) => call[0]);
    expect(calls[3]).toMatchObject({
      profile: 'group',
      groupSensitivePaths: ['/data/fynvra'],
      resourcePaths: { mcpServers: [{ name: 'docs' }], extensions: ['/plugins/p'] },
    });
    expect(calls[3]).not.toHaveProperty('memory');
    expect(calls[0]?.memory).toEqual({
      host: memoryHost,
      index: '- #1 [rule] 用 pnpm',
      write: false,
    });
    expect(calls[1]).not.toHaveProperty('memory');
    expect(calls[2]).not.toHaveProperty('memory');
  });
});

describe('completeText', () => {
  const answer = (patch: Record<string, unknown>) => ({
    content: [
      { type: 'thinking', thinking: 'x' },
      { type: 'text', text: 'he' },
      { type: 'text', text: 'llo' },
    ],
    stopReason: 'stop',
    ...patch,
  });
  const modelWith = (completeSimple: unknown) =>
    ({ model: { id: 'm' }, runtime: { completeSimple } }) as unknown as ResolvedModel;

  it('无工具、不传 reasoning、不重试，只拼接文本块', async () => {
    const completeSimple = vi.fn(async () => answer({}));
    const signal = new AbortController().signal;
    await expect(
      completeText(
        { ...modelWith(completeSimple), thinking: 'medium' },
        { systemPrompt: 's', prompt: 'p', maxTokens: 9 },
        signal
      )
    ).resolves.toBe('hello');
    expect(completeSimple).toHaveBeenCalledWith(
      { id: 'm' },
      {
        systemPrompt: 's',
        messages: [{ role: 'user', content: 'p', timestamp: expect.any(Number) }],
      },
      { maxTokens: 9, maxRetries: 0, signal }
    );
  });

  it('仅在模型支持时把指定档位交给 SDK，不支持则不请求', async () => {
    const completeSimple = vi.fn(async () => answer({}));
    const signal = new AbortController().signal;
    const base = modelWith(completeSimple);
    const model: ResolvedModel = {
      ...base,
      model: { ...base.model, reasoning: true, thinkingLevelMap: { xhigh: 'xhigh', off: null } },
    };
    const input = { systemPrompt: 's', prompt: 'p', maxTokens: 9 };
    await expect(completeText(model, { ...input, thinking: 'xhigh' }, signal)).resolves.toBe(
      'hello'
    );
    expect(completeSimple).toHaveBeenCalledWith(model.model, expect.anything(), {
      maxTokens: 9,
      maxRetries: 0,
      signal,
      reasoning: 'xhigh',
    });
    await expect(completeText(model, { ...input, thinking: 'max' }, signal)).rejects.toThrow(
      'does not support thinking max'
    );
    await expect(completeText(model, { ...input, thinking: 'off' }, signal)).rejects.toThrow(
      'does not support thinking off'
    );
    expect(completeSimple).toHaveBeenCalledTimes(1);
    const switchable = { ...model, model: { ...model.model, thinkingLevelMap: { off: 'none' } } };
    await expect(completeText(switchable, { ...input, thinking: 'off' }, signal)).resolves.toBe(
      'hello'
    );
    expect(completeSimple).toHaveBeenLastCalledWith(switchable.model, expect.anything(), {
      maxTokens: 9,
      maxRetries: 0,
      signal,
    });
  });

  it('模型报错或中止时抛出', async () => {
    const signal = new AbortController().signal;
    const input = { systemPrompt: 's', prompt: 'p', maxTokens: 9 };
    await expect(
      completeText(
        modelWith(async () => answer({ stopReason: 'error', errorMessage: 'boom' })),
        input,
        signal
      )
    ).rejects.toThrow('boom');
    await expect(
      completeText(
        modelWith(async () => answer({ stopReason: 'aborted' })),
        input,
        signal
      )
    ).rejects.toThrow('aborted');
  });
});

describe('createPiSessionFactory agy-acp compaction guard', () => {
  it('skips Magic overflow detection for agy-acp and syncs compaction settings on model switch without setAutoCompactionEnabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-agy-guard-'));
    dirs.push(dir);
    const piListeners = new Set<(event: unknown) => void>();
    const piSession = fakePiSession({
      isIdle: true,
      isStreaming: false,
      isCompacting: false,
      model: { id: 'claude-opus-5-5', provider: 'fynvra-a', api: 'anthropic-messages' },
      setModel: vi.fn(async (nextModel: { id: string; provider: string; api: string }) => {
        piSession.model = nextModel;
      }),
      setThinkingLevel: vi.fn(),
      subscribe: (listener: (event: unknown) => void) => {
        piListeners.add(listener);
        return () => piListeners.delete(listener);
      },
    });
    mocks.createRoleSession.mockResolvedValue({
      session: piSession,
      warnings: [],
      dispose: vi.fn(),
    });
    const open = createPiSessionFactory({
      agentDir: join(dir, 'agent'),
      resolveModel: async (spec) =>
        ({
          model: {
            id: spec.modelId,
            provider: spec.providerId,
            api: spec.api,
            contextWindow: spec.api === AGY_API_ID ? 1_000_000 : 200_000,
          },
        }) as unknown as ResolvedModel,
    });
    const session = await open({
      identity: { sessionId: 'agy-guard-switch', generation: 1 },
      spec: {
        role: {
          id: 'worker',
          name: 'Worker',
          skillIds: [],
          mcpServerIds: [],
          tools: 'all',
          approvalMode: 'auto-edits',
        },
        cwd: dir,
        sessionFile: join(dir, 'agent', 'sessions', 'agy-guard.jsonl'),
        model: { providerId: 'fynvra-a', api: 'anthropic-messages', modelId: 'claude-opus-5-5' },
        skills: [],
        mcpServers: [],
        worker: false,
        roles: [],
        compactionStrategy: 'native',
      },
      host: null,
      workerHost: null,
    });

    const events: Array<{
      type: string;
      snapshot?: { effectiveStrategy?: string };
      source?: string;
    }> = [];
    session.subscribe((event) => {
      events.push(
        event as { type: string; snapshot?: { effectiveStrategy?: string }; source?: string }
      );
    });

    expect(piSession.settingsManager.getCompactionEnabled()).toBe(true);
    expect(events.findLast((e) => e.type === 'context_runtime')?.snapshot?.effectiveStrategy).toBe(
      'native'
    );

    // 切到 agy-acp：即使 fakePiSession 未实现 setAutoCompactionEnabled，也应通过 settingsManager 关闭自动压缩
    await session.setModel({
      providerId: AGY_RUNTIME_PROVIDER_ID,
      api: AGY_API_ID,
      modelId: 'gemini-4-neon',
    });
    expect(piSession.settingsManager.getCompactionEnabled()).toBe(false);
    expect(events.findLast((e) => e.type === 'context_runtime')?.snapshot?.effectiveStrategy).toBe(
      'off'
    );

    // 切回普通模型：恢复 native 自动压缩
    await session.setModel({
      providerId: 'fynvra-a',
      api: 'anthropic-messages',
      modelId: 'claude-opus-5-5',
    });
    expect(piSession.settingsManager.getCompactionEnabled()).toBe(true);
    expect(events.findLast((e) => e.type === 'context_runtime')?.snapshot?.effectiveStrategy).toBe(
      'native'
    );

    // 打开默认 magic-context 策略下的 agy-acp 会话并派发累计超窗的 message_end，不应发出 magic-context warning
    const agyPiListeners = new Set<(event: unknown) => void>();
    const agyPiSession = fakePiSession({
      isIdle: true,
      isStreaming: false,
      isCompacting: false,
      model: { id: 'gemini-4-neon', provider: AGY_RUNTIME_PROVIDER_ID, api: AGY_API_ID },
      subscribe: (listener: (event: unknown) => void) => {
        agyPiListeners.add(listener);
        return () => agyPiListeners.delete(listener);
      },
    });
    mocks.createRoleSession.mockResolvedValue({
      session: agyPiSession,
      warnings: [],
      dispose: vi.fn(),
    });
    const agySession = await open({
      identity: { sessionId: 'agy-guard-overflow', generation: 1 },
      spec: {
        role: {
          id: 'worker',
          name: 'Worker',
          skillIds: [],
          mcpServerIds: [],
          tools: 'all',
          approvalMode: 'auto-edits',
        },
        cwd: dir,
        sessionFile: join(dir, 'agent', 'sessions', 'agy-overflow.jsonl'),
        model: {
          providerId: AGY_RUNTIME_PROVIDER_ID,
          api: AGY_API_ID,
          modelId: 'gemini-4-neon',
        },
        skills: [],
        mcpServers: [],
        worker: false,
        roles: [],
        compactionStrategy: 'magic-context',
      },
      host: null,
      workerHost: null,
    });
    const agyEvents: Array<{ type: string; source?: string }> = [];
    agySession.subscribe((event) => {
      agyEvents.push(event as { type: string; source?: string });
    });
    for (const listener of agyPiListeners) {
      listener({
        type: 'message_end',
        message: {
          role: 'assistant',
          api: AGY_API_ID,
          provider: AGY_RUNTIME_PROVIDER_ID,
          model: 'gemini-4-neon',
          content: [{ type: 'text', text: 'done' }],
          stopReason: 'stop',
          usage: {
            input: 104_000,
            output: 8_300,
            cacheRead: 920_000,
            cacheWrite: 0,
            totalTokens: 42_500,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          timestamp: Date.now(),
        },
      });
    }
    expect(agyEvents.some((e) => e.type === 'warning' && e.source === 'magic-context')).toBe(false);
    expect(agyPiSession.settingsManager.getCompactionEnabled()).toBe(false);

    // 启动期 magicFailed 回退的普通会话切到 agy-acp 时应关闭自动压缩，切回普通模型后应恢复开启
    const fallbackPiSession = fakePiSession({
      isIdle: true,
      isStreaming: false,
      isCompacting: false,
      model: { id: 'claude-opus-5-5', provider: 'fynvra-a', api: 'anthropic-messages' },
      setModel: vi.fn(async (nextModel: { id: string; provider: string; api: string }) => {
        fallbackPiSession.model = nextModel;
      }),
      setThinkingLevel: vi.fn(),
    });
    mocks.createRoleSession.mockImplementationOnce(
      async (opts: { extensions?: Array<unknown> }) => {
        for (const ext of opts.extensions ?? []) {
          const factory =
            typeof ext === 'function'
              ? ext
              : (ext as { factory?: (pi: unknown) => unknown }).factory;
          await factory?.({
            on: () => () => {},
            registerTool: () => {},
            registerCommand: () => {},
          });
        }
        return { session: fallbackPiSession, warnings: [], dispose: vi.fn() };
      }
    );
    const fallbackSession = await open({
      identity: { sessionId: 'agy-guard-fallback-switch', generation: 1 },
      spec: {
        role: {
          id: 'worker',
          name: 'Worker',
          skillIds: [],
          mcpServerIds: [],
          tools: 'all',
          approvalMode: 'auto-edits',
        },
        cwd: dir,
        sessionFile: join(dir, 'agent', 'sessions', 'agy-fallback-switch.jsonl'),
        model: { providerId: 'fynvra-a', api: 'anthropic-messages', modelId: 'claude-opus-5-5' },
        skills: [],
        mcpServers: [],
        worker: false,
        roles: [],
        compactionStrategy: 'magic-context',
      },
      host: null,
      workerHost: null,
    });
    const fbEvents: Array<{ type: string; snapshot?: { effectiveStrategy?: string } }> = [];
    fallbackSession.subscribe((event) => {
      fbEvents.push(event as { type: string; snapshot?: { effectiveStrategy?: string } });
    });
    expect(fallbackPiSession.settingsManager.getCompactionEnabled()).toBe(true);
    expect(
      fbEvents.findLast((e) => e.type === 'context_runtime')?.snapshot?.effectiveStrategy
    ).toBe('native');
    await fallbackSession.setModel({
      providerId: AGY_RUNTIME_PROVIDER_ID,
      api: AGY_API_ID,
      modelId: 'gemini-4-neon',
    });
    expect(fallbackPiSession.settingsManager.getCompactionEnabled()).toBe(false);
    expect(
      fbEvents.findLast((e) => e.type === 'context_runtime')?.snapshot?.effectiveStrategy
    ).toBe('off');
    await fallbackSession.setModel({
      providerId: 'fynvra-a',
      api: 'anthropic-messages',
      modelId: 'claude-opus-5-5',
    });
    expect(fallbackPiSession.settingsManager.getCompactionEnabled()).toBe(true);
    expect(
      fbEvents.findLast((e) => e.type === 'context_runtime')?.snapshot?.effectiveStrategy
    ).toBe('native');

    // 切到 pi-ultra-rpc 时同样关闭宿主自动压缩并禁用 stateless completeText / suggestReply
    fallbackPiSession.getContextUsage.mockReturnValue({
      tokens: 999_999,
      contextWindow: 64_000,
      percent: 100,
    });
    await fallbackSession.setModel({
      providerId: PI_ULTRA_RUNTIME_PROVIDER_ID,
      api: PI_ULTRA_API_ID,
      modelId: 'gemini-4-carbon',
    });
    expect(fallbackPiSession.settingsManager.getCompactionEnabled()).toBe(false);
    expect(fbEvents.findLast((e) => e.type === 'context_runtime')?.snapshot).toMatchObject({
      context: { tokens: null, source: 'unknown', contextWindow: 200_000 },
    });
    expect(
      fbEvents.findLast((e) => e.type === 'context_runtime')?.snapshot?.effectiveStrategy
    ).toBe('off');
    await expect(
      fallbackSession.suggestReply?.({ roundId: 1, signal: new AbortController().signal })
    ).resolves.toBe('');
    await expect(
      completeText(
        {
          model: {
            id: 'gemini-4-carbon',
            provider: PI_ULTRA_RUNTIME_PROVIDER_ID,
            api: PI_ULTRA_API_ID,
          },
        } as unknown as ResolvedModel,
        { systemPrompt: '', prompt: 'hi', maxTokens: 32 },
        new AbortController().signal
      )
    ).rejects.toThrow(/pi-ultra-rpc/);
  });

  it('profile: group 会同时挂载 agy 桥与 Pi Ultra 桥，向 agy 桥传递技能，且 API 模型自动压缩开关不变', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-group-bridges-'));
    dirs.push(dir);
    const agentDir = join(dir, 'agent');
    const skillDir = join(dir, 'skills', 'group-skill');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: group-skill\ndescription: Skill visible in group agy bridge\n---\nInstructions.',
      'utf8'
    );

    const captureAppendPath = join(dir, 'captured-append.txt');
    const fakeAgyScript = join(dir, 'fake-agy-group-skills.mjs');
    writeFileSync(
      fakeAgyScript,
      `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.27' }, agentCapabilities: { mcpCapabilities: { http: true } }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
  } else if (msg.method === 'session/new') {
    writeFileSync(${JSON.stringify(captureAppendPath)}, msg.params._meta?.antigravity?.systemPrompt?.append || '', 'utf8');
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-grp-1', configOptions: [{ id: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }] } });
  } else if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-grp-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } } });
  } else if (typeof msg.method === 'string') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`,
      'utf8'
    );
    const fakeBin =
      process.platform === 'win32'
        ? (() => {
            const cmd = join(dir, 'fake-agy-group-skills.cmd');
            writeFileSync(
              cmd,
              `@echo off\r\n"${process.execPath}" "${fakeAgyScript}" %*\r\n`,
              'utf8'
            );
            return cmd;
          })()
        : (() => {
            chmodSync(fakeAgyScript, 0o755);
            return fakeAgyScript;
          })();
    setAgyWorkerConfig({
      binaryPath: fakeBin,
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', thinkingLevels: [] }],
    });

    const { streamAgy } = await import('./agy/provider');
    const piSession = fakePiSession({
      systemPrompt: 'sys',
      isIdle: true,
      isStreaming: false,
      isCompacting: false,
      model: { id: 'claude-opus-5-5', provider: 'fynvra-a', api: 'anthropic-messages' },
      setModel: vi.fn(async (nextModel: { id: string; provider: string; api: string }) => {
        piSession.model = nextModel;
      }),
      setThinkingLevel: vi.fn(),
    });
    (piSession.agent as { state?: unknown }).state = { tools: [], messages: [] };
    (piSession.agent as { prompt?: () => Promise<unknown> }).prompt = async () =>
      streamAgy(
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          api: AGY_API_ID,
          provider: AGY_RUNTIME_PROVIDER_ID,
          baseUrl: 'http://agy-cli.invalid',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 1000,
          maxTokens: 100,
        },
        normalizeContext({
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 0 }],
        })
      ).result();
    mocks.createRoleSession.mockResolvedValue({
      session: piSession,
      warnings: [],
      dispose: vi.fn(),
    });

    const open = createPiSessionFactory({
      agentDir,
      resolveModel: async (modelSpec) =>
        ({
          model: {
            id: modelSpec.modelId,
            provider: modelSpec.providerId,
            api: modelSpec.api,
            contextWindow: 200_000,
          },
          windowSource: 'catalog',
        }) as unknown as ResolvedModel,
    });

    const session = await open({
      identity: { sessionId: 'group-bridges-1', generation: 1 },
      spec: {
        role: {
          id: 'assistant',
          name: 'Assistant',
          skillIds: ['group-skill'],
          mcpServerIds: [],
          tools: 'all',
          approvalMode: 'auto-edits',
        },
        cwd: dir,
        sessionFile: join(agentDir, 'sessions', 'group-bridges-1.jsonl'),
        model: { providerId: 'fynvra-a', api: 'anthropic-messages', modelId: 'claude-opus-5-5' },
        skills: [skillDir],
        mcpServers: [],
        worker: false,
        roles: [],
        compactionStrategy: 'native',
        profile: 'group',
      },
      host: null,
      workerHost: null,
    });

    try {
      // 1. 群会话使用普通 API 模型时，挂上两座桥后自动压缩仍保持 native 策略（true）
      expect(piSession.settingsManager.getCompactionEnabled()).toBe(true);

      // 2. 切到 Pi Ultra 触发 piUltraBridge.onModelChanged，关闭自动压缩
      await session.setModel({
        providerId: PI_ULTRA_RUNTIME_PROVIDER_ID,
        api: PI_ULTRA_API_ID,
        modelId: 'gemini-4-carbon',
      });
      expect(piSession.settingsManager.getCompactionEnabled()).toBe(false);

      // 3. 切回普通 API 模型恢复 native 自动压缩
      await session.setModel({
        providerId: 'fynvra-a',
        api: 'anthropic-messages',
        modelId: 'claude-opus-5-5',
      });
      expect(piSession.settingsManager.getCompactionEnabled()).toBe(true);

      // 4. 切到 agy-acp 触发 agyBridge.onModelChanged，关闭自动压缩并执行一轮验证技能列表已送入 agy 桥
      await session.setModel({
        providerId: AGY_RUNTIME_PROVIDER_ID,
        api: AGY_API_ID,
        modelId: 'gemini-4-neon',
      });
      expect(piSession.settingsManager.getCompactionEnabled()).toBe(false);

      await (piSession.agent as unknown as { prompt: () => Promise<unknown> }).prompt();
      const capturedAppend = readFileSync(captureAppendPath, 'utf8');
      expect(capturedAppend).toContain('group-skill');
      expect(capturedAppend).toContain('mcp_fynvra_read');
    } finally {
      setAgyWorkerConfig({ models: [] });
      await session.dispose();
      await closeAllAgySessions();
      await closeHostMcp();
    }
  });
});
