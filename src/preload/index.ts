import { IPC_CHANNELS } from '@shared/types/ipc';
import { contextBridge, ipcRenderer } from 'electron';
import { createAgyApi } from './domains/agy';
import { createAppDialogApi } from './domains/appDialog';
import { createAppPluginsApi } from './domains/appPlugins';
import { createBotsApi } from './domains/bots';
import { createBrowserApi } from './domains/browser';
import { createFilesApi } from './domains/files';
import { createGitApi } from './domains/git';
import { createInstructionsApi } from './domains/instructions';
import { createMcpApi } from './domains/mcp';
import { createMemoryApi } from './domains/memory';
import { createNotificationsApi } from './domains/notifications';
import { createOrchestrationApi } from './domains/orchestration';
import { createPiUltraApi } from './domains/piUltra';
import { createPluginsApi } from './domains/plugins';
import { createProvidersApi } from './domains/providers';
import { createRolesApi } from './domains/roles';
import { createSessionsApi } from './domains/sessions';
import { createSettingsApi } from './domains/settings';
import { createSkillsApi } from './domains/skills';
import { createTerminalsApi } from './domains/terminals';
import { createUpdatesApi } from './domains/updates';
import { createUsageApi } from './domains/usage';
import { createWorkflowsApi } from './domains/workflows';
import { createWorkspacesApi } from './domains/workspaces';
import { createWorkspaceUiApi } from './domains/workspaceUi';
import type { FynvraApi, Unsubscribe } from './types';

/** 订阅 Main 推送。回调拿不到 IpcRendererEvent：它的 sender 能反向调用任意通道。 */
function subscribe(channel: string, listener: (...args: unknown[]) => void): Unsubscribe {
  const handler = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => listener(...args);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

const api: FynvraApi = {
  appDialog: createAppDialogApi(ipcRenderer, subscribe),
  updates: createUpdatesApi(ipcRenderer, subscribe),
  settings: createSettingsApi(ipcRenderer, subscribe),
  git: createGitApi(ipcRenderer),
  workspaceUi: createWorkspaceUiApi(ipcRenderer, subscribe),
  workspaces: createWorkspacesApi(ipcRenderer, subscribe),
  orchestration: createOrchestrationApi(ipcRenderer),
  files: createFilesApi(ipcRenderer),
  terminals: createTerminalsApi(ipcRenderer, subscribe),
  window: {
    platform: process.platform,
    minimize: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MINIMIZE),
    toggleMaximize: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_TOGGLE_MAXIMIZE),
    close: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CLOSE),
    respondClose: (action) => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_RESPOND_CLOSE, action),
    onCloseRequested: (callback) =>
      subscribe(IPC_CHANNELS.WINDOW_CLOSE_REQUESTED, () => callback()),
    isMaximized: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_MAXIMIZED),
    onMaximizedChange: (callback) =>
      subscribe(IPC_CHANNELS.WINDOW_MAXIMIZED_CHANGED, (maximized) => callback(maximized === true)),
  },
  sessions: createSessionsApi({
    invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
    subscribe,
  }),
  providers: createProvidersApi(ipcRenderer, subscribe),
  agy: createAgyApi(ipcRenderer, subscribe),
  piUltra: createPiUltraApi(ipcRenderer, subscribe),
  browser: createBrowserApi(ipcRenderer, subscribe),
  roles: createRolesApi(ipcRenderer, subscribe),
  workflows: createWorkflowsApi(ipcRenderer),
  skills: createSkillsApi(ipcRenderer, subscribe),
  instructions: createInstructionsApi(ipcRenderer, subscribe),
  mcp: createMcpApi(ipcRenderer, subscribe),
  memory: createMemoryApi(ipcRenderer, subscribe),
  plugins: createPluginsApi(ipcRenderer, subscribe),
  appPlugins: createAppPluginsApi(ipcRenderer, subscribe),
  notifications: createNotificationsApi(ipcRenderer, subscribe),
  usage: createUsageApi(ipcRenderer),
  bots: createBotsApi(ipcRenderer, subscribe),
};

contextBridge.exposeInMainWorld('fynvra', api);
