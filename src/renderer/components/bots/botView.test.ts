import { BOT_AVATAR_COLORS, BOT_AVATAR_PRESETS, type Bot, defaultBotConfig } from '@fynvra/core';
import { parseBotUpdateInput } from '@shared/types/bots';
import type { SessionSummary } from '@shared/types/chat';
import { describe, expect, it } from 'vitest';
import {
  botFormValid,
  botIdOfSession,
  botIdsOf,
  botNameFromRole,
  botUpdateInput,
  filterVisibleWorkspaces,
  groupChatTitle,
  initialBotWorkspaceId,
  isGroupSession,
  knownBotIds,
  nextBotNameForRoleChange,
  sessionsOfBot,
  stepBotAvatarPreset,
  unloadedWorkspaceIds,
  workspaceSessions,
} from './botView';

function session(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    workspaceId: 'ws',
    roleId: 'general',
    title: id,
    cwd: '/tmp',
    status: 'idle',
    createdAt: 0,
    updatedAt: 0,
    approvalMode: 'auto-edits',
    ...extra,
  } as SessionSummary;
}

const assistant: Bot = { id: 'assistant', name: '小助理', config: defaultBotConfig() };
const custom: Bot = {
  id: 'b1',
  name: 'Reviewer',
  config: defaultBotConfig(),
  workspaceId: 'ws',
};

describe('会话按 Bot 分组与过滤', () => {
  const plain = session('plain');
  const mine = session('mine', { bot: { id: 'b1' } });
  const orphan = session('orphan', { bot: { id: 'gone' } });
  const group = session('group', {
    bot: { id: 'assistant', chat: { pluginId: 'p', chatId: 'c' } },
  });

  it('仍存在的 Bot 的会话不在工作区列表里；Bot 已删的会话回到工作区列表', () => {
    const ids = knownBotIds([assistant, custom]);
    expect(workspaceSessions([plain, mine, orphan, group], ids).map((s) => s.id)).toEqual([
      'plain',
      'orphan',
    ]);
  });

  it('Bot 列表还没读到时先把带 bot 的会话都藏起来；读取失败（空列表）时全部显示', () => {
    expect(workspaceSessions([plain, mine, orphan], null).map((s) => s.id)).toEqual(['plain']);
    expect(workspaceSessions([plain, mine, orphan], knownBotIds([])).map((s) => s.id)).toEqual([
      'plain',
      'mine',
      'orphan',
    ]);
  });

  it('没有要去掉的会话时原样返回同一个数组', () => {
    const list = [plain];
    expect(workspaceSessions(list, knownBotIds([custom]))).toBe(list);
  });

  it('某个 Bot 的会话跨工作区收集，最近的在前', () => {
    const older = session('older', { bot: { id: 'b1' }, updatedAt: 1 });
    const newer = session('newer', { bot: { id: 'b1' }, workspaceId: 'ws2', updatedAt: 5 });
    expect(
      sessionsOfBot({ ws: [plain, older, orphan], ws2: [newer] }, 'b1').map((s) => s.id)
    ).toEqual(['newer', 'older']);
  });

  it('某个 Bot 的归档会话跨工作区收集，按归档时间倒序（最近归档的在前）', () => {
    const olderArchived = session('olderArchived', {
      bot: { id: 'b1' },
      updatedAt: 100,
      archivedAt: 10,
    });
    const newerArchived = session('newerArchived', {
      bot: { id: 'b1' },
      workspaceId: 'ws2',
      updatedAt: 50,
      archivedAt: 30,
    });
    expect(
      sessionsOfBot({ ws: [plain, olderArchived, orphan], ws2: [newerArchived] }, 'b1').map(
        (s) => s.id
      )
    ).toEqual(['newerArchived', 'olderArchived']);
  });

  it('展开 Bot 时只补加载还没加载过的工作区（含加载后为空列表的也算已加载）', () => {
    expect(unloadedWorkspaceIds(['ws', 'old', 'empty'], { ws: [plain], empty: [] })).toEqual([
      'old',
    ]);
  });

  it('群会话认 bot.chat 并按群名显示；群已移除时没有群名', () => {
    expect(isGroupSession(group)).toBe(true);
    expect(isGroupSession(mine)).toBe(false);
    expect(isGroupSession(undefined)).toBe(false);
    const chat = {
      pluginId: 'p',
      chatId: 'c',
      type: 'group' as const,
      title: '研发群',
      botIds: ['assistant'],
    };
    expect(groupChatTitle(group, [chat])).toBe('研发群');
    expect(groupChatTitle(group, [])).toBeUndefined();
    expect(groupChatTitle(mine, [chat])).toBeUndefined();
  });

  it('不同 Bot 的会话分开收集，互不混入', () => {
    const lists = { ws: [plain, mine, orphan, group] };
    expect(sessionsOfBot(lists, 'b1').map((s) => s.id)).toEqual(['mine']);
    expect(sessionsOfBot(lists, 'assistant').map((s) => s.id)).toEqual(['group']);
  });

  it('群会话识别只认 bot.chat：普通会话和自建 Bot 的会话不是群会话；Bot 已删的群会话回到工作区列表后仍识别为群会话', () => {
    const orphanGroup = session('orphanGroup', {
      bot: { id: 'gone', chat: { pluginId: 'p', chatId: 'c2' } },
    });
    expect(isGroupSession(plain)).toBe(false);
    expect(isGroupSession(mine)).toBe(false);
    expect(
      workspaceSessions([plain, orphanGroup], knownBotIds([assistant])).map((s) => s.id)
    ).toEqual(['plain', 'orphanGroup']);
    expect(isGroupSession(orphanGroup)).toBe(true);
  });
});

