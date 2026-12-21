import { describe, expect, it } from 'vitest';
import {
  ASSISTANT_BOT_ID,
  BOT_AVATAR_COLORS,
  BOT_AVATAR_PRESETS,
  defaultAssistantBot,
  defaultBotAvatar,
  MAX_BOT_AVATAR_DATA_URL_CHARS,
  MAX_BOT_CANDIDATES,
  normalizeBotName,
  parseBotsData,
} from './bots';

describe('parseBotsData', () => {
  it('顶层形状不对时返回 null（调用方按损坏处理）', () => {
    for (const raw of [
      null,
      [],
      'x',
      { version: 2, bots: [], chats: [], candidates: [] },
      { version: 1, bots: [], chats: [] },
      { version: 1, bots: {}, chats: [], candidates: [] },
    ]) {
      expect(parseBotsData(raw)).toBeNull();
    }
  });

  it('坏条目丢弃、重复只留第一条，内置身份按 id 判定，已允许的群不留在候选里', () => {
    const parsed = parseBotsData({
      version: 1,
      bots: [
        { id: 'assistant', name: ' 小助理 ', roleId: 'assistant' },
        { id: 'b1', name: 'Docs', roleId: 'worker', workspaceId: 'ws-1', builtin: true },
        { id: 'b1', name: 'dup', roleId: 'worker' },
        { id: 'bad id', name: 'x', roleId: 'worker' },
        { id: 'b2', name: '', roleId: 'worker' },
        { id: 'b3', name: 'x'.repeat(41), roleId: 'worker' },
        { id: 'b4', name: 'x', roleId: '../evil' },
        'junk',
      ],
      chats: [
        { pluginId: 'p', chatId: 'c1', type: 'group', title: 'G', active: true },
        { pluginId: 'p', chatId: 'c1', type: 'p2p', title: 'dup', active: false },
        { pluginId: 'p', chatId: 'c2', type: 'room', title: 'G', active: true },
        { pluginId: 'p', chatId: 'c3', type: 'group', title: 'G' },
      ],
      candidates: [
        { pluginId: 'p', chatId: 'c1', type: 'group', title: 'G', lastSeenAt: 1 },
        { pluginId: 'p', chatId: 'c9', type: 'p2p', title: 'Ann', lastSeenAt: 2 },
        { pluginId: 'p', chatId: 'c8', type: 'p2p', title: 'Ann', lastSeenAt: 'x' },
      ],
    });
    expect(parsed).toEqual({
      version: 1,
      bots: [
        { id: 'assistant', name: '小助理', roleId: 'assistant', builtin: true },
        { id: 'b1', name: 'Docs', roleId: 'worker', workspaceId: 'ws-1' },
      ],
      chats: [{ pluginId: 'p', chatId: 'c1', type: 'group', title: 'G', active: true }],
      candidates: [{ pluginId: 'p', chatId: 'c9', type: 'p2p', title: 'Ann', lastSeenAt: 2 }],
    });
  });

  it('候选最多保留最近的 200 条', () => {
    const candidates = Array.from({ length: MAX_BOT_CANDIDATES + 5 }, (_, index) => ({
      pluginId: 'p',
      chatId: `c${index}`,
      type: 'group',
      title: 'G',
      lastSeenAt: index,
    }));
    const parsed = parseBotsData({ version: 1, bots: [], chats: [], candidates });
    expect(parsed?.candidates).toHaveLength(MAX_BOT_CANDIDATES);
    expect(parsed?.candidates[0]?.chatId).toBe('c5');
  });

  it('默认小助理与名称规则', () => {
    expect(defaultAssistantBot()).toEqual({
      id: ASSISTANT_BOT_ID,
      name: '小助理',
      roleId: 'assistant',
      builtin: true,
    });
    expect(normalizeBotName('  a  ')).toBe('a');
    expect(normalizeBotName('   ')).toBeNull();
    expect(normalizeBotName('x'.repeat(40))).toHaveLength(40);
    expect(normalizeBotName(1)).toBeNull();
  });

  it('avatar 合法时保留，不合法只丢掉字段而保留 Bot 本身', () => {
    const validPng = 'data:image/png;base64,AAAA';
    const parsed = parseBotsData({
      version: 1,
      bots: [
        {
          id: 'b1',
          name: 'Preset',
          roleId: 'worker',
          avatar: { kind: 'preset', id: 'builder', color: '#26262E' },
        },
        {
          id: 'b2',
          name: 'Image',
          roleId: 'worker',
          avatar: { kind: 'image', dataUrl: validPng, color: '#e0f0ff' },
        },
        {
          id: 'b3',
          name: 'BadPreset',
          roleId: 'worker',
          avatar: { kind: 'preset', id: 'nope', color: '#26262E' },
        },
        {
          id: 'b4',
          name: 'BadColor',
          roleId: 'worker',
          avatar: { kind: 'preset', id: 'builder', color: '#FFF' },
        },
        {
          id: 'b5',
          name: 'BadPrefix',
          roleId: 'worker',
          avatar: { kind: 'image', dataUrl: 'data:image/jpeg;base64,AAAA', color: '#26262E' },
        },
        {
          id: 'b6',
          name: 'TooLong',
          roleId: 'worker',
          avatar: {
            kind: 'image',
            dataUrl: `data:image/png;base64,${'a'.repeat(MAX_BOT_AVATAR_DATA_URL_CHARS)}`,
            color: '#26262E',
          },
        },
      ],
      chats: [],
      candidates: [],
    });

    expect(parsed?.bots).toEqual([
      {
        id: 'b1',
        name: 'Preset',
        roleId: 'worker',
        avatar: { kind: 'preset', id: 'builder', color: '#26262E' },
      },
      {
        id: 'b2',
        name: 'Image',
        roleId: 'worker',
        avatar: { kind: 'image', dataUrl: validPng, color: '#e0f0ff' },
      },
      { id: 'b3', name: 'BadPreset', roleId: 'worker' },
      { id: 'b4', name: 'BadColor', roleId: 'worker' },
      { id: 'b5', name: 'BadPrefix', roleId: 'worker' },
      { id: 'b6', name: 'TooLong', roleId: 'worker' },
    ]);
  });

  it('defaultBotAvatar：小助理固定为 assistant 配默认色，其余按 id 哈希结果固定', () => {
    expect(BOT_AVATAR_PRESETS).toEqual([
      'assistant',
      'conductor',
      'builder',
      'reviewer',
      'tester',
      'guardian',
    ]);
    expect(BOT_AVATAR_COLORS).toContain('#26262E');
    expect(defaultBotAvatar({ id: ASSISTANT_BOT_ID, builtin: true })).toEqual({
      kind: 'preset',
      id: 'assistant',
      color: BOT_AVATAR_COLORS[0],
    });
    expect(defaultBotAvatar({ id: ASSISTANT_BOT_ID })).toEqual({
      kind: 'preset',
      id: 'assistant',
      color: BOT_AVATAR_COLORS[0],
    });

    const first = defaultBotAvatar({ id: 'bot-alpha' });
    expect(defaultBotAvatar({ id: 'bot-alpha' })).toEqual(first);
    expect(BOT_AVATAR_PRESETS).toContain(first.id);
    expect(BOT_AVATAR_COLORS).toContain(first.color);
  });

  it('groups 只保留自建 Bot 的 true；内置小助理和非法值不保留', () => {
    const parsed = parseBotsData({
      version: 1,
      bots: [
        { id: 'assistant', name: '小助理', roleId: 'assistant', groups: true },
        { id: 'b1', name: 'Docs', roleId: 'worker', groups: true },
        { id: 'b2', name: 'Off', roleId: 'worker', groups: false },
        { id: 'b3', name: 'Bad', roleId: 'worker', groups: 'yes' },
      ],
      chats: [],
      candidates: [],
    });
    expect(parsed?.bots).toEqual([
      { id: 'assistant', name: '小助理', roleId: 'assistant', builtin: true },
      { id: 'b1', name: 'Docs', roleId: 'worker', groups: true },
      { id: 'b2', name: 'Off', roleId: 'worker' },
      { id: 'b3', name: 'Bad', roleId: 'worker' },
    ]);
  });
});
