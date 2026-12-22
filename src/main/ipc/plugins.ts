import { randomUUID } from 'node:crypto';
import { lstat, mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { asRecord, errorMessage } from '@shared/guards';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';
import { parseMarketRefreshInput, parseMarketVersionInput } from '@shared/types/pluginMarket';
import {
  isPluginProviderName,
  localPluginMode,
  MAX_PLUGIN_IMPORT_IDS,
  MAX_REQUESTED_PROVIDERS,
  type PluginEntry,
  type PluginReadmeImageResult,
  type PluginReadmeResult,
  parseReadmeImageInput,
  parseRemotePluginSource,
  type SetPluginManualProvidersInput,
  type SetPluginProviderMappingInput,
} from '@shared/types/plugins';
import { notificationPreferencesOf } from '@shared/types/settings';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  type MessageBoxOptions,
  type OpenDialogOptions,
  shell,
} from 'electron';
// 直接引用传输模块：经包入口导入会把 pi SDK 与工具定义一起打进 Main
import { fetchPage } from '../../../packages/agent-runtime/src/tools/web/transport';
import type {
  PluginActionResult,
  PluginAddResult,
  PluginImportResult,
  PluginListResult,
  PluginMarketInstallResult,
  PluginMarketReadmeResult,
  PluginMarketStateResult,
  PluginOpenAsWorkspaceResult,
  PluginRemoveResult,
  PluginScanImportsResult,
  PluginSetManualProvidersResult,
  PluginSetProviderMappingResult,
  PluginToggleResult,
} from '../../preload/domains/plugins';
import { translate } from '../i18n';
import { getBotService } from '../services/bots/instance';
import { freshCommandEnvironment } from '../services/commandNetwork';
import { showDesktopNotification } from '../services/notifications/desktop';
import { detectVsCode, launchApplication, validCustomAppPath } from '../services/openWith';
import { createPluginMarket, type PluginMarket } from '../services/plugins/market';
import { MARKET_PUBLIC_KEYS } from '../services/plugins/marketConfig';
import { createMarketHttpGet } from '../services/plugins/marketHttp';
import { type PiImportCandidate, scanPiPlugins } from '../services/plugins/piImport';
import {
  copyDirOf,
  copyPluginInto,
  freeCopyDirName,
  isStrictlyInside,
  removeCopyDir,
  renameWithRetry,
  replaceCopy,
} from '../services/plugins/pluginCopies';
import { readPluginReadme } from '../services/plugins/pluginReadme';
import { createPluginRegistry, type PluginRegistry } from '../services/plugins/pluginRegistry';
import {
  legacyPluginDir,
  type ManagedRoots,
  managedRoots,
  ownedPluginDir,
  removeManagedDir,
} from '../services/plugins/pluginRemoval';
import {
  inspectLocalPlugin,
  loadPackageManager,
  PLUGIN_FILE_EXTENSIONS,
  packageManagerError,
  pluginName,
} from '../services/plugins/pluginSources';
import { refusePiProtectedDelete } from '../services/plugins/protectedPaths';
import { scanPluginProviders } from '../services/plugins/providerScan';
import {
  loadReadmeImage,
  README_IMAGE_MAX_BYTES,
  type ReadmeImageDeps,
  rememberReadme,
} from '../services/plugins/readmeImages';
import { isRegistryId, toSlug, uniqueId } from '../services/providers/jsonRegistry';
import { sendToAllWindows } from '../windows/createAppWindow';
import { showAppMessageBox } from './appDialog';
import { getAppPluginService } from './appPlugins';
import { getProviderStore } from './providers';
import { getRoleStore } from './roles';
import { getSettingsFile } from './settings';
import { getWorkspaceService } from './workspaces';

let registry: PluginRegistry | null = null;

/** Main 唯一的 plugins.json 句柄；会话按角色的 pluginIds 取插件路径也走这里。 */
export function getPluginRegistry(): PluginRegistry {
  registry ??= createPluginRegistry({
    filePath: join(app.getPath('userData'), 'plugins.json'),
    isPendingDeleteAllowed: (path) => ownedPluginDir(pluginRoots(), path) !== null,
  });
  return registry;
}

let market: PluginMarket | null = null;

/** Main 唯一的插件市场单例（缓存在 userData/plugin-market.json） */
export function getPluginMarket(): PluginMarket {
  market ??= createPluginMarket({
    http: createMarketHttpGet({ env: freshCommandEnvironment }),
    publicKeys: MARKET_PUBLIC_KEYS,
    registry: getPluginRegistry(),
    copyRoot: pluginCopyRoot,
    cachePath: join(app.getPath('userData'), 'plugin-market.json'),
    hostVersion: app.getVersion(),
    notify: (title, body) => {
      // 沿用通知偏好的总开关与提示音
      const preferences = notificationPreferencesOf(getSettingsFile().read().preferences);
      if (preferences.enabled) showDesktopNotification({ title, body, silent: !preferences.sound });
    },
    onChanged: () => sendToAllWindows(IPC_CHANNELS.PLUGINS_CHANGED),
    afterInstall: scanAfterChange,
    appPlugins: getAppPluginService(),
  });
  return market;
}

/** 允许删除插件目录的受管根目录（副本根目录 + 旧版 agent/git、agent/npm/node_modules） */
function pluginRoots(): ManagedRoots {
  return managedRoots(pluginCopyRoot(), agentDir());
}

/**
 * 本地插件副本根目录：打包版 `~/.fynvra/plugins`，开发版 `~/.fynvra-dev/plugins`；开发版设了
 * FYNVRA_USER_DATA_DIR（自动化隔离）时为 `<userData>/plugin-files`。每个插件一个子目录。
 */
