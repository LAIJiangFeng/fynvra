import { describe, expect, it } from 'vitest';
import {
  parseBotAllowCandidateInput,
  parseBotChatBotInput,
  parseBotCreateInput,
  parseBotDefaultInput,
  parseBotScheduleIdInput,
  parseBotScheduleSaveInput,
  parseBotSchedulesListInput,
  parseBotUpdateInput,
} from './bots';

describe('bots schedules IPC parsers', () => {
  it('parseBotSchedulesListInput 收窄无参、空对象与合法 botId，拒绝多余键与非法 id', () => {
    expect(parseBotSchedulesListInput(undefined)).toEqual({});
    expect(parseBotSchedulesListInput({})).toEqual({});
    expect(parseBotSchedulesListInput({ botId: 'bot-1' })).toEqual({ botId: 'bot-1' });
    expect(parseBotSchedulesListInput({ botId: '../bad' })).toBeNull();
    expect(parseBotSchedulesListInput({ botId: 'bot-1', extra: 1 })).toBeNull();
    expect(parseBotSchedulesListInput('bot-1')).toBeNull();
  });

  it('parseBotScheduleSaveInput 接受合法新建/修改入参并归一化名称与星期', () => {
    expect(
      parseBotScheduleSaveInput({
        id: 'sched-1',
        botId: 'bot-1',
        name: ' 晨报 ',
        prompt: '汇总待办',
        when: { kind: 'daily', time: '09:00', weekdays: [5, 1, 5] },
        deliver: { desktop: true, chats: [{ pluginId: 'p1', chatId: 'c1' }] },
        enabled: true,
      })
    ).toEqual({
      id: 'sched-1',
      botId: 'bot-1',
      name: '晨报',
      prompt: '汇总待办',
      when: { kind: 'daily', time: '09:00', weekdays: [1, 5] },
      deliver: { desktop: true, chats: [{ pluginId: 'p1', chatId: 'c1' }] },
      enabled: true,
    });

    expect(
      parseBotScheduleSaveInput({
        botId: 'bot-1',
        name: '每小时巡检',
        prompt: '检查 CI',
        when: { kind: 'interval', minutes: 60 },
        deliver: { desktop: false, chats: [] },
        enabled: false,
      })
    ).toEqual({
      botId: 'bot-1',
      name: '每小时巡检',
      prompt: '检查 CI',
      when: { kind: 'interval', minutes: 60 },
      deliver: { desktop: false, chats: [] },
      enabled: false,
    });

    for (const minutes of [1, 1441]) {
      expect(
        parseBotScheduleSaveInput({
          botId: 'bot-1',
          name: '间隔任务',
          prompt: '执行',
          when: { kind: 'interval', minutes },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        })
      ).toMatchObject({ when: { kind: 'interval', minutes } });
    }
  });

  it('parseBotScheduleSaveInput 拒绝运行态字段、多余键与越界值', () => {
    const base = {
      botId: 'bot-1',
      name: '巡检',
      prompt: '检查 CI',
      when: { kind: 'interval', minutes: 30 },
      deliver: { desktop: true, chats: [] },
      enabled: true,
    };
    const invalidCases: unknown[] = [
      null,
      [],
      { ...base, lastRunAt: 123 },
      { ...base, lastStatus: 'ok' },
      { ...base, lastSessionId: 's1' },
      { ...base, extra: true },
      { ...base, id: 'bad id' },
      { ...base, botId: '../evil' },
      { ...base, name: '   ' },
      { ...base, name: 'x'.repeat(41) },
      { ...base, prompt: '   ' },
      { ...base, prompt: 'x'.repeat(8001) },
      { ...base, when: { kind: 'daily', time: '24:00' } },
      { ...base, when: { kind: 'daily', time: '09:00', weekdays: [7] } },
      { ...base, when: { kind: 'daily', time: '09:00', extra: 1 } },
      { ...base, when: { kind: 'interval', minutes: 0 } },
      { ...base, when: { kind: 'interval', minutes: -1 } },
      { ...base, when: { kind: 'interval', minutes: 30.5 } },
      { ...base, when: { kind: 'interval', minutes: 525_601 } },
      { ...base, deliver: { desktop: true, chats: [], extra: 1 } },
      { ...base, deliver: { desktop: true, chats: [{ pluginId: 'p', chatId: 'c', extra: 1 }] } },
      {
        ...base,
        deliver: {
          desktop: true,
          chats: Array.from({ length: 21 }, (_, idx) => ({ pluginId: 'p', chatId: `c${idx}` })),
        },
      },
    ];
    for (const raw of invalidCases) {
      expect(parseBotScheduleSaveInput(raw)).toBeNull();
    }
  });

  it('parseBotScheduleIdInput 收窄合法 id 并拒绝多余键', () => {
    expect(parseBotScheduleIdInput({ id: 'sched-1' })).toEqual({ id: 'sched-1' });
    expect(parseBotScheduleIdInput({ id: 'sched-1', extra: 1 })).toBeNull();
    expect(parseBotScheduleIdInput({ id: '' })).toBeNull();
    expect(parseBotScheduleIdInput('sched-1')).toBeNull();
  });
});

