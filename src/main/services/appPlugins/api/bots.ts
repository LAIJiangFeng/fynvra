// 连接器 API（ARCHITECTURE §7.17）：全部需要 bot 权限。插件只收发消息，群消息由内置小助理处理（services/bots）。
import { asRecord } from '@shared/guards';
import type { BotInboundMessage, ChannelAttachment } from '@shared/types/appPluginApi';
import { MAX_BOT_STATUS_ERROR_CHARS } from '@shared/types/bots';
// 只引类型：服务模块经附件解析间接引用 runtime → 本方法表，运行时引用会成环
import type { BotService } from '../../bots/service';
import { type ApiContext, type ApiMethod, defineMethod } from './types';

export const MAX_INBOUND_BYTES = 64 * 1024;
const MAX_ID_CHARS = 200;
const MAX_LABEL_CHARS = 200;
const MAX_ATTACHMENTS = 20;
const MAX_ATTACHMENT_NAME_CHARS = 200;
const ATTACHMENT_FILE = /^[A-Za-z0-9._-]{1,128}$/;

export interface BotApiDeps {
  /** Bot 服务；Main 接线完成前为 undefined（调用失败） */
  bots?(): BotService | undefined;
}

/** 对象且只含给定键 */
function only(raw: unknown, keys: readonly string[]): Record<string, unknown> | null {
  const record = asRecord(raw);
  return record && Object.keys(record).every((key) => keys.includes(key)) ? record : null;
}

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= MAX_ID_CHARS;

const isLabel = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_LABEL_CHARS;

const withinBytes = (text: string, max: number) => new TextEncoder().encode(text).length <= max;

function service(ctx: ApiContext): BotService {
  const bots = ctx.deps.bots?.();
  if (!bots) throw new Error('bot service is not available');
  return bots;
}

/** 附件规则同 channel.prompt：最多 20 个，file 是 attachments/ 下的纯文件名，name 去掉路径与控制字符 */
function parseAttachments(raw: unknown): ChannelAttachment[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_ATTACHMENTS) return null;
  const items: ChannelAttachment[] = [];
  for (const item of raw) {
    const record = only(item, ['file', 'name']);
    const file = record?.file;
    const name = record?.name;
    if (typeof file !== 'string' || !ATTACHMENT_FILE.test(file) || file.includes('..')) return null;
    if (typeof name !== 'string' || name.length > MAX_ATTACHMENT_NAME_CHARS) return null;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 去掉控制字符正是目的
    const display = (name.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
    items.push({ file, name: display || file });
  }
  return items;
}

export function parseInboundMessage(raw: unknown): BotInboundMessage | null {
  const record = only(raw, [
    'chatId',
    'chatType',
    'chatTitle',
    'sender',
    'messageId',
    'text',
    'attachments',
  ]);
  if (!record || !isId(record.chatId) || !isId(record.messageId)) return null;
  const { chatType, chatTitle, text } = record;
  if (chatType !== 'group' && chatType !== 'p2p') return null;
  if (!isLabel(chatTitle) || typeof text !== 'string' || !withinBytes(text, MAX_INBOUND_BYTES)) {
    return null;
  }
  const sender = only(record.sender, ['id', 'label']);
  if (!sender || !isId(sender.id) || !isLabel(sender.label)) return null;
  const attachments = record.attachments === undefined ? [] : parseAttachments(record.attachments);
  // 只发附件时正文可以为空
  if (!attachments || (text.trim() === '' && attachments.length === 0)) return null;
  return {
    chatId: record.chatId,
    chatType,
    chatTitle,
    sender: { id: sender.id, label: sender.label },
    messageId: record.messageId,
    text,
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

export const BOTS_API: Record<string, ApiMethod> = {
  'bots.inbound': defineMethod({
    permission: 'bot',
    parse: parseInboundMessage,
    run: (ctx, message) => service(ctx).inbound(ctx.pluginId, message, ctx.dataDir),
  }),
  'bots.status': defineMethod({
    permission: 'bot',
    parse: (raw) => {
      const record = only(raw, ['connected', 'error']);
      if (!record || typeof record.connected !== 'boolean') return null;
      const { error } = record;
      if (
        error !== undefined &&
        (typeof error !== 'string' || error.length > MAX_BOT_STATUS_ERROR_CHARS)
      ) {
        return null;
      }
      return { connected: record.connected, ...(error ? { error } : {}) };
    },
    run: async (ctx, status) => {
      await service(ctx).setStatus(ctx.pluginId, status);
      return null;
    },
  }),
};
