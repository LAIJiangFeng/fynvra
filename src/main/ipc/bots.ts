// Bot 的 IPC（领域 bots，ARCHITECTURE §7.17）。入参一律从 unknown 收窄、拒绝多余键；Renderer 只传 id 与简单字段。
// 会话的 bot 归属只由 Bot 服务在 Main 内写入，这里没有任何能写它的入口。
import { errorMessage } from '@shared/guards';
import {
  type BotsView,
  isEmptyBotsArgs,
  parseBotChatActiveInput,
  parseBotChatRefInput,
  parseBotCreateInput,
  parseBotIdInput,
  parseBotUpdateInput,
} from '@shared/types/bots';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';
import { ipcMain, shell } from 'electron';
import { translate } from '../i18n';
import { getBotService } from '../services/bots/instance';
import type { BotService } from '../services/bots/service';

type Handler = (raw: unknown) => Promise<unknown>;

/** handler 表（channel → handler），服务与打开目录器可注入便于测试 */
export function createBotHandlers(
  service: () => BotService | undefined = getBotService,
  openPath: (target: string) => Promise<string> = (target) => shell.openPath(target)
): Record<string, Handler> {
  const invalid = async () => ({ ok: false as const, error: translate('bots.invalid') });
  /** 收窄通过后交给服务；服务未接线或抛错时返回可读错误 */
  const handle =
    <P>(
      parse: (raw: unknown) => P | null,
      run: (bots: BotService, input: P) => Promise<IpcResult>
    ) =>
    async (raw: unknown) => {
      const input = parse(raw);
      if (input === null) return invalid();
      const bots = service();
      if (!bots) return { ok: false, error: 'bot service is not available' };
      try {
        return await run(bots, input);
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    };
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
    [IPC_CHANNELS.BOTS_ALLOW_CANDIDATE]: handle(parseBotChatRefInput, (bots, ref) =>
      bots.allowCandidate(ref)
    ),
    [IPC_CHANNELS.BOTS_IGNORE_CANDIDATE]: handle(parseBotChatRefInput, (bots, ref) =>
      bots.ignoreCandidate(ref)
    ),
    [IPC_CHANNELS.BOTS_SET_CHAT_ACTIVE]: handle(parseBotChatActiveInput, (bots, input) =>
      bots.setChatActive(input)
    ),
    [IPC_CHANNELS.BOTS_REMOVE_CHAT]: handle(parseBotChatRefInput, (bots, ref) =>
      bots.removeChat(ref)
    ),
    [IPC_CHANNELS.BOTS_OPEN_SESSION]: handle(parseBotIdInput, (bots, { id }) =>
      bots.openSession(id)
    ),
    [IPC_CHANNELS.BOTS_NEW_SESSION]: handle(parseBotIdInput, (bots, { id }) => bots.newSession(id)),
    [IPC_CHANNELS.BOTS_OPEN_KNOWLEDGE]: handle(parseBotIdInput, async (bots, { id }) => {
      const prepared = await bots.prepareKnowledgeDir(id);
      if (!prepared.ok) return prepared;
      const error = await openPath(prepared.path);
      return error
        ? { ok: false, error: translate('bots.knowledgeOpenFailed', { error }) }
        : { ok: true };
    }),
  };
}

export function registerBotHandlers(): void {
  for (const [channel, handler] of Object.entries(createBotHandlers())) {
    ipcMain.handle(channel, (_event, raw: unknown) => handler(raw));
  }
}
