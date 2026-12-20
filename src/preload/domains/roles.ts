import type { Role } from '@fynvra/core';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';
import type {
  RoleInstallPreview,
  RoleInstallStep,
  RoleMarketInstallInput,
  RoleMarketStateView,
  RolePublishCheck,
  RolePublishInput,
  RolePublishOutcome,
} from '@shared/types/roleMarket';

export type RoleListResult = IpcResult<{ roles: Role[] }>;
export type RoleResult = IpcResult<{ role: Role }>;
export type RoleMarketStateResult = IpcResult<{ state: RoleMarketStateView }>;
export type RoleMarketReadmeResult = IpcResult<{ text: string }>;
export type RoleMarketPrepareResult = IpcResult<{ preview: RoleInstallPreview }>;
/** 安装失败时 step 指出停在哪一步；已装好的技能、MCP、插件保留 */
export type RoleMarketInstallResult =
  | { ok: true; role: Role }
  | { ok: false; error: string; step?: RoleInstallStep };
export type RolePublishCheckResult = IpcResult<{ check: RolePublishCheck }>;
/** 失败时 step 指出停在哪一步；可发布检查不通过时带 issues */
export type RolePublishResult = RolePublishOutcome;

export interface RolesApi {
  /** 内置角色在前（builtin: true，可配置），自定义角色按 id 排序 */
  list(): Promise<RoleListResult>;
  get(id: string): Promise<RoleResult>;
  /** 保存角色配置：Main 经 parseRole 校验后写 userData/roles/<id>.json，内置身份按 id 判定 */
  save(role: Role): Promise<RoleResult>;
  /** 删除自定义角色；内置角色拒绝 */
  remove(id: string): Promise<IpcResult>;
  onChanged(callback: () => void): () => void;
  /** 角色市场：缓存里的状态，不发网络请求 */
  marketState(): Promise<RoleMarketStateResult>;
  /** 拉取并验签索引；未开放时不发请求 */
  marketRefresh(input?: { force?: boolean }): Promise<RoleMarketStateResult>;
  marketReadme(input: { marketId: string; version: string }): Promise<RoleMarketReadmeResult>;
  /** 下载并校验角色包，返回安装对话框要展示的内容；不写任何配置 */
  marketPrepare(input: { marketId: string; version: string }): Promise<RoleMarketPrepareResult>;
  /** 安装或更新（本机已装同一市场 id 时）；成功后广播 roles:changed */
  marketInstall(input: RoleMarketInstallInput): Promise<RoleMarketInstallResult>;
  /** 发布前检查：只读本机，不调用 gh / git */
  marketPublishCheck(input: { roleId: string }): Promise<RolePublishCheckResult>;
  /** 发布到市场：用本机 gh 向注册表仓库开 PR；成功后写回角色的 market 并广播 roles:changed */
  marketPublish(input: RolePublishInput): Promise<RolePublishResult>;
}

type Invoker = { invoke<T>(channel: string, ...args: unknown[]): Promise<T> };
type Subscribe = (channel: string, listener: (...args: unknown[]) => void) => () => void;

/** 由 preload/index.ts 注入 ipcRenderer；本文件不 import electron（原因见 domains/providers.ts）。 */
export function createRolesApi(ipc: Invoker, subscribe: Subscribe): RolesApi {
  return {
    list: () => ipc.invoke(IPC_CHANNELS.ROLES_LIST),
    get: (id) => ipc.invoke(IPC_CHANNELS.ROLES_GET, id),
    save: (role) => ipc.invoke(IPC_CHANNELS.ROLES_SAVE, role),
    remove: (id) => ipc.invoke(IPC_CHANNELS.ROLES_REMOVE, id),
    onChanged: (callback) => subscribe(IPC_CHANNELS.ROLES_CHANGED, () => callback()),
    marketState: () => ipc.invoke(IPC_CHANNELS.ROLES_MARKET_STATE),
    marketRefresh: (input) => ipc.invoke(IPC_CHANNELS.ROLES_MARKET_REFRESH, input),
    marketReadme: (input) => ipc.invoke(IPC_CHANNELS.ROLES_MARKET_README, input),
    marketPrepare: (input) => ipc.invoke(IPC_CHANNELS.ROLES_MARKET_PREPARE, input),
    marketInstall: (input) => ipc.invoke(IPC_CHANNELS.ROLES_MARKET_INSTALL, input),
    marketPublishCheck: (input) => ipc.invoke(IPC_CHANNELS.ROLES_MARKET_PUBLISH_CHECK, input),
    marketPublish: (input) => ipc.invoke(IPC_CHANNELS.ROLES_MARKET_PUBLISH, input),
  };
}
