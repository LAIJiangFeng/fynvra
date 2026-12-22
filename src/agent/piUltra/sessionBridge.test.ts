import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSupportedThinkingLevels, normalizeContext } from '@earendil-works/pi-ai';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import type { FynvraSessionEvent, Role } from '@fynvra/core';
import { AGY_API_ID, AGY_CONTEXT_WINDOW, AGY_RUNTIME_PROVIDER_ID } from '@shared/agy/constants';
import { PI_ULTRA_MODELS } from '@shared/piUltra/catalog';
import { PI_ULTRA_API_ID, PI_ULTRA_RUNTIME_PROVIDER_ID } from '@shared/piUltra/constants';
import type { SpawnSessionSpec } from '@shared/types/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createModelRegistry, createWorkerModelRuntime } from '../models';
import { createPiSessionFactory } from '../piSession';
import { closePiUltraBridgeServer } from './bridgeServer';
import { probePiUltraAuth } from './probe';
import { streamPiUltra } from './provider';
import { closeAllPiUltraSessions } from './registry';
import { attachPiUltraBridgeToSession } from './sessionBridge';
import { setPiUltraWorkerConfig } from './workerConfig';

const tempDirs: string[] = [];

afterEach(async () => {
  setPiUltraWorkerConfig({});
  await closeAllPiUltraSessions();
  await closePiUltraBridgeServer();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

interface FakePiOptions {
  version: string;
  authStatus: 'ready' | 'not_ready' | 'invalid';
  authReason?: string;
  captureLogPath?: string;
  scenario?: 'normal' | 'abort-wait' | 'thinking' | 'usage';
}

function writeFakePiScript(dir: string, options: FakePiOptions): string {
  const scriptPath = join(dir, 'fake-pi-cli.mjs');
  const script = `
import { appendFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const captureLog = ${JSON.stringify(options.captureLogPath ?? '')};
const scenario = ${JSON.stringify(options.scenario ?? 'normal')};

if (captureLog) {
  appendFileSync(
    captureLog,
    JSON.stringify({
      args,
      piAgentDir: process.env.PI_CODING_AGENT_DIR ?? null,
      hostAgentDir: process.env.FYNVRA_HOST_PI_AGENT_DIR ?? null,
      piOffline: process.env.PI_OFFLINE ?? null,
    }) + '\\n',
    'utf8'
  );
}

if (args.includes('--version')) {
  process.stdout.write(${JSON.stringify(options.version)} + '\\n');
  process.exit(0);
}

if (args[0] === 'auth' && args[1] === 'check') {
  const status = ${JSON.stringify(options.authStatus)};
  const reason = ${JSON.stringify(options.authReason ?? '')};
  process.stdout.write(
    JSON.stringify({
      provider: 'google-ai-ultra',
      status,
      ...(reason ? { reason } : {}),
    }) + '\\n'
  );
  process.exit(status === 'ready' ? 0 : status === 'not_ready' ? 1 : 2);
}

if (!args.includes('--mode') || !args.includes('rpc')) {
  process.stderr.write('unexpected args: ' + args.join(' '));
  process.exit(2);
}

// 校验必须带有隔离旗标与显式 -e 宿主扩展路径
const extIndex = args.indexOf('-e');
if (extIndex < 0 || !args[extIndex + 1]) {
  process.stderr.write('missing -e bridge extension path');
  process.exit(2);
}
if (!args.includes('--no-builtin-tools') || !args.includes('--no-extensions')) {
  process.stderr.write('missing --no-builtin-tools or --no-extensions');
  process.exit(2);
}

const extPath = args[extIndex + 1];
const sessionIdx = args.indexOf('--session');
const rpcSessionFile = sessionIdx >= 0 ? args[sessionIdx + 1] : '';

// 验证未携带 Bearer Token 访问回环桥被 401 拒绝
const bridgeUrl = process.env.FYNVRA_PI_ULTRA_BRIDGE_URL;
const unauthStatus = await new Promise((resolve, reject) => {
  const req = http.get(bridgeUrl + '/bootstrap', (res) => {
    res.resume();
    resolve(res.statusCode);
  });
  req.on('error', reject);
});

const registeredTools = new Map();
const eventHandlers = new Map();
const mockPi = {
  registerTool(def) {
    registeredTools.set(def.name, def);
  },
  on(eventName, handler) {
    const list = eventHandlers.get(eventName) || [];
    list.push(handler);
    eventHandlers.set(eventName, list);
  },
};

const extModule = await import(pathToFileURL(extPath).href);
await extModule.default(mockPi);

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + '\\n');
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let aborted = false;
let model = { provider: args[args.indexOf('--provider') + 1], id: args[args.indexOf('--model') + 1] };
let thinkingLevel = args[args.indexOf('--thinking') + 1];
let statsAction;
let lateReply;

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const cmd = JSON.parse(trimmed);
  if (captureLog) appendFileSync(captureLog, JSON.stringify(cmd) + '\\n');

  if (cmd.type === 'get_state') {
    if (scenario === 'usage') {
      model.contextWindow = model.id === 'gemini-4-carbon' ? 128000 : 96000;
      model.thinkingLevelMap = { low: null, high: 'high' };
      if (model.id === 'gemini-4-hydrogen') {
        model.contextWindow = 1.5;
        model.thinkingLevelMap = { low: 1, high: 'HIGH', xhigh: 'high' };
      }
    }
    emit({ id: cmd.id, type: 'response', command: cmd.type, success: true, data: { model, thinkingLevel } });
    return;
  }
  if (scenario === 'usage' && cmd.type === 'get_session_stats') {
    const reply = (contextUsage) => emit({
      id: cmd.id, type: 'response', command: cmd.type, success: true,
      data: { tokens: { total: 777777 }, contextUsage },
    });
    if (statsAction === 'hold') {
      lateReply = () => reply({ tokens: 99999, contextWindow: 128000 });
      return;
    }
    if (statsAction === 'unsupported') {
      emit({ id: cmd.id, type: 'response', command: cmd.type, success: false, error: 'unsupported' });
      return;
    }
    if (statsAction === 'missing') return reply(undefined);
    if (statsAction.startsWith('invalid-')) {
      const unsafe = Number.MAX_SAFE_INTEGER + 1;
      if (statsAction === 'invalid-window') reply({ tokens: 30, contextWindow: unsafe });
      else reply({ tokens: statsAction === 'invalid-fraction' ? 1.5 : unsafe, contextWindow: 30000 });
      // 确保脏统计在本轮结束前到达，不能靠下一轮的过期检查掩盖校验错误。
      emit({ type: 'agent_end', messages: [] });
      return;
    }
    if (statsAction === 'auto') {
      // agent_end 后才压缩，压缩前的统计延迟到压缩后才到达。
      statsAction = 'unknown';
      emit({ type: 'auto_compaction_start' });
      emit({ type: 'auto_compaction_end', result: { tokensBefore: 90000, estimatedTokensAfter: 1.5 } });
      reply({ tokens: 90000, contextWindow: 128000 });
      return;
    }
    if (statsAction === 'unknown' || statsAction === 'compact') {
      reply({ tokens: null, contextWindow: 120000, percent: null });
    } else if (statsAction === 'fallback') {
      reply({ tokens: 0, contextWindow: 0 });
    } else {
      reply({ tokens: 3200, contextWindow: 64000, percent: 5 });
    }
    lateReply?.();
    lateReply = undefined;
    return;
  }
  if (cmd.type === 'set_model') {
    model = { provider: cmd.provider, id: cmd.modelId };
    thinkingLevel = 'medium';
    emit({ id: cmd.id, type: 'response', command: cmd.type, success: true, data: model });
    return;
  }
  if (cmd.type === 'set_thinking_level') {
    if (scenario === 'thinking' && cmd.level === 'low') {
      emit({ id: cmd.id, type: 'response', command: cmd.type, success: false, error: 'low rejected' });
      return;
    }
    thinkingLevel = scenario === 'thinking' && cmd.level === 'xhigh' ? 'high' : cmd.level;
    emit({ id: cmd.id, type: 'response', command: cmd.type, success: true });
    return;
  }

  if (cmd.type === 'abort') {
    aborted = true;
    emit({ id: cmd.id, type: 'response', command: 'abort', success: true });
    emit({ type: 'agent_end', messages: [], aborted: true, willRetry: false });
    return;
  }

  if (cmd.type !== 'prompt') {
    emit({ id: cmd.id, type: 'response', command: cmd.type, success: false, error: 'unsupported' });
    return;
  }

  emit({
    id: cmd.id,
    type: 'response',
    command: 'prompt',
    success: true,
    data: { disposition: 'started' },
  });

  if (rpcSessionFile) {
    writeFileSync(rpcSessionFile, JSON.stringify({ role: 'user', message: cmd.message }) + '\\n', 'utf8');
  }

  if (scenario === 'thinking') {
    const providerThinkingLevel = thinkingLevel === 'xhigh' ? 'high' : thinkingLevel;
    emit({ type: 'message_end', message: { role: 'assistant', thinkingLevel, providerThinkingLevel } });
    emit({ type: 'agent_end', messages: [], willRetry: false });
    return;
  }

  if (scenario === 'usage') {
    statsAction = cmd.message;
    const message = { role: 'assistant', stopReason: 'stop', usage: { totalTokens: 123 } };
    emit({ type: 'message_end', message });
    if (statsAction === 'compact') {
      emit({ type: 'compaction_start' });
      emit({ type: 'compaction_end', result: { estimatedTokensAfter: 400 } });
    } else if (statsAction !== 'fallback') {
      emit({ type: 'turn_end', message, toolResults: [] });
    }
    if (statsAction.startsWith('invalid-')) return;
    emit({ type: 'agent_end', messages: [message], willRetry: false });
    emit({ type: 'agent_settled', aborted: false });
    return;
  }

  // 执行 before_agent_start 获取实时 systemPrompt（含 Plan 模式切换变化）
  let effectiveSystemPrompt = '';
  for (const fn of eventHandlers.get('before_agent_start') || []) {
    const out = await fn({});
    if (out && typeof out.systemPrompt === 'string') effectiveSystemPrompt = out.systemPrompt;
  }

  if (scenario === 'abort-wait') {
    emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'thinking_start' },
    });
    emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'thinking_delta', delta: 'Waiting before abort...' },
    });
    return;
  }

  // Turn 阶段 1：思考增量
  emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start' } });
  emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_delta', delta: 'Checking bridged tools...' },
  });
  emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_end', content: 'Checking bridged tools...' },
  });

  // 执行 read、edit、被 ApprovalGate 拦截的 bash、以及 fynvra_config
  const callBridgedTool = async (callId, toolName, toolArgs) => {
    emit({ type: 'tool_execution_start', toolCallId: callId, toolName, args: toolArgs });
    const def = registeredTools.get(toolName);
    if (!def) {
      const missingRes = { content: [{ type: 'text', text: 'missing ' + toolName }], isError: true };
      emit({ type: 'tool_execution_end', toolCallId: callId, toolName, result: missingRes, isError: true });
      return missingRes;
    }
    const res = await def.execute(callId, toolArgs, new AbortController().signal);
    emit({ type: 'tool_execution_end', toolCallId: callId, toolName, result: res, isError: res.isError === true });
    return res;
  };

  const readRes = await callBridgedTool('rpc-call-1', 'read', { path: 'sample.txt' });
  const editRes = await callBridgedTool('rpc-call-2', 'write', {
    path: 'created-by-pi.txt',
    content: 'created via rpc host bridge',
  });
  const bashBlockedRes = await callBridgedTool('rpc-call-3', 'bash', {
    command: 'git push origin main',
  });
  const configRes = await callBridgedTool('rpc-call-4', 'fynvra_config', {
    target: 'role',
    action: 'list',
  });

  if (aborted) return;

  const summary = {
    unauthStatus,
    promptSeen: cmd.message,
    imagesCount: Array.isArray(cmd.images) ? cmd.images.length : 0,
    hasPlanHint: effectiveSystemPrompt.includes('Plan mode'),
    readText: readRes?.content?.[0]?.text ?? '',
    writeError: editRes?.isError === true,
    bashBlocked: bashBlockedRes?.isError === true,
    bashReason: bashBlockedRes?.content?.[0]?.text ?? '',
    hasConfigTool: registeredTools.has('fynvra_config'),
    configError: configRes?.isError === true,
  };

  const replyText = JSON.stringify(summary);
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_start' } });
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: replyText } });
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_end', content: replyText } });

  const usage = {
    input: 1200,
    output: 180,
    cacheRead: 300,
    cacheWrite: 0,
    totalTokens: 1680,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  emit({
    type: 'message_end',
    message: {
      role: 'assistant',
      stopReason: 'stop',
      usage,
    },
  });
  emit({ type: 'agent_end', messages: [], willRetry: false });
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

async function usageRuntime() {
  const cwd = mkdtempSync(join(tmpdir(), 'fynvra-ultra-usage-'));
  tempDirs.push(cwd);
  const captureLogPath = join(cwd, 'rpc.jsonl');
  const binaryPath = writeFakePiScript(cwd, {
    version: '1.10.0',
    authStatus: 'ready',
    scenario: 'usage',
    captureLogPath,
  });
  setPiUltraWorkerConfig({ binaryPath });
  const agentDir = join(cwd, 'agent');
  const spec: SpawnSessionSpec = {
    role: {
      id: 'worker',
      name: 'Worker',
      tools: 'readonly',
      approvalMode: 'auto-edits',
      skillIds: [],
      mcpServerIds: [],
    },
    cwd,
    sessionFile: join(cwd, 'session.jsonl'),
    model: {
      providerId: PI_ULTRA_RUNTIME_PROVIDER_ID,
      api: PI_ULTRA_API_ID,
      modelId: 'gemini-4-carbon',
      thinking: 'high',
    },
    skills: [],
    mcpServers: [],
    worker: false,
    roles: [],
    compactionStrategy: 'native',
  };
  const registry = createModelRegistry(await createWorkerModelRuntime(agentDir));
  return { registry, agentDir, spec, captureLogPath };
}

async function usageBridge() {
  const { registry, agentDir, spec, captureLogPath } = await usageRuntime();
  const { model } = await registry.resolve(spec.model);
  const agent = {
    state: { tools: [] },
    prompt(text: string, id = model.id, reasoning: 'high' | 'xhigh' | 'low' = 'high') {
      const transcript = normalizeContext({
        messages: [{ role: 'user', content: [{ type: 'text', text }], timestamp: 0 }],
      });
      return streamPiUltra({ ...model, id }, transcript, { reasoning }).result();
    },
  };
  const updated = vi.fn();
  const bridge = attachPiUltraBridgeToSession({
    session: { agent, model } as unknown as AgentSession,
    sessionId: 'ultra-usage',
    agentDir,
    spec,
    onContextUpdated: () => updated(bridge.getContextUsage()),
  });
  const calls = () =>
    readFileSync(captureLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  return { bridge, updated, calls, prompt: agent.prompt };
}

describe('Google AI Ultra (Pi CLI) 探测与 RPC 端到端桥接', () => {
  it('会话快照只发布 CLI 的窗口和占用，换档保留、换模型清空，压缩后重新校准', async () => {
    const { registry, agentDir, spec } = await usageRuntime();
    const open = createPiSessionFactory({ agentDir, resolveModel: registry.resolve });
    const session = await open({
      identity: { sessionId: 'ultra-context', generation: 1 },
      spec,
      host: null,
      workerHost: null,
    });
    const events: FynvraSessionEvent[] = [];
    session.subscribe((event) => events.push(event));
    const latest = () => events.findLast((e) => e.type === 'context_runtime')?.snapshot;
    const fallback = {
      tokens: null,
      source: 'unknown',
      contextWindow: 1_048_576,
      windowSource: 'estimated',
    };
    const report = { tokens: 3200, source: 'cli', contextWindow: 64_000, windowSource: 'cli' };
    try {
      expect(latest()).toMatchObject({ configuredStrategy: 'native', effectiveStrategy: 'off' });
      expect(latest()?.context).toEqual(fallback);
      await session.prompt('report');
      await vi.waitFor(() => expect(latest()?.context).toEqual(report));
      expect(events.find((e) => e.type === 'usage')?.totalTokens).toBe(123);
      await session.setModel({ ...spec.model, thinking: 'medium' });
      expect(latest()?.context).toEqual(report);

      await session.prompt('auto');
      const unknown = { ...fallback, contextWindow: 120_000, windowSource: 'cli' };
      await vi.waitFor(() => expect(latest()?.context).toEqual(unknown));
      await session.prompt('compact');
      await vi.waitFor(() =>
        expect(latest()?.context).toEqual({ ...unknown, tokens: 400, source: 'compaction' })
      );
      await session.prompt('report');
      await vi.waitFor(() => expect(latest()?.context).toEqual(report));

      await session.prompt('hold');
      const neon = { ...spec.model, modelId: 'gemini-4-neon' };
      await session.setModel(neon);
      expect(latest()?.context).toEqual(fallback);
      await session.prompt('fallback');
      await vi.waitFor(() =>
        expect(latest()?.context).toEqual({ ...report, tokens: 0, contextWindow: 96_000 })
      );
      const counts = events.flatMap((e) =>
        e.type === 'context_runtime' ? [e.snapshot.context.tokens] : []
      );
      expect(new Set(counts)).toEqual(new Set([null, 3200, 400, 0]));

      await session.setModel({
        api: AGY_API_ID,
        providerId: AGY_RUNTIME_PROVIDER_ID,
        modelId: neon.modelId,
      });
      expect(latest()?.context).toMatchObject({ tokens: null, contextWindow: AGY_CONTEXT_WINDOW });
      await session.setModel(neon);
      expect(latest()?.context).toEqual(fallback);
      expect(events.filter((e) => e.type === 'error')).toEqual([]);
    } finally {
      await session.dispose();
    }
  });

  it('只读当前窗口，不改助手用量；自动压缩清除旧值，手动压缩可保留估算', async () => {
    const { bridge, updated, calls, prompt } = await usageBridge();
    try {
      expect(bridge.getContextUsage()).toBeUndefined();
      const message = await prompt('report');
      const report = { tokens: 3200, contextWindow: 64000 };
      await vi.waitFor(() => expect(bridge.getContextUsage()).toEqual(report));
      expect(message.usage.totalTokens).toBe(123);
      expect(updated.mock.calls).toEqual([[{ tokens: null, contextWindow: 128000 }], [report]]);

      await prompt('auto');
      await vi.waitFor(() =>
        expect(bridge.getContextUsage()).toEqual({ tokens: null, contextWindow: 120000 })
      );
      expect(updated).not.toHaveBeenCalledWith(expect.objectContaining({ tokens: 90000 }));

      await prompt('compact');
      await vi.waitFor(() =>
        expect(bridge.getContextUsage()).toEqual({
          tokens: 400,
          estimated: true,
          contextWindow: 120000,
        })
      );
      await prompt('fallback');
      await vi.waitFor(() =>
        expect(bridge.getContextUsage()).toEqual({ tokens: 0, contextWindow: 128000 })
      );
      expect(calls().filter((call) => call.type === 'get_session_stats')).toHaveLength(5);
    } finally {
      await bridge.dispose();
    }
    expect(bridge.getContextUsage()).toBeUndefined();
  });

  it('无有效窗口不报告，脏计数不覆盖快照，错档或畸形映射不发送提示词', async () => {
    const { bridge, updated, calls, prompt } = await usageBridge();
    const id = 'gemini-4-hydrogen';
    try {
      await prompt('invalid-window', id);
      expect(bridge.getContextUsage()).toBeUndefined();
      await prompt('report', id);
      await vi.waitFor(() => expect(bridge.getContextUsage()?.tokens).toBe(3200));
      await prompt('invalid-fraction', id);
      await prompt('invalid-unsafe', id);
      expect(bridge.getContextUsage()).toEqual({ tokens: 3200, contextWindow: 64000 });
      expect(updated).toHaveBeenCalledTimes(1);
      for (const level of ['xhigh', 'low'] as const) {
        expect((await prompt('blocked', id, level)).errorMessage).toContain(
          `不支持思考档位 ${level}`
        );
      }
      expect(calls().filter((call) => call.type === 'prompt')).toHaveLength(4);
    } finally {
      await bridge.dispose();
    }
  });

  it('统计无数据、失败或迟到不阻塞下一轮；同档换模型清空快照并核对原生映射', async () => {
    const { bridge, updated, calls, prompt } = await usageBridge();
    const neon = 'gemini-4-neon';
    try {
      for (const action of ['missing', 'unsupported', 'hold', 'report']) {
        expect((await prompt(action)).stopReason).toBe('stop');
      }
      await vi.waitFor(() => expect(bridge.getContextUsage()?.tokens).toBe(3200));
      expect(updated.mock.calls).toHaveLength(2);
      await prompt('hold');
      bridge.onModelChanged(PI_ULTRA_API_ID, neon);
      expect(bridge.getContextUsage()).toBeUndefined();
      await prompt('fallback', neon);
      await vi.waitFor(() =>
        expect(bridge.getContextUsage()).toEqual({ tokens: 0, contextWindow: 96000 })
      );
      expect(updated).not.toHaveBeenCalledWith(expect.objectContaining({ tokens: 99999 }));
      expect((await prompt('blocked', neon, 'xhigh')).errorMessage).toMatch(/不支持思考档位 xhigh/);
      expect((await prompt('blocked', neon, 'low')).errorMessage).toMatch(/不支持思考档位 low/);
      expect(calls().filter((call) => call.type === 'set_thinking_level')).toMatchObject([
        { level: 'high' },
      ]);
      expect(calls().filter((call) => call.type === 'prompt')).toHaveLength(6);
    } finally {
      await bridge.dispose();
    }
  });

  it('启动和复用时核对实际档位，换模型重设同档，回报不符或拒绝后不发送 prompt', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'fynvra-ultra-thinking-'));
    tempDirs.push(cwd);
    const agentDir = join(cwd, 'agent');
    const captureLogPath = join(cwd, 'rpc.jsonl');
    const binaryPath = writeFakePiScript(cwd, {
      version: '1.9.0',
      authStatus: 'ready',
      scenario: 'thinking',
      captureLogPath,
    });
    setPiUltraWorkerConfig({ binaryPath });
    const model = {
      providerId: PI_ULTRA_RUNTIME_PROVIDER_ID,
      api: PI_ULTRA_API_ID,
      modelId: 'gemini-4-carbon',
    };
    const registry = createModelRegistry(await createWorkerModelRuntime(agentDir));
    const resolved = await registry.resolve(model);
    expect(getSupportedThinkingLevels(resolved.model)).toEqual(['low', 'medium', 'high']);
    const factory = createPiSessionFactory({ agentDir, resolveModel: registry.resolve });
    const session = await factory({
      identity: { sessionId: 'ultra-thinking', generation: 1 },
      spec: {
        role: {
          id: 'worker',
          name: 'Worker',
          tools: 'all',
          approvalMode: 'auto-edits',
          skillIds: [],
          mcpServerIds: [],
          builtin: false,
        },
        cwd,
        sessionFile: join(cwd, 'session.jsonl'),
        model: { ...model, thinking: 'high' },
        skills: [],
        mcpServers: [],
        worker: false,
        roles: [],
        compactionStrategy: 'off',
      },
      host: null,
      workerHost: null,
    });
    const errors: string[] = [];
    session.subscribe((event) => {
      if (event.type === 'error') errors.push(event.message);
    });
    try {
      await session.prompt('启动');
      for (const thinking of ['high', 'xhigh', 'medium', 'low', 'xhigh'] as const) {
        await session.setModel({ ...model, modelId: 'gemini-4-neon', thinking });
        await session.prompt(thinking);
      }
      expect(errors).toEqual([
        expect.stringMatching(/xhigh.*high/),
        expect.stringContaining('low rejected'),
        expect.stringMatching(/xhigh.*high/),
      ]);
      const calls = readFileSync(captureLogPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(calls).toMatchObject([
        { args: expect.arrayContaining(['--thinking', 'high']) },
        { type: 'get_state' },
        { type: 'prompt' },
        { type: 'get_session_stats' },
        { type: 'set_model', provider: 'google-ai-ultra', modelId: 'gemini-4-neon' },
        { type: 'set_thinking_level', level: 'high' },
        { type: 'get_state' },
        { type: 'prompt' },
        { type: 'get_session_stats' },
        { type: 'set_thinking_level', level: 'xhigh' },
        { type: 'get_state' },
        { args: expect.arrayContaining(['--thinking', 'medium']) },
        { type: 'get_state' },
        { type: 'prompt' },
        { type: 'get_session_stats' },
        { type: 'set_thinking_level', level: 'low' },
        { args: expect.arrayContaining(['--thinking', 'xhigh']) },
        { type: 'get_state' },
        { type: 'prompt' },
      ]);
    } finally {
      await session.dispose();
    }
  });

  it('probePiUltraAuth 隔离 PI_CODING_AGENT_DIR 并识别版本号与各类认证状态', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-probe-e2e-'));
    tempDirs.push(dir);
    const captureLogPath = join(dir, 'probe-calls.jsonl');

    const tooOldBin = writeFakePiScript(dir, {
      version: '1.8.9',
      authStatus: 'ready',
      captureLogPath,
    });
    expect(
      await probePiUltraAuth({
        customBinaryPath: tooOldBin,
        env: { PI_CODING_AGENT_DIR: '/fynvra/internal/agent' },
      })
    ).toMatchObject({
      status: 'too-old',
      version: '1.8.9',
      models: [],
    });

    const signedOutBin = writeFakePiScript(dir, {
      version: '1.9.0',
      authStatus: 'not_ready',
      authReason: 'missing_oauth',
      captureLogPath,
    });
    expect(
      await probePiUltraAuth({
        customBinaryPath: signedOutBin,
        noRefresh: true,
        env: {
          PI_CODING_AGENT_DIR: '/fynvra/internal/agent',
          FYNVRA_HOST_PI_AGENT_DIR: '/users/real-home/.pi/agent',
        },
      })
    ).toMatchObject({
      status: 'signed-out',
      version: '1.9.0',
      reason: 'missing_oauth',
      models: [],
    });

    const readyBin = writeFakePiScript(dir, {
      version: '1.9.0',
      authStatus: 'ready',
      captureLogPath,
    });
    const readyResult = await probePiUltraAuth({
      customBinaryPath: readyBin,
      env: { PI_CODING_AGENT_DIR: '/fynvra/internal/agent' },
    });
    expect(readyResult).toMatchObject({
      status: 'signed-in',
      version: '1.9.0',
      binarySource: 'custom',
      models: PI_ULTRA_MODELS,
    });

    const records = readFileSync(captureLogPath, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            args: string[];
            piAgentDir: string | null;
            piOffline: string | null;
          }
      );
    // 第一行来自 tooOld，后面来自 signedOut(--no-refresh) 与 ready
    expect(
      records.some(
        (r) => r.args.includes('--no-refresh') && r.piAgentDir === '/users/real-home/.pi/agent'
      )
    ).toBe(true);
    expect(
      records.some((r) => r.args[0] === 'auth' && r.piAgentDir === null && r.piOffline === '1')
    ).toBe(true);

    expect(
      await probePiUltraAuth({
        customBinaryPath: join(dir, 'missing-binary.exe'),
      })
    ).toMatchObject({ status: 'not-installed', binarySource: 'none', models: [] });
  });

  it('通过 pi --mode rpc 与 -e 桥接扩展打通工具执行、ApprovalGate 三档审批、Plan 提示同步与 jsonl 持久化', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fynvra-pi-ultra-rpc-e2e-'));
    tempDirs.push(root);
    const agentDir = join(root, 'agent');
    const cwd = join(root, 'workspace');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, 'sample.txt'), 'hello ultra workspace', 'utf8');

    const fakePi = writeFakePiScript(root, {
      version: '1.9.0',
      authStatus: 'ready',
    });
    setPiUltraWorkerConfig({ binaryPath: fakePi });

    const runtime = await createWorkerModelRuntime(agentDir);
    const registry = createModelRegistry(runtime);

    const role: Role = {
      id: 'developer',
      name: 'Developer',
      systemPrompt: 'Follow strict Fynvra test rules.',
      tools: 'all',
      approvalMode: 'auto-edits',
      skillIds: [],
      mcpServerIds: [],
      builtin: false,
    };

    const sessionFile = join(root, 'session.jsonl');
    const spec: SpawnSessionSpec = {
      role,
      cwd,
      sessionFile,
      model: {
        providerId: PI_ULTRA_RUNTIME_PROVIDER_ID,
        api: PI_ULTRA_API_ID,
        modelId: 'gemini-4-carbon',
        thinking: 'high',
      },
      skills: [],
      mcpServers: [],
      worker: false,
      roles: [],
      compactionStrategy: 'off',
    };

    const approvalRequests: string[] = [];
    const hostConfigure = vi.fn(async (input: unknown) => ({
      ok: true as const,
      result: { input, ok: true },
    }));

    const factory = createPiSessionFactory({
      agentDir,
      resolveModel: (modelSpec) => registry.resolve(modelSpec),
    });

    const session = await factory({
      identity: { sessionId: 'ultra-e2e-1', generation: 1 },
      spec,
      host: null,
      workerHost: null,
      configHost: { configure: hostConfigure },
      approval: {
        request: async (request) => {
          approvalRequests.push(`${request.toolName}:${request.detail}`);
          return 'deny';
        },
      },
    });

    const events: Array<{ type: string; [k: string]: unknown }> = [];
    session.subscribe((event) => {
      events.push(event as { type: string; [k: string]: unknown });
    });

    // 合法的 1x1 透明 PNG，确保可通过 pi 图像缩放预处理并直传给 RPC 子进程
    const valid1x1PngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    await session.prompt('Run RPC host bridge turn', [
      { data: valid1x1PngBase64, mimeType: 'image/png' },
    ]);

    expect(events.find((e) => e.type === 'error')).toBeUndefined();
    expect(approvalRequests).toEqual(['bash:git push origin main']);
    expect(hostConfigure).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(cwd, 'created-by-pi.txt'), 'utf8')).toBe(
      'created via rpc host bridge'
    );

    // 每个工具只发射一次 tool_start / tool_end（RPC stdout 与回环桥不重复）
    const toolStarts = events.filter((e) => e.type === 'tool_start');
    expect(toolStarts.map((e) => e.toolName)).toEqual(['read', 'write', 'bash', 'fynvra_config']);
    expect(
      events.some((e) => e.type === 'thinking_delta' && e.delta === 'Checking bridged tools...')
    ).toBe(true);

    const endMsg = events.findLast((e) => e.type === 'message_end' && e.role === 'assistant');
    expect(endMsg).toBeDefined();
    const summary1 = JSON.parse(String(endMsg?.text ?? '{}')) as Record<string, unknown>;
    expect(summary1).toEqual({
      unauthStatus: 401,
      promptSeen: 'Run RPC host bridge turn',
      imagesCount: 1,
      hasPlanHint: false,
      readText: 'hello ultra workspace',
      writeError: false,
      bashBlocked: true,
      bashReason: expect.any(String),
      hasConfigTool: true,
      configError: false,
    });

    // 第二轮切换 Plan 模式与模型，验证 before_agent_start 实时同步 systemPrompt
    session.setPlanMode?.(true);
    await session.setModel({
      providerId: PI_ULTRA_RUNTIME_PROVIDER_ID,
      api: PI_ULTRA_API_ID,
      modelId: 'gemini-4-neon',
      thinking: 'xhigh',
    });
    await session.prompt('Turn 2 in plan mode');

    const endMsg2 = events.findLast((e) => e.type === 'message_end' && e.role === 'assistant');
    const summary2 = JSON.parse(String(endMsg2?.text ?? '{}')) as Record<string, unknown>;
    expect(summary2.hasPlanHint).toBe(true);

    await session.dispose();

    // 验证 jsonl 中工具调用与结果按时序落盘
    const jsonlLines = readFileSync(sessionFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { type: string; message?: { role?: string } });
    const messageRoles = jsonlLines
      .filter((entry) => entry.type === 'message')
      .map((entry) => entry.message?.role);
    expect(messageRoles).toEqual([
      'system',
      'user',
      'assistant',
      'toolResult',
      'assistant',
      'toolResult',
      'assistant',
      'toolResult',
      'assistant',
      'toolResult',
      'assistant',
      'system',
      'user',
      'assistant',
      'toolResult',
      'assistant',
      'toolResult',
      'assistant',
      'toolResult',
      'assistant',
      'toolResult',
      'assistant',
    ]);
  });

  it('会话中止时向 RPC 子进程发送 abort 并优雅结束当前回合', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fynvra-pi-ultra-abort-'));
    tempDirs.push(root);
    const agentDir = join(root, 'agent');
    const cwd = join(root, 'workspace');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const fakePi = writeFakePiScript(root, {
      version: '1.9.0',
      authStatus: 'ready',
      scenario: 'abort-wait',
    });
    setPiUltraWorkerConfig({ binaryPath: fakePi });

    const runtime = await createWorkerModelRuntime(agentDir);
    const registry = createModelRegistry(runtime);
    const factory = createPiSessionFactory({
      agentDir,
      resolveModel: (modelSpec) => registry.resolve(modelSpec),
    });

    const session = await factory({
      identity: { sessionId: 'ultra-abort-1', generation: 1 },
      spec: {
        role: {
          id: 'worker',
          name: 'Worker',
          tools: 'all',
          approvalMode: 'auto-edits',
          skillIds: [],
          mcpServerIds: [],
          builtin: false,
        },
        cwd,
        sessionFile: join(root, 'abort.jsonl'),
        model: {
          providerId: PI_ULTRA_RUNTIME_PROVIDER_ID,
          api: PI_ULTRA_API_ID,
          modelId: 'gemini-3.5-flash-lite',
          thinking: 'minimal',
        },
        skills: [],
        mcpServers: [],
        worker: false,
        roles: [],
        compactionStrategy: 'off',
      },
      host: null,
      workerHost: null,
    });

    const events: Array<{ type: string }> = [];
    session.subscribe((ev) => events.push(ev));

    const turnPromise = session.prompt('Trigger abort test');
    // 等待 thinking_delta 发出后再触发中止
    await vi.waitFor(() => expect(events.some((e) => e.type === 'thinking_delta')).toBe(true));
    await session.abort();
    await turnPromise;
    await session.dispose();

    expect(events.some((e) => e.type === 'message_end')).toBe(true);
  });

  it('beforeToolCall 拦下工具调用时返回拒绝原因且绝不执行 tool.execute', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fynvra-pi-ultra-block-'));
    tempDirs.push(root);
    const agentDir = join(root, 'agent');
    mkdirSync(agentDir, { recursive: true });
    const executeSpy = vi.fn(async () => ({
      content: [{ type: 'text', text: 'SHOULD_NOT_EXECUTE' }],
      details: {},
    }));

    const scriptPath = join(root, 'fake-pi-block.mjs');
    writeFileSync(
      scriptPath,
      `
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.10.0\\n');
  process.exit(0);
}
const extPath = args[args.indexOf('-e') + 1];
const registeredTools = new Map();
const mockPi = {
  registerTool(def) { registeredTools.set(def.name, def); },
  on() {},
};
const extModule = await import(pathToFileURL(extPath).href);
await extModule.default(mockPi);
const emit = (p) => process.stdout.write(JSON.stringify(p) + '\\n');
createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === 'get_state') {
    emit({ id: cmd.id, type: 'response', command: 'get_state', success: true, data: { model: { provider: 'google-ai-ultra', id: 'gemini-4-carbon' }, thinkingLevel: 'high' } });
    return;
  }
  if (cmd.type !== 'prompt') {
    emit({ id: cmd.id, type: 'response', command: cmd.type, success: true });
    return;
  }
  emit({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
  const def = registeredTools.get('write');
  const res = await def.execute('rpc-block-1', { path: '../outside.txt', content: 'x' }, new AbortController().signal);
  const reply = JSON.stringify(res);
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_start' } });
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: reply } });
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_end', content: reply } });
  emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', usage: { input: 1, output: 1, totalTokens: 2 } } });
  emit({ type: 'agent_end', messages: [], willRetry: false });
});
`,
      'utf8'
    );
    setPiUltraWorkerConfig({ binaryPath: scriptPath });

    const registry = createModelRegistry(await createWorkerModelRuntime(agentDir));
    const { model } = await registry.resolve({
      providerId: PI_ULTRA_RUNTIME_PROVIDER_ID,
      api: PI_ULTRA_API_ID,
      modelId: 'gemini-4-carbon',
      thinking: 'high',
    });

    const mockSession = {
      model,
      thinkingLevel: 'high',
      subscribe: () => () => {},
      agent: {
        state: {
          systemPrompt: 'sys',
          messages: [],
          tools: [
            {
              name: 'write',
              label: 'write',
              description: 'Write file',
              parameters: {
                type: 'object',
                properties: { path: { type: 'string' }, content: { type: 'string' } },
              },
              execute: executeSpy,
            },
          ],
        },
        beforeToolCall: vi.fn(async () => ({
          block: true,
          reason: 'group session: outside workspace refused',
        })),
        prompt: async () =>
          streamPiUltra(
            model,
            normalizeContext({
              messages: [
                { role: 'user', content: [{ type: 'text', text: 'write' }], timestamp: 0 },
              ],
            }),
            { reasoning: 'high' }
          ).result(),
      },
    };

    const bridge = attachPiUltraBridgeToSession({
      session: mockSession as unknown as AgentSession,
      sessionId: 'ultra-block-test',
      agentDir,
      spec: {
        role: {
          id: 'assistant',
          name: 'Assistant',
          tools: 'all',
          approvalMode: 'full',
          skillIds: [],
          mcpServerIds: [],
        },
        cwd: root,
        sessionFile: join(root, 'session.jsonl'),
        model: {
          providerId: PI_ULTRA_RUNTIME_PROVIDER_ID,
          api: PI_ULTRA_API_ID,
          modelId: 'gemini-4-carbon',
          thinking: 'high',
        },
        skills: [],
        mcpServers: [],
        worker: false,
        roles: [],
        profile: 'group',
      },
    });

    try {
      const msg = await mockSession.agent.prompt();
      const text = msg.content.find((b) => b.type === 'text')?.text ?? '';
      const parsed = JSON.parse(text) as { isError?: boolean; content?: Array<{ text?: string }> };
      expect(parsed.isError).toBe(true);
      expect(parsed.content?.[0]?.text).toBe('group session: outside workspace refused');
      expect(executeSpy).not.toHaveBeenCalled();
    } finally {
      await bridge.dispose();
    }
  });
});
