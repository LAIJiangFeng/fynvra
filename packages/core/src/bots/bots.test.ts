import { describe, expect, it, vi } from 'vitest';
import type { Role } from '../types';
import {
  ASSISTANT_BOT_ID,
  BOT_AVATAR_COLORS,
  BOT_AVATAR_PRESETS,
  botAsRole,
  botConfigFromRole,
  defaultBotAvatar,
  defaultBotConfig,
  type LegacyBotMigration,
  MAX_BOT_AVATAR_DATA_URL_CHARS,
  MAX_BOT_CANDIDATES,
  MAX_BOT_REF_CHARS,
  normalizeBotName,
  parseBotConfig,
  parseBotsData,
} from './bots';

const baseConfig = defaultBotConfig();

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

  it('坏条目丢弃、重复只留第一条，忽略旧 builtin 字段，已允许的群不留在候选里', () => {
    const parsed = parseBotsData({
      version: 1,
      bots: [
        { id: 'b0', name: ' 助手 ', config: baseConfig, groups: true },
        { id: 'b1', name: 'Docs', config: baseConfig, workspaceId: 'ws-1', builtin: false },
        { id: 'b1', name: 'dup', config: baseConfig },
        { id: 'bad id', name: 'x', config: baseConfig },
        { id: 'b2', name: '', config: baseConfig },
        { id: 'b3', name: 'x'.repeat(41), config: baseConfig },
        { id: 'b4', name: 'x', roleId: '../evil' },
        'junk',
      ],
      chats: [
        { pluginId: 'p', chatId: 'c1', type: 'group', title: 'G', botIds: ['b0'] },
        { pluginId: 'p', chatId: 'c1', type: 'p2p', title: 'dup', botIds: [] },
        { pluginId: 'p', chatId: 'c2', type: 'room', title: 'G', botIds: ['b0'] },
        { pluginId: 'p', chatId: 'c3', type: 'group', title: 'G', botIds: 'bad' },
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
        { id: 'b0', name: '助手', config: baseConfig, groups: true },
        { id: 'b1', name: 'Docs', config: baseConfig, workspaceId: 'ws-1' },
      ],
      chats: [{ pluginId: 'p', chatId: 'c1', type: 'group', title: 'G', botIds: ['b0'] }],
      candidates: [{ pluginId: 'p', chatId: 'c9', type: 'p2p', title: 'Ann', lastSeenAt: 2 }],
    });
  });

  it('群聊旧数据迁移与 botIds 过滤：无 botIds 按 active 迁移，不合法或重复的 botId 丢掉', () => {
    const parsed = parseBotsData({
      version: 1,
      bots: [
        { id: 'b0', name: '助手', config: baseConfig, groups: true },
        { id: 'b1', name: 'Docs', config: baseConfig, groups: true },
        { id: 'b2', name: 'Private', config: baseConfig },
      ],
      chats: [
        // 旧数据 active: true 且无 botIds → 设为当时所有开了 groups 的 Bot
        { pluginId: 'p', chatId: 'legacy-on', type: 'group', title: '旧活跃群', active: true },
        // 旧数据既无 botIds 也无 active → 同样设为当时所有开了 groups 的 Bot
        { pluginId: 'p', chatId: 'legacy-plain', type: 'p2p', title: '旧私聊' },
        // 旧数据 active: false 且无 botIds → 设为 []
        { pluginId: 'p', chatId: 'legacy-off', type: 'group', title: '旧停用群', active: false },
        // 已有 botIds → 保留合法 id、去重并丢掉不合法 id
        {
          pluginId: 'p',
          chatId: 'modern',
          type: 'group',
          title: '新群',
          botIds: ['b1', '../evil', '', 123, 'b1', 'b0'],
        },
        // 已有 botIds 且带遗留 active: false → 以 botIds 为准并去掉 active
        {
          pluginId: 'p',
          chatId: 'modern-empty',
          type: 'group',
          title: '空群',
          botIds: [],
          active: false,
        },
      ],
      candidates: [],
    });
    expect(parsed?.chats).toEqual([
      {
        pluginId: 'p',
        chatId: 'legacy-on',
        type: 'group',
        title: '旧活跃群',
        botIds: ['b0', 'b1'],
      },
      { pluginId: 'p', chatId: 'legacy-plain', type: 'p2p', title: '旧私聊', botIds: ['b0', 'b1'] },
      { pluginId: 'p', chatId: 'legacy-off', type: 'group', title: '旧停用群', botIds: [] },
      { pluginId: 'p', chatId: 'modern', type: 'group', title: '新群', botIds: ['b1', 'b0'] },
      { pluginId: 'p', chatId: 'modern-empty', type: 'group', title: '空群', botIds: [] },
    ]);
  });

  it('旧内置记录迁移：未设 defaultBotId 时自动开启 groups 并设为默认，重名时不开也不设默认并记日志', () => {
    const migrated = parseBotsData({
      version: 1,
      bots: [
        {
          id: 'assistant',
          name: '小助理',
          config: baseConfig,
          workspaceId: 'ws-1',
          builtin: true,
        },
        { id: 'b1', name: 'Docs', config: baseConfig, groups: true },
      ],
      chats: [],
      candidates: [],
    });
    expect(migrated).toEqual({
      version: 1,
      bots: [
        { id: 'assistant', name: '小助理', config: baseConfig, workspaceId: 'ws-1', groups: true },
        { id: 'b1', name: 'Docs', config: baseConfig, groups: true },
      ],
      chats: [],
      candidates: [],
      defaultBotId: 'assistant',
    });

    // 没有 builtin、没有 groups、也没有 defaultBotId 时保持原样，既不开 groups 也不设默认
    const plainAssistant = parseBotsData({
      version: 1,
      bots: [{ id: 'assistant', name: '小助理', config: baseConfig }],
      chats: [],
      candidates: [],
    });
    expect(plainAssistant).toEqual({
      version: 1,
      bots: [{ id: 'assistant', name: '小助理', config: baseConfig }],
      chats: [],
      candidates: [],
    });

    // 非 assistant id 但带 builtin: true 的旧记录同样迁移，并忽略 builtin 字段
    const legacyByFlag = parseBotsData({
      version: 1,
      bots: [{ id: 'duty-1', name: '值班员', config: baseConfig, builtin: true }],
      chats: [],
      candidates: [],
    });
    expect(legacyByFlag?.defaultBotId).toBe('duty-1');
    expect(legacyByFlag?.bots[0]).toEqual({
      id: 'duty-1',
      name: '值班员',
      config: baseConfig,
      groups: true,
    });

    // 迁移后用户清空 defaultBotId 重新读盘时，不会再次自动设为默认
    const cleared = parseBotsData({
      version: 1,
      bots: [{ id: 'assistant', name: '小助理', config: baseConfig, groups: true }],
      chats: [],
      candidates: [],
    });
    expect(cleared?.defaultBotId).toBeUndefined();

    // 已有 defaultBotId 时不覆盖、也不给旧内置强开 groups
    const presetDefault = parseBotsData({
      version: 1,
      defaultBotId: 'b1',
      bots: [
        { id: 'assistant', name: '小助理', config: baseConfig, builtin: true },
        { id: 'b1', name: 'Docs', config: baseConfig, groups: true },
      ],
      chats: [],
      candidates: [],
    });
    expect(presetDefault?.defaultBotId).toBe('b1');
    expect(presetDefault?.bots[0]).toEqual({
      id: 'assistant',
      name: '小助理',
      config: baseConfig,
    });

    // 开启 groups 会与已有开启群聊的 Bot 重名（忽略首尾空白与大小写）：不开也不设默认，记日志
    const onLog = vi.fn();
    const conflicted = parseBotsData(
      {
        version: 1,
        bots: [
          {
            id: 'assistant',
            name: 'Docs',
            config: baseConfig,
            workspaceId: 'ws-1',
            builtin: true,
          },
          { id: 'b1', name: ' docs ', config: baseConfig, groups: true },
        ],
        chats: [],
        candidates: [],
      },
      { onLog }
    );
    expect(conflicted?.defaultBotId).toBeUndefined();
    expect(conflicted?.bots[0]).toEqual({
      id: 'assistant',
      name: 'Docs',
      config: baseConfig,
      workspaceId: 'ws-1',
    });
    expect(onLog).toHaveBeenCalledTimes(1);

    // defaultBotId 指向不存在或未开群聊的 Bot 时忽略
    const badDefault = parseBotsData({
      version: 1,
      defaultBotId: 'b1',
      bots: [{ id: 'b1', name: 'Docs', config: baseConfig }],
      chats: [],
      candidates: [],
    });
    expect(badDefault?.defaultBotId).toBeUndefined();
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

  it('名称规则', () => {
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
          config: baseConfig,
          avatar: { kind: 'preset', id: 'builder', color: '#26262E' },
        },
        {
          id: 'b2',
          name: 'Image',
          config: baseConfig,
          avatar: { kind: 'image', dataUrl: validPng, color: '#e0f0ff' },
        },
        {
          id: 'b3',
          name: 'BadPreset',
          config: baseConfig,
          avatar: { kind: 'preset', id: 'nope', color: '#26262E' },
        },
        {
          id: 'b4',
          name: 'BadColor',
          config: baseConfig,
          avatar: { kind: 'preset', id: 'builder', color: '#FFF' },
        },
        {
          id: 'b5',
          name: 'BadPrefix',
          config: baseConfig,
          avatar: { kind: 'image', dataUrl: 'data:image/jpeg;base64,AAAA', color: '#26262E' },
        },
        {
          id: 'b6',
          name: 'TooLong',
          config: baseConfig,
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
        config: baseConfig,
        avatar: { kind: 'preset', id: 'builder', color: '#26262E' },
      },
      {
        id: 'b2',
        name: 'Image',
        config: baseConfig,
        avatar: { kind: 'image', dataUrl: validPng, color: '#e0f0ff' },
      },
      { id: 'b3', name: 'BadPreset', config: baseConfig },
      { id: 'b4', name: 'BadColor', config: baseConfig },
      { id: 'b5', name: 'BadPrefix', config: baseConfig },
      { id: 'b6', name: 'TooLong', config: baseConfig },
    ]);
  });

  it('config 合法时保留，损坏时回退为空白配置并记日志而不丢 Bot；旧数据保留并触发迁移回调', () => {
    const onLog = vi.fn();
    const legacy: LegacyBotMigration[] = [];
    const parsed = parseBotsData(
      {
        version: 1,
        bots: [
          {
            id: 'b1',
            name: 'Custom',
            config: {
              systemPrompt: '你是助手',
              model: { providerId: 'anthropic', modelId: 'claude-4', thinking: 'high' },
              skillIds: ['s1'],
              instructionFileId: 'inst-1',
              mcpServerIds: ['m1'],
              pluginIds: ['p1'],
              tools: 'orchestrator',
              approvalMode: 'supervised',
            },
          },
          {
            id: 'b2',
            name: 'BadConfig',
            config: { tools: 'invalid-tools', approvalMode: 'auto-edits' },
          },
          {
            id: 'b3',
            name: 'LegacyWithModel',
            roleId: 'worker',
            model: {
              providerId: 'anthropic',
              modelId: 'claude-4',
              thinking: 'high',
              fastMode: true,
            },
          },
          {
            id: 'b4',
            name: 'LegacyBadModel',
            roleId: 'assistant',
            model: { providerId: 'openai', modelId: 'gpt-5', thinking: 'extreme' },
          },
          {
            id: 'b5',
            name: 'LegacyLongModelId',
            roleId: 'assistant',
            model: { providerId: 'openai', modelId: 'm'.repeat(MAX_BOT_REF_CHARS + 1) },
          },
        ],
        chats: [],
        candidates: [],
      },
      {
        onLog,
        onLegacyBot: (entry) => legacy.push(entry),
      }
    );

    expect(parsed?.bots).toEqual([
      {
        id: 'b1',
        name: 'Custom',
        config: {
          systemPrompt: '你是助手',
          model: { providerId: 'anthropic', modelId: 'claude-4', thinking: 'high' },
          skillIds: ['s1'],
          instructionFileId: 'inst-1',
          mcpServerIds: ['m1'],
          pluginIds: ['p1'],
          tools: 'orchestrator',
          approvalMode: 'supervised',
        },
      },
      { id: 'b2', name: 'BadConfig', config: baseConfig },
      { id: 'b3', name: 'LegacyWithModel', config: baseConfig },
      { id: 'b4', name: 'LegacyBadModel', config: baseConfig },
      { id: 'b5', name: 'LegacyLongModelId', config: baseConfig },
    ]);
    expect(onLog).toHaveBeenCalledTimes(1);
    expect(onLog.mock.calls[0]?.[0]).toContain('BadConfig');
    expect(legacy).toEqual([
      {
        botId: 'b3',
        roleId: 'worker',
        model: { providerId: 'anthropic', modelId: 'claude-4', thinking: 'high' },
      },
      { botId: 'b4', roleId: 'assistant' },
      { botId: 'b5', roleId: 'assistant' },
    ]);
  });

  it('botConfigFromRole 深拷贝且不带 id / name / market，parseBotConfig 校验严格键与非法字段', () => {
    const role: Role = {
      id: 'dev',
      name: '开发',
      description: 'desc',
      builtin: true,
      systemPrompt: 'Write code',
      model: { providerId: 'openai', modelId: 'gpt-5', thinking: 'medium' },
      skillIds: ['sk-1'],
      instructionFileId: 'ins-1',
      mcpServerIds: ['mcp-1'],
      pluginIds: ['pl-1'],
      tools: 'all',
      approvalMode: 'auto-edits',
      market: { id: 'dev-1', version: '1.0.0' },
    };
    const copied = botConfigFromRole(role);
    expect(copied).toEqual({
      systemPrompt: 'Write code',
      model: { providerId: 'openai', modelId: 'gpt-5', thinking: 'medium' },
      skillIds: ['sk-1'],
      instructionFileId: 'ins-1',
      mcpServerIds: ['mcp-1'],
      pluginIds: ['pl-1'],
      tools: 'all',
      approvalMode: 'auto-edits',
    });
    expect('id' in copied || 'name' in copied || 'market' in copied || 'builtin' in copied).toBe(
      false
    );
    copied.skillIds?.push('sk-2');
    if (copied.model) copied.model.thinking = 'high';
    expect(role.skillIds).toEqual(['sk-1']);
    expect(role.model?.thinking).toBe('medium');

    expect(botAsRole({ id: 'bot-1', name: '我的 Bot', config: baseConfig })).toEqual({
      id: 'bot-1',
      name: '我的 Bot',
      ...baseConfig,
    });

    expect(parseBotConfig(copied, true)).toEqual({ ok: true, config: copied });
    expect(parseBotConfig({ ...baseConfig, extra: 1 }, true).ok).toBe(false);
    expect(parseBotConfig({ ...baseConfig, id: 'x' }, true).ok).toBe(false);
    expect(
      parseBotConfig(
        { ...baseConfig, model: { providerId: 'openai', modelId: 'gpt-5', fastMode: true } },
        true
      ).ok
    ).toBe(false);
    expect(parseBotConfig({ tools: 'bad', approvalMode: 'auto-edits' }).ok).toBe(false);
    expect(parseBotConfig(null).ok).toBe(false);
  });

  it('defaultBotAvatar：id 为 assistant 固定为 assistant 配默认色，其余按 id 哈希结果固定', () => {
    expect(BOT_AVATAR_PRESETS).toEqual([
      'assistant',
      'conductor',
      'builder',
      'reviewer',
      'tester',
      'guardian',
    ]);
    expect(BOT_AVATAR_COLORS).toContain('#26262E');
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

  it('schedules 逐条校验：合法条目保留（weekdays 去重排序/空视为每天），不合法只丢弃自己', () => {
    const parsed = parseBotsData({
      version: 1,
      bots: [{ id: 'b1', name: 'Bot', config: baseConfig }],
      chats: [],
      candidates: [],
      schedules: [
        {
          id: 's1',
          botId: 'b1',
          name: ' 晨报 ',
          prompt: '汇总今天待办',
          when: { kind: 'daily', time: '09:00', weekdays: [5, 1, 3, 1] },
          deliver: {
            desktop: true,
            chats: [
              { pluginId: 'p1', chatId: 'c1' },
              { pluginId: 'p1', chatId: 'c1' },
            ],
          },
          enabled: true,
          lastRunAt: 1000,
          lastStatus: 'ok',
          lastSessionId: 'sess-1',
        },
        {
          id: 's2',
          botId: 'b1',
          name: '巡检',
          prompt: '检查 CI',
          when: { kind: 'interval', minutes: 60 },
          deliver: { desktop: false, chats: [] },
          enabled: false,
        },
        // 1 分钟与超过原 1440 上限的正整数均合法保留
        {
          id: 's-min-1',
          botId: 'b1',
          name: '每分钟',
          prompt: 'tick',
          when: { kind: 'interval', minutes: 1 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
        {
          id: 's-over-day',
          botId: 'b1',
          name: '跨天间隔',
          prompt: 'over 1440',
          when: { kind: 'interval', minutes: 1441 },
          deliver: { desktop: false, chats: [] },
          enabled: true,
        },
        // 重复 id 丢弃第二条
        {
          id: 's2',
          botId: 'b1',
          name: 'dup',
          prompt: 'x',
          when: { kind: 'interval', minutes: 15 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
        // 不合法时间
        {
          id: 's-bad-time',
          botId: 'b1',
          name: 'x',
          prompt: 'x',
          when: { kind: 'daily', time: '24:00' },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
        // 间隔为 0、负数、小数或超过 525600 丢弃
        {
          id: 's-bad-zero',
          botId: 'b1',
          name: 'x',
          prompt: 'x',
          when: { kind: 'interval', minutes: 0 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
        {
          id: 's-bad-neg',
          botId: 'b1',
          name: 'x',
          prompt: 'x',
          when: { kind: 'interval', minutes: -5 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
        {
          id: 's-bad-float',
          botId: 'b1',
          name: 'x',
          prompt: 'x',
          when: { kind: 'interval', minutes: 1.5 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
        {
          id: 's-bad-max',
          botId: 'b1',
          name: 'x',
          prompt: 'x',
          when: { kind: 'interval', minutes: 525_601 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
        // 提示词空白或超长
        {
          id: 's-bad-prompt',
          botId: 'b1',
          name: 'x',
          prompt: '   ',
          when: { kind: 'interval', minutes: 30 },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
        // 星期越界
        {
          id: 's-bad-day',
          botId: 'b1',
          name: 'x',
          prompt: 'x',
          when: { kind: 'daily', time: '09:00', weekdays: [7] },
          deliver: { desktop: true, chats: [] },
          enabled: true,
        },
        // 推送群超过 20 个
        {
          id: 's-too-many-chats',
          botId: 'b1',
          name: 'x',
          prompt: 'x',
          when: { kind: 'interval', minutes: 30 },
          deliver: {
            desktop: false,
            chats: Array.from({ length: 21 }, (_, idx) => ({ pluginId: 'p', chatId: `c${idx}` })),
          },
          enabled: true,
        },
        // 运行状态字段损坏只丢弃该字段，保留条目本身
        {
          id: 's3',
          botId: 'b1',
          name: '每天',
          prompt: 'ok',
          when: { kind: 'daily', time: '18:30', weekdays: [] },
          deliver: { desktop: true, chats: [] },
          enabled: true,
          lastRunAt: 'bad',
          lastStatus: 'unknown',
          lastSessionId: '',
        },
      ],
    });
    expect(parsed?.schedules).toEqual([
      {
        id: 's1',
        botId: 'b1',
        name: '晨报',
        prompt: '汇总今天待办',
        when: { kind: 'daily', time: '09:00', weekdays: [1, 3, 5] },
        deliver: { desktop: true, chats: [{ pluginId: 'p1', chatId: 'c1' }] },
        enabled: true,
        lastRunAt: 1000,
        lastStatus: 'ok',
        lastSessionId: 'sess-1',
      },
      {
        id: 's2',
        botId: 'b1',
        name: '巡检',
        prompt: '检查 CI',
        when: { kind: 'interval', minutes: 60 },
        deliver: { desktop: false, chats: [] },
        enabled: false,
      },
      {
        id: 's-min-1',
        botId: 'b1',
        name: '每分钟',
        prompt: 'tick',
        when: { kind: 'interval', minutes: 1 },
        deliver: { desktop: true, chats: [] },
        enabled: true,
      },
      {
        id: 's-over-day',
        botId: 'b1',
        name: '跨天间隔',
        prompt: 'over 1440',
        when: { kind: 'interval', minutes: 1441 },
        deliver: { desktop: false, chats: [] },
        enabled: true,
      },
      {
        id: 's3',
        botId: 'b1',
        name: '每天',
        prompt: 'ok',
        when: { kind: 'daily', time: '18:30' },
        deliver: { desktop: true, chats: [] },
        enabled: true,
      },
    ]);
  });

  it('groups 只在值为 true 时保留（含 id 为 assistant 的 Bot），非法值不保留', () => {
    const parsed = parseBotsData({
      version: 1,
      bots: [
        { id: 'assistant', name: '小助理', config: baseConfig, groups: true },
        { id: 'b1', name: 'Docs', config: baseConfig, groups: true },
        { id: 'b2', name: 'Off', config: baseConfig, groups: false },
        { id: 'b3', name: 'Bad', config: baseConfig, groups: 'yes' },
      ],
      chats: [],
      candidates: [],
    });
    expect(parsed?.bots).toEqual([
      { id: 'assistant', name: '小助理', config: baseConfig, groups: true },
      { id: 'b1', name: 'Docs', config: baseConfig, groups: true },
      { id: 'b2', name: 'Off', config: baseConfig },
      { id: 'b3', name: 'Bad', config: baseConfig },
    ]);
  });

  it('bots.json 里带旧的 knowledgeDir 字段时，Bot 照常解析，字段被丢掉', () => {
    const parsed = parseBotsData({
      version: 1,
      bots: [
        { id: 'b1', name: 'Unix', config: baseConfig, knowledgeDir: '/projects/docs/old' },
        { id: 'b2', name: 'Win', config: baseConfig, knowledgeDir: 'D:\\Projects\\Docs\\Bot' },
        { id: 'b3', name: 'Invalid', config: baseConfig, knowledgeDir: 123 },
      ],
      chats: [],
      candidates: [],
    });

    expect(parsed?.bots).toEqual([
      { id: 'b1', name: 'Unix', config: baseConfig },
      { id: 'b2', name: 'Win', config: baseConfig },
      { id: 'b3', name: 'Invalid', config: baseConfig },
    ]);
    for (const bot of parsed?.bots ?? []) {
      expect('knowledgeDir' in bot).toBe(false);
    }
  });
});
