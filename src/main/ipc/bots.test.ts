import { MAX_BOT_AVATAR_DATA_URL_CHARS } from '@fynvra/core';
import type { IpcResult } from '@shared/types/ipc';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { describe, expect, it, vi } from 'vitest';
import type { BotService } from '../services/bots/service';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  shell: { openPath: vi.fn(async () => '') },
}));

const { createBotHandlers } = await import('./bots');

function fakeService() {
  return {
    view: vi.fn(async () => ({ bots: [], chats: [], candidates: [], connectors: [] })),
    create: vi.fn(async () => ({ ok: true })),
    update: vi.fn(async () => ({ ok: true })),
    remove: vi.fn(async () => ({ ok: true })),
    allowCandidate: vi.fn(async () => ({ ok: true })),
    ignoreCandidate: vi.fn(async () => ({ ok: true })),
    setChatActive: vi.fn(async () => ({ ok: true })),
    removeChat: vi.fn(async () => ({ ok: true })),
    openSession: vi.fn(async () => ({ ok: true })),
    newSession: vi.fn(async () => ({ ok: true })),
    prepareKnowledgeDir: vi.fn(
      async (): Promise<IpcResult<{ path: string }>> => ({
        ok: true,
        path: '/userData/bots/assistant/knowledge',
      })
    ),
  };
}

function setup(openPath: (target: string) => Promise<string> = vi.fn(async () => '')) {
  const service = fakeService();
  const handlers = createBotHandlers(() => service as unknown as BotService, openPath);
  return {
    service,
    openPath,
    invoke: (channel: string, raw?: unknown) => handlers[channel]?.(raw),
  };
}

