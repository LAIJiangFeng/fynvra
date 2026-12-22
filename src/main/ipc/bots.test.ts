import { MAX_BOT_AVATAR_DATA_URL_CHARS } from '@fynvra/core';
import type { BotModelInfo } from '@shared/types/bots';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';
import { describe, expect, it, vi } from 'vitest';
import type { BotScheduler } from '../services/bots/scheduler';
import type { BotService } from '../services/bots/service';

const mocks = vi.hoisted(() => ({
  showOpenDialog: vi.fn(),
  fromWebContents: vi.fn(() => null),
}));

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: mocks.fromWebContents },
  dialog: { showOpenDialog: mocks.showOpenDialog },
  ipcMain: { handle: vi.fn() },
}));

const { createBotHandlers } = await import('./bots');

function fakeService() {
  return {
    view: vi.fn(async () => ({ bots: [], chats: [], candidates: [], connectors: [] })),
    create: vi.fn(async () => ({ ok: true })),
    update: vi.fn(async () => ({ ok: true })),
    remove: vi.fn(async () => ({ ok: true })),
    setDefault: vi.fn(async () => ({ ok: true })),
    allowCandidate: vi.fn(async () => ({ ok: true })),
    ignoreCandidate: vi.fn(async () => ({ ok: true })),
    setChatBot: vi.fn(async () => ({ ok: true })),
    removeChat: vi.fn(async () => ({ ok: true })),
    openSession: vi.fn(async () => ({ ok: true })),
    roleOf: vi.fn(async () => undefined),
    modelInfo: vi.fn(
      async (): Promise<IpcResult<BotModelInfo>> => ({
        ok: true,
        model: {
          providerId: 'openai',
          modelId: 'gpt-5.5',
          modelName: 'GPT-5.5',
        },
        source: 'default',
      })
    ),
    newSession: vi.fn(async () => ({ ok: true })),
    chooseWorkDir: vi.fn(
      async (_id: string, pickDir?: (defaultPath: string) => Promise<string | null>) => {
        const picked = await pickDir?.('/userData/bots/assistant');
        return picked
          ? ({ ok: true, path: picked } as const)
          : ({ ok: true, canceled: true } as const);
      }
    ),
    resetWorkDir: vi.fn(async () => ({ ok: true })),
  };
}

function fakeScheduler() {
  return {
    list: vi.fn(async () => []),
    save: vi.fn(async () => ({ ok: true })),
    remove: vi.fn(async () => ({ ok: true })),
    runNow: vi.fn(async () => ({ ok: true })),
  };
}

