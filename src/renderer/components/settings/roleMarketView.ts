import type {
  RoleInstallPreview,
  RoleMarketInstallInput,
  RoleMarketMcpPreview,
  RoleMarketRoleView,
  RoleMarketStateView,
} from '@shared/types/roleMarket';
import { MARKET_STALE_MS } from './marketView';
import { suggestRoleId } from './roleTransfer';

// 角色市场界面的纯逻辑（可在 node 下测试）。

/** 列表上的主按钮 */
export type RoleMarketAction = 'install' | 'update' | 'installed' | 'unavailable' | 'revoked';

/** 有新版本优先给「更新」（撤回的版本也能借此换掉），其次标已撤回 / 已安装，没有可用版本则不可用 */
export function roleMarketAction(role: RoleMarketRoleView): RoleMarketAction {
  if (role.installed) {
    if (role.updateAvailable && role.latest) return 'update';
    return role.revoked ? 'revoked' : 'installed';
  }
  return role.latest ? 'install' : 'unavailable';
}

/** 进入市场页时是否要再拉一次：已配置，且从没拉过或超过 5 分钟 */
export function roleMarketNeedsRefresh(state: RoleMarketStateView, now: number): boolean {
  if (!state.configured) return false;
  return state.fetchedAt === undefined || now - state.fetchedAt > MARKET_STALE_MS;
}

/** 默认本机 id：更新时固定为原角色 id，安装时按名称生成未占用的 id */
export function defaultLocalRoleId(preview: RoleInstallPreview, taken: Iterable<string>): string {
  return preview.update?.roleId ?? suggestRoleId(preview.name, taken);
}

/** 需要使用者填值的键名：复用的服务器不用填 */
export function secretKeysOf(server: RoleMarketMcpPreview): string[] {
  if (server.reuse) return [];
  return server.transport === 'stdio' ? server.envKeys : server.headerKeys;
}

/** 对话框里展示的完整命令（含空白或引号的参数加引号），远程服务器展示地址 */
export function mcpDisplayLine(server: RoleMarketMcpPreview): string {
  if (server.transport !== 'stdio') return server.url;
  const quote = (arg: string) => (arg === '' || /[\s"']/.test(arg) ? JSON.stringify(arg) : arg);
  return [server.command, ...server.args.map(quote)].join(' ');
}

function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

/** 对话框草稿 → 安装入参：只带要新建的 MCP 声明过的键，值 trim 后空值去掉 */
export function buildRoleInstallInput(
  preview: RoleInstallPreview,
  roleId: string,
  drafts: Readonly<Record<string, Readonly<Record<string, string>>>>
): RoleMarketInstallInput {
  // 用 fromEntries 建对象：名字是 __proto__ 之类时也是普通的自有键
  const servers: [string, Record<string, string>][] = [];
  for (const server of preview.mcpServers) {
    const draft = own(drafts, server.name);
    const values = secretKeysOf(server).flatMap((key): [string, string][] => {
      const value = own(draft, key)?.trim();
      return value ? [[key, value]] : [];
    });
    if (values.length > 0) servers.push([server.name, Object.fromEntries(values)]);
  }
  return {
    marketId: preview.marketId,
    version: preview.version,
    roleId: roleId.trim(),
    secrets: Object.fromEntries(servers),
  };
}

/** 发布对话框里的文件大小：B / KB / MB */
export function formatPublishSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 发布对话框要打开的角色：只看 id，不看角色内容。发布成功后 Main 会写回 market，角色内容随之变化，
 * 对话框必须留着显示 PR 链接；内置角色和已删除的角色不打开。
 */
export function publishDialogRoleId(
  publishingId: string | null,
  roles: readonly { id: string; builtin?: boolean }[]
): string | null {
  if (publishingId === null) return null;
  const role = roles.find((item) => item.id === publishingId);
  return role && !role.builtin ? publishingId : null;
}
