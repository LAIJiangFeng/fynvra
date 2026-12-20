import type { Role } from '@fynvra/core';
import { errorMessage } from '@shared/guards';
import type { IpcResult } from '@shared/types/ipc';
import type {
  RoleMarketInstallInput,
  RoleMarketStateView,
  RolePublishInput,
} from '@shared/types/roleMarket';
import { create } from 'zustand';
import type {
  RoleMarketInstallResult,
  RoleMarketPrepareResult,
  RoleMarketReadmeResult,
  RolePublishCheckResult,
  RolePublishResult,
  RoleResult,
} from '../../preload/domains/roles';

export interface RolesState {
  /** 内置角色在前（builtin: true，可配置），自定义角色按 id 排序 */
  roles: Role[];
  loaded: boolean;
  error: string | null;
  /** 角色市场状态；null = 还没读过 */
  market: RoleMarketStateView | null;
  /** 读取 / 刷新市场的调用本身失败（IPC 错误） */
  marketError: string | null;
  marketRefreshing: boolean;
  refresh(): Promise<void>;
  /** 新建或覆盖角色配置，落盘到 userData/roles/<id>.json */
  save(role: Role): Promise<RoleResult>;
  remove(id: string): Promise<IpcResult>;
  /** 读缓存的市场状态（不发网络请求） */
  loadMarket(): Promise<void>;
  refreshMarket(force: boolean): Promise<void>;
  marketReadme(marketId: string, version: string): Promise<RoleMarketReadmeResult>;
  marketPrepare(marketId: string, version: string): Promise<RoleMarketPrepareResult>;
  /** 安装或更新；成功后重读市场状态（已安装标记会变） */
  marketInstall(input: RoleMarketInstallInput): Promise<RoleMarketInstallResult>;
  /** 发布前检查（只读本机） */
  marketPublishCheck(roleId: string): Promise<RolePublishCheckResult>;
  /** 发布到市场；成功后 Main 写回 market 并广播 roles:changed */
  marketPublish(input: RolePublishInput): Promise<RolePublishResult>;
}

const api = window.fynvra.roles;

async function safely<T>(call: () => Promise<T>): Promise<T | { ok: false; error: string }> {
  try {
    return await call();
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

export const useRolesStore = create<RolesState>()((set, get) => ({
  roles: [],
  loaded: false,
  error: null,
  market: null,
  marketError: null,
  marketRefreshing: false,

  async refresh() {
    const result = await safely(() => api.list());
    set(
      result.ok
        ? { roles: result.roles, loaded: true, error: null }
        : { loaded: true, error: result.error }
    );
  },

  async save(role) {
    const result = await safely(() => api.save(role));
    if (result.ok) await get().refresh();
    return result;
  },

  async remove(id) {
    const result = await safely(() => api.remove(id));
    if (result.ok) await get().refresh();
    return result;
  },

  async loadMarket() {
    const result = await safely(() => api.marketState());
    set(result.ok ? { market: result.state, marketError: null } : { marketError: result.error });
  },

  async refreshMarket(force) {
    set({ marketRefreshing: true });
    const result = await safely(() => api.marketRefresh({ force }));
    set(
      result.ok
        ? { market: result.state, marketError: null, marketRefreshing: false }
        : { marketError: result.error, marketRefreshing: false }
    );
  },

  marketReadme: (marketId, version) => safely(() => api.marketReadme({ marketId, version })),

  marketPrepare: (marketId, version) => safely(() => api.marketPrepare({ marketId, version })),

  async marketInstall(input) {
    const result = await safely(() => api.marketInstall(input));
    if (result.ok) await get().loadMarket();
    return result;
  },

  marketPublishCheck: (roleId) => safely(() => api.marketPublishCheck({ roleId })),

  marketPublish: (input) => safely(() => api.marketPublish(input)),
}));

api.onChanged(() => {
  void useRolesStore.getState().refresh();
});
void useRolesStore.getState().refresh();
