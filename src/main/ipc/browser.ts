import { errorMessage } from '@shared/guards';
import {
  type BrowserDomSnapshot,
  type BrowserStateView,
  parseBrowserActionInput,
  parseBrowserBoundsInput,
  parseBrowserNavigateInput,
  parseBrowserSetOpenInput,
  parseBrowserWorkspaceInput,
} from '@shared/types/browser';
import type { ChatImage } from '@shared/types/chat';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';
import { BrowserWindow, ipcMain } from 'electron';
import { translate } from '../i18n';
import { type BrowserService, createBrowserService } from '../services/browser/browserService';
import {
  createElectronBrowserView,
  openExternalHttpUrl,
  wrapElectronWindow,
} from '../services/browser/electronView';
import {
  createWorkspacePreviewServer,
  type WorkspacePreviewServer,
} from '../services/browser/workspacePreviewServer';
import { sendToAllWindows } from '../windows/createAppWindow';
import { getSettingsFile, onNetworkProxyChanged } from './settings';
import { getWorkspaceService } from './workspaces';

let service: BrowserService | null = null;
let previewServer: WorkspacePreviewServer | null = null;

function getWorkspacePreviewServer(): WorkspacePreviewServer {
  previewServer ??= createWorkspacePreviewServer({
    getWorkspace: (id) => getWorkspaceService().get(id),
  });
  return previewServer;
}

export function getBrowserService(): BrowserService {
  service ??= createBrowserService({
    getProxyConfig: () => getSettingsFile().read().preferences.networkProxy,
    getKeybindingOverrides: () => getSettingsFile().read().preferences.keybindings,
    onStateChanged: (workspaceId, state) =>
      sendToAllWindows(IPC_CHANNELS.BROWSER_CHANGED, { workspaceId, state }),
    onCaptureShortcut: (workspaceId) =>
      sendToAllWindows(IPC_CHANNELS.BROWSER_CAPTURE_SHORTCUT, { workspaceId }),
    openExternal: openExternalHttpUrl,
    getActiveWindow: () => {
      const focused = BrowserWindow.getFocusedWindow();
      const target =
        focused && !focused.isDestroyed()
          ? focused
          : BrowserWindow.getAllWindows().find((win) => !win.isDestroyed());
      return target ? wrapElectronWindow(target) : null;
    },
    createView: createElectronBrowserView,
  });
  return service;
}

export async function openWorkspaceHtmlInBrowser(
  workspaceId: string,
  relativePath: string
): Promise<void> {
  const url = await getWorkspacePreviewServer().resolveEntryUrl(workspaceId, relativePath);
  const res = await getBrowserService().navigate(workspaceId, url);
  if (!res.ok) throw new Error(res.error);
}

export function closeWorkspaceBrowser(workspaceId: string): void {
  service?.closeWorkspace(workspaceId);
  previewServer?.revokeWorkspace(workspaceId);
}

export function disposeAllBrowsers(): void {
  service?.disposeAll();
  void previewServer?.dispose();
  previewServer = null;
}

function ensureWorkspace(workspaceId: string): IpcResult | null {
  return getWorkspaceService().get(workspaceId)
    ? null
    : { ok: false, error: translate('common.workspaceNotFound') };
}

export function registerBrowserHandlers(browser: () => BrowserService = getBrowserService): void {
  onNetworkProxyChanged(() => service?.refreshProxy());

  ipcMain.handle(
    IPC_CHANNELS.BROWSER_STATE,
    (_event, raw: unknown): IpcResult<{ state: BrowserStateView }> => {
      const input = parseBrowserWorkspaceInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      const missing = ensureWorkspace(input.workspaceId);
      if (missing && !missing.ok) return missing;
      try {
        return { ok: true, state: browser().getState(input.workspaceId) };
      } catch (error) {
        return {
          ok: false,
          error: translate('browser.actionFailed', { error: errorMessage(error) }),
        };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.BROWSER_SET_OPEN,
    (_event, raw: unknown): IpcResult<{ state: BrowserStateView }> => {
      const input = parseBrowserSetOpenInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      const missing = ensureWorkspace(input.workspaceId);
      if (missing && !missing.ok) return missing;
      try {
        return { ok: true, state: browser().setOpen(input.workspaceId, input.open) };
      } catch (error) {
        return {
          ok: false,
          error: translate('browser.actionFailed', { error: errorMessage(error) }),
        };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.BROWSER_NAVIGATE,
    async (_event, raw: unknown): Promise<IpcResult<{ state: BrowserStateView }>> => {
      const input = parseBrowserNavigateInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      const missing = ensureWorkspace(input.workspaceId);
      if (missing && !missing.ok) return missing;
      try {
        return await browser().navigate(input.workspaceId, input.url);
      } catch (error) {
        return {
          ok: false,
          error: translate('browser.actionFailed', { error: errorMessage(error) }),
        };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.BROWSER_ACTION,
    async (_event, raw: unknown): Promise<IpcResult<{ state: BrowserStateView }>> => {
      const input = parseBrowserActionInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      const missing = ensureWorkspace(input.workspaceId);
      if (missing && !missing.ok) return missing;
      try {
        return await browser().action(input.workspaceId, input.action);
      } catch (error) {
        return {
          ok: false,
          error: translate('browser.actionFailed', { error: errorMessage(error) }),
        };
      }
    }
  );

  ipcMain.handle(IPC_CHANNELS.BROWSER_SET_BOUNDS, (event, raw: unknown): IpcResult => {
    const input = parseBrowserBoundsInput(raw);
    if (!input) return { ok: false, error: translate('common.invalidArgs') };
    const missing = ensureWorkspace(input.workspaceId);
    if (missing && !missing.ok) return missing;
    try {
      const win = BrowserWindow.fromWebContents(event.sender);
      browser().setBounds({
        workspaceId: input.workspaceId,
        ownerWindow: win ? wrapElectronWindow(win) : null,
        visible: input.visible,
        ...(input.bounds ? { bounds: input.bounds } : {}),
        ...(input.viewport ? { viewport: input.viewport } : {}),
      });
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: translate('browser.actionFailed', { error: errorMessage(error) }),
      };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.BROWSER_CAPTURE,
    async (_event, raw: unknown): Promise<IpcResult<{ image: ChatImage }>> => {
      const input = parseBrowserWorkspaceInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      const missing = ensureWorkspace(input.workspaceId);
      if (missing && !missing.ok) return missing;
      try {
        return await browser().capture(input.workspaceId);
      } catch (error) {
        return {
          ok: false,
          error: translate('browser.actionFailed', { error: errorMessage(error) }),
        };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.BROWSER_SNAPSHOT_DOM,
    async (_event, raw: unknown): Promise<IpcResult<{ snapshot: BrowserDomSnapshot }>> => {
      const input = parseBrowserWorkspaceInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      const missing = ensureWorkspace(input.workspaceId);
      if (missing && !missing.ok) return missing;
      try {
        return await browser().snapshotDom(input.workspaceId);
      } catch (error) {
        return {
          ok: false,
          error: translate('browser.actionFailed', { error: errorMessage(error) }),
        };
      }
    }
  );
}
