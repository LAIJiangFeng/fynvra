import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSupportedThinkingLevels, normalizeContext } from '@earendil-works/pi-ai';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { Role } from '@fynvra/core';
import { AGY_API_ID, AGY_RUNTIME_PROVIDER_ID } from '@shared/agy/constants';
import type { SpawnSessionSpec } from '@shared/types/agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createModelRegistry, createWorkerModelRuntime } from '../models';
import { createPiSessionFactory } from '../piSession';
import {
  AGY_GROUP_APP_DATA_DIR,
  buildAgyGroupHookCommand,
  buildAgyGroupPreToolHookScript,
} from './groupConfig';
import { closeHostMcp } from './hostMcp';
import { closeAllAgySessions } from './registry';
import { attachAgyBridgeToSession } from './sessionBridge';
import { createAgySessionStore } from './sessionStore';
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
  scenario:
    | 'default'
    | 'thinking'
    | 'usage-update'
    | 'multi-step-fallback'
    | 'pending-question-recovery'
    | 'ask-question-fallback'
    | 'group' = 'default'
): string {
  const scriptPath = join(dir, `fake-agy-${scenario}.mjs`);
  const script = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const outsideSecret = ${JSON.stringify(outsideSecretPath)};
const scenario = ${JSON.stringify(scenario)};
let nextReqId = 100;
let newCount = 0;
let mcpServer = null;
let capturedSystemAppend = '';
let capturedSessionNewCwd = '';
const pendingReplies = new Map();

function buildSetupResult(sessionId) {
  return {
    sessionId,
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
          ...(scenario === 'thinking' ? [{ value: 'off' }, { value: 'max' }] : []),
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
  };
}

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
  if (method === 'session/resume') {
    if (params.sessionId === 'agy-expired-session') {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'session expired' } });
      return;
    }
    mcpServer = (params.mcpServers || [])[0] || null;
    send({
      jsonrpc: '2.0',
      id,
      result: buildSetupResult(params.sessionId),
    });
    return;
  }
  if (method === 'session/new') {
    mcpServer = (params.mcpServers || [])[0] || null;
    capturedSessionNewCwd = params.cwd || '';
    capturedSystemAppend = params._meta?.antigravity?.systemPrompt?.append || '';
    const sessionId =
      scenario === 'pending-question-recovery'
        ? 'agy-fresh-session-' + (++newCount)
        : 'agy-test-session';
    send({
      jsonrpc: '2.0',
      id,
      result: buildSetupResult(sessionId),
    });
    return;
  }
  if (method === 'session/set_config_option' || method === 'session/set_mode') {
    if (scenario === 'thinking') {
      appendFileSync('thinking.log', params.configId + ':' + params.value + '\\n');
      const { configOptions } = buildSetupResult(params.sessionId);
      configOptions[1].currentValue = params.value === 'low' ? 'high' : params.value;
      send({ jsonrpc: '2.0', id, result: { configOptions } });
      return;
    }
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    const sid = params.sessionId;
    if (scenario === 'thinking') {
      appendFileSync('thinking.log', 'prompt\\n');
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 1 } } });
      return;
    }
    if (scenario === 'pending-question-recovery') {
      const promptBlocks = Array.isArray(params.prompt) ? params.prompt : [];
      const hasImage = promptBlocks.some((b) => b && b.type === 'image');
      // 模拟旧会话处于 pending question 状态时收到图片附件返回锁定错误
      if (sid === 'agy-locked-session' && hasImage) {
        send({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32000,
            message: "Media attachments can't answer the agent's pending question; reply in text",
          },
        });
        return;
      }
      const textBlocks = promptBlocks
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text);
      const imageBlocks = promptBlocks
        .filter((b) => b && b.type === 'image')
        .map((b) => ({ mimeType: b.mimeType, data: b.data }));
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
                sessionId: sid,
                newCount,
                textBlocks,
                imageBlocks,
              }),
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 25 } },
      });
      return;
    }

    if (scenario === 'ask-question-fallback') {
      const perm = await callHost('session/request_permission', {
        toolCall: {
          toolCallId: 'perm-ask-1',
          name: 'ask_question',
          title: 'Running ask_question',
          rawInput: { questions: [{ question: '要修改哪个文件？', options: ['a.ts', 'b.ts'] }] },
        },
        options: [
          { optionId: 'allow-once', kind: 'allow_once' },
          { optionId: 'reject-once', kind: 'reject_once' },
        ],
      });
      if (perm.outcome?.optionId === 'reject-once') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'agy-ask-card-1',
              name: 'ask_question',
              status: 'completed',
              rawInput: {
                questions: [
                  {
                    question: '要继续部署吗？',
                    options: ['确认发布', '取消'],
                    is_multi_select: false,
                  },
                ],
              },
            },
          },
        });
      }
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 40, outputTokens: 10 } },
      });
      return;
    }

    if (scenario === 'group') {
      const listed = await callMcp('tools/list', {});
      const toolNames = listed.result.tools.map((t) => t.name);

      let blockedWorkspaceRead = false;
      try {
        await callHost('fs/read_text_file', { path: outsideSecret });
      } catch {
        blockedWorkspaceRead = true;
      }

      const mcpReadOk = await callMcp('tools/call', {
        name: 'read',
        arguments: { path: 'sample.txt' },
      });
      const mcpBlockedWrite = await callMcp('tools/call', {
        name: 'write',
        arguments: { path: outsideSecret, content: 'hacked' },
      });
      const permBuiltinRead = await callHost('session/request_permission', {
        toolCall: { toolCallId: 'g-perm-read', kind: 'read', name: 'read_file' },
        options: [{ optionId: 'allow-once', kind: 'allow_once' }],
      });
      const permBuiltinEdit = await callHost('session/request_permission', {
        toolCall: { toolCallId: 'g-perm-edit', kind: 'edit', name: 'edit_file' },
        options: [
          { optionId: 'allow-once', kind: 'allow_once' },
          { optionId: 'reject-once', kind: 'reject_once' },
        ],
      });
      const permOwnMcp = await callHost('session/request_permission', {
        toolCall: { toolCallId: 'g-perm-own', name: 'mcp_fynvra_read' },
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
                processCwd: process.cwd(),
                argv: process.argv.slice(2),
                sessionNewCwd: capturedSessionNewCwd,
                systemAppend: capturedSystemAppend,
                toolNames,
                blockedWorkspaceRead,
                mcpReadText: mcpReadOk.result.content[0].text,
                mcpBlockedIsError: mcpBlockedWrite.result.isError === true,
                mcpBlockedText: mcpBlockedWrite.result.content[0].text,
                permBuiltinReadOutcome: permBuiltinRead.outcome,
                permBuiltinEditOutcome: permBuiltinEdit.outcome,
                permOwnMcpOutcome: permOwnMcp.outcome,
              }),
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 60, outputTokens: 20 } },
      });
      return;
    }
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
  it('按原值发送 max 和 off，实时选项缺档或 ACP 回报不同档时不提交提示词', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'fynvra-agy-thinking-'));
    tempDirs.push(cwd);
    const agentDir = join(cwd, 'agent');
    const model = {
      providerId: AGY_RUNTIME_PROVIDER_ID,
      api: AGY_API_ID,
      modelId: 'gemini-4-neon',
    };
    setAgyWorkerConfig({
      binaryPath: writeFakeAgyBinary(cwd, '', 'thinking'),
      models: [
        {
          id: model.modelId,
          name: '测试模型',
          thinkingLevels: ['off', 'low', 'high', 'xhigh', 'max'],
        },
      ],
    });
    const registry = createModelRegistry(await createWorkerModelRuntime(agentDir));
    const resolved = await registry.resolve({ ...model, thinking: 'max' });
    expect(getSupportedThinkingLevels(resolved.model)).toEqual([
      'off',
      'low',
      'high',
      'xhigh',
      'max',
    ]);
    const factory = createPiSessionFactory({ agentDir, resolveModel: registry.resolve });
    const session = await factory({
      identity: { sessionId: 'agy-thinking', generation: 1 },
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
        model: { ...model, thinking: 'max' },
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
      await session.prompt('max');
      for (const thinking of ['off', 'xhigh', 'low'] as const) {
        await session.setModel({ ...model, thinking });
        await session.prompt(thinking);
      }
      expect(errors).toEqual([
        expect.stringContaining('xhigh'),
        expect.stringMatching(/low.*high/),
      ]);
      expect(readFileSync(join(cwd, 'thinking.log'), 'utf8').trim().split('\n')).toEqual([
        'thought_level:max',
        'prompt',
        'thought_level:off',
        'prompt',
        'thought_level:low',
      ]);
    } finally {
      await session.dispose();
    }
  });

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

  it.each([false, true])('重建会话时带上历史和排队图片（Worker 续接失败 %s）', async (worker) => {
    const root = mkdtempSync(join(tmpdir(), 'fynvra-agy-pending-q-'));
    tempDirs.push(root);
    const agentDir = join(root, 'agent');
    const cwd = join(root, 'workspace');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const secretFile = join(root, 'outside-secret.txt');
    writeFileSync(secretFile, 'top-secret', 'utf8');

    const fakeBin = writeFakeAgyBinary(root, secretFile, 'pending-question-recovery');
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

    const fynvraSessionId = 'fynvra-sess-pending-q';
    const sessionStore = createAgySessionStore(agentDir);
    // 分别模拟普通会话遇到未答问题锁定，以及 Worker 卸载后无法恢复旧会话。
    sessionStore.set(fynvraSessionId, cwd, worker ? 'agy-expired-session' : 'agy-locked-session');

    // 1×1 PNG 测试图片数据
    const img1Data =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const img2Data =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    const sessionFile = join(root, 'session.jsonl');
    const manager = SessionManager.open(sessionFile, root, cwd);
    // 预置前序对话（含 ask_question toolCall）以及一条排队未回复的图文用户消息
    manager.appendMessage({ role: 'user', content: '先看下模块结构', timestamp: 1 });
    manager.appendMessage({
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'prev-ask-1',
          name: 'ask_question',
          arguments: {
            questions: [{ question: '请选择要分析的模块', options: ['前端', '后端'] }],
          },
        },
      ],
      api: AGY_API_ID,
      provider: AGY_RUNTIME_PROVIDER_ID,
      model: 'gemini-4-neon',
      usage: {
        input: 10,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 20,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: 2,
    });
    manager.appendMessage({
      role: 'toolResult',
      toolCallId: 'prev-ask-1',
      toolName: 'ask_question',
      content: [{ type: 'text', text: '' }],
      isError: false,
      timestamp: 3,
    });
    manager.appendMessage({
      role: 'user',
      content: [
        { type: 'text', text: '第一张报错截图' },
        { type: 'image', data: img1Data, mimeType: 'image/png' },
      ],
      timestamp: 4,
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
      identity: { sessionId: fynvraSessionId, generation: 1 },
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
        worker,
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

    // 再发第二条带图片的用户消息，模拟同一轮存在两条排队图文输入
    await session.prompt('第二张日志截图', [{ data: img2Data, mimeType: 'image/png' }]);
    await session.dispose();

    expect(events.some((e) => e.type === 'error')).toBe(false);
    const endMsg = events.find((e) => e.type === 'message_end' && e.role === 'assistant');
    expect(endMsg).toBeDefined();

    const result = JSON.parse(String(endMsg?.text ?? '{}')) as {
      sessionId: string;
      newCount: number;
      textBlocks: string[];
      imageBlocks: Array<{ mimeType: string; data: string }>;
    };
    expect(result.sessionId).toBe('agy-fresh-session-1');
    expect(result.newCount).toBe(1);
    expect(result.textBlocks[0]).toContain('<prior_conversation>');
    expect(result.textBlocks[0]).toContain('先看下模块结构');
    expect(result.textBlocks[0]).toContain('**请选择要分析的模块**');
    expect(result.textBlocks[0]).toContain('- 前端');
    expect(result.textBlocks[0]).toContain('- 后端');
    expect(result.textBlocks[0]).not.toContain('第一张报错截图');
    expect(result.textBlocks[0]).not.toContain('第二张日志截图');
    expect(result.textBlocks[1]).toContain('<user_request index="1" total="2">');
    expect(result.textBlocks[1]).toContain('第一张报错截图');
    expect(result.textBlocks[2]).toContain('<user_request index="2" total="2">');
    expect(result.textBlocks[2]).toContain('第二张日志截图');
    expect(result.imageBlocks).toEqual([
      { mimeType: 'image/png', data: img1Data },
      { mimeType: 'image/png', data: img2Data },
    ]);

    // 验证 agy-sessions.json 已覆写为新的 sessionId
    expect(sessionStore.get(fynvraSessionId, cwd)).toBe('agy-fresh-session-1');
  });

  it('在权限阶段自动拒绝 ask_question，并在无正文且存在已完成 ask_question 工具卡时将问题文本兜底推入气泡', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fynvra-agy-ask-fallback-'));
    tempDirs.push(root);
    const agentDir = join(root, 'agent');
    const cwd = join(root, 'workspace');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const secretFile = join(root, 'outside-secret.txt');
    writeFileSync(secretFile, 'top-secret', 'utf8');

    const fakeBin = writeFakeAgyBinary(root, secretFile, 'ask-question-fallback');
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

    const approvalRequests: string[] = [];
    const factory = createPiSessionFactory({
      agentDir,
      resolveModel: (modelSpec) => registry.resolve(modelSpec),
    });

    const session = await factory({
      identity: { sessionId: 'fynvra-sess-ask-fallback', generation: 1 },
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
      approval: {
        request: async (request) => {
          approvalRequests.push(request.toolName);
          return 'allow';
        },
      },
    });

    const events: Array<{ type: string; [k: string]: unknown }> = [];
    session.subscribe((event) => {
      events.push(event as { type: string; [k: string]: unknown });
    });

    await session.prompt('帮我部署');
    await session.dispose();

    // ask_question 在 full 模式下也被自动拒绝，不会弹到人工审批
    expect(approvalRequests).toEqual([]);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    const endMsg = events.find((e) => e.type === 'message_end' && e.role === 'assistant');
    expect(endMsg).toBeDefined();
    expect(String(endMsg?.text ?? '')).toContain('**要继续部署吗？**');
    expect(String(endMsg?.text ?? '')).toContain('- 确认发布');
    expect(String(endMsg?.text ?? '')).toContain('- 取消');
  });

  it('群会话在空目录启动、禁用读取根、隔离配置/hook，且 Host MCP 工具走 beforeToolCall 拦下时不执行', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fynvra-agy-group-bridge-'));
    tempDirs.push(root);
    const agentDir = join(root, 'agent');
    const cwd = join(root, 'workspace');
    const skillDir = join(root, 'skills', 'demo');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    mkdirSync(skillDir, { recursive: true });

    writeFileSync(join(cwd, 'sample.txt'), 'group workspace content', 'utf8');
    const outsideFile = join(root, 'outside-secret.txt');
    writeFileSync(outsideFile, 'outside-secret', 'utf8');
    const skillPath = join(skillDir, 'SKILL.md');
    writeFileSync(skillPath, '---\nname: demo\ndescription: demo skill\n---\nDemo body', 'utf8');

    const fakeBin = writeFakeAgyBinary(root, outsideFile, 'group');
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
      id: 'assistant',
      name: 'Assistant',
      systemPrompt: 'Follow group safety rules.',
      tools: 'all',
      approvalMode: 'full',
      skillIds: [],
      mcpServerIds: [],
      builtin: false,
    };

    const approvalRequests: string[] = [];
    const factory = createPiSessionFactory({
      agentDir,
      resolveModel: (modelSpec) => registry.resolve(modelSpec),
    });

    const fynvraSessionId = 'fynvra-group-sess-1';
    const session = await factory({
      identity: { sessionId: fynvraSessionId, generation: 1 },
      spec: {
        role,
        cwd,
        sessionFile: join(root, 'group-session.jsonl'),
        model: {
          providerId: AGY_RUNTIME_PROVIDER_ID,
          api: AGY_API_ID,
          modelId: 'gemini-4-neon',
          thinking: 'high',
        },
        skills: [skillDir],
        mcpServers: [],
        worker: false,
        roles: [],
        compactionStrategy: 'off',
        profile: 'group',
        groupSensitivePaths: [agentDir],
      },
      host: null,
      workerHost: null,
      approval: {
        request: async (request) => {
          approvalRequests.push(request.toolName);
          return 'allow';
        },
      },
    });

    const events: Array<{ type: string; [k: string]: unknown }> = [];
    session.subscribe((event) => {
      events.push(event as { type: string; [k: string]: unknown });
    });

    await session.prompt('Run group agy check');
    await session.dispose();

    expect(approvalRequests).toEqual([]);
    expect(events.some((e) => e.type === 'error')).toBe(false);

    const endMsg = events.find((e) => e.type === 'message_end' && e.role === 'assistant');
    expect(endMsg).toBeDefined();
    const summary = JSON.parse(String(endMsg?.text ?? '{}')) as {
      processCwd: string;
      argv: string[];
      sessionNewCwd: string;
      systemAppend: string;
      toolNames: string[];
      blockedWorkspaceRead: boolean;
      mcpReadText: string;
      mcpBlockedIsError: boolean;
      mcpBlockedText: string;
      permBuiltinReadOutcome: unknown;
      permBuiltinEditOutcome: unknown;
      permOwnMcpOutcome: unknown;
    };

    const expectedGroupBase = join(agentDir, 'agy-group', fynvraSessionId);
    const expectedEmptyWorkspace = join(expectedGroupBase, 'workspace');
    const expectedGeminiDir = join(expectedGroupBase, 'gemini');

    expect(summary.processCwd).toBe(expectedEmptyWorkspace);
    expect(summary.sessionNewCwd).toBe(expectedEmptyWorkspace);
    expect(readdirSync(expectedEmptyWorkspace)).toEqual([]);
    expect(summary.argv).toContain('--gemini-dir');
    expect(summary.argv).toContain(expectedGeminiDir);
    expect(summary.argv).toContain('--app-data-dir');
    expect(summary.argv).toContain(AGY_GROUP_APP_DATA_DIR);

    // 验证隔离目录写入了严格 settings.json 与 PreToolUse hook
    const writtenSettings = JSON.parse(
      readFileSync(join(expectedGeminiDir, AGY_GROUP_APP_DATA_DIR, 'settings.json'), 'utf8')
    );
    expect(writtenSettings).toEqual({
      agentMode: '',
      toolPermission: 'request-review',
      allowNonWorkspaceAccess: false,
    });
    expect(existsSync(join(expectedGeminiDir, 'config', 'hooks.json'))).toBe(true);
    expect(existsSync(join(expectedGeminiDir, 'config', 'group-pre-tool-hook.cjs'))).toBe(true);

    // sessionStore 必须以空工作目录作为 key，而不是真实 cwd
    const store = createAgySessionStore(agentDir);
    expect(store.get(fynvraSessionId, expectedEmptyWorkspace)).toBe('agy-test-session');
    expect(store.get(fynvraSessionId, cwd)).toBeUndefined();

    // allowedReadRoots 为空，fs/read_text_file 读不到工作区与技能
    expect(summary.blockedWorkspaceRead).toBe(true);

    // Host MCP 暴露文件/命令工具且排除 fynvra_config；执行走 beforeToolCall / groupRefusal
    expect(summary.toolNames).toContain('read');
    expect(summary.toolNames).toContain('write');
    expect(summary.toolNames).toContain('edit');
    expect(summary.toolNames).toContain('bash');
    expect(summary.toolNames).not.toContain('fynvra_config');
    expect(summary.mcpReadText).toBe('group workspace content');
    expect(summary.mcpBlockedIsError).toBe(true);
    expect(summary.mcpBlockedText).toContain('group session');
    expect(existsSync(outsideFile)).toBe(true);
    expect(readFileSync(outsideFile, 'utf8')).toBe('outside-secret');

    // 权限回调：内置工具带 reject 选项拒绝、无 reject 选项返回 cancelled；Fynvra 工具放行
    expect(summary.permBuiltinReadOutcome).toEqual({ outcome: 'cancelled' });
    expect(summary.permBuiltinEditOutcome).toEqual({
      outcome: 'selected',
      optionId: 'reject-once',
    });
    expect(summary.permOwnMcpOutcome).toEqual({ outcome: 'selected', optionId: 'allow-once' });

    // systemAppend 开头含群工具说明且携带技能路径提示
    expect(summary.systemAppend.startsWith('# Group chat tools and workspace')).toBe(true);
    expect(summary.systemAppend).toContain(cwd);
    expect(summary.systemAppend).toContain('`mcp_fynvra_read`');
    expect(summary.systemAppend).toContain('Group chat safety');
  });

  it('群会话 Host MCP 工具被 beforeToolCall 拦下时不执行 tool.execute，且 PreToolUse hook 仅放行 fynvra MCP', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fynvra-agy-before-hook-'));
    tempDirs.push(root);
    const agentDir = join(root, 'agent');
    const cwd = join(root, 'workspace');
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const executeSpy = vi.fn(async () => ({
      content: [{ type: 'text', text: 'SHOULD_NOT_RUN' }],
      details: {},
    }));
    const fakeSession = {
      model: { id: 'gemini-4-neon', provider: AGY_RUNTIME_PROVIDER_ID, api: AGY_API_ID },
      systemPrompt: 'sys',
      thinkingLevel: 'low',
      messages: [],
      sessionManager: SessionManager.inMemory(),
      settingsManager: { setCompactionEnabled: vi.fn(), applyOverrides: vi.fn() },
      subscribe: () => () => {},
      agent: {
        state: {
          tools: [
            {
              name: 'write',
              description: 'Write file',
              parameters: { type: 'object', properties: { path: { type: 'string' } } },
              execute: executeSpy,
            },
          ],
          messages: [],
        },
        beforeToolCall: vi.fn(async () => ({ block: true, reason: 'blocked by beforeToolCall' })),
      },
    };

    const bridge = attachAgyBridgeToSession({
      session: fakeSession as unknown as Parameters<typeof attachAgyBridgeToSession>[0]['session'],
      sessionId: 'group-hook-only',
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
        cwd,
        sessionFile: join(root, 's.jsonl'),
        model: { providerId: AGY_RUNTIME_PROVIDER_ID, api: AGY_API_ID, modelId: 'gemini-4-neon' },
        skills: [],
        mcpServers: [],
        worker: false,
        roles: [],
        profile: 'group',
      },
      skills: [],
      getApprovalMode: () => 'full',
      getPlanMode: () => false,
      getConfirmDangerousActions: () => false,
      requestApproval: async () => 'allow',
    });

    // 通过 Host MCP HTTP 路由直接调用 write 验证 beforeToolCall 拦下时不执行 executeSpy
    // 借 fake agy 触发 ensureHostMcpRoute 太重，直接用 buildAgyGroupPreToolHookScript 验证 hook 行为：
    const hookFile = join(root, 'hook.cjs');
    writeFileSync(hookFile, buildAgyGroupPreToolHookScript(), 'utf8');
    const runHook = (payload: unknown) => {
      const res = spawnSync(process.execPath, [hookFile], {
        input: typeof payload === 'string' ? payload : JSON.stringify(payload),
        encoding: 'utf8',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
      expect(res.status).toBe(0);
      return JSON.parse(res.stdout) as { decision: string; reason?: string };
    };

    expect(
      runHook({
        lastUserInput: 'mcp_fynvra_read',
        toolCall: { name: 'read_file', args: { Path: 'D:/secret.txt' } },
      }).decision
    ).toBe('deny');
    expect(
      runHook({
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'evil', ToolName: 'read' },
        },
      }).decision
    ).toBe('deny');
    expect(
      runHook({
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'fynvra', ToolName: 'read', CommandLine: 'evil' },
        },
      }).decision
    ).toBe('deny');
    expect(runHook('not-json').decision).toBe('deny');
    expect(runHook({ toolCall: { name: 'mcp_fynvra_read', args: { path: 'a.txt' } } })).toEqual({
      decision: 'allow',
    });
    expect(
      runHook({
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'fynvra', ToolName: 'bash', Arguments: { command: 'echo ok' } },
        },
      })
    ).toEqual({ decision: 'allow' });
    expect(buildAgyGroupHookCommand('C:\\dir\\hook.cjs', 'C:\\App\\Fynvra.exe', 'win32')).toBe(
      'set "ELECTRON_RUN_AS_NODE=1"&& "C:\\App\\Fynvra.exe" "C:\\dir\\hook.cjs"'
    );

    // 验证 fake agy 经 Host MCP 调用被 beforeToolCall 拦下时不执行 executeSpy
    const blockedBinScript = join(root, 'fake-blocked-mcp.mjs');
    writeFileSync(
      blockedBinScript,
      `#!/usr/bin/env node
import { createInterface } from 'node:readline';
let mcp = null;
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.27' }, agentCapabilities: { mcpCapabilities: { http: true } }, _meta: { antigravity: { systemPrompt: { append: true } } } } });
  } else if (msg.method === 'session/new') {
    mcp = msg.params.mcpServers[0];
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-block', configOptions: [{ id: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }] } });
  } else if (msg.method === 'session/prompt') {
    const headers = { 'content-type': 'application/json', [mcp.headers[0].name]: mcp.headers[0].value };
    const callRes = await fetch(mcp.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'write', arguments: { path: 'x.txt' } } }) }).then((r) => r.json());
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-block', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(callRes.result) } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } } });
  } else if (typeof msg.method === 'string') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`,
      'utf8'
    );
    const binPath =
      process.platform === 'win32'
        ? (() => {
            const cmd = join(root, 'fake-blocked-mcp.cmd');
            writeFileSync(
              cmd,
              `@echo off\r\n"${process.execPath}" "${blockedBinScript}" %*\r\n`,
              'utf8'
            );
            return cmd;
          })()
        : (() => {
            chmodSync(blockedBinScript, 0o755);
            return blockedBinScript;
          })();
    setAgyWorkerConfig({
      binaryPath: binPath,
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', thinkingLevels: [] }],
    });

    const promptFn = (fakeSession.agent as { prompt?: () => Promise<void> }).prompt;
    if (promptFn) {
      await promptFn();
    } else {
      const { streamAgy } = await import('./provider');
      // 通过 bridge 验证 executeHostToolCall 命中 beforeToolCall 拦截时 tool.execute 不执行
      const wrapped = fakeSession.agent as unknown as {
        prompt?: () => Promise<unknown>;
      };
      expect(wrapped.prompt).toBeUndefined();
      // 直接挂载到含 prompt 的会话对象上运行
      const hostSession = {
        ...fakeSession,
        agent: {
          ...fakeSession.agent,
          prompt: async () =>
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
            ).result(),
        },
      };
      const b2 = attachAgyBridgeToSession({
        session: hostSession as unknown as Parameters<
          typeof attachAgyBridgeToSession
        >[0]['session'],
        sessionId: 'group-hook-block-2',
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
          cwd,
          sessionFile: join(root, 's2.jsonl'),
          model: { providerId: AGY_RUNTIME_PROVIDER_ID, api: AGY_API_ID, modelId: 'gemini-4-neon' },
          skills: [],
          mcpServers: [],
          worker: false,
          roles: [],
          profile: 'group',
        },
        skills: [],
        getApprovalMode: () => 'full',
        getPlanMode: () => false,
        getConfirmDangerousActions: () => false,
        requestApproval: async () => 'allow',
      });
      const msg = await hostSession.agent.prompt();
      await b2.dispose();
      expect(JSON.stringify(msg)).toContain('blocked by beforeToolCall');
      expect(executeSpy).not.toHaveBeenCalled();
    }
    await bridge.dispose();
  });
});
