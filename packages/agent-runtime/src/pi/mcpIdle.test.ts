import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  type FauxProviderHandle,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai';
import { ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { McpClient, StdioTransport } from '@earendil-works/pi-mcp';
import type { Role } from '@fynvra/core';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { subscribeNormalized } from '../events/normalize';
import { createRoleSession, type RoleSession } from '../session/createRoleSession';
import { mcpIdleLimits } from './mcpIdle';

const DEFAULT_LIMITS = { ...mcpIdleLimits };

const FAKE_MCP_SERVER_SOURCE = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const pidLogPath = process.argv[2];
const holdExitMs = Number(process.argv[3] ?? '0');

if (pidLogPath) {
  appendFileSync(pidLogPath, String(process.pid) + '\\n');
}

const pending = new Map();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) {
    if (msg.method === 'notifications/cancelled' && msg.params && msg.params.requestId !== undefined) {
      const key = String(msg.params.requestId);
      const timer = pending.get(key);
      if (timer) {
        clearTimeout(timer);
        pending.delete(key);
      }
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-stdio-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'alpha_pid',
            inputSchema: {
              type: 'object',
              properties: {
                delayMs: { type: 'number' },
                stringId: { type: 'boolean' },
              },
            },
          },
          {
            name: 'beta_echo',
            inputSchema: {
              type: 'object',
              properties: {
                text: { type: 'string' },
              },
            },
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'tools/call') {
    const args = msg.params?.arguments ?? {};
    const delayMs = Number(args.delayMs ?? 0);
    const replyId = args.stringId ? String(msg.id) : msg.id;
    const text = msg.params?.name === 'beta_echo' ? String(args.text ?? '') : String(process.pid);
    const respond = () => {
      pending.delete(String(msg.id));
      send({
        jsonrpc: '2.0',
        id: replyId,
        result: { content: [{ type: 'text', text }] },
      });
    };
    if (delayMs > 0) {
      pending.set(String(msg.id), setTimeout(respond, delayMs));
    } else {
      respond();
    }
    return;
  }
  send({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: 'Method not found: ' + msg.method },
  });
});

