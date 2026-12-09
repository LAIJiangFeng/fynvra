import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Role } from '@fynvra/core';
import { AGY_API_ID, AGY_RUNTIME_PROVIDER_ID } from '@shared/agy/constants';
import type { SpawnSessionSpec } from '@shared/types/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createModelRegistry, createWorkerModelRuntime } from '../models';
import { createPiSessionFactory } from '../piSession';
import { closeHostMcp } from './hostMcp';
import { closeAllAgySessions } from './registry';
import { setAgyWorkerConfig } from './workerConfig';

const tempDirs: string[] = [];

afterEach(async () => {
  setAgyWorkerConfig({ models: [] });
  await closeAllAgySessions();
  await closeHostMcp();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function writeFakeAgyBinary(
  dir: string,
  outsideSecretPath: string,
  scenario: 'default' | 'usage-update' | 'multi-step-fallback' = 'default'
): string {
  const scriptPath = join(dir, `fake-agy-${scenario}.mjs`);
  const script = `#!/usr/bin/env node
import { createInterface } from 'node:readline';

const outsideSecret = ${JSON.stringify(outsideSecretPath)};
const scenario = ${JSON.stringify(scenario)};
let nextReqId = 100;
let mcpServer = null;
const pendingReplies = new Map();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

function callHost(method, params) {
  const id = nextReqId++;
  return new Promise((resolve, reject) => {
    pendingReplies.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

async function callMcp(method, params) {
  const headers = { 'content-type': 'application/json' };
  for (const h of mcpServer.headers || []) {
    headers[h.name] = h.value;
  }
  const res = await fetch(mcpServer.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: nextReqId++, method, params }),
  });
  return res.json();
}

const rl = createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (typeof msg.method !== 'string') {
    const waiter = pendingReplies.get(msg.id);
    if (waiter) {
      pendingReplies.delete(msg.id);
      if (msg.error) waiter.reject(msg.error);
      else waiter.resolve(msg.result);
    }
    return;
  }

  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'agy', version: '1.5.26' },
        agentCapabilities: { mcpCapabilities: { http: true } },
        _meta: { antigravity: { systemPrompt: { append: true } } },
      },
    });
    return;
  }
  if (method === 'session/new') {
    mcpServer = (params.mcpServers || [])[0] || null;
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: 'agy-test-session',
        configOptions: [
          {
            id: 'model',
            type: 'select',
            currentValue: 'gemini-4-neon',
            options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
          },
          {
            id: 'thought_level',
            type: 'select',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
          {
            id: 'mode',
            type: 'select',
            currentValue: 'default',
            options: [
              { value: 'default', name: 'Default' },
              { value: 'plan', name: 'Plan' },
            ],
          },
        ],
        modes: { availableModes: [{ id: 'default' }, { id: 'plan' }], currentModeId: 'default' },
      },
    });
    return;
  }
  if (method === 'session/set_config_option' || method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    const sid = params.sessionId;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking files...' } },
      },
    });

    const readOk = await callHost('fs/read_text_file', { path: 'sample.txt' });
    let blockedOutside = false;
    try {
      await callHost('fs/read_text_file', { path: outsideSecret });
    } catch {
      blockedOutside = true;
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'agy-edit-1',
          kind: 'edit',
          name: 'edit_file',
          status: 'in_progress',
          rawInput: { TargetFile: 'a.ts', TargetContent: 'old', ReplacementContent: 'new' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'agy-edit-1',
          name: 'edit_file',
          status: 'completed',
          rawOutput: 'Edited a.ts',
        },
      },
    });

    const listed = await callMcp('tools/list', {});
    const hasConfigTool = listed.result.tools.some((t) => t.name === 'fynvra_config');

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'raw-mcp-hide-1',
          name: 'mcp_fynvra_fynvra_config',
          status: 'in_progress',
        },
      },
    });
    const configResult = await callMcp('tools/call', {
      name: 'fynvra_config',
      arguments: { action: 'list' },
    });

    const perm = await callHost('session/request_permission', {
      toolCall: {
        toolCallId: 'perm-push-1',
        kind: 'execute',
        name: 'run_command',
        rawInput: { CommandLine: 'git push origin main' },
      },
      options: [
        { optionId: 'allow-once', kind: 'allow_once' },
        { optionId: 'reject-once', kind: 'reject_once' },
      ],
    });

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify({
              readContent: readOk.content,
              blockedOutside,
              hasConfigTool,
              configOk: !configResult.result.isError,
              permOutcome: perm.outcome,
            }),
          },
        },
      },
    });
    if (scenario === 'usage-update') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'usage_update',
            used: 42500,
            size: 1048576,
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 104000,
            outputTokens: 8300,
            cachedInputTokens: 920000,
            totalTokens: 1032300,
          },
        },
      });
      return;
    }

    if (scenario === 'multi-step-fallback') {
      for (let i = 1; i <= 5; i += 1) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'step-tool-' + i,
              kind: 'read',
              name: 'read_file',
              status: 'completed',
              rawInput: { Path: 'a.ts' },
              rawOutput: 'content-' + i,
            },
          },
        });
      }
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Done inspecting.' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 104000,
            outputTokens: 8300,
            cachedInputTokens: 920000,
            totalTokens: 1032300,
          },
        },
      });
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'usage_update',
              used: 51200,
              size: 1048576,
            },
          },
        });
      }, 30);
      return;
    }

    send({
      jsonrpc: '2.0',
      id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 35 } },
    });
  }
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = join(dir, `fake-agy-${scenario}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe('agy sessionBridge end-to-end', () => {
  it('bridges streaming, Host MCP tools, approval gate, fs boundary, and jsonl history', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fynvra-agy-e2e-'));
    tempDirs.push(root);
    const agentDir = join(root, 'agent');
    const cwd = join(root, 'workspace');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const secretFile = join(root, 'outside-secret.txt');
    writeFileSync(secretFile, 'top-secret', 'utf8');
    writeFileSync(join(cwd, 'sample.txt'), 'hello workspace', 'utf8');

    const fakeBin = writeFakeAgyBinary(root, secretFile);
    setAgyWorkerConfig({
      binaryPath: fakeBin,
      models: [
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          thinkingLevels: ['low', 'high'],
          defaultThinking: 'low',
        },
      ],
    });

    const runtime = await createWorkerModelRuntime(agentDir);
    const registry = createModelRegistry(runtime);

    const role: Role = {
      id: 'developer',
      name: 'Developer',
      systemPrompt: 'Follow Fynvra project rules.',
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
        providerId: AGY_RUNTIME_PROVIDER_ID,
        api: AGY_API_ID,
        modelId: 'gemini-4-neon',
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
      identity: { sessionId: 'fynvra-sess-1', generation: 1 },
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

    await session.prompt('Run agy bridge smoke check');
    await session.dispose();

    const errorEvent = events.find((e) => e.type === 'error');
    expect(errorEvent).toBeUndefined();
    expect(approvalRequests).toEqual(['bash:git push origin main']);
    expect(hostConfigure).toHaveBeenCalledTimes(1);

    expect(events.some((e) => e.type === 'thinking_delta' && e.delta === 'Checking files...')).toBe(
      true
    );
    expect(events.some((e) => e.type === 'tool_start' && e.toolName === 'edit')).toBe(true);
    expect(events.some((e) => e.type === 'tool_start' && e.toolName === 'fynvra_config')).toBe(
      true
    );
    // Raw agy host MCP wrapper card must remain suppressed
    expect(
      events.some((e) => e.type === 'tool_start' && String(e.toolName).includes('mcp_fynvra_'))
    ).toBe(false);

    const endMsg = events.find((e) => e.type === 'message_end' && e.role === 'assistant');
    expect(endMsg).toBeDefined();
    const summary = JSON.parse(String(endMsg?.text ?? '{}')) as Record<string, unknown>;
    expect(summary).toEqual({
      readContent: 'hello workspace',
      blockedOutside: true,
      hasConfigTool: true,
      configOk: true,
      permOutcome: { outcome: 'selected', optionId: 'reject-once' },
    });

    // Verify tool calls and final message were settled in chronological order into .jsonl
    const jsonlLines = readFileSync(sessionFile, 'utf8')
      .trim()
      .split('\n')
      .map(
        (l) => JSON.parse(l) as { type: string; message?: { role?: string; content?: unknown } }
      );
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
    ]);
  });

  it('uses usage_update used/size for context_runtime while preserving cumulative usage billing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fynvra-agy-usage-update-'));
    tempDirs.push(root);
    const agentDir = join(root, 'agent');
    const cwd = join(root, 'workspace');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const secretFile = join(root, 'outside-secret.txt');
    writeFileSync(secretFile, 'top-secret', 'utf8');
    writeFileSync(join(cwd, 'sample.txt'), 'hello workspace', 'utf8');

    const fakeBin = writeFakeAgyBinary(root, secretFile, 'usage-update');
    setAgyWorkerConfig({
      binaryPath: fakeBin,
      models: [
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          thinkingLevels: ['low', 'high'],
          defaultThinking: 'low',
        },
      ],
    });

    const runtime = await createWorkerModelRuntime(agentDir);
    const registry = createModelRegistry(runtime);
    const role: Role = {
      id: 'developer',
      name: 'Developer',
      systemPrompt: 'Follow rules.',
      tools: 'all',
      approvalMode: 'full',
      skillIds: [],
      mcpServerIds: [],
      builtin: false,
    };

    const factory = createPiSessionFactory({
      agentDir,
      resolveModel: (modelSpec) => registry.resolve(modelSpec),
    });

    const session = await factory({
      identity: { sessionId: 'fynvra-sess-usage-update', generation: 1 },
      spec: {
        role,
        cwd,
        sessionFile: join(root, 'session.jsonl'),
        model: {
          providerId: AGY_RUNTIME_PROVIDER_ID,
          api: AGY_API_ID,
          modelId: 'gemini-4-neon',
          thinking: 'high',
        },
        skills: [],
        mcpServers: [],
        worker: false,
        roles: [],
        compactionStrategy: 'off',
      },
      host: null,
      workerHost: null,
      configHost: null,
      approval: { request: async () => 'deny' },
    });

    const events: Array<{ type: string; [k: string]: unknown }> = [];
    session.subscribe((event) => {
      events.push(event as { type: string; [k: string]: unknown });
    });

    await session.prompt('Inspect files');
    await session.dispose();

    const usageEvent = events.find((e) => e.type === 'usage');
    expect(usageEvent).toMatchObject({
      type: 'usage',
      input: 104_000,
      output: 8_300,
      cacheRead: 920_000,
    });

    const lastContextEvent = events.findLast((e) => e.type === 'context_runtime') as
      | { snapshot?: { context?: { tokens?: number | null; contextWindow?: number } } }
      | undefined;
    expect(lastContextEvent?.snapshot?.context?.tokens).toBe(42_500);
    expect(lastContextEvent?.snapshot?.context?.contextWindow).toBe(1_048_576);
  });

  it('estimates single-step context on multi-tool turns without usage_update and accepts late updates', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fynvra-agy-usage-fallback-'));
    tempDirs.push(root);
    const agentDir = join(root, 'agent');
    const cwd = join(root, 'workspace');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const secretFile = join(root, 'outside-secret.txt');
    writeFileSync(secretFile, 'top-secret', 'utf8');
    writeFileSync(join(cwd, 'sample.txt'), 'hello workspace', 'utf8');

    const fakeBin = writeFakeAgyBinary(root, secretFile, 'multi-step-fallback');
    setAgyWorkerConfig({
      binaryPath: fakeBin,
      models: [
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          thinkingLevels: ['low', 'high'],
          defaultThinking: 'low',
        },
      ],
    });

    const runtime = await createWorkerModelRuntime(agentDir);
    const registry = createModelRegistry(runtime);
    const role: Role = {
      id: 'developer',
      name: 'Developer',
      systemPrompt: 'Follow rules.',
      tools: 'all',
      approvalMode: 'full',
      skillIds: [],
      mcpServerIds: [],
      builtin: false,
    };

    const factory = createPiSessionFactory({
      agentDir,
      resolveModel: (modelSpec) => registry.resolve(modelSpec),
    });

    const session = await factory({
      identity: { sessionId: 'fynvra-sess-usage-fallback', generation: 1 },
      spec: {
        role,
        cwd,
        sessionFile: join(root, 'session.jsonl'),
        model: {
          providerId: AGY_RUNTIME_PROVIDER_ID,
          api: AGY_API_ID,
          modelId: 'gemini-4-neon',
          thinking: 'high',
        },
        skills: [],
        mcpServers: [],
        worker: false,
        roles: [],
        compactionStrategy: 'off',
      },
      host: null,
      workerHost: null,
      configHost: null,
      approval: { request: async () => 'deny' },
    });

    const events: Array<{ type: string; [k: string]: unknown }> = [];
    session.subscribe((event) => {
      events.push(event as { type: string; [k: string]: unknown });
    });

    await session.prompt('Analyze repo');
    // Allow initial microtask publish after message_end before late usage_update arrives
    await new Promise((r) => setTimeout(r, 5));

    const preLateEvent = events.findLast((e) => e.type === 'context_runtime') as
      | { snapshot?: { context?: { tokens?: number | null } } }
      | undefined;
    const preLateTokens = preLateEvent?.snapshot?.context?.tokens ?? 0;
    expect(preLateTokens).toBeGreaterThan(0);
    expect(preLateTokens).toBeLessThan(400_000);

    await vi.waitFor(() => {
      const latest = events.findLast((e) => e.type === 'context_runtime') as
        | { snapshot?: { context?: { tokens?: number | null; contextWindow?: number } } }
        | undefined;
      expect(latest?.snapshot?.context?.tokens).toBe(51_200);
      expect(latest?.snapshot?.context?.contextWindow).toBe(1_048_576);
    });

    const usageEvent = events.find((e) => e.type === 'usage');
    expect(usageEvent).toMatchObject({
      type: 'usage',
      input: 104_000,
      output: 8_300,
      cacheRead: 920_000,
    });

    await session.dispose();
  });

  it.each(['magic-context', 'native'] as const)(
    'never triggers overflow auto-compaction or magic warning under %s strategy when cumulative usage exceeds contextWindow',
    async (compactionStrategy) => {
      const root = mkdtempSync(join(tmpdir(), `fynvra-agy-${compactionStrategy}-guard-`));
      tempDirs.push(root);
      const agentDir = join(root, 'agent');
      const cwd = join(root, 'workspace');
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(cwd, { recursive: true });

      const secretFile = join(root, 'outside-secret.txt');
      writeFileSync(secretFile, 'top-secret', 'utf8');
      writeFileSync(join(cwd, 'sample.txt'), 'hello workspace', 'utf8');

      const fakeBin = writeFakeAgyBinary(root, secretFile, 'usage-update');
      setAgyWorkerConfig({
        binaryPath: fakeBin,
        models: [
          {
            id: 'gemini-4-neon',
            name: 'Gemini 4 Neon',
            thinkingLevels: ['low', 'high'],
            defaultThinking: 'low',
          },
        ],
      });

      const runtime = await createWorkerModelRuntime(agentDir);
      const registry = createModelRegistry(runtime);
      const role: Role = {
        id: 'developer',
        name: 'Developer',
        systemPrompt: 'Follow rules.',
        tools: 'all',
        approvalMode: 'full',
        skillIds: [],
        mcpServerIds: [],
        builtin: false,
      };

      const factory = createPiSessionFactory({
        agentDir,
        resolveModel: (modelSpec) => registry.resolve(modelSpec),
      });

      const sessionFile = join(root, 'session.jsonl');
      const session = await factory({
        identity: { sessionId: `fynvra-sess-${compactionStrategy}-guard`, generation: 1 },
        spec: {
          role,
          cwd,
          sessionFile,
          model: {
            providerId: AGY_RUNTIME_PROVIDER_ID,
            api: AGY_API_ID,
            modelId: 'gemini-4-neon',
            thinking: 'high',
          },
          skills: [],
          mcpServers: [],
          worker: false,
          roles: [],
          compactionStrategy,
        },
        host: null,
        workerHost: null,
        configHost: null,
        approval: { request: async () => 'deny' },
      });

      const events: Array<{ type: string; [k: string]: unknown }> = [];
      session.subscribe((event) => {
        events.push(event as { type: string; [k: string]: unknown });
      });

      await session.prompt('Inspect files');
      await Promise.resolve();
      await session.dispose();

      // 累计 inputTokens(104_000) + cachedInputTokens(920_000) 超过 AGY_CONTEXT_WINDOW 时，绝不触发压缩、报错或 Magic 回退警告
      expect(events.some((e) => e.type === 'error')).toBe(false);
      expect(events.some((e) => e.type === 'warning' && e.source === 'magic-context')).toBe(false);
      expect(events.some((e) => e.type === 'compaction')).toBe(false);
      expect(JSON.stringify(events)).not.toContain('Turn prefix summarization failed');

      const lastContextEvent = events.findLast((e) => e.type === 'context_runtime') as
        | {
            snapshot?: {
              effectiveStrategy?: string;
              context?: {
                tokens?: number | null;
                contextWindow?: number;
                compactionThresholdTokens?: number;
              };
            };
          }
        | undefined;
      expect(lastContextEvent?.snapshot?.effectiveStrategy).toBe('off');
      expect(lastContextEvent?.snapshot?.context?.tokens).toBe(42_500);
      expect(lastContextEvent?.snapshot?.context?.contextWindow).toBe(1_048_576);
      expect(lastContextEvent?.snapshot?.context?.compactionThresholdTokens).toBeUndefined();

      const jsonlLines = readFileSync(sessionFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { type: string });
      expect(jsonlLines.some((entry) => entry.type === 'compaction')).toBe(false);
    }
  );
});
