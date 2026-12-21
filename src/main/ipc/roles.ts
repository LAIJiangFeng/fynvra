import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isBuiltinRoleId,
  isValidRoleId,
  JsonFileRoleStore,
  parseRole,
  type RoleStore,
} from '@fynvra/core';
import { asRecord, errorMessage } from '@shared/guards';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';
import {
  parseRoleMarketInstallInput,
  parseRoleMarketRefreshInput,
  parseRoleMarketVersionInput,
  parseRolePublishCheckInput,
  parseRolePublishInput,
  type RolePublishMarketRole,
} from '@shared/types/roleMarket';
import { app, ipcMain } from 'electron';
import type {
  RoleListResult,
  RoleMarketInstallResult,
  RoleMarketPrepareResult,
  RoleMarketReadmeResult,
  RoleMarketStateResult,
  RolePublishCheckResult,
  RolePublishResult,
  RoleResult,
} from '../../preload/domains/roles';
import { translate } from '../i18n';
import { collectLocalInfo } from '../services/channels/localInfo';
import { freshCommandEnvironment } from '../services/commandNetwork';
import {
  createWorktreesRootResolver,
  fallbackWorktreesRoot,
} from '../services/orchestration/worktreesRoot';
import { createMarketHttpGet } from '../services/plugins/marketHttp';
import {
  createRoleMarket,
  type PluginInstallOutcome,
  type RoleMarket,
} from '../services/roles/roleMarket';
import {
  ROLE_MARKET_BASE_URL,
  ROLE_MARKET_PUBLIC_KEYS,
  ROLE_MARKET_REPOSITORY,
} from '../services/roles/roleMarketConfig';
import { createRolePublisher, type RolePublisher } from '../services/roles/rolePublish';
import { rolePublishExec } from '../services/roles/rolePublishGit';
import { collectAppSecrets } from '../services/secrets';
import { sendToAllWindows } from '../windows/createAppWindow';
import { getMcpRegistry } from './mcp';
import { exclusive, getPluginMarket, getPluginRegistry, installPlugin } from './plugins';
import { getProviderStore } from './providers';
import { getSettingsFile } from './settings';
import { getSkillRegistry } from './skills';
import { getWorkspaceService } from './workspaces';

let store: RoleStore | null = null;

/** Main 唯一的角色仓库：内置覆盖配置和自定义角色均存于 userData/roles/<id>.json。 */
export function getRoleStore(): RoleStore {
  store ??= new JsonFileRoleStore({
    fs,
    dir: join(app.getPath('userData'), 'roles'),
    onInvalidFile: (file, error) => console.warn(`[roles] 跳过无效的角色文件 ${file}：${error}`),
  });
  return store;
}

let market: RoleMarket | null = null;

/** Main 唯一的角色市场单例（缓存在 userData/role-market.json）；不做定时检查 */
export function getRoleMarket(): RoleMarket {
  market ??= createRoleMarket({
    // baseUrl 必须显式传：http 的白名单按它判断
    http: createMarketHttpGet({ env: freshCommandEnvironment, baseUrl: ROLE_MARKET_BASE_URL }),
    publicKeys: ROLE_MARKET_PUBLIC_KEYS,
    baseUrl: ROLE_MARKET_BASE_URL,
    cachePath: join(app.getPath('userData'), 'role-market.json'),
    roles: getRoleStore(),
    skillRoot: () => join(app.getPath('userData'), 'role-skills'),
    skills: getSkillRegistry(),
    mcp: getMcpRegistry(),
    plugins: {
      list: () => getPluginRegistry().list(),
      installMarket: installMarketPlugin,
      installRemote: async (source) => {
        const result = await installPlugin(source);
        return result.ok ? result : { ok: false, error: result.error };
      },
    },
    providers: () => getProviderStore().list(),
    onChanged: (what) =>
      sendToAllWindows(
        what === 'skills'
          ? IPC_CHANNELS.SKILLS_CHANGED
          : what === 'mcp'
            ? IPC_CHANNELS.MCP_CHANGED
            : IPC_CHANNELS.ROLES_CHANGED
      ),
  });
  return market;
}

