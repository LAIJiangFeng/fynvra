import { statSync } from 'node:fs';
import type { AgyStatusView } from '@shared/agy/types';
import { asRecord, errorMessage } from '@shared/guards';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';
import { BrowserWindow, dialog, ipcMain, type OpenDialogOptions } from 'electron';
import { translate } from '../i18n';
import { getAgyService } from '../services/agyProbe';
import { sendToAllWindows } from '../windows/createAppWindow';
import { getAgentHost } from './sessions';

type AgyStatusResult = IpcResult<{ status: AgyStatusView }>;
type AgyPickResult =
  | { ok: true; status: AgyStatusView }
  | { ok: false; code?: 'canceled' | 'invalid'; error: string };

function parseStatusInput(raw: unknown): { refresh: boolean } | null {
  if (raw === undefined) return { refresh: false };
  const record = asRecord(raw);
  if (!record || (record.refresh !== undefined && typeof record.refresh !== 'boolean')) {
    return null;
  }
  return { refresh: record.refresh === true };
}

function parsePickInput(raw: unknown): { reset: boolean } | null {
  if (raw === undefined) return { reset: false };
  const record = asRecord(raw);
  if (!record || (record.reset !== undefined && typeof record.reset !== 'boolean')) {
    return null;
  }
  return { reset: record.reset === true };
}

function broadcastAgyUpdates(): void {
  getAgentHost().syncAgyConfig();
  sendToAllWindows(IPC_CHANNELS.AGY_CHANGED);
  sendToAllWindows(IPC_CHANNELS.PROVIDERS_CHANGED);
}

export function registerAgyHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.AGY_STATUS,
    async (_event, raw: unknown): Promise<AgyStatusResult> => {
      const input = parseStatusInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      try {
        const status = await getAgyService().status({ refresh: input.refresh });
        if (input.refresh) broadcastAgyUpdates();
        return { ok: true, status };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.AGY_PICK_BINARY,
    async (event, raw: unknown): Promise<AgyPickResult> => {
      const input = parsePickInput(raw);
      if (!input) return { ok: false, code: 'invalid', error: translate('common.invalidArgs') };
      try {
        if (input.reset) {
          const status = await getAgyService().setCustomBinaryPath(undefined);
          sendToAllWindows(IPC_CHANNELS.SETTINGS_CHANGED);
          broadcastAgyUpdates();
          return { ok: true, status };
        }

        const options: OpenDialogOptions = {
          properties: ['openFile'],
          ...(process.platform === 'win32'
            ? {
                filters: [
                  { name: 'Executable', extensions: ['exe', 'cmd'] },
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
          return { ok: false, code: 'invalid', error: translate('agy.invalidBinary') };
        }

        const status = await getAgyService().setCustomBinaryPath(filePath);
        sendToAllWindows(IPC_CHANNELS.SETTINGS_CHANGED);
        broadcastAgyUpdates();
        return { ok: true, status };
      } catch (error) {
        return { ok: false, code: 'invalid', error: errorMessage(error) };
      }
    }
  );
}