describe('bots create/update IPC parsers', () => {
  it('parseBotCreateInput / parseBotUpdateInput 收窄合法字段并拒绝多余键', () => {
    expect(parseBotCreateInput({ name: 'Docs' })).toEqual({ name: 'Docs' });
    expect(parseBotCreateInput({ name: 'Docs', copyFromRoleId: 'worker' })).toEqual({
      name: 'Docs',
      copyFromRoleId: 'worker',
    });
    expect(parseBotCreateInput({ name: 'Docs', copyFromRoleId: '../bad' })).toBeNull();
    expect(
      parseBotCreateInput({
        name: 'Docs',
        copyFromRoleId: 'worker',
        extraDir: '/tmp/docs',
      })
    ).toBeNull();
    expect(
      parseBotUpdateInput({
        id: 'bot-1',
        name: 'Docs',
        extraDir: '/tmp/docs',
      })
    ).toBeNull();
    expect(
      parseBotUpdateInput({
        id: 'bot-1',
        extraDir: null,
      })
    ).toBeNull();
  });

  it('parseBotUpdateInput 收窄合法 config，并拒绝非法字段或多余键', () => {
    expect(
      parseBotUpdateInput({
        id: 'bot-1',
        config: {
          systemPrompt: '你是助手',
          model: {
            providerId: 'anthropic',
            modelId: 'claude-4',
            thinking: 'medium',
          },
          skillIds: ['sk-1'],
          instructionFileId: null,
          mcpServerIds: [],
          pluginIds: ['pl-1'],
          tools: 'all',
          approvalMode: 'auto-edits',
        },
      })
    ).toEqual({
      id: 'bot-1',
      config: {
        systemPrompt: '你是助手',
        model: { providerId: 'anthropic', modelId: 'claude-4', thinking: 'medium' },
        skillIds: ['sk-1'],
        instructionFileId: null,
        mcpServerIds: [],
        pluginIds: ['pl-1'],
        tools: 'all',
        approvalMode: 'auto-edits',
      },
    });
    for (const config of [
      null,
      'invalid',
      {},
      { tools: 'all', approvalMode: 'auto-edits', extra: 1 },
      { tools: 'all', approvalMode: 'auto-edits', roleId: 'worker' },
      { tools: 'invalid', approvalMode: 'auto-edits' },
      {
        tools: 'all',
        approvalMode: 'auto-edits',
        model: { providerId: '', modelId: 'claude-4' },
      },
      {
        tools: 'all',
        approvalMode: 'auto-edits',
        model: { providerId: 'anthropic', modelId: 'claude-4', thinking: 'ultra' },
      },
      {
        tools: 'all',
        approvalMode: 'auto-edits',
        model: { providerId: 'anthropic', modelId: 'claude-4', fastMode: false },
      },
      {
        tools: 'all',
        approvalMode: 'auto-edits',
        model: { providerId: 'anthropic', modelId: 'claude-4', extra: true },
      },
    ]) {
      expect(parseBotUpdateInput({ id: 'bot-1', config })).toBeNull();
    }
  });

  it('parseBotDefaultInput 收窄合法 botId 或 null，拒绝缺键、多余键与非法值', () => {
    expect(parseBotDefaultInput({ id: 'bot-1' })).toEqual({ id: 'bot-1' });
    expect(parseBotDefaultInput({ id: null })).toEqual({ id: null });
    for (const raw of [
      undefined,
      null,
      {},
      'bot-1',
      { id: '' },
      { id: '../bad' },
      { id: 123 },
      { id: 'bot-1', extra: 1 },
      { id: null, extra: 1 },
    ]) {
      expect(parseBotDefaultInput(raw)).toBeNull();
    }
  });

  it('parseBotAllowCandidateInput 与 parseBotChatBotInput 校验参数并拒绝多余键', () => {
    expect(parseBotAllowCandidateInput({ pluginId: 'p1', chatId: 'c1', botId: 'bot-1' })).toEqual({
      pluginId: 'p1',
      chatId: 'c1',
      botId: 'bot-1',
    });
    expect(
      parseBotChatBotInput({ pluginId: 'p1', chatId: 'c1', botId: 'bot-1', joined: true })
    ).toEqual({
      pluginId: 'p1',
      chatId: 'c1',
      botId: 'bot-1',
      joined: true,
    });
    expect(
      parseBotChatBotInput({ pluginId: 'p1', chatId: 'c1', botId: 'bot-1', joined: false })
    ).toEqual({
      pluginId: 'p1',
      chatId: 'c1',
      botId: 'bot-1',
      joined: false,
    });

    for (const raw of [
      undefined,
      null,
      { pluginId: 'p1', chatId: 'c1' },
      { pluginId: 'p1', chatId: 'c1', botId: '../evil' },
      { pluginId: 'p1', chatId: '', botId: 'bot-1' },
      { pluginId: '', chatId: 'c1', botId: 'bot-1' },
      { pluginId: 'p1', chatId: 'c1', botId: 'bot-1', extra: 1 },
    ]) {
      expect(parseBotAllowCandidateInput(raw)).toBeNull();
    }

    for (const raw of [
      undefined,
      null,
      { pluginId: 'p1', chatId: 'c1', botId: 'bot-1' },
      { pluginId: 'p1', chatId: 'c1', botId: 'bot-1', joined: 'yes' },
      { pluginId: 'p1', chatId: 'c1', botId: '', joined: true },
      { pluginId: 'p1', chatId: 'c1', botId: 'bot-1', joined: true, extra: 1 },
    ]) {
      expect(parseBotChatBotInput(raw)).toBeNull();
    }
  });
});