describe('按钮与表单', () => {
  it('botIdsOf：从 store 视图提取 Bot id；未加载返回 null，加载失败返回空集', () => {
    expect(botIdsOf({ view: null })).toBeNull();
    expect(botIdsOf({ view: null, error: 'boom' })).toEqual(new Set());
    expect(botIdsOf({ view: { bots: [assistant, custom] } })).toEqual(new Set(['assistant', 'b1']));
  });

  it('所有 Bot 表单均允许不绑真实工作区且允许不从角色复制（空白配置）', () => {
    const form = { name: ' 小助理 ', copyFromRoleId: '', workspaceId: 'ws' };
    expect(botFormValid(form)).toBe(true);
    expect(botFormValid({ ...form, workspaceId: '' })).toBe(true);
    expect(botFormValid({ ...form, copyFromRoleId: 'general' })).toBe(true);
    expect(botFormValid({ ...form, name: '   ' })).toBe(false);
    expect(botFormValid({ ...form, name: 'x'.repeat(41) })).toBe(false);
  });

  it('过滤可见工作区：排除 hidden，支持按名称与路径不区分大小写搜索', () => {
    const list = [
      { id: 'ws-1', name: 'Fynvra', displayPath: '~/code/fynvra', vcs: 'git' as const },
      {
        id: 'ws-hidden',
        name: 'SoloBot',
        displayPath: '/userData/bots/b1',
        vcs: 'none' as const,
        hidden: true as const,
      },
      { id: 'ws-2', name: 'Notes', displayPath: '~/docs/notes', vcs: 'none' as const },
    ];
    expect(filterVisibleWorkspaces(list).map((item) => item.id)).toEqual(['ws-1', 'ws-2']);
    expect(filterVisibleWorkspaces(list, 'fyn').map((item) => item.id)).toEqual(['ws-1']);
    expect(filterVisibleWorkspaces(list, 'DOCS').map((item) => item.id)).toEqual(['ws-2']);
    expect(filterVisibleWorkspaces(list, 'SoloBot')).toEqual([]);
  });

  it('独立 Bot 的编辑初始值与提交增量：hidden 工作区映射为空串，不改工作区不传 workspaceId', () => {
    const workspaces = [{ id: 'ws-hidden', hidden: true as const }, { id: 'ws-real' }];
    const standaloneBot: Bot = {
      id: 'b2',
      name: 'Solo',
      config: defaultBotConfig(),
      workspaceId: 'ws-hidden',
    };
    expect(initialBotWorkspaceId(standaloneBot, workspaces)).toBe('');
    expect(initialBotWorkspaceId(custom, workspaces)).toBe('ws');

    const base = { name: 'Solo', workspaceId: '' };
    expect(botUpdateInput(standaloneBot, base, workspaces)).toBeNull();
    expect(botUpdateInput(standaloneBot, { ...base, name: 'Solo 2' }, workspaces)).toEqual({
      id: 'b2',
      name: 'Solo 2',
    });
    expect(botUpdateInput(standaloneBot, { ...base, workspaceId: 'ws-real' }, workspaces)).toEqual({
      id: 'b2',
      workspaceId: 'ws-real',
    });
  });

  it('botIdOfSession：识别仍存在的 Bot 会话（Bot 列表未加载前也先识别，已删 Bot 回退 undefined）', () => {
    const botSession = session('s-bot', { bot: { id: 'b1' } });
    expect(botIdOfSession(botSession, [custom])).toBe('b1');
    expect(botIdOfSession(botSession, null)).toBe('b1');
    expect(botIdOfSession(botSession, [assistant])).toBeUndefined();
    expect(botIdOfSession(session('plain'), [custom])).toBeUndefined();
    expect(botIdOfSession(undefined, [custom])).toBeUndefined();
  });

  it('名称按去掉首尾空白后的长度算：1 和 40 个字符可以，0 和 41 个不行', () => {
    const form = { name: '', workspaceId: 'ws' };
    expect(botFormValid({ ...form, name: 'a' })).toBe(true);
    expect(botFormValid({ ...form, name: '名'.repeat(40) })).toBe(true);
    expect(botFormValid({ ...form, name: `  ${'x'.repeat(40)}  ` })).toBe(true);
    expect(botFormValid(form)).toBe(false);
    expect(botFormValid({ ...form, name: 'x'.repeat(41) })).toBe(false);
  });

  it('编辑只带改了的字段，清空工作区传 null，没改时为 null', () => {
    const same = { name: 'Reviewer', workspaceId: 'ws' };
    expect(botUpdateInput(custom, same)).toBeNull();
    expect(botUpdateInput(custom, { ...same, name: ' New ' })).toEqual({ id: 'b1', name: 'New' });
    expect(botUpdateInput(custom, { ...same, workspaceId: '' })).toEqual({
      id: 'b1',
      workspaceId: null,
    });
    expect(botUpdateInput(assistant, { name: '小助理', workspaceId: 'ws2' })).toEqual({
      id: 'assistant',
      workspaceId: 'ws2',
    });
    expect(botUpdateInput(assistant, { name: '小助理', workspaceId: '' })).toBeNull();
  });

  it('编辑入参原样通过 Main 的入参校验（只含 id 和改了的字段，清除工作区为 null）', () => {
    const same = { name: 'Reviewer', workspaceId: 'ws' };
    for (const form of [
      { ...same, name: 'New' },
      { ...same, workspaceId: 'ws2' },
      { ...same, workspaceId: '' },
    ]) {
      const input = botUpdateInput(custom, form);
      expect(input).not.toBeNull();
      expect(parseBotUpdateInput(input)).toEqual(input);
    }
  });

  it('预设头像下标支持左右循环切换，编辑时头像未变不提交、变更时通过收窄', () => {
    expect(stepBotAvatarPreset(0, -1)).toBe(BOT_AVATAR_PRESETS.length - 1);
    expect(stepBotAvatarPreset(BOT_AVATAR_PRESETS.length - 1, 1)).toBe(0);

    const same = {
      name: '小助理',
      workspaceId: '',
      avatar: { kind: 'preset' as const, id: 'assistant' as const, color: BOT_AVATAR_COLORS[0] },
    };
    expect(botUpdateInput(assistant, same)).toBeNull();

    const changed = botUpdateInput(assistant, {
      ...same,
      avatar: { kind: 'preset', id: 'conductor', color: '#26262E' },
    });
    expect(changed).toEqual({
      id: 'assistant',
      avatar: { kind: 'preset', id: 'conductor', color: '#26262E' },
    });
    expect(parseBotUpdateInput(changed)).toEqual(changed);
  });

  it('群聊开关的提交增量：任意 Bot 在开关变化时都带 groups', () => {
    const base = { name: 'Reviewer', workspaceId: 'ws', groups: false };
    expect(botUpdateInput(custom, base)).toBeNull();
    const enabled = botUpdateInput(custom, { ...base, groups: true });
    expect(enabled).toEqual({ id: 'b1', groups: true });
    expect(parseBotUpdateInput(enabled)).toEqual(enabled);

    const withGroups: Bot = { ...custom, groups: true };
    expect(botUpdateInput(withGroups, { ...base, groups: true })).toBeNull();
    const disabled = botUpdateInput(withGroups, { ...base, groups: false });
    expect(disabled).toEqual({ id: 'b1', groups: false });
    expect(parseBotUpdateInput(disabled)).toEqual(disabled);

    const assistantEnabled = botUpdateInput(assistant, {
      name: '小助理',
      workspaceId: '',
      groups: true,
    });
    expect(assistantEnabled).toEqual({ id: 'assistant', groups: true });
    expect(parseBotUpdateInput(assistantEnabled)).toEqual(assistantEnabled);
  });

  it('Bot 默认名称跟随角色名称并截断到 40 字；手动修改后切换角色不覆盖，清空后恢复跟随', () => {
    const longRoleName = `  ${'角'.repeat(45)}  `;
    expect(botNameFromRole(longRoleName)).toBe('角'.repeat(40));
    expect(botNameFromRole('   ')).toBe('');

    // 等于切换前角色名时跟随
    expect(nextBotNameForRoleChange('Worker', 'Worker', '代码审查')).toBe('代码审查');
    expect(nextBotNameForRoleChange('角'.repeat(40), longRoleName, '测试')).toBe('测试');
    // 新角色名超过 40 字时截断
    expect(nextBotNameForRoleChange('Worker', 'Worker', longRoleName)).toBe('角'.repeat(40));
    // 名称为空（含纯空白）时跟随
    expect(nextBotNameForRoleChange('', 'Worker', '代码审查')).toBe('代码审查');
    expect(nextBotNameForRoleChange('   ', 'Worker', '代码审查')).toBe('代码审查');
    // 手动改过名称后不覆盖
    expect(nextBotNameForRoleChange('我的助理', 'Worker', '代码审查')).toBe('我的助理');
    // 原角色已被删除且名称非空时不覆盖
    expect(nextBotNameForRoleChange('旧 Bot', undefined, '代码审查')).toBe('旧 Bot');
  });
});