export function pluginCopyRoot(): string {
  if (app.isPackaged) return join(homedir(), '.fynvra', 'plugins');
  if (process.env.FYNVRA_USER_DATA_DIR?.trim()) {
    return join(app.getPath('userData'), 'plugin-files');
  }
  return join(homedir(), '.fynvra-dev', 'plugins');
}

/** 与会话相同的 pi agentDir（见 ipc/sessions.ts） */
function agentDir(): string {
  return join(app.getPath('userData'), 'agent');
}

/** 插件操作串行排队：同一时刻只跑一个，后来的等前面的做完 */
let tail: Promise<unknown> = Promise.resolve();

/** Fynvra 插件（ipc/appPlugins.ts）的安装 / 更新 / 删除也走这条队列 */
export function exclusive<T>(task: () => Promise<T>): Promise<T> {
  const run = tail.then(task);
  // 前一个失败不能卡住队列
  tail = run.catch(() => undefined);
  return run;
}

export function registerPluginHandlers(): void {
  // 启动时清理上次删除时被占用的目录；此时还没有会话加载插件
  void exclusive(() => cleanPendingDeletes());
  // 插件市场：启动 60 秒后检查一次，之后每 4 小时（未配置公钥时不启动）
  getPluginMarket().start();
  registerMarketHandlers();

  ipcMain.handle(IPC_CHANNELS.PLUGINS_LIST, async (): Promise<PluginListResult> => {
    try {
      const plugins = getPluginRegistry();
      return {
        ok: true,
        plugins: await refreshScans(plugins),
        providerMap: await plugins.getProviderMap(),
      };
    } catch (error) {
      return { ok: false, error: translate('plugins.readFailed', { error: errorMessage(error) }) };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_ADD_LOCAL,
    async (event, raw: unknown): Promise<PluginAddResult> => {
      if (!isEmptyArgs(raw)) {
        return { ok: false, code: 'invalid', error: translate('common.invalidArgs') };
      }
      return exclusive(async () => {
        try {
          return await addLocal(event.sender);
        } catch (error) {
          return { ok: false, code: 'failed', error: errorMessage(error) };
        }
      });
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_INSTALL,
    async (_event, raw: unknown): Promise<PluginAddResult> => {
      const record = asRecord(raw);
      const parsed =
        record && Object.keys(record).every((key) => key === 'source')
          ? parseRemotePluginSource(record.source)
          : null;
      if (!parsed) return { ok: false, code: 'invalid', error: translate('plugins.invalidSource') };
      return exclusive(async () => {
        try {
          return await installRemote(parsed.source, parsed.kind);
        } catch (error) {
          return { ok: false, code: 'failed', error: errorMessage(error) };
        }
      });
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_SCAN_IMPORTS,
    async (_event, raw: unknown): Promise<PluginScanImportsResult> => {
      if (!isEmptyArgs(raw)) return { ok: false, error: translate('common.invalidArgs') };
      try {
        const scan = await scanPiPlugins({
          home: homedir(),
          env: process.env,
          existing: await getPluginRegistry().list(),
        });
        importCache = new Map(scan.candidates.map((candidate) => [candidate.id, candidate]));
        return {
          ok: true,
          candidates: scan.candidates.map(toCandidateView),
          warnings: scan.warnings,
        };
      } catch (error) {
        return {
          ok: false,
          error: translate('plugins.importScanFailed', { error: scanWarning(error) }),
        };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_IMPORT,
    async (_event, raw: unknown): Promise<PluginImportResult> => {
      const ids = parseImportIds(raw);
      if (!ids) return { ok: false, error: translate('common.invalidArgs') };
      return exclusive(() => importCandidates(ids));
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_REMOVE,
    async (_event, rawId: unknown): Promise<PluginRemoveResult> => {
      if (!isRegistryId(rawId)) {
        return { ok: false, code: 'invalid', error: translate('plugins.invalidId') };
      }
      return exclusive(async () => {
        try {
          return await removePlugin(rawId);
        } catch (error) {
          return {
            ok: false,
            code: 'failed',
            error: translate('plugins.removeFailed', { error: scanWarning(error) }),
          };
        }
      });
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_TOGGLE,
    async (_event, raw: unknown): Promise<PluginToggleResult> => {
      const input = parseToggle(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      return setPluginEnabled(input.id, input.enabled);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_SET_PROVIDER_MAPPING,
    async (_event, raw: unknown): Promise<PluginSetProviderMappingResult> => {
      const input = parseProviderMapping(raw);
      if (!input) return { ok: false, error: translate('plugins.invalidProviderMapping') };
      try {
        if (input.serviceId !== null) {
          const serviceId = input.serviceId;
          const exists = (await getProviderStore().list()).some(
            (provider) => provider.id === serviceId
          );
          if (!exists) return { ok: false, error: translate('plugins.providerServiceNotFound') };
        }
        const plugins = getPluginRegistry();
        if (await plugins.setProviderMapping(input.name, input.serviceId)) {
          sendToAllWindows(IPC_CHANNELS.PLUGINS_CHANGED);
        }
        return { ok: true, providerMap: await plugins.getProviderMap() };
      } catch (error) {
        return {
          ok: false,
          error: translate('plugins.updateFailed', { error: errorMessage(error) }),
        };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_SET_MANUAL_PROVIDERS,
    async (_event, raw: unknown): Promise<PluginSetManualProvidersResult> => {
      const input = parseManualProviders(raw);
      if (!input) return { ok: false, error: translate('plugins.invalidManualProviders') };
      try {
        const result = await getPluginRegistry().setManualProviders(input.id, input.names);
        if (!result) return { ok: false, error: translate('plugins.notFound') };
        if (result.changed) sendToAllWindows(IPC_CHANNELS.PLUGINS_CHANGED);
        return { ok: true, plugin: result.plugin };
      } catch (error) {
        return {
          ok: false,
          error: translate('plugins.updateFailed', { error: errorMessage(error) }),
        };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_README,
    async (_event, raw: unknown): Promise<PluginReadmeResult> => {
      const input = asRecord(raw);
      if (!input || Object.keys(input).some((key) => key !== 'id') || !isRegistryId(input.id)) {
        return { ok: false, code: 'invalid', error: translate('common.invalidArgs') };
      }
      try {
        const plugin = await getPluginRegistry().get(input.id);
        if (!plugin) return { ok: false, code: 'not-found', error: translate('plugins.notFound') };
        const result = await readPluginReadme(plugin.path);
        if (result.ok) rememberReadme({ kind: 'pi', id: input.id }, result.text);
        return result;
      } catch (error) {
        return { ok: false, code: 'failed', error: errorMessage(error) };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_README_IMAGE,
    async (_event, raw: unknown): Promise<PluginReadmeImageResult> => {
      const input = parseReadmeImageInput(raw);
      if (!input) return { ok: false, code: 'invalid' };
      return loadReadmeImage(input, readmeImageDeps);
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_REVEAL,
    async (_event, rawId: unknown): Promise<IpcResult> => {
      if (!isRegistryId(rawId)) return { ok: false, error: translate('plugins.invalidId') };
      try {
        const plugin = await getPluginRegistry().get(rawId);
        if (!plugin) return { ok: false, error: translate('plugins.notFound') };
        return await revealPath(openTarget(plugin));
      } catch (error) {
        return openFailed(error);
      }
    }
  );

  ipcMain.handle(IPC_CHANNELS.PLUGINS_OPEN_IN, async (_event, raw: unknown): Promise<IpcResult> => {
    const input = asRecord(raw);
    if (
      !input ||
      !isRegistryId(input.id) ||
      typeof input.appId !== 'string' ||
      Object.keys(input).some((key) => key !== 'id' && key !== 'appId')
    ) {
      return { ok: false, error: translate('common.invalidArgs') };
    }
    try {
      const plugin = await getPluginRegistry().get(input.id);
      if (!plugin) return { ok: false, error: translate('plugins.notFound') };
      const target = openTarget(plugin);
      if (input.appId === 'explorer') return await revealPath(target);
      const application =
        input.appId === 'vscode'
          ? await detectVsCode()
          : getSettingsFile()
              .read()
              .preferences.openWithApps?.find((item) => item.id === input.appId)?.path;
      if (!application || !validCustomAppPath(application)) {
        return { ok: false, error: translate('workspaces.appUnavailable') };
      }
      await launchApplication(application, target);
      return { ok: true };
    } catch (error) {
      return openFailed(error);
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_OPEN_AS_WORKSPACE,
    async (_event, rawId: unknown): Promise<PluginOpenAsWorkspaceResult> => {
      if (!isRegistryId(rawId)) return { ok: false, error: translate('plugins.invalidId') };
      try {
        const plugin = await getPluginRegistry().get(rawId);
        if (!plugin) return { ok: false, error: translate('plugins.notFound') };
        const target = openTarget(plugin);
        const dir = (await stat(target)).isDirectory() ? target : dirname(target);
        const result = await getWorkspaceService().addDirectory(dir, { plain: true });
        if (!result.ok) return { ok: false, error: result.error };
        if (result.created) sendToAllWindows(IPC_CHANNELS.WORKSPACES_CHANGED);
        return { ok: true, workspaceId: result.workspace.id };
      } catch (error) {
        return openFailed(error);
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_RECOPY,
    async (_event, rawId: unknown): Promise<PluginActionResult> => {
      if (!isRegistryId(rawId)) {
        return { ok: false, code: 'invalid', error: translate('plugins.invalidId') };
      }
      return exclusive(async () => {
        try {
          return await recopy(rawId);
        } catch (error) {
          return { ok: false, code: 'failed', error: errorMessage(error) };
        }
      });
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_CONVERT_TO_COPY,
    async (_event, rawId: unknown): Promise<PluginActionResult> => {
      if (!isRegistryId(rawId)) {
        return { ok: false, code: 'invalid', error: translate('plugins.invalidId') };
      }
      return exclusive(async () => {
        try {
          return await convertToCopy(rawId);
        } catch (error) {
          return { ok: false, code: 'failed', error: errorMessage(error) };
        }
      });
    }
  );
}

/** 插件市场的 IPC：Renderer 只传市场 id、版本号或已装插件 id；安装 / 更新与其他安装删除共用串行锁 */
function registerMarketHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_MARKET_STATE,
    async (_event, raw: unknown): Promise<PluginMarketStateResult> => {
      if (!isEmptyArgs(raw)) return { ok: false, error: translate('common.invalidArgs') };
      try {
        return { ok: true, state: await getPluginMarket().state() };
      } catch (error) {
        return { ok: false, error: scanWarning(error) };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_MARKET_REFRESH,
    async (_event, raw: unknown): Promise<PluginMarketStateResult> => {
      const input = parseMarketRefreshInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      try {
        return { ok: true, state: await getPluginMarket().refresh(input) };
      } catch (error) {
        return { ok: false, error: scanWarning(error) };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_MARKET_INSTALL,
    async (_event, raw: unknown): Promise<PluginMarketInstallResult> => {
      const input = parseMarketVersionInput(raw);
      if (!input) return { ok: false, code: 'invalid', error: translate('common.invalidArgs') };
      return exclusive<PluginMarketInstallResult>(async () => {
        try {
          return await getPluginMarket().install(input);
        } catch (error) {
          return { ok: false, code: 'failed', error: scanWarning(error) };
        }
      });
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_MARKET_UPDATE,
    async (_event, raw: unknown): Promise<PluginActionResult> => {
      const record = asRecord(raw);
      if (!record || Object.keys(record).some((key) => key !== 'id') || !isRegistryId(record.id)) {
        return { ok: false, code: 'invalid', error: translate('common.invalidArgs') };
      }
      const id = record.id;
      return exclusive<PluginActionResult>(async () => {
        try {
          return await getPluginMarket().update({ id });
        } catch (error) {
          return { ok: false, code: 'failed', error: scanWarning(error) };
        }
      });
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PLUGINS_MARKET_README,
    async (_event, raw: unknown): Promise<PluginMarketReadmeResult> => {
      const input = parseMarketVersionInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      try {
        const result = await getPluginMarket().readme(input);
        if (result.ok) rememberReadme({ kind: 'market', ...input }, result.text);
        return result;
      } catch (error) {
        return { ok: false, error: scanWarning(error) };
      }
    }
  );
}

/** README 图片：插件目录只按 id 从登记里取；https 走 agent-runtime 的安全传输，代理与其他网络请求一致 */
const readmeImageDeps: ReadmeImageDeps = {
  pluginDir: async (source) => {
    if (source.kind === 'pi') return (await getPluginRegistry().get(source.id))?.path ?? null;
    const record = (await getAppPluginService().list()).find((item) => item.id === source.id);
    return record?.path ?? null;
  },
  marketOf: async (source) => {
    if (source.kind !== 'pi') return null;
    const market = (await getPluginRegistry().get(source.id))?.market;
    return market ? { kind: 'market', pluginId: market.id, version: market.version } : null;
  },
  fetchImage: async (url) =>
    fetchPage(url, await freshCommandEnvironment(), undefined, {
      httpsOnly: true,
      maxRedirects: 3,
      timeoutMs: 10_000,
      maxBytes: README_IMAGE_MAX_BYTES,
      accept: 'image/png,image/jpeg,image/gif,image/webp,image/svg+xml;q=0.8',
    }),
};

/** 启用 / 停用插件并广播（plugins:toggle 与 fynvra_config 共用） */
export async function setPluginEnabled(id: string, enabled: boolean): Promise<PluginToggleResult> {
  try {
    const plugin = await getPluginRegistry().setEnabled(id, enabled);
    if (!plugin) return { ok: false, error: translate('plugins.notFound') };
    sendToAllWindows(IPC_CHANNELS.PLUGINS_CHANGED);
    return { ok: true, plugin };
  } catch (error) {
    return {
      ok: false,
      error: translate('plugins.updateFailed', { error: errorMessage(error) }),
    };
  }
}

/**
 * fynvra_config 的 plugin_install：远程来源（npm: / git: / https）走 plugins:install 的安装，
 * 绝对本地路径走「添加本地插件」的校验 + 复制登记（不弹对话框）；与界面共用同一把锁并广播
 */
export function installPlugin(source: string): Promise<PluginAddResult> {
  const remote = parseRemotePluginSource(source);
  if (!remote && !isAbsolute(source)) {
    return Promise.resolve({
      ok: false,
      code: 'invalid',
      error: translate('plugins.invalidSource'),
    });
  }
  return exclusive(async () => {
    try {
      if (remote) return await installRemote(remote.source, remote.kind);
      const result = await registerLocal(source);
      if (result.ok) sendToAllWindows(IPC_CHANNELS.PLUGINS_CHANGED);
      return result;
    } catch (error) {
      return { ok: false, code: 'failed', error: errorMessage(error) };
    }
  });
}

function scanWarning(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : 'unknown';
}

/**
 * 添加 / 安装 / 复制成功后立即扫描并写入；失败只记 warning，返回原条目，不影响操作本身
 */
async function scanAfterChange(plugin: PluginEntry): Promise<PluginEntry> {
  try {
    const scan = await scanPluginProviders(plugin.path);
    const updated = await getPluginRegistry().updateScan(plugin.id, plugin.path, {
      providers: scan.names ?? [],
      stamp: scan.stamp,
      description: scan.description,
    });
    return updated ?? plugin;
  } catch (error) {
    console.warn(`[plugins] scan failed for ${plugin.id}: ${scanWarning(error)}`);
    return plugin;
  }
}

/**
 * plugins:list 时补扫：没有扫描记录或 stamp 变了就重新扫描并写入（写入走注册表串行队列）。
 * 不广播 plugins:changed（Renderer 收到广播会再调 list，会循环）。
 */
async function refreshScans(plugins: PluginRegistry): Promise<PluginEntry[]> {
  const entries = await plugins.list();
  const results = await Promise.all(
    entries.map(async (entry) => {
      try {
        const scan = await scanPluginProviders(entry.path, entry.scanStamp);
        if (scan.names === null) return false;
        await plugins.updateScan(entry.id, entry.path, {
          providers: scan.names,
          stamp: scan.stamp,
          description: scan.description,
        });
        return true;
      } catch (error) {
        // 路径不存在（如引用的原文件被删）很常见，不刷日志
        if (scanWarning(error) !== 'ENOENT') {
          console.warn(`[plugins] scan failed for ${entry.id}: ${scanWarning(error)}`);
        }
        return false;
      }
    })
  );
  return results.some(Boolean) ? plugins.list() : entries;
}

/** 只接受 `id` 与 `names` 两个键；names 全部合法、最多 20 个，去重后保序 */
function parseManualProviders(raw: unknown): SetPluginManualProvidersInput | null {
  const record = asRecord(raw);
  if (!record || Object.keys(record).some((key) => key !== 'id' && key !== 'names')) return null;
  const { id, names } = record;
  if (!isRegistryId(id) || !Array.isArray(names) || names.length > MAX_REQUESTED_PROVIDERS) {
    return null;
  }
  if (!names.every((name) => isPluginProviderName(name))) return null;
  return { id, names: [...new Set(names as string[])] };
}

/** 上一次 plugins:scan-imports 的候选（含路径 / 来源），按 id 查找；每次扫描整体替换 */
let importCache = new Map<string, PiImportCandidate>();

function toCandidateView(candidate: PiImportCandidate) {
  const { id, name, kind, form, display, duplicateOf } = candidate;
  return {
    id,
    name,
    kind,
    display,
    ...(form ? { form } : {}),
    ...(duplicateOf ? { duplicateOf } : {}),
  };
}

/** 只接受 `{ ids }`：1–200 个非空字符串（最长 64），去重保序 */
function parseImportIds(raw: unknown): string[] | null {
  const record = asRecord(raw);
  if (!record || Object.keys(record).some((key) => key !== 'ids')) return null;
  const { ids } = record;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_PLUGIN_IMPORT_IDS) return null;
  if (!ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 64)) return null;
  return [...new Set(ids as string[])];
}

/**
 * 在 exclusive 队列内逐个导入：本地候选走与「添加本地插件」相同的复制流程，npm / git 走 installRemote。
 * 某项失败不影响其他项；全部结束后有成功的才广播一次 plugins:changed。错误里不带完整路径。
 */
async function importCandidates(ids: readonly string[]): Promise<PluginImportResult> {
  const imported: string[] = [];
  const failed: { name: string; error: string }[] = [];
  for (const id of ids) {
    const candidate = importCache.get(id);
    if (!candidate) {
      failed.push({ name: id, error: translate('plugins.importUnknown') });
      continue;
    }
    if (candidate.duplicateOf) {
      failed.push({
        name: candidate.name,
        error: translate('plugins.alreadyRegistered', { name: candidate.duplicateOf }),
      });
      continue;
    }
    let result: PluginAddResult;
    try {
      if (candidate.kind === 'local') {
        const missing = await lstat(candidate.path).then(
          () => null,
          (error: unknown) => scanWarning(error)
        );
        result = missing
          ? {
              ok: false,
              code: 'invalid',
              error: translate('plugins.pathMissing', { error: missing }),
            }
          : await registerLocal(candidate.path);
      } else {
        result = await registerRemote(candidate.source, candidate.kind);
      }
    } catch (error) {
      result = { ok: false, code: 'failed', error: scanWarning(error) };
    }
    if (result.ok) {
      imported.push(result.plugin.name);
      importCache.set(id, { ...candidate, duplicateOf: result.plugin.name });
    } else {
      failed.push({ name: candidate.name, error: result.error });
    }
  }
  if (imported.length > 0) sendToAllWindows(IPC_CHANNELS.PLUGINS_CHANGED);
  return { ok: true, imported, failed };
}

/** plugins:add-local 不带参数：只接受 undefined 或空对象 `{}` */
function isEmptyArgs(raw: unknown): boolean {
  if (raw === undefined) return true;
  const record = asRecord(raw);
  return record !== null && Object.keys(record).length === 0;
}

/**
 * 「打开」类操作的目标：copy 模式为副本目录，其余（link、npm / git）为登记的路径。
 * 路径只来自注册表，Renderer 只传 id。
 */
function openTarget(plugin: PluginEntry): string {
  if (localPluginMode(plugin) === 'copy') {
    const dir = copyDirOf(pluginCopyRoot(), plugin.path);
    if (dir) return dir;
  }
  return plugin.path;
}

/** 目录直接打开，文件在文件管理器里选中 */
async function revealPath(target: string): Promise<IpcResult> {
  if ((await stat(target)).isDirectory()) {
    const error = await shell.openPath(target);
    return error ? openFailed(error) : { ok: true };
  }
  shell.showItemInFolder(target);
  return { ok: true };
}

/** 只带错误码或 shell 返回的文案，不带 fs 错误里的路径 */
function openFailed(error: unknown): { ok: false; error: string } {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const detail =
    typeof error === 'string' ? error : typeof code === 'string' ? code : errorMessage(error);
  return { ok: false, error: translate('plugins.openFailed', { error: detail }) };
}

/** 来源与副本根目录互相包含时不复制（会把副本复制进自己） */
function overlapsCopyRoot(source: string): boolean {
  const root = resolve(pluginCopyRoot());
  const src = resolve(source);
  return src === root || isStrictlyInside(root, src) || isStrictlyInside(src, root);
}

/** 复制到副本根目录下的新目录 `<base>`（磁盘上已存在则用 `<base>-2` 等，绝不覆盖） */
async function makeCopy(source: string, base: string) {
  if (overlapsCopyRoot(source)) {
    return { ok: false as const, error: translate('plugins.sourceInCopyRoot') };
  }
  const root = pluginCopyRoot();
  return copyPluginInto(root, source, await freeCopyDirName(root, base));
}

/** 新登记插件将得到的 id（与 registry.add 的算法一致），用作副本目录名 */
async function expectedId(name: string): Promise<string> {
  const ids = (await getPluginRegistry().list()).map((entry) => entry.id);
  return uniqueId(toSlug(name.trim() || 'plugin', 'plugin'), ids);
}

/**
 * 本地插件一律复制：校验、查重后复制到副本根目录再登记（登记失败删掉刚复制的副本），原文件不动。
 * 旧版登记的 link 条目仍可用，可经 convertToCopy 转为副本。
 */
async function addLocal(sender: Electron.WebContents): Promise<PluginAddResult> {
  const picked = await pickLocalPlugin(sender);
  if (!picked) return { ok: false, code: 'canceled', error: translate('common.canceled') };
  const result = await registerLocal(picked);
  if (result.ok) sendToAllWindows(IPC_CHANNELS.PLUGINS_CHANGED);
  return result;
}

/** 按路径添加本地插件（校验、查重、复制、登记、扫描服务名）；不广播，由调用方决定 */
async function registerLocal(picked: string): Promise<PluginAddResult> {
  const checked = await inspectLocalPlugin(picked);
  if (!checked.ok) return { ok: false, code: 'invalid', error: checked.error };
  const plugins = getPluginRegistry();
  const duplicate = await plugins.findDuplicate({ source: checked.path, path: checked.path });
  if (duplicate) {
    return {
      ok: false,
      code: 'invalid',
      error: translate('plugins.alreadyRegistered', { name: duplicate.name }),
    };
  }
  const copied = await makeCopy(checked.path, await expectedId(checked.name));
  if (!copied.ok) return { ok: false, code: 'failed', error: copied.error };
  const added = await plugins.add({
    name: checked.name,
    source: checked.path,
    kind: 'local',
    path: copied.path,
    mode: 'copy',
    sourcePath: checked.path,
  });
  if (!added.ok) {
    await discardCopy(copied.path);
    return { ok: false, code: 'invalid', error: added.error };
  }
  return { ok: true, plugin: await scanAfterChange(added.plugin) };
}

/** 只删副本根目录内的目录；不在根目录内时什么也不删 */
async function discardCopy(loadPath: string): Promise<void> {
  const root = pluginCopyRoot();
  const dir = copyDirOf(root, loadPath);
  if (dir) await removeCopyDir(root, dir).catch(() => undefined);
}

/** 仅 copy 模式：从 sourcePath 重新复制，先进临时目录再替换，失败保留旧副本 */
async function recopy(id: string): Promise<PluginActionResult> {
  const plugins = getPluginRegistry();
  const plugin = await plugins.get(id);
  if (!plugin) return { ok: false, code: 'invalid', error: translate('plugins.notFound') };
  if (localPluginMode(plugin) !== 'copy' || !plugin.sourcePath) {
    return { ok: false, code: 'invalid', error: translate('plugins.notCopy') };
  }
  const root = pluginCopyRoot();
  const copyDir = copyDirOf(root, plugin.path);
  if (!copyDir) return { ok: false, code: 'invalid', error: translate('plugins.outsideCopyRoot') };
  const checked = await inspectLocalPlugin(plugin.sourcePath);
  if (!checked.ok) return { ok: false, code: 'invalid', error: checked.error };
  if (overlapsCopyRoot(checked.path)) {
    return { ok: false, code: 'invalid', error: translate('plugins.sourceInCopyRoot') };
  }
  const copied = await replaceCopy(root, copyDir, checked.path);
  if (!copied.ok) return { ok: false, code: 'failed', error: copied.error };
  const updated = await plugins.updateLocal(id, {
    path: copied.path,
    mode: 'copy',
    sourcePath: plugin.sourcePath,
  });
  if (!updated) return { ok: false, code: 'failed', error: translate('plugins.notFound') };
  const scanned = await scanAfterChange(updated);
  sendToAllWindows(IPC_CHANNELS.PLUGINS_CHANGED);
  return { ok: true, plugin: scanned };
}

/** 仅 link 模式：把原路径复制成副本，条目改为 copy（sourcePath = 原 path） */
async function convertToCopy(id: string): Promise<PluginActionResult> {
  const plugins = getPluginRegistry();
  const plugin = await plugins.get(id);
  if (!plugin) return { ok: false, code: 'invalid', error: translate('plugins.notFound') };
  if (localPluginMode(plugin) !== 'link') {
    return { ok: false, code: 'invalid', error: translate('plugins.notLink') };
  }
  const checked = await inspectLocalPlugin(plugin.path);
  if (!checked.ok) return { ok: false, code: 'invalid', error: checked.error };
  const copied = await makeCopy(checked.path, plugin.id);
  if (!copied.ok) return { ok: false, code: 'failed', error: copied.error };
  const updated = await plugins.updateLocal(id, {
    path: copied.path,
    mode: 'copy',
    sourcePath: plugin.path,
  });
  if (!updated) {
    await discardCopy(copied.path);
    return { ok: false, code: 'failed', error: translate('plugins.notFound') };
  }
  const scanned = await scanAfterChange(updated);
  sendToAllWindows(IPC_CHANNELS.PLUGINS_CHANGED);
  return { ok: true, plugin: scanned };
}

async function installRemote(source: string, kind: 'npm' | 'git'): Promise<PluginAddResult> {
  const result = await registerRemote(source, kind);
  if (result.ok) sendToAllWindows(IPC_CHANNELS.PLUGINS_CHANGED);
  return result;
}

/**
 * 经 pi 包管理器安装到副本根目录下的独立目录 `<root>/<id>` 并登记、扫描服务名；不广播，由调用方决定。
 * 先以 `<root>/.tmp-<uuid>` 为 pi 的 agentDir 安装（与目标同盘，可直接 rename），再把 git 仓库目录或整个 npm 前缀目录
 * （含 node_modules）rename 成 `<root>/<id>`；任一步失败都不登记并删掉已安装的内容，最后删除临时目录。
 */
async function registerRemote(source: string, kind: 'npm' | 'git'): Promise<PluginAddResult> {
  const plugins = getPluginRegistry();
  const duplicate = await plugins.findDuplicate({ source });
  if (duplicate) {
    return {
      ok: false,
      code: 'invalid',
      error: translate('plugins.alreadyRegistered', { name: duplicate.name }),
    };
  }
  const root = pluginCopyRoot();
  await mkdir(root, { recursive: true });
  const tmp = join(root, `.tmp-${randomUUID()}`);
  try {
    const manager = await loadPackageManager(tmp);
    try {
      await manager.install(source);
    } catch (error) {
      return {
        ok: false,
        code: 'failed',
        error: translate('plugins.installFailed', { error: packageManagerError(error, kind) }),
      };
    }
    const installed = manager.getInstalledPath(source, 'user');
    // npm 可能回退到全局 node_modules：不在临时目录内的安装路径不接受
    const from = kind === 'git' ? installed : join(tmp, 'npm');
    if (!installed || !from || !isStrictlyInside(kind === 'git' ? tmp : from, installed)) {
      return { ok: false, code: 'failed', error: translate('plugins.installedPathMissing') };
    }
    const name = await pluginName(installed);
    const target = join(root, await freeCopyDirName(root, await expectedId(name)));
    try {
      await renameWithRetry(from, target);
    } catch (error) {
      return {
        ok: false,
        code: 'failed',
        error: translate('plugins.installFailed', { error: scanWarning(error) }),
      };
    }
    const path = kind === 'git' ? target : join(target, relative(from, installed));
    let added: Awaited<ReturnType<PluginRegistry['add']>>;
    try {
      added = await plugins.add({ name, source, kind, path });
    } catch (error) {
      await discardDir(target);
      throw error;
    }
    if (!added.ok) {
      await discardDir(target);
      return { ok: false, code: 'invalid', error: added.error };
    }
    return { ok: true, plugin: await scanAfterChange(added.plugin) };
  } finally {
    await discardDir(tmp);
  }
}

/** 尽力删除受管目录；删不掉就放进待清理列表，下次启动再删 */
async function discardDir(dir: string): Promise<void> {
  if (await tryRemoveDir(dir)) return;
  await getPluginRegistry()
    .addPendingDelete(dir)
    .catch(() => undefined);
}

/** 稳健删除插件自己的目录（须在受管根目录内）；成功返回 true，失败只记错误码 */
async function tryRemoveDir(dir: string): Promise<boolean> {
  try {
    await removeManagedDir(pluginRoots(), dir);
    return true;
  } catch (error) {
    console.warn(`[plugins] failed to delete a plugin directory: ${scanWarning(error)}`);
    return false;
  }
}

/**
 * 按待清理列表逐条稳健删除：删前重新检查边界，仍是已登记插件目录的跳过并移出；删掉或已不存在的移出列表，
 * 失败的留到下次。日志不带路径。
 */
async function cleanPendingDeletes(): Promise<void> {
  try {
    const plugins = getPluginRegistry();
    const pending = await plugins.listPendingDeletes();
    if (pending.length === 0) return;
    const roots = pluginRoots();
    const inUse = (await plugins.list()).map((entry) => ownDirOf(roots, entry));
    const done: string[] = [];
    for (const path of pending) {
      const dir = ownedPluginDir(roots, path);
      if (!dir || inUse.some((used) => used !== null && !relative(used, dir))) {
        done.push(path);
        continue;
      }
      try {
        await removeManagedDir(roots, dir);
        done.push(path);
      } catch (error) {
        console.warn(`[plugins] pending delete still failing: ${scanWarning(error)}`);
      }
    }
    await plugins.dropPendingDeletes(done);
    const left = pending.length - done.length;
    if (left > 0) console.warn(`[plugins] ${left} pending plugin directories left for next start`);
  } catch (error) {
    console.warn(`[plugins] pending delete cleanup failed: ${scanWarning(error)}`);
  }
}

/** 已登记插件在受管根目录内的自己的目录（link 条目与受管目录外的为 null） */
function ownDirOf(roots: ManagedRoots, plugin: PluginEntry): string | null {
  if (plugin.kind === 'local' && localPluginMode(plugin) !== 'copy') return null;
  const copyDir = copyDirOf(roots.copyRoot, plugin.path);
  if (copyDir) return copyDir;
  return plugin.kind === 'npm' || plugin.kind === 'git'
    ? legacyPluginDir(roots, plugin.kind, plugin.path)
    : null;
}

/**
 * link 插件只删登记，绝不删除用户的目录或文件。copy 插件与新装的 npm / git 插件（登记路径在副本根目录内）
 * 直接稳健删除 `<root>/<dir>`。旧版 npm / git 条目（在 userData/agent 下）先经 pi 卸载，失败时仅当路径在
 * agent/git 或 agent/npm/node_modules 内才稳健删除该插件自己的目录，否则不删任何文件并报错。
 * 目录删不掉（文件被占用等）时登记照删、目录进待清理列表，返回 warning。之后从所有角色的 pluginIds 中移除。
 */
async function removePlugin(id: string): Promise<PluginRemoveResult> {
  const plugins = getPluginRegistry();
  const plugin = await plugins.get(id);
  if (!plugin) return { ok: false, code: 'invalid', error: translate('plugins.notFound') };
  const roots = pluginRoots();
  let leftover: string | null = null;
  const managedDir =
    plugin.kind !== 'local' || localPluginMode(plugin) === 'copy'
      ? copyDirOf(roots.copyRoot, plugin.path)
      : null;
  if (managedDir) {
    if (!(await tryRemoveDir(managedDir))) leftover = managedDir;
  } else if (plugin.kind === 'npm' || plugin.kind === 'git') {
    // 市场插件不在副本根目录内时只删登记；pi remove 会在 agentDir 下删文件：它或登记路径落在原生 pi 目录内时一律不删
    if (refusePiProtectedDelete(agentDir()) || refusePiProtectedDelete(plugin.path)) {
      return {
        ok: false,
        code: 'failed',
        error: translate('plugins.uninstallFailed', { error: 'pi-protected' }),
      };
    }
    const manager = await loadPackageManager(agentDir());
    try {
      await manager.remove(plugin.source);
    } catch (error) {
      const own = legacyPluginDir(roots, plugin.kind, plugin.path);
      if (!own) {
        return {
          ok: false,
          code: 'failed',
          error: translate('plugins.uninstallFailed', {
            error: uninstallError(error, plugin.kind),
          }),
        };
      }
      if (!(await tryRemoveDir(own))) leftover = own;
    }
  }
  await plugins.remove(id);
  if (leftover) {
    await plugins.addPendingDelete(leftover).catch((error: unknown) => {
      console.warn(`[plugins] failed to record pending delete: ${scanWarning(error)}`);
    });
  }
  sendToAllWindows(IPC_CHANNELS.PLUGINS_CHANGED);
  await unbindFromRoles(id);
  return leftover
    ? { ok: true, warning: translate('plugins.removedPending', { name: plugin.name }) }
    : { ok: true };
}

/** pi 卸载的错误：fs 错误只取错误码（其 message 带完整路径），其余走 packageManagerError */
function uninstallError(error: unknown, kind: 'npm' | 'git'): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && code !== 'ENOENT') return code;
  return packageManagerError(error, kind);
}

/**
 * 把已删除的插件从所有角色与 Bot 的 pluginIds 中去掉；有角色改动就广播一次 roles:changed，
 * Bot 通过 update 写回并在有改动时广播 bots:changed。单个目标失败只记 warning，不影响删除结果。
 */
async function unbindFromRoles(id: string): Promise<void> {
  let changed = false;
  try {
    const roles = getRoleStore();
    for (const role of await roles.list()) {
      if (!role.pluginIds?.includes(id)) continue;
      try {
        const result = await roles.save({
          ...role,
          pluginIds: role.pluginIds.filter((pluginId) => pluginId !== id),
        });
        if (result.ok) changed = true;
        else console.warn(`[plugins] failed to unbind ${id} from role ${role.id}`);
      } catch {
        console.warn(`[plugins] failed to unbind ${id} from role ${role.id}`);
      }
    }
  } catch {
    console.warn(`[plugins] failed to list roles while unbinding ${id}`);
  }
  if (changed) sendToAllWindows(IPC_CHANNELS.ROLES_CHANGED);

  const bots = getBotService();
  if (!bots) return;
  try {
    const { bots: botList } = await bots.view();
    for (const bot of botList) {
      if (!bot.config.pluginIds?.includes(id)) continue;
      try {
        const result = await bots.update({
          id: bot.id,
          config: {
            ...bot.config,
            pluginIds: bot.config.pluginIds.filter((pluginId) => pluginId !== id),
          },
        });
        if (!result.ok) {
          console.warn(`[plugins] failed to unbind ${id} from bot ${bot.id}`);
        }
      } catch {
        console.warn(`[plugins] failed to unbind ${id} from bot ${bot.id}`);
      }
    }
  } catch {
    console.warn(`[plugins] failed to list bots while unbinding ${id}`);
  }
}

/** 只接受 `name` 与 `serviceId` 两个键；serviceId 为 null 或 registry id */
function parseProviderMapping(raw: unknown): SetPluginProviderMappingInput | null {
  const record = asRecord(raw);
  if (!record || Object.keys(record).some((key) => key !== 'name' && key !== 'serviceId')) {
    return null;
  }
  const { name, serviceId } = record;
  if (!isPluginProviderName(name)) return null;
  if (serviceId === null) return { name, serviceId: null };
  return isRegistryId(serviceId) ? { name, serviceId } : null;
}

function parseToggle(raw: unknown): { id: string; enabled: boolean } | null {
  const record = asRecord(raw);
  if (!record || Object.keys(record).some((key) => key !== 'id' && key !== 'enabled')) return null;
  const { id, enabled } = record;
  return isRegistryId(id) && typeof enabled === 'boolean' ? { id, enabled } : null;
}

/**
 * 选插件目录或单个扩展文件。macOS 的打开框能同时选文件和目录；Windows / Linux 不行，先问选哪种。
 */
async function pickLocalPlugin(sender: Electron.WebContents): Promise<string | null> {
  const win = BrowserWindow.fromWebContents(sender);
  let properties: OpenDialogOptions['properties'] = ['openFile', 'openDirectory'];
  if (process.platform !== 'darwin') {
    const ask: MessageBoxOptions = {
      type: 'question',
      message: translate('plugins.pickKind'),
      buttons: [
        translate('plugins.pickKindDir'),
        translate('plugins.pickKindFile'),
        translate('common.cancel'),
      ],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    };
    const response = await showAppMessageBox(win, ask);
    if (response === 2) return null;
    properties = response === 0 ? ['openDirectory'] : ['openFile'];
  }
  const options: OpenDialogOptions = {
    title: translate('plugins.pickTitle'),
    buttonLabel: translate('common.add'),
    properties,
    ...(properties.includes('openFile')
      ? {
          filters: [
            { name: translate('plugins.fileFilter'), extensions: [...PLUGIN_FILE_EXTENSIONS] },
          ],
        }
      : {}),
  };
  const result = win
    ? await dialog.showOpenDialog(win, options)
    : await dialog.showOpenDialog(options);
  return result.canceled ? null : (result.filePaths[0] ?? null);
}