let publisher: RolePublisher | null = null;

/** 本机信息上下文（同编排 / 渠道的推送闸门）：主目录、userData、各工作区与 worktrees 根，加主机名 */
function publishLocalInfo() {
  const workspaceService = getWorkspaceService();
  const workspaces = workspaceService.list().flatMap((item) => workspaceService.get(item.id) ?? []);
  const userDataPath = app.getPath('userData');
  return collectLocalInfo({
    userDataPath,
    workspaces,
    worktreesRoot: createWorktreesRootResolver({
      fallbackRoot: fallbackWorktreesRoot(userDataPath),
      configured: () => getSettingsFile().read().preferences.worktreesRoot,
      repoPaths: () => workspaces.map((workspace) => workspace.repoPath),
    }),
  });
}

/** 从角色市场当前已验签索引里读取角色摘要；未配置、离线或验签失败时返回空数组 */
async function readMarketRoles(): Promise<RolePublishMarketRole[]> {
  try {
    const state = await getRoleMarket().refresh();
    return state.roles.flatMap((role) =>
      role.latest
        ? [{ id: role.id, name: role.name, version: role.latest.version, author: role.author }]
        : []
    );
  } catch {
    return [];
  }
}

/** 发布到市场：仓库地址与临时目录都由 Main 决定，外部命令用 execFile（不经 shell） */
function getRolePublisher(): RolePublisher {
  publisher ??= createRolePublisher({
    repository: ROLE_MARKET_REPOSITORY,
    roles: getRoleStore(),
    skills: getSkillRegistry(),
    mcp: getMcpRegistry(),
    plugins: { list: () => getPluginRegistry().list() },
    knownSecrets: collectAppSecrets,
    localInfo: publishLocalInfo,
    marketRoles: readMarketRoles,
    exec: rolePublishExec,
    tmpRoot: tmpdir,
    onRoleSaved: () => sendToAllWindows(IPC_CHANNELS.ROLES_CHANGED),
  });
  return publisher;
}

/** 从插件市场装 PI 插件的最新可用版本；与其他插件安装共用串行锁 */
async function installMarketPlugin(pluginId: string): Promise<PluginInstallOutcome> {
  const plugins = getPluginMarket();
  const view = (await plugins.refresh()).plugins.find((item) => item.id === pluginId);
  if (!view?.latest) return { ok: false, error: translate('plugins.marketNotFound') };
  if (view.kind !== 'pi') return { ok: false, error: translate('roles.marketPluginNotPi') };
  const version = view.latest.version;
  const result = await exclusive(() => plugins.install({ pluginId, version }));
  if (!result.ok) return { ok: false, error: result.error };
  return 'plugin' in result
    ? { ok: true, plugin: result.plugin }
    : { ok: false, error: translate('roles.marketPluginNotPi') };
}

function isEmptyArgs(raw: unknown): boolean {
  if (raw === undefined) return true;
  const record = asRecord(raw);
  return record !== null && Object.keys(record).length === 0;
}

