import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { errorMessage } from '@shared/guards';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';
import { parseTtsUpdateInput, type TtsAudioPayload, type TtsSettingsView } from '@shared/types/tts';
import { app, BrowserWindow, ipcMain, net } from 'electron';
import { translate } from '../i18n';
import type { AgentHostService } from '../services/agentHost/agentHost';
import { createAutoAnnouncer } from '../services/tts/autoAnnouncer';
import { type FishFetch, synthesizeFishSpeech } from '../services/tts/fishTtsClient';
import { createTtsStore, type TtsStore } from '../services/tts/ttsStore';
import { sendToAllWindows, sendToWindow } from '../windows/createAppWindow';
import { getAgentHost } from './sessions';

let store: TtsStore | null = null;

/** Main 唯一的 userData/tts.json 存储句柄 */
export function getTtsStore(): TtsStore {
  store ??= createTtsStore({ filePath: join(app.getPath('userData'), 'tts.json') });
  return store;
}

export interface TtsHandlerDeps {
  store(): TtsStore;
  host(): Pick<AgentHostService, 'get' | 'observe'>;
  fetch?: FishFetch;
}

/** 仅向单个存活窗口推送音频（优先聚焦窗口，否则第一个未销毁窗口），避免多窗口重音 */
function pickSingleWindow(): BrowserWindow | undefined {
  const focused = BrowserWindow.getFocusedWindow?.();
  if (focused && !focused.isDestroyed() && !focused.webContents.isDestroyed()) {
    return focused;
  }
  return BrowserWindow.getAllWindows().find(
    (win) => !win.isDestroyed() && !win.webContents.isDestroyed()
  );
}

/** 注册 `tts:*` IPC handler 并接上会话自动语音播报 */
export function registerTtsHandlers(
  deps: TtsHandlerDeps = { store: getTtsStore, host: getAgentHost }
): void {
  const fetchFn: FishFetch = deps.fetch ?? ((url, init) => net.fetch(url, init));
  const ttsStore = deps.store();

  const announcer = createAutoAnnouncer({
    settings: () => ttsStore.read(),
    session: (sessionId) => deps.host().get(sessionId),
    synthesize: (input) => synthesizeFishSpeech({ ...input, fetch: fetchFn }),
    onAudio: (payload) => {
      const target = pickSingleWindow();
      if (target) sendToWindow(target, IPC_CHANNELS.TTS_AUDIO, payload);
    },
    onError: (error) => {
      const target = pickSingleWindow();
      if (target) sendToWindow(target, IPC_CHANNELS.TTS_ERROR, error);
    },
  });

  const unsubscribe = deps.host().observe({
    event: (envelope) => announcer.sessionEvent(envelope),
  });

  ipcMain.handle(
    IPC_CHANNELS.TTS_GET,
    (_event, ...args: unknown[]): IpcResult<{ settings: TtsSettingsView }> => {
      if (args.length > 0) return { ok: false, error: translate('common.invalidArgs') };
      try {
        return { ok: true, settings: ttsStore.toTtsSettingsView() };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.TTS_UPDATE,
    (_event, raw: unknown, ...rest: unknown[]): IpcResult<{ settings: TtsSettingsView }> => {
      if (rest.length > 0) return { ok: false, error: translate('common.invalidArgs') };
      const input = parseTtsUpdateInput(raw);
      if (!input) return { ok: false, error: translate('common.invalidArgs') };
      try {
        ttsStore.update(input);
        sendToAllWindows(IPC_CHANNELS.TTS_CHANGED);
        if (input.enabled === false || input.apiKey === null || input.apiKey === '') {
          announcer.stop();
          sendToAllWindows(IPC_CHANNELS.TTS_STOPPED);
        }
        return { ok: true, settings: ttsStore.toTtsSettingsView() };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.TTS_TEST,
    async (_event, ...args: unknown[]): Promise<IpcResult<{ audio: TtsAudioPayload }>> => {
      if (args.length > 0) return { ok: false, error: translate('common.invalidArgs') };
      try {
        const current = ttsStore.read();
        if (!current.apiKey) {
          return { ok: false, error: translate('tts.noApiKey') };
        }
        // 试听前先取消在途自动播报并广播停止，保证单一声源
        const signal = announcer.acquireSignal();
        sendToAllWindows(IPC_CHANNELS.TTS_STOPPED);

        const result = await synthesizeFishSpeech({
          fetch: fetchFn,
          apiKey: current.apiKey,
          model: current.model,
          ...(current.referenceId ? { referenceId: current.referenceId } : {}),
          text: translate('tts.testSample'),
          signal,
        });
        if (!result.ok) {
          return { ok: false, error: result.error };
        }
        return {
          ok: true,
          audio: {
            id: randomUUID(),
            audio: result.audio,
            mimeType: 'audio/mpeg',
          },
        };
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    }
  );

  ipcMain.handle(IPC_CHANNELS.TTS_STOP, (_event, ...args: unknown[]): IpcResult => {
    if (args.length > 0) return { ok: false, error: translate('common.invalidArgs') };
    announcer.stop();
    sendToAllWindows(IPC_CHANNELS.TTS_STOPPED);
    return { ok: true };
  });

  app.on('before-quit', () => {
    unsubscribe();
    announcer.dispose();
  });
}
