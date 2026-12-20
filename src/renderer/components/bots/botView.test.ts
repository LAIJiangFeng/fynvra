import type { Bot } from '@fynvra/core';
import type { SessionSummary } from '@shared/types/chat';
import { describe, expect, it } from 'vitest';
import {
  botFormValid,
  botUpdateInput,
  canApplyRole,
  canRemoveBot,
  groupChatTitle,
  isGroupSession,
  knownBotIds,
  sessionsOfBot,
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
});

describe('按钮与表单', () => {
  it('小助理不能删，自建 Bot 能删', () => {
    expect(canRemoveBot(assistant)).toBe(false);
    expect(canRemoveBot(custom)).toBe(true);
  });

  it('「用于 Bot」：已在用这个角色的 Bot 不可选', () => {
    expect(canApplyRole(custom, 'reviewer')).toBe(false);
    expect(canApplyRole(custom, 'general')).toBe(true);
  });

  it('新建时名称、角色、工作区都要有；编辑时工作区可空', () => {
    const form = { name: ' 小助理 ', roleId: 'general', workspaceId: 'ws' };
    expect(botFormValid(form, true)).toBe(true);
    expect(botFormValid({ ...form, workspaceId: '' }, true)).toBe(false);
    expect(botFormValid({ ...form, workspaceId: '' }, false)).toBe(true);
    expect(botFormValid({ ...form, name: '   ' }, false)).toBe(false);
    expect(botFormValid({ ...form, name: 'x'.repeat(41) }, false)).toBe(false);
    expect(botFormValid({ ...form, roleId: '' }, false)).toBe(false);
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
});
