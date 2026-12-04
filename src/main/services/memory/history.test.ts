import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMemoryTools, MEMORY_HISTORY_TOOL_NAME } from '@fynvra/agent-runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryHostProxy } from '../../../agent/hostProxy';
import { getMemoryService } from '../../ipc/memory';
import { createOrchestrationRegistry, type OrchestrationRegistry } from '../orchestration/registry';
import { createFakeRoles } from '../orchestration/testing';
import {
  createSessionStore,
  type SessionStore,
  type StoredSession,
} from '../sessions/sessionStore';

let dir: string, store: SessionStore, registry: OrchestrationRegistry;
const at = new Date('2026-06-03T12:00:00').getTime();
const dates = { from: '2026-06-01', to: '2026-06-07' };
const secret = vi.fn(async () => ['value-from-fixture']);
const workspaces = () =>
  ['local', 'other'].map((id) => ({ id, name: id, repoPath: join(dir, id), vcs: 'none' as const }));
vi.mock('electron', () => ({ app: { getPath: () => dir } }));
vi.mock('../../ipc/sessions', () => ({ getSessionStore: () => store }));
vi.mock('../../ipc/settings', () => ({
  getSettingsFile: () => ({ read: () => ({ preferences: {} }) }),
}));
vi.mock('../../ipc/workspaces', () => ({
  getWorkspaceService: () => ({ get: (id: string) => workspaces().find((w) => w.id === id) }),
}));
vi.mock('../../ipc/orchestration', () => ({ getOrchestrationRegistry: () => registry }));
vi.mock('../../windows/createAppWindow', () => ({ sendToAllWindows: vi.fn() }));
vi.mock('../secrets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../secrets')>()),
  collectAppSecrets: () => secret(),
}));

function session(id: string, text: string, patch: Partial<StoredSession> = {}) {
  store.put({
    id,
    workspaceId: 'local',
    roleId: 'reviewer',
    title: id,
    cwd: dir,
    status: 'idle',
    createdAt: at - 1,
    updatedAt: at + 1,
    approvalMode: 'supervised',
    ...patch,
  });
  writeFileSync(
    join(dir, 'agent', 'sessions', `${id}.jsonl`),
    JSON.stringify({
      type: 'message',
      id: `m-${id}`,
      message: { role: 'user', timestamp: at, content: text },
    })
  );
}
const snapshotFile = () => join(dir, 'orchestration', 'local.json');
const caller = { sessionId: 'direct', workspaceId: 'local' };
async function callTool(input: unknown, who = caller, signal?: AbortSignal) {
  const host = memoryHostProxy((method, raw, abort) =>
    getMemoryService().handle(who, method, raw, abort)
  );
  const tool = createMemoryTools(host, { write: true }).find(
    (item) => item.name === MEMORY_HISTORY_TOOL_NAME
  );
  if (!tool) throw new Error('缺少工作历史工具');
  const reply = await tool.execute('call', input as never, signal, undefined, {} as never);
  return reply.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}
beforeEach(() => {
  dir = mkdtempSync(join(process.cwd(), '.history-integration-'));
  mkdirSync(join(dir, 'agent', 'sessions'), { recursive: true });
  mkdirSync(join(dir, 'orchestration'));
  store = createSessionStore({ filePath: join(dir, 'sessions.json') });
  registry = createOrchestrationRegistry({
    userDataPath: dir,
    listWorkspaces: workspaces,
    roles: createFakeRoles(),
    notifyChanged: vi.fn(),
  });
  secret.mockClear();
  session('direct', '本周做了什么');
});
afterEach(() => {
  store.flush();
  rmSync(dir, { recursive: true, force: true });
});

