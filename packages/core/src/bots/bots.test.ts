import { describe, expect, it } from 'vitest';
import {
  ASSISTANT_BOT_ID,
  defaultAssistantBot,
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
});
