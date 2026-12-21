// Bot 的 IPC（领域 bots，ARCHITECTURE §7.17）。入参一律从 unknown 收窄、拒绝多余键；Renderer 只传 id 与简单字段。
// 会话的 bot 归属只由 Bot 服务在 Main 内写入，这里没有任何能写它的入口。
import type { BotSchedule } from '@fynvra/core';
import { errorMessage } from '@shared/guards';
import {
  type BotsView,
  isEmptyBotsArgs,
  parseBotAllowCandidateInput,
  parseBotChatBotInput,
  parseBotChatRefInput,
  parseBotCreateInput,
  parseBotDefaultInput,
  parseBotIdInput,
  parseBotScheduleIdInput,
  parseBotScheduleSaveInput,
  parseBotSchedulesListInput,
  parseBotUpdateInput,
} from '@shared/types/bots';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';
import { BrowserWindow, dialog, ipcMain, type OpenDialogOptions, shell } from 'electron';
import { translate } from '../i18n';
import { getBotScheduler, getBotService } from '../services/bots/instance';
import type { BotScheduler } from '../services/bots/scheduler';
import type { BotService } from '../services/bots/service';

type Handler = (raw: unknown, sender?: Electron.WebContents) => Promise<unknown>;

export type PickBotKnowledgeDir = (
  defaultPath: string,
  sender?: Electron.WebContents
) => Promise<string | null>;

const defaultPickDir =
  (titleKey: 'bots.pickKnowledgeDir' | 'bots.pickWorkDir'): PickBotKnowledgeDir =>
  async (defaultPath, sender) => {
    const options: OpenDialogOptions = {
      title: translate(titleKey),
      buttonLabel: translate('common.choose'),
      properties: ['openDirectory', 'createDirectory'],
      defaultPath,
    };
    const win = sender ? BrowserWindow.fromWebContents(sender) : null;
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  };

const defaultPickKnowledgeDir = defaultPickDir('bots.pickKnowledgeDir');
const defaultPickWorkDir = defaultPickDir('bots.pickWorkDir');