describe('bots IPC', () => {
  it('注册了全部 bots 请求通道（不含推送）', () => {
    const handlers = createBotHandlers(() => undefined);
    const expected = Object.entries(IPC_CHANNELS)
      .filter(([name]) => name.startsWith('BOTS_') && name !== 'BOTS_CHANGED')
      .map(([, channel]) => channel)
      .sort();
    expect(Object.keys(handlers).sort()).toEqual(expected);
  });

  it('合法入参收窄后交给服务', async () => {
    const { service, invoke } = setup();
    expect(await invoke(IPC_CHANNELS.BOTS_LIST)).toMatchObject({ ok: true, view: { bots: [] } });
    await invoke(IPC_CHANNELS.BOTS_CREATE, {
      name: ' Docs ',
      roleId: 'worker',
      workspaceId: 'ws-1',
      avatar: { kind: 'preset', id: 'reviewer', color: '#26262E' },
    });
    expect(service.create).toHaveBeenCalledWith({
      name: 'Docs',
      roleId: 'worker',
      workspaceId: 'ws-1',
      avatar: { kind: 'preset', id: 'reviewer', color: '#26262E' },
    });
    expect(
      await invoke(IPC_CHANNELS.BOTS_CREATE, {
        name: 'Standalone',
        roleId: 'worker',
        workspaceId: null,
      })
    ).toEqual({ ok: true });
    expect(service.create).toHaveBeenLastCalledWith({
      name: 'Standalone',
      roleId: 'worker',
      workspaceId: null,
    });
    await invoke(IPC_CHANNELS.BOTS_UPDATE, {
      id: 'assistant',
      workspaceId: null,
      avatar: null,
    });
    expect(service.update).toHaveBeenCalledWith({
      id: 'assistant',
      workspaceId: null,
      avatar: null,
    });
    await invoke(IPC_CHANNELS.BOTS_REMOVE, { id: 'bot-1' });
    expect(service.remove).toHaveBeenCalledWith('bot-1');
    await invoke(IPC_CHANNELS.BOTS_SET_CHAT_ACTIVE, { pluginId: 'p', chatId: 'g', active: false });
    expect(service.setChatActive).toHaveBeenCalledWith({
      pluginId: 'p',
      chatId: 'g',
      active: false,
    });
    await invoke(IPC_CHANNELS.BOTS_ALLOW_CANDIDATE, { pluginId: 'p', chatId: 'g' });
    expect(service.allowCandidate).toHaveBeenCalledWith({ pluginId: 'p', chatId: 'g' });
    await invoke(IPC_CHANNELS.BOTS_OPEN_SESSION, { id: 'assistant' });
    expect(service.openSession).toHaveBeenCalledWith('assistant');
    const openKnowledge = await invoke(IPC_CHANNELS.BOTS_OPEN_KNOWLEDGE, { id: 'assistant' });
    expect(openKnowledge).toEqual({ ok: true });
    expect(service.prepareKnowledgeDir).toHaveBeenCalledWith('assistant');
  });

  it('open-knowledge：校验失败/Bot 不存在/文件管理器失败时返回错误', async () => {
    const openPath = vi.fn(async () => '');
    const { service, invoke } = setup(openPath);
    service.prepareKnowledgeDir.mockResolvedValueOnce({
      ok: false as never,
      error: 'Bot 不存在',
    });
    expect(await invoke(IPC_CHANNELS.BOTS_OPEN_KNOWLEDGE, { id: 'missing' })).toEqual({
      ok: false,
      error: 'Bot 不存在',
    });
    expect(openPath).not.toHaveBeenCalled();

    openPath.mockResolvedValueOnce('Access denied');
    expect(await invoke(IPC_CHANNELS.BOTS_OPEN_KNOWLEDGE, { id: 'assistant' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('Access denied'),
    });
    expect(openPath).toHaveBeenCalledWith('/userData/bots/assistant/knowledge');
  });

  it('拒绝多余键、非法值与空改动，不调服务', async () => {
    const { service, invoke } = setup();
    const bad: [string, unknown][] = [
      [IPC_CHANNELS.BOTS_LIST, { x: 1 }],
      [IPC_CHANNELS.BOTS_CREATE, { name: 'a', roleId: 'worker', builtin: true }],
      [IPC_CHANNELS.BOTS_CREATE, { name: '  ', roleId: 'worker' }],
      [IPC_CHANNELS.BOTS_CREATE, { name: 'x'.repeat(41), roleId: 'worker' }],
      [IPC_CHANNELS.BOTS_CREATE, { name: 'a', roleId: '../x' }],
      [IPC_CHANNELS.BOTS_CREATE, { name: 'a', roleId: 'worker', workspaceId: '/repo' }],
      [IPC_CHANNELS.BOTS_CREATE, { name: 'a', roleId: 'worker', avatar: null }],
      [
        IPC_CHANNELS.BOTS_CREATE,
        { name: 'a', roleId: 'worker', avatar: { kind: 'preset', id: 'bad', color: '#26262E' } },
      ],
      [
        IPC_CHANNELS.BOTS_CREATE,
        { name: 'a', roleId: 'worker', avatar: { kind: 'preset', id: 'assistant', color: 'red' } },
      ],
      [
        IPC_CHANNELS.BOTS_CREATE,
        {
          name: 'a',
          roleId: 'worker',
          avatar: { kind: 'preset', id: 'assistant', color: '#26262E', extra: 1 },
        },
      ],
      [
        IPC_CHANNELS.BOTS_CREATE,
        {
          name: 'a',
          roleId: 'worker',
          avatar: { kind: 'image', dataUrl: 'data:image/jpeg;base64,AAAA', color: '#26262E' },
        },
      ],
      [
        IPC_CHANNELS.BOTS_CREATE,
        {
          name: 'a',
          roleId: 'worker',
          avatar: {
            kind: 'image',
            dataUrl: `data:image/png;base64,${'a'.repeat(MAX_BOT_AVATAR_DATA_URL_CHARS)}`,
            color: '#26262E',
          },
        },
      ],
      [IPC_CHANNELS.BOTS_UPDATE, { id: 'assistant' }],
      [IPC_CHANNELS.BOTS_UPDATE, { id: 'assistant', chats: [] }],
      [IPC_CHANNELS.BOTS_UPDATE, { id: 'assistant', workspaceId: 1 }],
      [
        IPC_CHANNELS.BOTS_UPDATE,
        {
          id: 'assistant',
          avatar: { kind: 'image', dataUrl: 'data:image/png;base64,', color: '#26262E' },
        },
      ],
      [IPC_CHANNELS.BOTS_REMOVE, 'bot-1'],
      [IPC_CHANNELS.BOTS_REMOVE, { id: 'a/b' }],
      [IPC_CHANNELS.BOTS_SET_CHAT_ACTIVE, { pluginId: 'p', chatId: 'g' }],
      [IPC_CHANNELS.BOTS_REMOVE_CHAT, { pluginId: 'p', chatId: '' }],
      [IPC_CHANNELS.BOTS_IGNORE_CANDIDATE, { pluginId: 'p', chatId: 'g', title: 'x' }],
      [IPC_CHANNELS.BOTS_NEW_SESSION, { id: 'assistant', cwd: '/' }],
      [IPC_CHANNELS.BOTS_OPEN_KNOWLEDGE, 'assistant'],
      [IPC_CHANNELS.BOTS_OPEN_KNOWLEDGE, { id: '../evil' }],
      [IPC_CHANNELS.BOTS_OPEN_KNOWLEDGE, { id: 'assistant', extra: 1 }],
    ];
    for (const [channel, raw] of bad) {
      expect(await invoke(channel, raw)).toMatchObject({ ok: false });
    }
    for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled();
  });

  it('服务未接线时返回错误', async () => {
    const handlers = createBotHandlers(() => undefined);
    expect(await handlers[IPC_CHANNELS.BOTS_LIST]?.(undefined)).toMatchObject({ ok: false });
  });
});