/** 角色市场的 IPC：Renderer 只传市场 id、版本、本机 id 和 MCP 的 env / header 值；地址与路径由 Main 决定 */
function registerRoleMarketHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.ROLES_MARKET_STATE,
    async (_event, raw: unknown): Promise<RoleMarketStateResult> => {
      if (!isEmptyArgs(raw)) return { ok: false, error: translate('common.invalidArgs') };
      try {
        return { ok: true, state: await getRoleMarket().state() };
      } catch (error) {
        return { ok: false, error: translate('roles.readFailed', { error: errorMessage(error) }) };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ROLES_MARKET_REFRESH,
    async (_event, raw: unknown): Promise<RoleMarketStateResult> => {
      const input = parseRoleMarketRefreshInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      try {
        return { ok: true, state: await getRoleMarket().refresh(input) };
      } catch (error) {
        return { ok: false, error: translate('roles.readFailed', { error: errorMessage(error) }) };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ROLES_MARKET_README,
    async (_event, raw: unknown): Promise<RoleMarketReadmeResult> => {
      const input = parseRoleMarketVersionInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      try {
        return await getRoleMarket().readme(input);
      } catch (error) {
        return { ok: false, error: translate('roles.readFailed', { error: errorMessage(error) }) };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ROLES_MARKET_PREPARE,
    async (_event, raw: unknown): Promise<RoleMarketPrepareResult> => {
      const input = parseRoleMarketVersionInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      try {
        return await getRoleMarket().prepare(input);
      } catch (error) {
        return { ok: false, error: translate('roles.readFailed', { error: errorMessage(error) }) };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ROLES_MARKET_INSTALL,
    async (_event, raw: unknown): Promise<RoleMarketInstallResult> => {
      const input = parseRoleMarketInstallInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      try {
        return await getRoleMarket().install(input);
      } catch (error) {
        return { ok: false, error: translate('roles.saveFailed', { error: errorMessage(error) }) };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ROLES_MARKET_PUBLISH_CHECK,
    async (_event, raw: unknown): Promise<RolePublishCheckResult> => {
      const input = parseRolePublishCheckInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      try {
        return await getRolePublisher().check(input.roleId);
      } catch (error) {
        return { ok: false, error: translate('roles.readFailed', { error: errorMessage(error) }) };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.ROLES_MARKET_PUBLISH,
    async (_event, raw: unknown): Promise<RolePublishResult> => {
      const input = parseRolePublishInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      try {
        return await getRolePublisher().publish(input);
      } catch (error) {
        return {
          ok: false,
          error: translate('roles.publishFailed', { error: errorMessage(error) }),
        };
      }
    }
  );
}

export function registerRoleHandlers(): void {
  registerRoleMarketHandlers();

  ipcMain.handle(IPC_CHANNELS.ROLES_LIST, async (): Promise<RoleListResult> => {
    try {
      return { ok: true, roles: await getRoleStore().list() };
    } catch (error) {
      return { ok: false, error: translate('roles.readFailed', { error: errorMessage(error) }) };
    }
  });

  ipcMain.handle(IPC_CHANNELS.ROLES_GET, async (_event, rawId: unknown): Promise<RoleResult> => {
    if (!isValidRoleId(rawId)) return { ok: false, error: translate('roles.invalidId') };
    try {
      const role = await getRoleStore().get(rawId);
      return role ? { ok: true, role } : { ok: false, error: translate('roles.notFound') };
    } catch (error) {
      return { ok: false, error: translate('roles.readFailed', { error: errorMessage(error) }) };
    }
  });

  // 整个角色经 parseRole 收窄（未知字段丢弃）；系统提示词随角色文件落盘，不进 settings.json
  ipcMain.handle(IPC_CHANNELS.ROLES_SAVE, async (_event, raw: unknown): Promise<RoleResult> => {
    const parsed = parseRole(raw);
    if (!parsed.ok)
      return { ok: false, error: translate('roles.invalid', { error: parsed.error }) };
    try {
      const result = await getRoleStore().save(parsed.role);
      if (!result.ok) return result;
      sendToAllWindows(IPC_CHANNELS.ROLES_CHANGED);
      return { ok: true, role: result.role };
    } catch (error) {
      return { ok: false, error: translate('roles.saveFailed', { error: errorMessage(error) }) };
    }
  });

  ipcMain.handle(IPC_CHANNELS.ROLES_REMOVE, async (_event, rawId: unknown): Promise<IpcResult> => {
    if (!isValidRoleId(rawId)) return { ok: false, error: translate('roles.invalidId') };
    if (isBuiltinRoleId(rawId)) return { ok: false, error: translate('roles.builtinUndeletable') };
    try {
      const result = await getRoleStore().remove(rawId);
      if (!result.ok) return result;
      sendToAllWindows(IPC_CHANNELS.ROLES_CHANGED);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: translate('roles.removeFailed', { error: errorMessage(error) }) };
    }
  });
}
