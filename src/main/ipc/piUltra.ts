import { statSync } from 'node:fs';
import { asRecord, errorMessage } from '@shared/guards';
import type { PiUltraStatusView } from '@shared/piUltra/types';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';
import { BrowserWindow, dialog, ipcMain, type OpenDialogOptions } from 'electron';
import { translate } from '../i18n';
import { getPiUltraService, setPiUltraChangedListener } from '../services/piUltraProbe';
import { sendToAllWindows } from '../windows/createAppWindow';
import { getAgentHost } from './sessions';

type PiUltraStatusResult = IpcResult<{ status: PiUltraStatusView }>;
type PiUltraPickResult =
  | { ok: true; status: PiUltraStatusView }
  | { ok: false; code?: 'canceled' | 'invalid'; error: string };

function parseStatusInput(raw: unknown): { refresh: boolean; autoLogin: boolean } | null {
  if (raw === undefined) return { refresh: false, autoLogin: false };
  const record = asRecord(raw);
  if (!record) return null;
  for (const key of Object.keys(record)) {
    if (key !== 'refresh' && key !== 'autoLogin') return null;
  }
  if (record.refresh !== undefined && typeof record.refresh !== 'boolean') {
    return null;
  }
  if (record.autoLogin !== undefined && typeof record.autoLogin !== 'boolean') {
    return null;
  }
  return {
    refresh: record.refresh === true,
    autoLogin: record.autoLogin === true,
  };
}

function parsePickInput(raw: unknown): { reset: boolean } | null {
  if (raw === undefined) return { reset: false };
  const record = asRecord(raw);
  if (!record || (record.reset !== undefined && typeof record.reset !== 'boolean')) {
    return null;
  }
  return { reset: record.reset === true };
}

function parseEmptyInput(raw: unknown): boolean {
  if (raw === undefined) return true;
  const record = asRecord(raw);
  return record !== null && Object.keys(record).length === 0;
}

function broadcastPiUltraUpdates(): void {
  getAgentHost().syncPiUltraConfig();
  sendToAllWindows(IPC_CHANNELS.PI_ULTRA_CHANGED);
  sendToAllWindows(IPC_CHANNELS.PROVIDERS_CHANGED);
}

/** 注册 Google AI Ultra (Pi CLI) 的状态检测、一键登录与可执行文件选择 IPC handler */
export function registerPiUltraHandlers(): void {
  setPiUltraChangedListener(broadcastPiUltraUpdates);
  ipcMain.handle(
    IPC_CHANNELS.PI_ULTRA_STATUS,
    async (_event, raw: unknown): Promise<PiUltraStatusResult> => {
      const input = parseStatusInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      try {
        const status = await getPiUltraService().status({
          refresh: input.refresh,
          autoLogin: input.autoLogin,
        });
        if (input.refresh) broadcastPiUltraUpdates();
        return { ok: true, status };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PI_ULTRA_PICK_BINARY,
    async (event, raw: unknown): Promise<PiUltraPickResult> => {
      const input = parsePickInput(raw);
      if (!input) return { ok: false, code: 'invalid', error: translate('common.invalidArgs') };
      try {
        if (input.reset) {
          const status = await getPiUltraService().setCustomBinaryPath(undefined);
          sendToAllWindows(IPC_CHANNELS.SETTINGS_CHANGED);
          broadcastPiUltraUpdates();
          return { ok: true, status };
        }

        const options: OpenDialogOptions = {
          title: translate('piUltra.pickBinary'),
          properties: ['openFile'],
          ...(process.platform === 'win32'
            ? {
                filters: [
                  {
                    name: translate('piUltra.executableFilter'),
                    extensions: ['exe', 'cmd', 'bat'],
                  },
                  { name: 'All Files', extensions: ['*'] },
                ],
              }
            : {}),
        };
        const win = BrowserWindow.fromWebContents(event.sender);
        const picked = win
          ? await dialog.showOpenDialog(win, options)
          : await dialog.showOpenDialog(options);
        const filePath = picked.filePaths[0];
        if (picked.canceled || !filePath) {
          return { ok: false, code: 'canceled', error: translate('common.canceled') };
        }

        let isFile = false;
        try {
          isFile = statSync(filePath).isFile();
        } catch {
          isFile = false;
        }
        if (!isFile) {
          return { ok: false, code: 'invalid', error: translate('piUltra.invalidBinary') };
        }

        const status = await getPiUltraService().setCustomBinaryPath(filePath);
        sendToAllWindows(IPC_CHANNELS.SETTINGS_CHANGED);
        broadcastPiUltraUpdates();
        return { ok: true, status };
      } catch (err) {
        return { ok: false, code: 'invalid', error: errorMessage(err) };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PI_ULTRA_LOGIN,
    async (_event, raw: unknown): Promise<PiUltraStatusResult> => {
      if (!parseEmptyInput(raw)) return { ok: false, error: translate('common.invalidArgs') };
      try {
        const status = await getPiUltraService().startLogin();
        return { ok: true, status };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.PI_ULTRA_CANCEL_LOGIN,
    async (_event, raw: unknown): Promise<PiUltraStatusResult> => {
      if (!parseEmptyInput(raw)) return { ok: false, error: translate('common.invalidArgs') };
      try {
        const status = await getPiUltraService().cancelLogin();
        return { ok: true, status };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    }
  );
}
