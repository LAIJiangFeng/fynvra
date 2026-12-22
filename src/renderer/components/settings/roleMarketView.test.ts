import type {
  RoleInstallPreview,
  RoleMarketRoleView,
  RolePublishStep,
} from '@shared/types/roleMarket';
import { describe, expect, it } from 'vitest';
import { en } from '../../i18n/en';
import { zhCN } from '../../i18n/zh-CN';
import {
  buildRoleInstallInput,
  defaultLocalRoleId,
  formatPublishSize,
  mcpDisplayLine,
  publishDialogRoleId,
  roleMarketAction,
  roleMarketNeedsRefresh,
} from './roleMarketView';

const latest = {
  version: '1.1.0',
  changelog: '',
  publishedAt: '2026-01-01T00:00:00.000Z',
  size: 1,
  hasReadme: false,
};
const base: RoleMarketRoleView = {
  id: 'dev-3f9a1c',
  name: 'Dev',
  description: '',
  author: 'a',
  updateAvailable: false,
};

const preview: RoleInstallPreview = {
  marketId: 'dev-3f9a1c',
  version: '1.1.0',
  name: 'Full Stack Dev',
  description: '',
  author: 'a',
  changelog: '',
  systemPrompt: '',
  tools: 'all',
  approvalMode: 'full',
  skills: [],
  mcpServers: [
    {
      name: 'pw',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@playwright/mcp', 'a b'],
      envKeys: ['TOKEN', 'EMPTY'],
      reuse: false,
    },
    { name: 'c7', transport: 'http', url: 'https://x.dev/mcp', headerKeys: ['K'], reuse: true },
    { name: '__proto__', transport: 'sse', url: 'https://y.dev', headerKeys: ['H'], reuse: false },
  ],
  plugins: [],
};

describe('roleMarketView', () => {
  it('roleMarketAction：安装 / 更新 / 已安装 / 已撤回 / 不可用', () => {
    expect(roleMarketAction({ ...base, latest })).toBe('install');
    expect(roleMarketAction(base)).toBe('unavailable');
    const installed = { roleId: 'dev', version: '1.0.0' };
    expect(roleMarketAction({ ...base, latest, installed })).toBe('installed');
    expect(roleMarketAction({ ...base, latest, installed, updateAvailable: true })).toBe('update');
    expect(roleMarketAction({ ...base, installed, revoked: { reason: 'x' } })).toBe('revoked');
    // 有新版本时优先给更新，能换掉被撤回的版本
    expect(
      roleMarketAction({
        ...base,
        latest,
        installed,
        updateAvailable: true,
        revoked: { reason: 'x' },
      })
    ).toBe('update');
  });

  it('roleMarketNeedsRefresh：未开放不刷新，没拉过或过期才刷新', () => {
    expect(roleMarketNeedsRefresh({ configured: false, roles: [] }, 0)).toBe(false);
    expect(roleMarketNeedsRefresh({ configured: true, roles: [] }, 0)).toBe(true);
    const now = 10 * 60 * 1000;
    expect(
      roleMarketNeedsRefresh({ configured: true, roles: [], fetchedAt: now - 1000 }, now)
    ).toBe(false);
    expect(roleMarketNeedsRefresh({ configured: true, roles: [], fetchedAt: 0 }, now)).toBe(true);
  });

  it('defaultLocalRoleId：安装按名称建议，更新固定原 id', () => {
    expect(defaultLocalRoleId(preview, ['full-stack-dev'])).toBe('full-stack-dev-2');
    expect(
      defaultLocalRoleId({ ...preview, update: { roleId: 'mine', fromVersion: '1.0.0' } }, [])
    ).toBe('mine');
  });

  it('mcpDisplayLine：完整命令和参数，远程显示地址', () => {
    const [stdio, http] = preview.mcpServers;
    if (!stdio || !http) throw new Error('missing fixture');
    expect(mcpDisplayLine(stdio)).toBe('npx -y @playwright/mcp "a b"');
    expect(mcpDisplayLine(http)).toBe('https://x.dev/mcp');
  });

  it('buildRoleInstallInput：只带新建的 MCP 和声明过的键，值 trim，空值去掉', () => {
    const input = buildRoleInstallInput(preview, ' dev ', {
      pw: { TOKEN: '  secret ', EMPTY: '   ', EXTRA: 'x' },
      c7: { K: 'reused' },
    });
    expect(input).toEqual({
      marketId: 'dev-3f9a1c',
      version: '1.1.0',
      roleId: 'dev',
      secrets: { pw: { TOKEN: 'secret' } },
    });
    // 名为 __proto__ 的服务器也按普通键处理
    const own = buildRoleInstallInput(preview, 'dev', JSON.parse('{"__proto__":{"H":"v"}}'));
    expect(Object.hasOwn(own.secrets, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(own.secrets, '__proto__')?.value).toEqual({ H: 'v' });
  });
});

describe('formatPublishSize', () => {
  it('B / KB / MB', () => {
    expect(formatPublishSize(512)).toBe('512 B');
    expect(formatPublishSize(1536)).toBe('1.5 KB');
    expect(formatPublishSize(5 * 1024 * 1024)).toBe('5.0 MB');
  });
});

describe('publishDialogRoleId', () => {
  it('发布成功写回 market 后角色内容变了，对话框仍按 id 留着（PR 链接和提示不丢）', () => {
    const before = [{ id: 'dev', name: 'A' }];
    const after = [{ id: 'dev', name: 'A', market: { id: 'a-000000', version: '1.0.0' } }];
    expect(publishDialogRoleId('dev', before)).toBe('dev');
    // 对话框 key 用的就是这个 id：写回前后相同，组件不会重挂载
    expect(publishDialogRoleId('dev', after)).toBe(publishDialogRoleId('dev', before));
  });

  it('没在发布、内置角色、角色已删除：不打开', () => {
    expect(publishDialogRoleId(null, [{ id: 'dev' }])).toBeNull();
    expect(publishDialogRoleId('worker', [{ id: 'worker', builtin: true }])).toBeNull();
    expect(publishDialogRoleId('ghost', [{ id: 'dev' }])).toBeNull();
  });
});

describe('发布步骤', () => {
  it("步骤只有 check … pr 八个（'save' 已去掉），中英文字典的步骤文案与之一一对应", () => {
    const steps = [
      'check',
      'gh',
      'fork',
      'clone',
      'write',
      'commit',
      'push',
      'pr',
    ] as const satisfies readonly RolePublishStep[];
    // RolePublishStep 再多出一个值（如加回 'save'）时，这一行在 typecheck 里报错
    const exhaustive: [Exclude<RolePublishStep, (typeof steps)[number]>] extends [never]
      ? true
      : false = true;
    expect(exhaustive).toBe(true);
    for (const messages of [zhCN, en]) {
      expect(Object.keys(messages.settings.roles.publish.steps).sort()).toEqual([...steps].sort());
    }
  });
});