/** handler 表（channel → handler），服务、调度器、打开目录器与目录选择器可注入便于测试 */
export function createBotHandlers(
  service: () => BotService | undefined = getBotService,
  scheduler: () => BotScheduler | undefined = getBotScheduler,
  openPath: (target: string) => Promise<string> = (target) => shell.openPath(target),
  pickKnowledgeDir: PickBotKnowledgeDir = defaultPickKnowledgeDir,
  pickWorkDir: PickBotKnowledgeDir = defaultPickWorkDir
): Record<string, Handler> {
  const invalid = async () => ({ ok: false as const, error: translate('bots.invalid') });
  /** 收窄通过后交给目标服务；服务未接线或抛错时返回可读错误 */
  const handleWith =
    <T, P>(
      target: () => T | undefined,
      unavailable: string,
      parse: (raw: unknown) => P | null,
      run: (instance: T, input: P, sender?: Electron.WebContents) => Promise<IpcResult>
    ) =>
    async (raw: unknown, sender?: Electron.WebContents) => {
      const input = parse(raw);
      if (input === null) return invalid();
      const instance = target();
      if (!instance) return { ok: false, error: unavailable };
      try {
        return await run(instance, input, sender);
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    };
  const handle = <P>(
    parse: (raw: unknown) => P | null,
    run: (bots: BotService, input: P, sender?: Electron.WebContents) => Promise<IpcResult>
  ) => handleWith(service, 'bot service is not available', parse, run);
  const handleSchedule = <P>(
    parse: (raw: unknown) => P | null,
    run: (botScheduler: BotScheduler, input: P) => Promise<IpcResult>
  ) => handleWith(scheduler, 'bot scheduler is not available', parse, run);
  const empty = (raw: unknown) => (isEmptyBotsArgs(raw) ? {} : null);

  return {
    [IPC_CHANNELS.BOTS_LIST]: handle(
      empty,
      async (bots): Promise<IpcResult<{ view: BotsView }>> => ({
        ok: true,
        view: await bots.view(),
      })
    ),
    [IPC_CHANNELS.BOTS_CREATE]: handle(parseBotCreateInput, (bots, input) => bots.create(input)),
    [IPC_CHANNELS.BOTS_UPDATE]: handle(parseBotUpdateInput, (bots, input) => bots.update(input)),
    [IPC_CHANNELS.BOTS_REMOVE]: handle(parseBotIdInput, (bots, { id }) => bots.remove(id)),
    [IPC_CHANNELS.BOTS_SET_DEFAULT]: handle(parseBotDefaultInput, (bots, { id }) =>
      bots.setDefault(id)
    ),
    [IPC_CHANNELS.BOTS_ALLOW_CANDIDATE]: handle(parseBotAllowCandidateInput, (bots, input) =>
      bots.allowCandidate(input)
    ),
    [IPC_CHANNELS.BOTS_IGNORE_CANDIDATE]: handle(parseBotChatRefInput, (bots, ref) =>
      bots.ignoreCandidate(ref)
    ),
    [IPC_CHANNELS.BOTS_SET_CHAT_BOT]: handle(parseBotChatBotInput, (bots, input) =>
      bots.setChatBot(input)
    ),
    [IPC_CHANNELS.BOTS_REMOVE_CHAT]: handle(parseBotChatRefInput, (bots, ref) =>
      bots.removeChat(ref)
    ),
    [IPC_CHANNELS.BOTS_OPEN_SESSION]: handle(parseBotIdInput, (bots, { id }) =>
      bots.openSession(id)
    ),
    [IPC_CHANNELS.BOTS_NEW_SESSION]: handle(parseBotIdInput, (bots, { id }) => bots.newSession(id)),
    [IPC_CHANNELS.BOTS_CHOOSE_WORK_DIR]: handle(parseBotIdInput, (bots, { id }, sender) =>
      bots.chooseWorkDir(id, (defaultPath) => pickWorkDir(defaultPath, sender))
    ),
    [IPC_CHANNELS.BOTS_RESET_WORK_DIR]: handle(parseBotIdInput, (bots, { id }) =>
      bots.resetWorkDir(id)
    ),
    [IPC_CHANNELS.BOTS_OPEN_KNOWLEDGE]: handle(parseBotIdInput, async (bots, { id }) => {
      const prepared = await bots.prepareKnowledgeDir(id);
      if (!prepared.ok) return prepared;
      const error = await openPath(prepared.path);
      return error
        ? { ok: false, error: translate('bots.knowledgeOpenFailed', { error }) }
        : { ok: true };
    }),
    [IPC_CHANNELS.BOTS_CHOOSE_KNOWLEDGE_DIR]: handle(parseBotIdInput, (bots, { id }, sender) =>
      bots.chooseKnowledgeDir(id, (defaultPath) => pickKnowledgeDir(defaultPath, sender))
    ),
    [IPC_CHANNELS.BOTS_RESET_KNOWLEDGE_DIR]: handle(parseBotIdInput, (bots, { id }) =>
      bots.resetKnowledgeDir(id)
    ),
    [IPC_CHANNELS.BOTS_SCHEDULES_LIST]: handleSchedule(
      parseBotSchedulesListInput,
      async (botScheduler, { botId }): Promise<IpcResult<{ schedules: BotSchedule[] }>> => ({
        ok: true,
        schedules: await botScheduler.list(botId),
      })
    ),
    [IPC_CHANNELS.BOTS_SCHEDULE_SAVE]: handleSchedule(
      parseBotScheduleSaveInput,
      (botScheduler, input) => botScheduler.save(input)
    ),
    [IPC_CHANNELS.BOTS_SCHEDULE_REMOVE]: handleSchedule(
      parseBotScheduleIdInput,
      (botScheduler, { id }) => botScheduler.remove(id)
    ),
    [IPC_CHANNELS.BOTS_SCHEDULE_RUN_NOW]: handleSchedule(
      parseBotScheduleIdInput,
      (botScheduler, { id }) => botScheduler.runNow(id)
    ),
  };
}

export function registerBotHandlers(): void {
  for (const [channel, handler] of Object.entries(createBotHandlers())) {
    ipcMain.handle(channel, (event, raw: unknown) => handler(raw, event.sender));
  }
}
