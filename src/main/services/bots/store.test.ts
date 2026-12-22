import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultBotConfig, type Role } from '@fynvra/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

const writeSpy = vi.hoisted(() => ({
  failOnce: false,
  calls: 0,
}));

vi.mock('../providers/jsonRegistry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../providers/jsonRegistry')>();
  return {
    ...actual,
    writeJsonAtomic: vi.fn(async (filePath: string, data: unknown) => {
      writeSpy.calls += 1;
      if (writeSpy.failOnce) {
        writeSpy.failOnce = false;
        throw new Error('disk full');
      }
      await actual.writeJsonAtomic(filePath, data);
    }),
  };
});

const { createBotStore } = await import('./store');

const tempDirs: string[] = [];

async function makeTempFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'bot-store-test-'));
  tempDirs.push(dir);
  return join(dir, 'bots.json');
}

afterEach(async () => {
  writeSpy.failOnce = false;
  writeSpy.calls = 0;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe('createBotStore legacy migration', () => {
  it('旧 Bot 读取时从角色复制全套配置并立刻写盘；之后改角色或重新读取均不重复迁移', async () => {
    const filePath = await makeTempFile();
    const roleMap = new Map<string, Role>([
      [
        'worker',
        {
          id: 'worker',
          name: '通用助手',
          systemPrompt: '原始提示词',
          model: { providerId: 'openai', modelId: 'gpt-5', thinking: 'medium' },
          skillIds: ['sk-1'],
          instructionFileId: 'inst-1',
          mcpServerIds: ['mcp-1'],
          pluginIds: ['pl-1'],
          tools: 'all',
          approvalMode: 'auto-edits',
        },
      ],
    ]);

    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        bots: [
          {
            id: 'bot-1',
            name: '研发助手',
            roleId: 'worker',
            workspaceId: 'ws-1',
          },
        ],
        chats: [],
        candidates: [],
      }),
      'utf8'
    );

    const store = createBotStore({
      filePath,
      roles: { get: (id) => roleMap.get(id) },
    });
    await store.load();

    // 1. 内存里已经完成迁移
    expect(store.data().bots).toEqual([
      {
        id: 'bot-1',
        name: '研发助手',
        workspaceId: 'ws-1',
        config: {
          systemPrompt: '原始提示词',
          model: { providerId: 'openai', modelId: 'gpt-5', thinking: 'medium' },
          skillIds: ['sk-1'],
          instructionFileId: 'inst-1',
          mcpServerIds: ['mcp-1'],
          pluginIds: ['pl-1'],
          tools: 'all',
          approvalMode: 'auto-edits',
        },
      },
    ]);
    // 2. 迁移后立刻写盘一次，磁盘上已去掉 roleId 并保存 config
    expect(writeSpy.calls).toBe(1);
    const onDisk = JSON.parse(await readFile(filePath, 'utf8'));
    expect(onDisk.bots[0].roleId).toBeUndefined();
    expect(onDisk.bots[0].config).toEqual(store.data().bots[0].config);

    // 3. 修改角色配置并删除角色后，重新读取不再重复迁移，Bot 保持独立配置且不写盘
    roleMap.set('worker', {
      id: 'worker',
      name: '通用助手',
      systemPrompt: '被修改后的新提示词',
      skillIds: [],
      mcpServerIds: [],
      pluginIds: [],
      tools: 'orchestrator',
      approvalMode: 'supervised',
    });
    writeSpy.calls = 0;

    const reloaded = createBotStore({
      filePath,
      roles: { get: (id) => roleMap.get(id) },
    });
    await reloaded.load();
    expect(writeSpy.calls).toBe(0);
    expect(reloaded.data().bots[0].config.systemPrompt).toBe('原始提示词');
    expect(reloaded.data().bots[0].config.tools).toBe('all');
  });

  it('旧 bot.model 优先覆盖角色模型且忽略 fastMode；角色不存在时使用空白配置加旧 model 并记日志', async () => {
    const filePath = await makeTempFile();
    const roleMap = new Map<string, Role>([
      [
        'worker',
        {
          id: 'worker',
          name: '通用助手',
          systemPrompt: 'Role Prompt',
          model: { providerId: 'openai', modelId: 'gpt-5', thinking: 'low' },
          skillIds: ['sk-1'],
          mcpServerIds: [],
          pluginIds: [],
          tools: 'all',
          approvalMode: 'auto-edits',
        },
      ],
    ]);

    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        bots: [
          {
            id: 'bot-with-model',
            name: '优先模型',
            roleId: 'worker',
            model: {
              providerId: 'anthropic',
              modelId: 'claude-4',
              thinking: 'high',
              fastMode: true,
            },
          },
          {
            id: 'bot-missing-role',
            name: '孤儿助手',
            roleId: 'deleted-role',
            model: { providerId: 'openai', modelId: 'gpt-5.5' },
          },
        ],
        chats: [],
        candidates: [],
      }),
      'utf8'
    );

    const store = createBotStore({
      filePath,
      roles: { get: (id) => roleMap.get(id) },
    });
    await store.load();

    expect(store.data().bots).toEqual([
      {
        id: 'bot-with-model',
        name: '优先模型',
        config: {
          systemPrompt: 'Role Prompt',
          model: { providerId: 'anthropic', modelId: 'claude-4', thinking: 'high' },
          skillIds: ['sk-1'],
          mcpServerIds: [],
          pluginIds: [],
          tools: 'all',
          approvalMode: 'auto-edits',
        },
      },
      {
        id: 'bot-missing-role',
        name: '孤儿助手',
        config: {
          ...defaultBotConfig(),
          model: { providerId: 'openai', modelId: 'gpt-5.5' },
        },
      },
    ]);
    const logs = store.drainLogs?.() ?? [];
    expect(logs.some((line) => line.includes('deleted-role'))).toBe(true);
  });

  it('迁移写盘失败时只记日志、本次仍使用内存结果，下次启动再次迁移', async () => {
    const filePath = await makeTempFile();
    const roleMap = new Map<string, Role>([
      [
        'worker',
        {
          id: 'worker',
          name: '通用助手',
          systemPrompt: 'V1',
          skillIds: [],
          mcpServerIds: [],
          pluginIds: [],
          tools: 'all',
          approvalMode: 'auto-edits',
        },
      ],
    ]);

    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        bots: [{ id: 'bot-1', name: '小助', roleId: 'worker' }],
        chats: [],
        candidates: [],
      }),
      'utf8'
    );

    writeSpy.failOnce = true;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const firstStore = createBotStore({
        filePath,
        roles: { get: (id) => roleMap.get(id) },
      });
      await firstStore.load();
      expect(firstStore.data().bots[0].config.systemPrompt).toBe('V1');
      expect((firstStore.drainLogs?.() ?? []).some((line) => line.includes('写盘失败'))).toBe(true);

      // 因为上次写盘失败，磁盘仍是旧格式，角色变成 V2 后下次启动会重新按最新角色迁移并成功写盘
      const workerV1 = roleMap.get('worker');
      if (!workerV1) throw new Error('missing worker role');
      roleMap.set('worker', {
        ...workerV1,
        systemPrompt: 'V2',
      });
      const secondStore = createBotStore({
        filePath,
        roles: { get: (id) => roleMap.get(id) },
      });
      await secondStore.load();
      expect(secondStore.data().bots[0].config.systemPrompt).toBe('V2');
      const onDisk = JSON.parse(await readFile(filePath, 'utf8'));
      expect(onDisk.bots[0].config.systemPrompt).toBe('V2');
    } finally {
      warn.mockRestore();
    }
  });
});
