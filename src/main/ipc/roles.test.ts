import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Role } from '@fynvra/core';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  userData: '',
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  send: vi.fn(),
  http: vi.fn(),
  exec: vi.fn(),
  publishThrows: false,
}));

// 发布用的外部命令换成间谍：注册表仓库未配置时一个命令都不能调
vi.mock('../services/roles/rolePublishGit', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  rolePublishExec: mocks.exec,
}));

// 发布兜底：让 publish 抛错，验证 IPC 返回「发布失败」而不是「保存失败」
vi.mock('../services/roles/rolePublish', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/roles/rolePublish')>();
  return {
    ...actual,
    createRolePublisher: (deps: Parameters<typeof actual.createRolePublisher>[0]) => {
      const real = actual.createRolePublisher(deps);
      return {
        check: real.check,
        publish: (input: Parameters<typeof real.publish>[0]) =>
          mocks.publishThrows ? Promise.reject(new Error('boom')) : real.publish(input),
      };
    },
  };
});

// 显式注入空配置，覆盖「暂未开放」和「仓库未配置」分支，确保不发网络请求也不调用外部命令
vi.mock('../services/roles/roleMarketConfig', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/roles/roleMarketConfig')>()),
  ROLE_MARKET_BASE_URL: '',
  ROLE_MARKET_PUBLIC_KEYS: [],
  ROLE_MARKET_REPOSITORY: '',
}));

// 角色市场未配置时不能发任何网络请求：HTTP 客户端换成间谍
vi.mock('../services/plugins/marketHttp', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createMarketHttpGet: () => mocks.http,
}));

vi.mock('electron', () => ({
  app: { getPath: () => mocks.userData, on: () => {} },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(channel, handler),
  },
  BrowserWindow: {
    getAllWindows: () => [
      { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: mocks.send } },
    ],
  },
}));

const invoke = (channel: string, ...args: unknown[]) =>
  mocks.handlers.get(channel)?.({ sender: {} }, ...args);

const tester: Role = {
  id: 'tester',
  name: '测试工程师',
  description: '写测试、跑测试',
  systemPrompt: '你只负责测试。\n先写失败的测试。',
  model: { providerId: 'anthropic', modelId: 'claude-sonnet-5-5', thinking: 'medium' },
  skillIds: ['pdf'],
  mcpServerIds: [],
  pluginIds: [],
  tools: 'all',
  approvalMode: 'auto-edits',
};

const rolePath = (id: string) => join(mocks.userData, 'roles', `${id}.json`);

beforeAll(async () => {
  mocks.userData = mkdtempSync(join(tmpdir(), 'fynvra-ipc-roles-'));
  const { registerRoleHandlers } = await import('./roles');
  registerRoleHandlers();
});

afterAll(() => {
  rmSync(mocks.userData, { recursive: true, force: true });
});

beforeEach(() => {
  mocks.send.mockClear();
});