function setup() {
  const service = fakeService();
  const scheduler = fakeScheduler();
  const handlers = createBotHandlers(
    () => service as unknown as BotService,
    () => scheduler as unknown as BotScheduler
  );
  return {
    service,
    scheduler,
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
    const { service, scheduler, invoke } = setup();
    expect(await invoke(IPC_CHANNELS.BOTS_LIST)).toMatchObject({ ok: true, view: { bots: [] } });
    await invoke(IPC_CHANNELS.BOTS_CREATE, {
      name: ' Docs ',
      copyFromRoleId: 'worker',
      workspaceId: 'ws-1',
      avatar: { kind: 'preset', id: 'reviewer', color: '#26262E' },
      groups: true,
    });
    expect(service.create).toHaveBeenCalledWith({
      name: 'Docs',
      copyFromRoleId: 'worker',
      workspaceId: 'ws-1',
      avatar: { kind: 'preset', id: 'reviewer', color: '#26262E' },
      groups: true,
    });
    expect(
      await invoke(IPC_CHANNELS.BOTS_CREATE, {
        name: 'Standalone',
        workspaceId: null,
      })
    ).toEqual({ ok: true });
    expect(service.create).toHaveBeenLastCalledWith({
      name: 'Standalone',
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
    await invoke(IPC_CHANNELS.BOTS_UPDATE, {
      id: 'bot-1',
      groups: false,
    });
    expect(service.update).toHaveBeenCalledWith({
      id: 'bot-1',
      groups: false,
    });
    await invoke(IPC_CHANNELS.BOTS_UPDATE, {
      id: 'bot-1',
      config: {
        systemPrompt: '你是助手',
        model: { providerId: 'openai', modelId: 'gpt-5.5', thinking: 'high' },
        skillIds: ['s1'],
        mcpServerIds: [],
        pluginIds: [],
        tools: 'all',
        approvalMode: 'auto-edits',
      },
    });
    expect(service.update).toHaveBeenCalledWith({
      id: 'bot-1',
      config: {
        systemPrompt: '你是助手',
        model: { providerId: 'openai', modelId: 'gpt-5.5', thinking: 'high' },
        skillIds: ['s1'],
        mcpServerIds: [],
        pluginIds: [],
        tools: 'all',
        approvalMode: 'auto-edits',
      },
    });
    service.update.mockResolvedValueOnce({ ok: false, error: '名称冲突' } as never);
    expect(
      await invoke(IPC_CHANNELS.BOTS_UPDATE, {
        id: 'bot-1',
        name: '已占用',
      })
    ).toEqual({ ok: false, error: '名称冲突' });
    await invoke(IPC_CHANNELS.BOTS_REMOVE, { id: 'bot-1' });
    expect(service.remove).toHaveBeenCalledWith('bot-1');
    await invoke(IPC_CHANNELS.BOTS_SET_DEFAULT, { id: 'bot-1' });
    expect(service.setDefault).toHaveBeenCalledWith('bot-1');
    await invoke(IPC_CHANNELS.BOTS_SET_DEFAULT, { id: null });
    expect(service.setDefault).toHaveBeenCalledWith(null);
    await invoke(IPC_CHANNELS.BOTS_SET_CHAT_BOT, {
      pluginId: 'p',
      chatId: 'g',
      botId: 'bot-1',
      joined: false,
    });
    expect(service.setChatBot).toHaveBeenCalledWith({
      pluginId: 'p',
      chatId: 'g',
      botId: 'bot-1',
      joined: false,
    });
    await invoke(IPC_CHANNELS.BOTS_ALLOW_CANDIDATE, {
      pluginId: 'p',
      chatId: 'g',
      botId: 'bot-1',
    });
    expect(service.allowCandidate).toHaveBeenCalledWith({
      pluginId: 'p',
      chatId: 'g',
      botId: 'bot-1',
    });
    await invoke(IPC_CHANNELS.BOTS_OPEN_SESSION, { id: 'assistant' });
    expect(service.openSession).toHaveBeenCalledWith('assistant');

    service.modelInfo.mockResolvedValueOnce({
      ok: true,
      model: {
        providerId: 'anthropic',
        modelId: 'claude-sonnet-5-5',
        modelName: 'Claude Sonnet 5.5',
        thinking: 'medium',
      },
      source: 'bot',
    });
    expect(await invoke(IPC_CHANNELS.BOTS_MODEL_INFO, { id: 'assistant' })).toEqual({
      ok: true,
      model: {
        providerId: 'anthropic',
        modelId: 'claude-sonnet-5-5',
        modelName: 'Claude Sonnet 5.5',
        thinking: 'medium',
      },
      source: 'bot',
    });
    expect(service.modelInfo).toHaveBeenLastCalledWith('assistant');

    service.modelInfo.mockResolvedValueOnce({
      ok: true,
      model: {
        providerId: 'openai',
        modelId: 'gpt-5.5',
      },
      source: 'default',
    });
    expect(await invoke(IPC_CHANNELS.BOTS_MODEL_INFO, { id: 'bot-1' })).toEqual({
      ok: true,
      model: {
        providerId: 'openai',
        modelId: 'gpt-5.5',
      },
      source: 'default',
    });

    service.modelInfo.mockResolvedValueOnce({
      ok: true,
      model: {
        providerId: 'agy-cli',
        modelId: 'gemini-4-neon',
        modelName: 'Gemini 4 Neon',
        thinking: 'high',
      },
      source: 'bot',
      groupModel: {
        providerId: 'anthropic',
        modelId: 'claude-sonnet-5-5',
        modelName: 'Claude Sonnet 5.5',
      },
      groupFallback: true,
    });
    expect(await invoke(IPC_CHANNELS.BOTS_MODEL_INFO, { id: 'bot-1' })).toEqual({
      ok: true,
      model: {
        providerId: 'agy-cli',
        modelId: 'gemini-4-neon',
        modelName: 'Gemini 4 Neon',
        thinking: 'high',
      },
      source: 'bot',
      groupModel: {
        providerId: 'anthropic',
        modelId: 'claude-sonnet-5-5',
        modelName: 'Claude Sonnet 5.5',
      },
      groupFallback: true,
    });

    service.modelInfo.mockResolvedValueOnce({
      ok: false,
      error: '模型服务「OpenAI」已停用',
    });
    expect(await invoke(IPC_CHANNELS.BOTS_MODEL_INFO, { id: 'bot-1' })).toEqual({
      ok: false,
      error: '模型服务「OpenAI」已停用',
    });

    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    expect(await invoke(IPC_CHANNELS.BOTS_CHOOSE_WORK_DIR, { id: 'assistant' })).toEqual({
      ok: true,
      canceled: true,
    });
    expect(mocks.showOpenDialog).toHaveBeenLastCalledWith(
      expect.objectContaining({
        properties: ['openDirectory', 'createDirectory'],
        defaultPath: '/userData/bots/assistant',
      })
    );

    mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/projects/bot'] });
    expect(await invoke(IPC_CHANNELS.BOTS_CHOOSE_WORK_DIR, { id: 'assistant' })).toEqual({
      ok: true,
      path: '/projects/bot',
    });

    expect(await invoke(IPC_CHANNELS.BOTS_RESET_WORK_DIR, { id: 'assistant' })).toEqual({
      ok: true,
    });
    expect(service.resetWorkDir).toHaveBeenCalledWith('assistant');

    expect(await invoke(IPC_CHANNELS.BOTS_SCHEDULES_LIST)).toEqual({ ok: true, schedules: [] });
    expect(scheduler.list).toHaveBeenLastCalledWith(undefined);
    await invoke(IPC_CHANNELS.BOTS_SCHEDULES_LIST, { botId: 'bot-1' });
    expect(scheduler.list).toHaveBeenLastCalledWith('bot-1');

    await invoke(IPC_CHANNELS.BOTS_SCHEDULE_SAVE, {
      botId: 'bot-1',
      name: ' 晨报 ',
      prompt: '汇总待办',
      when: { kind: 'daily', time: '09:00', weekdays: [5, 1, 1] },
      deliver: { desktop: true, chats: [{ pluginId: 'p', chatId: 'g' }] },
      enabled: true,
    });
    expect(scheduler.save).toHaveBeenCalledWith({
      botId: 'bot-1',
      name: '晨报',
      prompt: '汇总待办',
      when: { kind: 'daily', time: '09:00', weekdays: [1, 5] },
      deliver: { desktop: true, chats: [{ pluginId: 'p', chatId: 'g' }] },
      enabled: true,
    });
    for (const minutes of [1, 1441]) {
      await invoke(IPC_CHANNELS.BOTS_SCHEDULE_SAVE, {
        botId: 'bot-1',
        name: '间隔',
        prompt: 'ping',
        when: { kind: 'interval', minutes },
        deliver: { desktop: true, chats: [] },
        enabled: true,
      });
      expect(scheduler.save).toHaveBeenLastCalledWith({
        botId: 'bot-1',
        name: '间隔',
        prompt: 'ping',
        when: { kind: 'interval', minutes },
        deliver: { desktop: true, chats: [] },
        enabled: true,
      });
    }
    await invoke(IPC_CHANNELS.BOTS_SCHEDULE_REMOVE, { id: 'sched-1' });
    expect(scheduler.remove).toHaveBeenCalledWith('sched-1');
    await invoke(IPC_CHANNELS.BOTS_SCHEDULE_RUN_NOW, { id: 'sched-1' });
    expect(scheduler.runNow).toHaveBeenCalledWith('sched-1');
  });

  it('拒绝多余键、非法值与空改动，不调服务', async () => {
    const { service, scheduler, invoke } = setup();
    const bad: [string, unknown][] = [
      [IPC_CHANNELS.BOTS_LIST, { x: 1 }],
      [IPC_CHANNELS.BOTS_CREATE, { name: 'a', copyFromRoleId: 'worker', builtin: true }],
      [IPC_CHANNELS.BOTS_CREATE, { name: '  ' }],
      [IPC_CHANNELS.BOTS_CREATE, { name: 'x'.repeat(41) }],
      [IPC_CHANNELS.BOTS_CREATE, { name: 'a', copyFromRoleId: '../x' }],
      [IPC_CHANNELS.BOTS_CREATE, { name: 'a', workspaceId: '/repo' }],
      [IPC_CHANNELS.BOTS_CREATE, { name: 'a', groups: 'yes' }],
      [IPC_CHANNELS.BOTS_CREATE, { name: 'a', avatar: null }],
      [
        IPC_CHANNELS.BOTS_CREATE,
        { name: 'a', avatar: { kind: 'preset', id: 'bad', color: '#26262E' } },
      ],
      [
        IPC_CHANNELS.BOTS_CREATE,
        { name: 'a', avatar: { kind: 'preset', id: 'assistant', color: 'red' } },
      ],
      [
        IPC_CHANNELS.BOTS_CREATE,
        {
          name: 'a',
          avatar: { kind: 'preset', id: 'assistant', color: '#26262E', extra: 1 },
        },
      ],
      [
        IPC_CHANNELS.BOTS_CREATE,
        {
          name: 'a',
          avatar: { kind: 'image', dataUrl: 'data:image/jpeg;base64,AAAA', color: '#26262E' },
        },
      ],
      [
        IPC_CHANNELS.BOTS_CREATE,
        {
          name: 'a',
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
      [IPC_CHANNELS.BOTS_UPDATE, { id: 'bot-1', groups: null }],
      [IPC_CHANNELS.BOTS_UPDATE, { id: 'bot-1', roleId: 'worker' }],
      [
        IPC_CHANNELS.BOTS_UPDATE,
        { id: 'bot-1', model: { providerId: 'openai', modelId: 'gpt-5.5' } },
      ],
      [
        IPC_CHANNELS.BOTS_UPDATE,
        {
          id: 'bot-1',
          config: { tools: 'all', approvalMode: 'auto-edits', extra: 1 },
        },
      ],
      [
        IPC_CHANNELS.BOTS_UPDATE,
        {
          id: 'bot-1',
          config: {
            tools: 'all',
            approvalMode: 'auto-edits',
            model: { providerId: 'openai', modelId: 'gpt-5.5', thinking: 'ultra' },
          },
        },
      ],
      [
        IPC_CHANNELS.BOTS_UPDATE,
        {
          id: 'bot-1',
          config: {
            tools: 'all',
            approvalMode: 'auto-edits',
            model: { providerId: 'openai', modelId: 'gpt-5.5', extra: 1 },
          },
        },
      ],
      [
        IPC_CHANNELS.BOTS_UPDATE,
        {
          id: 'assistant',
          avatar: { kind: 'image', dataUrl: 'data:image/png;base64,', color: '#26262E' },
        },
      ],
      [IPC_CHANNELS.BOTS_REMOVE, 'bot-1'],
      [IPC_CHANNELS.BOTS_REMOVE, { id: 'a/b' }],
      [IPC_CHANNELS.BOTS_SET_DEFAULT, undefined],
      [IPC_CHANNELS.BOTS_SET_DEFAULT, null],
      [IPC_CHANNELS.BOTS_SET_DEFAULT, {}],
      [IPC_CHANNELS.BOTS_SET_DEFAULT, 'bot-1'],
      [IPC_CHANNELS.BOTS_SET_DEFAULT, { id: '' }],
      [IPC_CHANNELS.BOTS_SET_DEFAULT, { id: '../bad' }],
      [IPC_CHANNELS.BOTS_SET_DEFAULT, { id: 123 }],
      [IPC_CHANNELS.BOTS_SET_DEFAULT, { id: 'bot-1', extra: 1 }],
      [IPC_CHANNELS.BOTS_SET_DEFAULT, { id: null, extra: 1 }],
      [IPC_CHANNELS.BOTS_ALLOW_CANDIDATE, { pluginId: 'p', chatId: 'g' }],
      [IPC_CHANNELS.BOTS_ALLOW_CANDIDATE, { pluginId: 'p', chatId: 'g', botId: '../bad' }],
      [IPC_CHANNELS.BOTS_ALLOW_CANDIDATE, { pluginId: 'p', chatId: 'g', botId: 'b1', extra: 1 }],
      [IPC_CHANNELS.BOTS_SET_CHAT_BOT, { pluginId: 'p', chatId: 'g', botId: 'b1' }],
      [IPC_CHANNELS.BOTS_SET_CHAT_BOT, { pluginId: 'p', chatId: 'g', botId: 'b1', joined: 'yes' }],
      [IPC_CHANNELS.BOTS_SET_CHAT_BOT, { pluginId: 'p', chatId: 'g', botId: '', joined: true }],
      [
        IPC_CHANNELS.BOTS_SET_CHAT_BOT,
        { pluginId: 'p', chatId: 'g', botId: 'b1', joined: true, extra: 1 },
      ],
      [IPC_CHANNELS.BOTS_REMOVE_CHAT, { pluginId: 'p', chatId: '' }],
      [IPC_CHANNELS.BOTS_IGNORE_CANDIDATE, { pluginId: 'p', chatId: 'g', title: 'x' }],
      [IPC_CHANNELS.BOTS_NEW_SESSION, { id: 'assistant', cwd: '/' }],
      [IPC_CHANNELS.BOTS_MODEL_INFO, undefined],
      [IPC_CHANNELS.BOTS_MODEL_INFO, 'assistant'],
      [IPC_CHANNELS.BOTS_MODEL_INFO, {}],
      [IPC_CHANNELS.BOTS_MODEL_INFO, { id: '../bad' }],
      [IPC_CHANNELS.BOTS_MODEL_INFO, { id: 'assistant', extra: 1 }],
      [IPC_CHANNELS.BOTS_CHOOSE_WORK_DIR, 'assistant'],
      [IPC_CHANNELS.BOTS_CHOOSE_WORK_DIR, { id: '../evil' }],
      [IPC_CHANNELS.BOTS_CHOOSE_WORK_DIR, { id: 'assistant', path: '/tmp/work' }],
      [IPC_CHANNELS.BOTS_RESET_WORK_DIR, 'assistant'],
      [IPC_CHANNELS.BOTS_RESET_WORK_DIR, { id: '../evil' }],
      [IPC_CHANNELS.BOTS_RESET_WORK_DIR, { id: 'assistant', extra: 1 }],
      [IPC_CHANNELS.BOTS_SCHEDULES_LIST, { botId: 'a/b' }],
      [IPC_CHANNELS.BOTS_SCHEDULES_LIST, { botId: 'bot-1', extra: 1 }],
      [
        IPC_CHANNELS.BOTS_SCHEDULE_SAVE,
        {
          botId: 'bot-1',
          name: '晨报',
          prompt: 'hi',
          when: { kind: 'interval', minutes: 30 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
          lastRunAt: 1000,
        },
      ],
      [
        IPC_CHANNELS.BOTS_SCHEDULE_SAVE,
        {
          botId: 'bot-1',
          name: '晨报',
          prompt: 'hi',
          when: { kind: 'interval', minutes: 30 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
          lastStatus: 'ok',
        },
      ],
      [
        IPC_CHANNELS.BOTS_SCHEDULE_SAVE,
        {
          botId: 'bot-1',
          name: '晨报',
          prompt: 'hi',
          when: { kind: 'interval', minutes: 30 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
          lastSessionId: 's1',
        },
      ],
      [
        IPC_CHANNELS.BOTS_SCHEDULE_SAVE,
        {
          botId: 'bot-1',
          name: '晨报',
          prompt: 'hi',
          when: { kind: 'daily', time: '09:00', extra: true },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
      ],
      [
        IPC_CHANNELS.BOTS_SCHEDULE_SAVE,
        {
          botId: 'bot-1',
          name: '晨报',
          prompt: 'hi',
          when: { kind: 'interval', minutes: 0 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
      ],
      [
        IPC_CHANNELS.BOTS_SCHEDULE_SAVE,
        {
          botId: 'bot-1',
          name: '晨报',
          prompt: 'hi',
          when: { kind: 'interval', minutes: -5 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
      ],
      [
        IPC_CHANNELS.BOTS_SCHEDULE_SAVE,
        {
          botId: 'bot-1',
          name: '晨报',
          prompt: 'hi',
          when: { kind: 'interval', minutes: 1.5 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
      ],
      [
        IPC_CHANNELS.BOTS_SCHEDULE_SAVE,
        {
          botId: 'bot-1',
          name: '晨报',
          prompt: 'hi',
          when: { kind: 'interval', minutes: 525_601 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
      ],
      [
        IPC_CHANNELS.BOTS_SCHEDULE_SAVE,
        {
          botId: 'bot-1',
          name: '晨报',
          prompt: 'x'.repeat(8001),
          when: { kind: 'interval', minutes: 30 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
      ],
      [
        IPC_CHANNELS.BOTS_SCHEDULE_SAVE,
        {
          botId: 'bot-1',
          name: '晨报',
          prompt: 'hi',
          when: { kind: 'interval', minutes: 30 },
          deliver: { desktop: true, chats: [{ pluginId: 'p', chatId: 'g', extra: 1 }] },
          enabled: true,
        },
      ],
      [IPC_CHANNELS.BOTS_SCHEDULE_REMOVE, { id: '../x' }],
      [IPC_CHANNELS.BOTS_SCHEDULE_REMOVE, { id: 's1', extra: 1 }],
      [IPC_CHANNELS.BOTS_SCHEDULE_RUN_NOW, { id: '' }],
      [IPC_CHANNELS.BOTS_SCHEDULE_RUN_NOW, 's1'],
    ];
    for (const [channel, raw] of bad) {
      expect(await invoke(channel, raw), channel).toMatchObject({ ok: false });
    }
    for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled();
    for (const fn of Object.values(scheduler)) expect(fn).not.toHaveBeenCalled();
  });

  it('服务未接线时返回错误', async () => {
    const handlers = createBotHandlers(
      () => undefined,
      () => undefined
    );
    expect(await handlers[IPC_CHANNELS.BOTS_LIST]?.(undefined)).toMatchObject({ ok: false });
    expect(await handlers[IPC_CHANNELS.BOTS_SCHEDULES_LIST]?.(undefined)).toMatchObject({
      ok: false,
    });
  });
});