rl.on('close', () => {
  if (holdExitMs > 0) {
    setTimeout(() => process.exit(0), holdExitMs);
  } else {
    process.exit(0);
  }
});
`;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error('等待条件超时');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function textFromResult(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content
    .filter((item) => item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text ?? '')
    .join('\n');
}

function testRole(): Role {
  return {
    id: 'worker',
    name: 'Worker',
    skillIds: [],
    mcpServerIds: ['testmcp'],
    tools: 'readonly',
    approvalMode: 'full',
  };
}

let tempDir = '';
let serverScriptPath = '';
let runtime: ModelRuntime;
let faux: FauxProviderHandle;
const cleanups: Array<() => Promise<void> | void> = [];

beforeAll(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), 'fynvra-mcp-idle-'));
  serverScriptPath = path.join(tempDir, 'fake-mcp-server.mjs');
  await writeFile(serverScriptPath, FAKE_MCP_SERVER_SOURCE, 'utf8');
  faux = fauxProvider({
    provider: 'fynvra-mcp-idle-faux',
    models: [{ id: 'faux-model' }],
  });
  runtime = await ModelRuntime.create({
    authPath: path.join(tempDir, 'auth.json'),
    modelsPath: null,
    refreshOnCreate: false,
  });
  runtime.registerNativeProvider(faux.provider);
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  Object.assign(mcpIdleLimits, DEFAULT_LIMITS);
  faux.setResponses([]);
  vi.restoreAllMocks();
});

afterAll(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

async function readPidLog(pidLogPath: string): Promise<number[]> {
  try {
    const raw = await readFile(pidLogPath, 'utf8');
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
}

async function openSessionWithStdioMcp(pidLogPath: string, holdExitMs = 0): Promise<RoleSession> {
  const args =
    holdExitMs > 0
      ? [serverScriptPath, pidLogPath, String(holdExitMs)]
      : [serverScriptPath, pidLogPath];
  const created = await createRoleSession({
    role: testRole(),
    cwd: tempDir,
    agentDir: tempDir,
    model: { runtime, model: faux.getModel() },
    sessionManager: SessionManager.inMemory(tempDir),
    host: null,
    resourcePaths: {
      skills: [],
      mcpServers: [
        {
          name: 'testmcp',
          command: process.execPath,
          args,
        },
      ],
    },
    settingsManager: SettingsManager.inMemory({
      retry: { enabled: false },
      compaction: { enabled: false },
    }),
  });
  cleanups.push(() => created.dispose());
  return created;
}

describe('mcpIdle', () => {
  it('stops an unused stdio MCP server via pi createMcpExtension while keeping tool names/order and reconnecting on next call', async () => {
    mcpIdleLimits.unusedMs = 300;
    mcpIdleLimits.usedMs = 2_000;

    const pidLogPath = path.join(tempDir, 'pids-e2e.log');
    const created = await openSessionWithStdioMcp(pidLogPath);
    const { session } = created;

    // 首次 prompt 会让 pi 等待 direct MCP 服务器连接并注册好全部工具，但不发起任何工具调用
    faux.setResponses([fauxAssistantMessage('ready')]);
    await session.prompt('ping');

    const initialPids = await readPidLog(pidLogPath);
    expect(initialPids).toHaveLength(1);
    const firstPid = initialPids[0] as number;
    expect(isPidAlive(firstPid)).toBe(true);

    const allToolsBefore = session.getAllTools().map((tool) => tool.name);
    const activeToolsBefore = session.getActiveToolNames();
    expect(allToolsBefore).toContain('mcp__testmcp__alpha_pid');
    expect(allToolsBefore).toContain('mcp__testmcp__beta_echo');
    expect(allToolsBefore.indexOf('mcp__testmcp__alpha_pid')).toBeLessThan(
      allToolsBefore.indexOf('mcp__testmcp__beta_echo')
    );

    // 未被调用过的服务应在 unusedMs 后退出，但已注册的工具列表、名称与顺序保持不变
    await until(() => !isPidAlive(firstPid));
    expect(session.getAllTools().map((tool) => tool.name)).toEqual(allToolsBefore);
    expect(session.getActiveToolNames()).toEqual(activeToolsBefore);

    // 再次调用工具时由 pi 自动重连并启动新进程
    const toolOutputs: string[] = [];
    const sub = subscribeNormalized(session, (event) => {
      if (event.type === 'tool_end') {
        toolOutputs.push(`${event.isError ? 'err' : 'ok'}:${event.output}`);
      }
    });
    cleanups.push(() => sub.unsubscribe());

    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('mcp__testmcp__alpha_pid', {}), { stopReason: 'toolUse' }),
      fauxAssistantMessage('done'),
    ]);
    await session.prompt('call mcp');

    const afterPids = await readPidLog(pidLogPath);
    expect(afterPids).toHaveLength(2);
    const secondPid = afterPids[1] as number;
    expect(secondPid).not.toBe(firstPid);
    expect(toolOutputs).toEqual([`ok:${String(secondPid)}`]);
    expect(session.getAllTools().map((tool) => tool.name)).toEqual(allToolsBefore);
    expect(session.getActiveToolNames()).toEqual(activeToolsBefore);
  }, 15_000);

  it('does not interrupt an in-flight call longer than both timeouts, and handles stringified response ids', async () => {
    mcpIdleLimits.unusedMs = 80;
    mcpIdleLimits.usedMs = 140;

    const pidLogPath = path.join(tempDir, 'pids-inflight.log');
    const transport = new StdioTransport({
      command: process.execPath,
      args: [serverScriptPath, pidLogPath],
    });
    const client = new McpClient({ name: 'test', version: '1.0.0' });
    cleanups.push(() => client.close().catch(() => {}));

    await client.connect(transport);
    await client.listTools();

    const pid = transport.pid as number;
    expect(isPidAlive(pid)).toBe(true);

    // 执行时长超过两个时限且服务端以字符串回传请求 id
    const result = await client.callTool('alpha_pid', { delayMs: 320, stringId: true });
    expect(textFromResult(result)).toBe(String(pid));
    expect(isPidAlive(pid)).toBe(true);

    // 请求完成后按「用过」时限自动停止
    await until(() => !isPidAlive(pid));
  }, 15_000);

  it('keeps a used server alive past unusedMs and stops it after usedMs', async () => {
    mcpIdleLimits.unusedMs = 80;
    mcpIdleLimits.usedMs = 420;

    const pidLogPath = path.join(tempDir, 'pids-used.log');
    const transport = new StdioTransport({
      command: process.execPath,
      args: [serverScriptPath, pidLogPath],
    });
    const client = new McpClient({ name: 'test', version: '1.0.0' });
    cleanups.push(() => client.close().catch(() => {}));

    await client.connect(transport);
    await client.listTools();

    const first = await client.callTool('alpha_pid', {});
    const pid = Number(textFromResult(first));
    expect(isPidAlive(pid)).toBe(true);

    // 超过 unusedMs（80ms）但未到 usedMs（420ms）时进程仍存活，二次调用复用同一进程
    await sleep(200);
    expect(isPidAlive(pid)).toBe(true);
    expect(client.connectionState).toBe('connected');
    const second = await client.callTool('alpha_pid', {});
    expect(Number(textFromResult(second))).toBe(pid);

    // 最后一个请求完成后超过 usedMs 才退出
    await until(() => !isPidAlive(pid));
  }, 15_000);

  it('stops a server after a cancelled call without hanging on the missing response', async () => {
    mcpIdleLimits.unusedMs = 80;
    mcpIdleLimits.usedMs = 180;

    const pidLogPath = path.join(tempDir, 'pids-cancelled.log');
    const transport = new StdioTransport({
      command: process.execPath,
      args: [serverScriptPath, pidLogPath],
    });
    const client = new McpClient({ name: 'test', version: '1.0.0' });
    cleanups.push(() => client.close().catch(() => {}));

    await client.connect(transport);
    await client.listTools();

    const pid = transport.pid as number;
    const ac = new AbortController();
    const pendingCall = client.callTool('alpha_pid', { delayMs: 5_000 }, { signal: ac.signal });

    await sleep(40);
    ac.abort();
    await expect(pendingCall).rejects.toThrow();

    // 取消后客户端发送 notifications/cancelled，请求从在途集合移除，服务按时限停止
    await until(() => !isPidAlive(pid));
  }, 15_000);

  it('ignores long-lived subscriptions/listen requests when checking unused idle timeout', async () => {
    mcpIdleLimits.unusedMs = 180;
    mcpIdleLimits.usedMs = 1_000;

    const pidLogPath = path.join(tempDir, 'pids-subscription.log');
    const transport = new StdioTransport({
      command: process.execPath,
      args: [serverScriptPath, pidLogPath],
    });
    const client = new McpClient({ name: 'test', version: '1.0.0' });
    cleanups.push(() => client.close().catch(() => {}));

    await client.connect(transport);
    await client.listTools();
    await transport.send({
      jsonrpc: '2.0',
      id: 99,
      method: 'subscriptions/listen',
      params: { notifications: { toolsListChanged: true } },
    });

    const pid = transport.pid as number;
    expect(isPidAlive(pid)).toBe(true);
    await until(() => !isPidAlive(pid));
  }, 15_000);

  it('reconnects cleanly when a call arrives immediately after idle stop while the old process is still exiting', async () => {
    mcpIdleLimits.unusedMs = 150;
    mcpIdleLimits.usedMs = 1_000;

    let notifyClosing: (() => void) | undefined;
    const closingStarted = new Promise<void>((resolve) => {
      notifyClosing = resolve;
    });
    const origClose = StdioTransport.prototype.close;
    vi.spyOn(StdioTransport.prototype, 'close').mockImplementation(function (this: StdioTransport) {
      notifyClosing?.();
      notifyClosing = undefined;
      return origClose.call(this);
    });

    const pidLogPath = path.join(tempDir, 'pids-race.log');
    // 关闭 stdin 后故意延迟 700ms 退出，模拟旧进程尚未退干净的窗口
    const created = await openSessionWithStdioMcp(pidLogPath, 700);
    const { session } = created;

    faux.setResponses([fauxAssistantMessage('ready')]);
    await session.prompt('ping');

    const [firstPid] = await readPidLog(pidLogPath);
    expect(firstPid).toBeTypeOf('number');

    // 等空闲停止刚进入 close()，此时 emitClose() 已触发而旧进程仍在退出中
    await closingStarted;
    expect(isPidAlive(firstPid as number)).toBe(true);

    const toolOutputs: string[] = [];
    const sub = subscribeNormalized(session, (event) => {
      if (event.type === 'tool_end') {
        toolOutputs.push(`${event.isError ? 'err' : 'ok'}:${event.output}`);
      }
    });
    cleanups.push(() => sub.unsubscribe());

    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('mcp__testmcp__alpha_pid', {}), { stopReason: 'toolUse' }),
      fauxAssistantMessage('done'),
    ]);
    await session.prompt('call immediately');

    const pids = await readPidLog(pidLogPath);
    expect(pids).toHaveLength(2);
    const secondPid = pids[1] as number;
    expect(secondPid).not.toBe(firstPid);
    expect(toolOutputs).toEqual([`ok:${String(secondPid)}`]);

    // 确认旧进程最终也会干净退出
    await until(() => !isPidAlive(firstPid as number));
  }, 15_000);
});
