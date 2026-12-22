import { describe, expect, it } from 'vitest';
import {
  ASSISTANT_ROLE_ID,
  BUILTIN_ROLES,
  getBuiltinRole,
  isBuiltinRoleId,
  ORCHESTRATOR_ROLE_ID,
  WORKER_ROLE_ID,
} from './builtin';
import { JsonFileRoleStore } from './JsonFileRoleStore';
import { parseRole } from './parseRole';

describe('BUILTIN_ROLES', () => {
  it('恰好是 orchestrator、worker 与 assistant，且都标记为内置', () => {
    expect(BUILTIN_ROLES.map((role) => role.id)).toEqual([
      ORCHESTRATOR_ROLE_ID,
      WORKER_ROLE_ID,
      ASSISTANT_ROLE_ID,
    ]);
    expect(ORCHESTRATOR_ROLE_ID).toBe('orchestrator');
    expect(WORKER_ROLE_ID).toBe('worker');
    expect(ASSISTANT_ROLE_ID).toBe('assistant');
    for (const role of BUILTIN_ROLES) expect(role.builtin).toBe(true);
  });

  it('orchestrator：编排工具集 + full 审批，系统提示词是人设与 §6 工作循环', () => {
    const role = getBuiltinRole(ORCHESTRATOR_ROLE_ID);
    expect(role?.tools).toBe('orchestrator');
    expect(role?.approvalMode).toBe('full');
    const prompt = role?.systemPrompt ?? '';
    // 人设：只派活不干活，用用户的语言回复；用户要求时可在主工作区跑 git 命令
    expect(prompt).toContain('You never implement anything yourself');
    expect(prompt).toContain('every code or file change is made');
    expect(prompt).toContain('you may run git commands in the main workspace when the user asks');
    expect(prompt).toContain('Reply to the user in the language they use.');
    expect(prompt).toContain('Markdown links using the basename as label');
    // 派活 → 监控 → 验收合并 / 打回 → 汇报，每一步都点名对应工具
    expect([...prompt.matchAll(/^\d\. (\w+):/gm)].map((match) => match[1])).toEqual([
      'Plan',
      'Dispatch',
      'Monitor',
      'Review',
      'Report',
    ]);
    for (const tool of [
      'dispatch_task',
      'wait_for_workers',
      'send_to_worker',
      'review_diff',
      'run_checks',
      'merge_worktree',
      'cleanup_worktree',
      'reject_work',
    ]) {
      expect(prompt).toContain(`\`${tool}\``);
    }
  });

  it('orchestrator 的系统提示词不重复 agent-runtime 的工具机制说明', () => {
    const prompt = getBuiltinRole(ORCHESTRATOR_ROLE_ID)?.systemPrompt ?? '';
    // 参数含义、任务书五段格式、超时语义、授权边界都在 ORCHESTRATOR_PROMPT 里
    for (const mechanic of [
      'timeout_ms',
      'depends_on',
      'dispatch_id',
      '**Target**',
      'checkpoint',
    ]) {
      expect(prompt).not.toContain(mechanic);
    }
    expect(prompt).not.toMatch(/approv|authori[sz]/i);
  });

  it('worker：全部工具 + auto-edits，没有系统提示词', () => {
    const role = getBuiltinRole(WORKER_ROLE_ID);
    expect(role?.tools).toBe('all');
    expect(role?.approvalMode).toBe('auto-edits');
    expect(role?.systemPrompt).toBeUndefined();
    expect(role?.skillIds).toEqual([]);
    expect(role?.mcpServerIds).toEqual([]);
  });

  it('assistant：小助理，全部工具 + full 审批，提示词覆盖答问、修 bug、提交与 PR、简短回复', () => {
    const role = getBuiltinRole(ASSISTANT_ROLE_ID);
    expect(role?.name).toBe('小助理');
    expect(role?.tools).toBe('all');
    expect(role?.approvalMode).toBe('full');
    const prompt = role?.systemPrompt ?? '';
    for (const point of [
      'find the cause in the code first',
      'ask a short clarifying question',
      'run the relevant checks',
      'commit the change',
      'pull request',
      'Keep replies short',
      'language of the person who asked',
    ]) {
      expect(prompt).toContain(point);
    }
  });

  it('本机已有 id 为 assistant 的自定义角色：按内置覆盖配置读出，内容不丢、文件不删', async () => {
    const custom = {
      id: 'assistant',
      name: 'My helper',
      systemPrompt: 'custom prompt',
      skillIds: ['tdd'],
      mcpServerIds: [],
      tools: 'readonly',
      approvalMode: 'supervised',
    };
    const files = new Map([['/roles/assistant.json', JSON.stringify(custom)]]);
    const notFound = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
    const fs = {
      readdir: async () => [...files.keys()].map((path) => path.slice('/roles/'.length)),
      readFile: async (path: string) => {
        const text = files.get(path);
        if (text === undefined) throw notFound();
        return text;
      },
      unlink: async () => {
        throw new Error('unexpected unlink');
      },
    };
    const store = new JsonFileRoleStore({ fs: fs as never, dir: '/roles' });
    expect(await store.get('assistant')).toMatchObject({ ...custom, builtin: true });
    expect((await store.list()).find((role) => role.id === 'assistant')?.name).toBe('My helper');
    expect(await store.remove('assistant')).toMatchObject({ ok: false });
    expect(files.has('/roles/assistant.json')).toBe(true);
  });

  it('内置角色自身能通过 parseRole', () => {
    for (const role of BUILTIN_ROLES) {
      expect(parseRole(role)).toEqual({ ok: true, role });
    }
  });

  it('常量被深度冻结；getBuiltinRole 返回可随意修改的副本', () => {
    const shared = BUILTIN_ROLES[1];
    expect(Object.isFrozen(BUILTIN_ROLES)).toBe(true);
    expect(Object.isFrozen(shared)).toBe(true);
    expect(Object.isFrozen(shared?.skillIds)).toBe(true);

    const copy = getBuiltinRole(WORKER_ROLE_ID);
    copy?.skillIds.push('tdd');
    expect(getBuiltinRole(WORKER_ROLE_ID)?.skillIds).toEqual([]);
  });

  it('isBuiltinRoleId / getBuiltinRole 只认内置 id', () => {
    expect(isBuiltinRoleId('orchestrator')).toBe(true);
    expect(isBuiltinRoleId('worker')).toBe(true);
    expect(isBuiltinRoleId('assistant')).toBe(true);
    expect(isBuiltinRoleId('tester')).toBe(false);
    expect(isBuiltinRoleId('toString')).toBe(false);
    expect(getBuiltinRole('tester')).toBeUndefined();
  });
});
