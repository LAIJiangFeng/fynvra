import { BOT_AVATAR_COLORS, BOT_AVATAR_PRESETS, type Bot } from '@fynvra/core';
import { parseBotUpdateInput } from '@shared/types/bots';
import type { SessionSummary } from '@shared/types/chat';
import { describe, expect, it } from 'vitest';
import {
  botFormValid,
  botIdOfSession,
  botIdsOf,
  botUpdateInput,
  canRemoveBot,
  filterVisibleWorkspaces,
  groupChatTitle,
  initialBotWorkspaceId,
  isGroupSession,
  knownBotIds,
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

const assistant: Bot = { id: 'assistant', name: '小助理', roleId: 'general', builtin: true };
const custom: Bot = { id: 'b1', name: 'Reviewer', roleId: 'reviewer', workspaceId: 'ws' };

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

  it('展开 Bot 时只补加载还没加载过的工作区（含加载后为空列表的也算已加载）', () => {
    expect(unloadedWorkspaceIds(['ws', 'old', 'empty'], { ws: [plain], empty: [] })).toEqual([
      'old',
    ]);
  });

  it('群会话只读，按群名显示；群已移除时没有群名', () => {
    expect(isGroupSession(group)).toBe(true);
    expect(isGroupSession(mine)).toBe(false);
    expect(isGroupSession(undefined)).toBe(false);
    const chat = {
      pluginId: 'p',
      chatId: 'c',
      type: 'group' as const,
      title: '研发群',
      active: true,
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

  it('只读只认 bot.chat：普通会话和自建 Bot 的会话照常输入；Bot 已删的群会话回到工作区列表后仍只读', () => {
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
  it('小助理不能删，自建 Bot 能删', () => {
    expect(canRemoveBot(assistant)).toBe(false);
    expect(canRemoveBot(custom)).toBe(true);
  });

  it('botIdsOf：从 store 视图提取 Bot id；未加载返回 null，加载失败返回空集', () => {
    expect(botIdsOf({ view: null })).toBeNull();
    expect(botIdsOf({ view: null, error: 'boom' })).toEqual(new Set());
    expect(botIdsOf({ view: { bots: [assistant, custom] } })).toEqual(new Set(['assistant', 'b1']));
  });

  it('自建 Bot 与新建默认允许不绑真实工作区；内置小助理必须选真实工作区', () => {
    const form = { name: ' 小助理 ', roleId: 'general', workspaceId: 'ws' };
    expect(botFormValid(form, false)).toBe(true);
    expect(botFormValid({ ...form, workspaceId: '' }, false)).toBe(true);
    expect(botFormValid({ ...form, workspaceId: '' }, true)).toBe(false);
    expect(botFormValid(form, true)).toBe(true);
    expect(botFormValid({ ...form, name: '   ' }, false)).toBe(false);
    expect(botFormValid({ ...form, name: 'x'.repeat(41) }, false)).toBe(false);
    expect(botFormValid({ ...form, roleId: '' }, false)).toBe(false);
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
      roleId: 'worker',
      workspaceId: 'ws-hidden',
    };
    expect(initialBotWorkspaceId(standaloneBot, workspaces)).toBe('');
    expect(initialBotWorkspaceId(custom, workspaces)).toBe('ws');

    const base = { name: 'Solo', roleId: 'worker', workspaceId: '' };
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
    const form = { name: '', roleId: 'general', workspaceId: 'ws' };
    expect(botFormValid({ ...form, name: 'a' }, true)).toBe(true);
    expect(botFormValid({ ...form, name: '名'.repeat(40) }, true)).toBe(true);
    expect(botFormValid({ ...form, name: `  ${'x'.repeat(40)}  ` }, true)).toBe(true);
    expect(botFormValid(form, true)).toBe(false);
    expect(botFormValid({ ...form, name: 'x'.repeat(41) }, true)).toBe(false);
  });

  it('编辑只带改了的字段，清空工作区传 null，没改时为 null', () => {
    const same = { name: 'Reviewer', roleId: 'reviewer', workspaceId: 'ws' };
    expect(botUpdateInput(custom, same)).toBeNull();
    expect(botUpdateInput(custom, { ...same, name: ' New ' })).toEqual({ id: 'b1', name: 'New' });
    expect(botUpdateInput(custom, { ...same, workspaceId: '' })).toEqual({
      id: 'b1',
      workspaceId: null,
    });
    expect(
      botUpdateInput(assistant, { name: '小助理', roleId: 'coder', workspaceId: 'ws2' })
    ).toEqual({ id: 'assistant', roleId: 'coder', workspaceId: 'ws2' });
    expect(
      botUpdateInput(assistant, { name: '小助理', roleId: 'general', workspaceId: '' })
    ).toBeNull();
  });

  it('编辑入参原样通过 Main 的入参校验（只含 id 和改了的字段，清除工作区为 null）', () => {
    const same = { name: 'Reviewer', roleId: 'reviewer', workspaceId: 'ws' };
    for (const form of [
      { ...same, name: 'New' },
      { ...same, roleId: 'coder' },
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
      roleId: 'general',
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

  it('群里点名开关的提交增量：只有非内置 Bot 变化时才带 groups', () => {
    const base = { name: 'Reviewer', roleId: 'reviewer', workspaceId: 'ws', groups: false };
    expect(botUpdateInput(custom, base)).toBeNull();
    const enabled = botUpdateInput(custom, { ...base, groups: true });
    expect(enabled).toEqual({ id: 'b1', groups: true });
    expect(parseBotUpdateInput(enabled)).toEqual(enabled);

    const withGroups: Bot = { ...custom, groups: true };
    expect(botUpdateInput(withGroups, { ...base, groups: true })).toBeNull();
    const disabled = botUpdateInput(withGroups, { ...base, groups: false });
    expect(disabled).toEqual({ id: 'b1', groups: false });
    expect(parseBotUpdateInput(disabled)).toEqual(disabled);

    expect(
      botUpdateInput(assistant, {
        name: '小助理',
        roleId: 'general',
        workspaceId: '',
        groups: true,
      })
    ).toBeNull();
  });
});