describe('roles IPC', () => {
  it('list：内置 orchestrator / worker / assistant 在前且标记 builtin', async () => {
    const result = await invoke(IPC_CHANNELS.ROLES_LIST);
    expect(result).toMatchObject({
      ok: true,
      roles: [
        { id: 'orchestrator', builtin: true },
        { id: 'worker', builtin: true },
        { id: 'assistant', builtin: true },
      ],
    });
  });

  it('save 拒绝非法入参，不写盘也不广播', async () => {
    for (const raw of [null, { ...tester, tools: 'root' }, { ...tester, id: '../evil' }]) {
      expect(await invoke(IPC_CHANNELS.ROLES_SAVE, raw)).toMatchObject({ ok: false });
    }
    expect(mocks.send).not.toHaveBeenCalled();
    expect(existsSync(join(mocks.userData, 'roles'))).toBe(false);
  });

  it('save 写 userData/roles/<id>.json（系统提示词在角色文件里）并广播', async () => {
    expect(await invoke(IPC_CHANNELS.ROLES_SAVE, tester)).toEqual({ ok: true, role: tester });
    expect(JSON.parse(readFileSync(rolePath('tester'), 'utf8'))).toEqual(tester);
    expect(mocks.send).toHaveBeenCalledWith(IPC_CHANNELS.ROLES_CHANGED);

    const edited = { ...tester, name: '高级测试工程师', builtin: true };
    expect(await invoke(IPC_CHANNELS.ROLES_SAVE, edited)).toMatchObject({
      ok: true,
      role: { name: '高级测试工程师' },
    });
    expect(JSON.parse(readFileSync(rolePath('tester'), 'utf8'))).not.toHaveProperty('builtin');
  });

  it('get：按 id 取，非法 id 与不存在的角色返回错误', async () => {
    expect(await invoke(IPC_CHANNELS.ROLES_GET, 'tester')).toMatchObject({
      ok: true,
      role: { id: 'tester', name: '高级测试工程师' },
    });
    expect(await invoke(IPC_CHANNELS.ROLES_GET, 'orchestrator')).toMatchObject({
      ok: true,
      role: { builtin: true },
    });
    expect(await invoke(IPC_CHANNELS.ROLES_GET, 'ghost')).toMatchObject({ ok: false });
    expect(await invoke(IPC_CHANNELS.ROLES_GET, { id: 'tester' })).toMatchObject({ ok: false });
  });

  it('save 接受内置角色修改，读取和广播包含有效配置且保留内置身份', async () => {
    const edited = { ...tester, id: 'orchestrator', mcpServerIds: ['pencil'], builtin: false };
    expect(await invoke(IPC_CHANNELS.ROLES_SAVE, edited)).toEqual({
      ok: true,
      role: { ...edited, builtin: true },
    });
    expect(await invoke(IPC_CHANNELS.ROLES_GET, 'orchestrator')).toEqual({
      ok: true,
      role: { ...edited, builtin: true },
    });
    const disk = JSON.parse(readFileSync(rolePath('orchestrator'), 'utf8'));
    expect(disk).toMatchObject({
      systemPrompt: tester.systemPrompt,
      skillIds: ['pdf'],
      mcpServerIds: ['pencil'],
    });
    expect(disk).not.toHaveProperty('builtin');
    expect(mocks.send).toHaveBeenCalledWith(IPC_CHANNELS.ROLES_CHANGED);
    expect(existsSync(join(mocks.userData, 'settings.json'))).toBe(false);
  });

  it('save 保留 market：编辑从市场安装的角色后再保存，market 原样留下', async () => {
    const installed: Role = {
      ...tester,
      id: 'market-dev',
      market: { id: 'dev-3f9a1c', version: '1.0.0' },
    };
    expect(await invoke(IPC_CHANNELS.ROLES_SAVE, installed)).toEqual({ ok: true, role: installed });
    const edited = { ...installed, name: '改过的名字', approvalMode: 'supervised' };
    expect(await invoke(IPC_CHANNELS.ROLES_SAVE, edited)).toEqual({ ok: true, role: edited });
    expect(JSON.parse(readFileSync(rolePath('market-dev'), 'utf8')).market).toEqual({
      id: 'dev-3f9a1c',
      version: '1.0.0',
    });
    expect(await invoke(IPC_CHANNELS.ROLES_GET, 'market-dev')).toEqual({ ok: true, role: edited });
  });

  it('角色市场未配置：显示未开放，刷新 / 准备 / 安装都不发网络请求', async () => {
    const closed = { ok: true, state: { configured: false, roles: [] } };
    expect(await invoke(IPC_CHANNELS.ROLES_MARKET_STATE)).toEqual(closed);
    expect(await invoke(IPC_CHANNELS.ROLES_MARKET_REFRESH, { force: true })).toEqual(closed);
    const target = { marketId: 'dev-3f9a1c', version: '1.0.0' };
    expect(await invoke(IPC_CHANNELS.ROLES_MARKET_README, target)).toEqual({
      ok: false,
      error: '角色市场暂未开放',
    });
    expect(await invoke(IPC_CHANNELS.ROLES_MARKET_PREPARE, target)).toEqual({
      ok: false,
      error: '角色市场暂未开放',
    });
    expect(
      await invoke(IPC_CHANNELS.ROLES_MARKET_INSTALL, { ...target, roleId: 'dev', secrets: {} })
    ).toEqual({ ok: false, error: '角色市场暂未开放' });
    expect(mocks.http).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('角色市场入参收窄：多余的键、非法 id 或版本一律拒绝', async () => {
    const invalid = { ok: false, error: '无效的参数' };
    expect(await invoke(IPC_CHANNELS.ROLES_MARKET_STATE, { x: 1 })).toEqual(invalid);
    expect(await invoke(IPC_CHANNELS.ROLES_MARKET_REFRESH, { force: 'yes' })).toEqual(invalid);
    const target = { marketId: 'dev-3f9a1c', version: '1.0.0' };
    for (const raw of [
      { ...target, url: 'https://evil' },
      { marketId: 'dev', version: '1.0.0' },
      { ...target, version: '1' },
    ]) {
      expect(await invoke(IPC_CHANNELS.ROLES_MARKET_README, raw)).toEqual(invalid);
      expect(await invoke(IPC_CHANNELS.ROLES_MARKET_PREPARE, raw)).toEqual(invalid);
    }
    for (const raw of [
      { ...target, roleId: 'dev' },
      { ...target, roleId: '../x', secrets: {} },
      { ...target, roleId: 'dev', secrets: {}, path: '/tmp' },
      { ...target, roleId: 'dev', secrets: { s: { KEY: 1 } } },
    ]) {
      expect(await invoke(IPC_CHANNELS.ROLES_MARKET_INSTALL, raw)).toEqual(invalid);
    }
    expect(mocks.http).not.toHaveBeenCalled();
  });

  it('发布：入参收窄，拒绝多余键与非法值', async () => {
    const invalid = { ok: false, error: '无效的参数' };
    for (const raw of [
      undefined,
      'tester',
      { roleId: 'tester', path: '/tmp' },
      { roleId: '../x' },
    ]) {
      expect(await invoke(IPC_CHANNELS.ROLES_MARKET_PUBLISH_CHECK, raw)).toEqual(invalid);
    }
    const ok = {
      roleId: 'tester',
      version: '1.0.0',
      changelog: '',
      asNew: false,
      digest: 'a'.repeat(64),
    };
    for (const raw of [
      { ...ok, repository: 'evil/repo' },
      { ...ok, version: 'latest' },
      { ...ok, asNew: 1 },
      { ...ok, linkMarketId: 'feishu' },
      { ...ok, digest: 'xyz' },
      { roleId: 'tester', version: '1.0.0' },
    ]) {
      expect(await invoke(IPC_CHANNELS.ROLES_MARKET_PUBLISH, raw)).toEqual(invalid);
    }
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it('发布：检查只读本机；注册表仓库未配置时提示且不调用任何命令', async () => {
    expect(
      await invoke(IPC_CHANNELS.ROLES_MARKET_PUBLISH_CHECK, { roleId: 'tester' })
    ).toMatchObject({
      ok: true,
      check: {
        repositoryConfigured: false,
        name: '高级测试工程师',
        issues: [{ code: 'skillMissing', ref: 'pdf' }],
      },
    });
    expect(
      await invoke(IPC_CHANNELS.ROLES_MARKET_PUBLISH, {
        roleId: 'tester',
        version: '1.0.0',
        changelog: '首发',
        asNew: false,
        digest: 'a'.repeat(64),
      })
    ).toEqual({ ok: false, step: 'check', code: 'notConfigured', error: '注册表仓库未配置' });
    expect(mocks.exec).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('发布：内置角色检查报 builtin、没有预览；角色不存在时报错；都不调用命令', async () => {
    for (const roleId of ['worker', 'orchestrator']) {
      const result = (await invoke(IPC_CHANNELS.ROLES_MARKET_PUBLISH_CHECK, { roleId })) as {
        ok: boolean;
        check?: { issues: unknown[]; preview?: unknown };
      };
      expect(result.ok, roleId).toBe(true);
      expect(result.check?.issues, roleId).toContainEqual({ code: 'builtin' });
      expect(result.check?.preview, roleId).toBeUndefined();
    }
    expect(await invoke(IPC_CHANNELS.ROLES_MARKET_PUBLISH_CHECK, { roleId: 'ghost' })).toEqual({
      ok: false,
      error: '角色不存在',
    });
    expect(mocks.exec).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('发布：意外异常时兜底文案是「发布失败」', async () => {
    mocks.publishThrows = true;
    try {
      expect(
        await invoke(IPC_CHANNELS.ROLES_MARKET_PUBLISH, {
          roleId: 'tester',
          version: '1.0.0',
          changelog: '',
          asNew: false,
          digest: 'a'.repeat(64),
        })
      ).toEqual({ ok: false, error: '发布失败：boom' });
    } finally {
      mocks.publishThrows = false;
    }
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it('remove：内置角色不可删；自定义角色删文件并广播', async () => {
    expect(await invoke(IPC_CHANNELS.ROLES_REMOVE, 'orchestrator')).toEqual({
      ok: false,
      error: '内置角色不可删除',
    });
    expect(await invoke(IPC_CHANNELS.ROLES_REMOVE, 'tester')).toEqual({ ok: true });
    expect(existsSync(rolePath('tester'))).toBe(false);
    expect(mocks.send).toHaveBeenCalledWith(IPC_CHANNELS.ROLES_CHANGED);
    expect(await invoke(IPC_CHANNELS.ROLES_REMOVE, 'tester')).toMatchObject({ ok: false });
  });
});
