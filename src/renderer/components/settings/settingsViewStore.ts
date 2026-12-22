import { create } from 'zustand';

export const SETTINGS_SECTIONS = [
  'general',
  'chat',
  'appearance',
  'notifications',
  'keybindings',
  'usage',
  'providers',
  'roles',
  'bots',
  'workflows',
  'instructions',
  'skills',
  'memory',
  'mcp',
  'plugins',
  'git',
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export function isSettingsSection(value: unknown): value is SettingsSection {
  return typeof value === 'string' && (SETTINGS_SECTIONS as readonly string[]).includes(value);
}

export type PendingPluginTarget =
  | { kind: 'market' }
  | { kind: 'app'; pluginId: string; settings?: boolean };

export interface PendingBotTarget {
  botId: string;
  tab: 'config';
}

interface SettingsViewState {
  open: boolean;
  section: SettingsSection;
  /** 等 git 装好后要接着初始化的工作区 id；离开设置即清空 */
  pendingGitInit: string | null;
  /** 从其他设置页跳转过来时待打开的市场页签或插件详情；处理或离开设置即清空 */
  pendingPluginTarget: PendingPluginTarget | null;
  /** 新建空白 Bot 或从侧栏菜单跳转时待定位的 Bot 与页签；消费后即清空 */
  pendingBotTarget: PendingBotTarget | null;
  show(section?: SettingsSection): void;
  close(): void;
  toggle(): void;
  setSection(section: SettingsSection): void;
  showGitInstall(workspaceId: string): void;
  showPluginsMarket(): void;
  showPluginConfig(pluginId: string): void;
  clearPendingPluginTarget(): void;
  showBotConfig(botId: string): void;
  clearPendingBotTarget(): void;
}

/** 设置视图的开关与当前分组：纯界面状态，不持久化。 */
export const useSettingsViewStore = create<SettingsViewState>()((set) => ({
  open: false,
  section: 'providers',
  show: (section) => set((state) => ({ open: true, section: section ?? state.section })),
  pendingGitInit: null,
  pendingPluginTarget: null,
  pendingBotTarget: null,
  close: () =>
    set({ open: false, pendingGitInit: null, pendingPluginTarget: null, pendingBotTarget: null }),
  toggle: () =>
    set((state) =>
      state.open
        ? { open: false, pendingGitInit: null, pendingPluginTarget: null, pendingBotTarget: null }
        : { open: true }
    ),
  setSection: (section) => set({ section }),
  showGitInstall: (workspaceId) => set({ open: true, section: 'git', pendingGitInit: workspaceId }),
  showPluginsMarket: () =>
    set({ open: true, section: 'plugins', pendingPluginTarget: { kind: 'market' } }),
  showPluginConfig: (pluginId) =>
    set({
      open: true,
      section: 'plugins',
      pendingPluginTarget: { kind: 'app', pluginId, settings: true },
    }),
  clearPendingPluginTarget: () => set({ pendingPluginTarget: null }),
  showBotConfig: (botId) =>
    set({ open: true, section: 'bots', pendingBotTarget: { botId, tab: 'config' } }),
  clearPendingBotTarget: () => set({ pendingBotTarget: null }),
}));