describe('工作历史工具的生产装配', () => {
  it('工具经代理与 Main 查登记的普通直聊和落盘任务，空记忆也可只按日期问', async () => {
    session('archived', '决定保留缓存 value-from-fixture', { archivedAt: at + 1 });
    session('other-chat', 'PRIVATE-FOREIGN', { workspaceId: 'other' });
    session('channel', 'PRIVATE-CHANNEL', { profile: 'restricted' });
    session('worker', 'PRIVATE-WORKER', { dispatchId: 'd' });
    const run = {
      id: 'run',
      workspaceId: 'local',
      coordinatorSessionId: 'archived',
      objective: 'PRIVATE-OBJECTIVE',
      createdAt: at,
    };
    const task = {
      id: 'accepted',
      runId: 'run',
      title: '完成缓存',
      spec: 'PRIVATE-SPEC',
      status: 'completed',
      roleId: 'worker',
      dependsOn: [],
    };
    writeFileSync(
      snapshotFile(),
      JSON.stringify({
        version: 1,
        runs: [run, { ...run, id: 'hidden', coordinatorSessionId: 'channel' }],
        tasks: [
          task,
          { ...task, id: 'next', status: 'todo', title: '计划更新索引' },
          { ...task, id: 'hidden-task', runId: 'hidden', title: 'PRIVATE-TASK' },
        ],
      })
    );
    const text = await callTool(dates);
    expect(text).toContain('决定保留缓存 [已移除密钥]');
    expect(text).toContain('"kind": "user-request"');
    expect(text).toContain('"messageId": "m-archived"');
    expect(text).toContain('"currentStatus": "completed"');
    expect(text).toContain('"currentStatus": "todo"');
    expect(text).toContain('"dateSource": "run-created"');
    expect(text).toContain('"incomplete": false');
    expect(text).not.toMatch(/PRIVATE-|value-from-fixture/);
    expect(await callTool({ query: '索引', ...dates })).not.toContain('"taskId": "accepted"');
    expect(await callTool({ query: '缓存', limit: 1 })).toContain('"incomplete": true');
    expect(registry.hasActiveWork('archived')).toBe(false);
  });
  it('快照缺失或超限时保留聊天命中并明确不完整', async () => {
    for (const bytes of [0, 4 * 1024 * 1024 + 1]) {
      if (bytes) writeFileSync(snapshotFile(), Buffer.alloc(bytes));
      const result = await callTool(dates);
      expect(result).toContain('"messageId": "m-direct"');
      expect(result).toContain('"incomplete": true');
    }
  });
  it('伪造调用方、跨工作区、所有档位与派发身份均拒绝', async () => {
    for (const [id, patch] of Object.entries({
      wrong: { workspaceId: 'other' },
      triage: { profile: 'triage' },
      restricted: { profile: 'restricted' },
      worker: { dispatchId: 'd' },
      child: { parentSessionId: 's' },
      archived: { archivedAt: at },
    }) as [string, Partial<StoredSession>][]) {
      session(id, 'PRIVATE', patch);
      expect(await callTool(dates, { ...caller, sessionId: id })).toContain('## Error');
    }
    expect(await callTool(dates, { ...caller, workspaceId: 'other' })).toContain('## Error');
    expect(await callTool(dates, { ...caller, sessionId: '../direct' })).toContain('## Error');
    expect(secret).not.toHaveBeenCalled();
  });
  it('授权被撤回或取消时整次丢弃', async () => {
    const abort = new AbortController();
    secret.mockImplementationOnce(async () => {
      abort.abort();
      return [];
    });
    expect(await callTool(dates, caller, abort.signal)).toContain('## Error');
    secret.mockImplementationOnce(async () => {
      store.remove('direct');
      return [];
    });
    expect(await callTool(dates)).toContain('## Error');
  });
  it.each([
    {},
    { query: ' ' },
    { query: 'a'.repeat(121) },
    { ...dates, from: '2026-02-30' },
    { ...dates, to: '2025-01-01' },
    { ...dates, to: '2028-01-01' },
    { from: '2026-01-01' },
    { ...dates, limit: 21 },
    { ...dates, path: '../sessions' },
    { ...dates, workspaceId: 'other' },
    { ...dates, sessionId: 'other-chat' },
  ])('无效过滤条件不读源：%j', async (raw) => {
    expect(await callTool(raw)).toContain('## Error');
    expect(secret).not.toHaveBeenCalled();
  });
});
