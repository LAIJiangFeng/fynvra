// 群消息拼成给模型的正文（外部输入包进 untrusted 标签），以及桌面显示时的纯文本解析。
// 本模块不依赖 Node / Electron，供 Main 与 Renderer 共用。
import { appendChatFiles, splitChatFiles, stripImageHints } from './types/chat';

const CHAT_OPEN = ': <untrusted-content source="chat">\n';
const ATTACH_OPEN = '\n\n<untrusted-content source="attachment">\n';
const UNTRUSTED_CLOSE = '\n</untrusted-content>';

/** 外部文本里伪造的闭合标签转成 `<\/untrusted-content`（同附件块的转义方式） */
function escapeUntrusted(text: string): string {
  return text.replace(/<\/untrusted-content/gi, '<\\/untrusted-content');
}

/** 将 {@link escapeUntrusted} 转义过的 `<\/untrusted-content` 还原为 `</untrusted-content`（保留原大小写） */
function unescapeUntrusted(text: string): string {
  return text.replace(/<\\(\/untrusted-content)/gi, '<$1');
}

// 控制字符（含 C1 的 U+0085）、双向控制符与行 / 段分隔符：可用来换行或倒序显示，伪造出另一行消息
const UNSAFE_LABEL_CHARS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 正是要去掉控制字符
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/** 群名、发送者等一行标签：去掉控制字符与双向控制符，空白压成一个空格 */
export function cleanLabel(text: string): string {
  return text.replace(UNSAFE_LABEL_CHARS, ' ').replace(/\s+/g, ' ').trim();
}

/** 标签做 JSON 字符串编码：引号、方括号、冒号都在引号里，伪造不出包裹层外的「[群名] 发送者:」 */
function quoted(text: string): string {
  return escapeUntrusted(JSON.stringify(cleanLabel(text)));
}

/** `["群名"] "发送者": <untrusted-content source="chat">内容</untrusted-content>` */
export function formatChatMessage(chatTitle: string, sender: string, text: string): string {
  return `[${quoted(chatTitle)}] ${quoted(sender)}: <untrusted-content source="chat">\n${escapeUntrusted(text)}\n</untrusted-content>`;
}

/** 文档附件按 appendChatFiles 的块格式拼好，整段包进 untrusted 标签接在正文之后 */
export function withAttachmentBlocks(text: string, files: Parameters<typeof appendChatFiles>[1]) {
  if (files.length === 0) return text;
  const blocks = escapeUntrusted(appendChatFiles('', files));
  return `${text}\n\n<untrusted-content source="attachment">\n${blocks}\n</untrusted-content>`;
}

/** 从指定下标扫描一个完整的 JSON 字符串字面量并解码 */
function scanJsonString(raw: string, start: number): { value: string; next: number } | null {
  if (raw[start] !== '"') return null;
  let index = start + 1;
  while (index < raw.length) {
    const ch = raw[index];
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === '"') {
      try {
        const parsed: unknown = JSON.parse(raw.slice(start, index + 1));
        return typeof parsed === 'string' ? { value: parsed, next: index + 1 } : null;
      } catch {
        return null;
      }
    }
    index += 1;
  }
  return null;
}

/** 解析后的群消息（已去掉外层标签并还原转义） */
export interface ParsedChatMessage {
  chatTitle: string;
  sender: string;
  text: string;
  /** 去掉 `<untrusted-content source="attachment">` 外壳并反转义后的附件文本（无附件时为 undefined） */
  attachments?: string;
  /** 原始 `<untrusted-content source="attachment">…</untrusted-content>` 块（不含前面的 `\n\n`） */
  rawAttachmentBlock?: string;
}

/**
 * 解析 {@link formatChatMessage}（及可选 {@link withAttachmentBlocks}）拼出的群消息。
 * 格式对不上时返回 null，调用方原样保留。
 */
export function parseChatMessage(raw: string): ParsedChatMessage | null {
  if (!raw.startsWith('[')) return null;
  const chat = scanJsonString(raw, 1);
  if (!chat || !raw.startsWith('] ', chat.next)) return null;
  const sender = scanJsonString(raw, chat.next + 2);
  if (!sender || !raw.startsWith(CHAT_OPEN, sender.next)) return null;

  const bodyStart = sender.next + CHAT_OPEN.length;
  const bodyClose = raw.indexOf(UNTRUSTED_CLOSE, bodyStart);
  if (bodyClose < 0) return null;
  const rawBody = raw.slice(bodyStart, bodyClose);
  // 拼接时正文里的 </untrusted-content 都做过转义，不应再出现未转义的闭合标签
  if (/<\/untrusted-content/i.test(rawBody)) return null;

  const afterBody = bodyClose + UNTRUSTED_CLOSE.length;
  if (afterBody === raw.length) {
    return {
      chatTitle: chat.value,
      sender: sender.value,
      text: unescapeUntrusted(rawBody),
    };
  }

  if (!raw.startsWith(ATTACH_OPEN, afterBody) || !raw.endsWith(UNTRUSTED_CLOSE)) {
    return null;
  }
  const attachStart = afterBody + ATTACH_OPEN.length;
  const attachClose = raw.length - UNTRUSTED_CLOSE.length;
  if (attachClose < attachStart) return null;
  const rawAttach = raw.slice(attachStart, attachClose);
  if (/<\/untrusted-content/i.test(rawAttach)) return null;

  return {
    chatTitle: chat.value,
    sender: sender.value,
    text: unescapeUntrusted(rawBody),
    attachments: unescapeUntrusted(rawAttach),
    rawAttachmentBlock: raw.slice(afterBody + 2),
  };
}

/**
 * 供桌面群会话（`bot.chat`）去掉包装显示用户消息：`发送者：内容`。
 * 若附件块可被 {@link splitChatFiles} 识别，去掉外层包装并放到开头供文件卡片渲染；
 * 识别不了时保持附件块原样。整段格式对不上时原样返回。
 */
export function formatGroupChatDisplay(raw: string): string {
  const parsed =
    parseChatMessage(raw) ??
    (stripImageHints(raw) !== raw ? parseChatMessage(stripImageHints(raw)) : null);
  if (!parsed) return raw;

  const body = parsed.sender ? `${parsed.sender}：${parsed.text}` : parsed.text;
  if (parsed.attachments === undefined) return body;

  const split = splitChatFiles(parsed.attachments);
  if (split.files.length > 0 && split.text === '') {
    return body ? `${parsed.attachments}\n${body}` : parsed.attachments;
  }
  const rawBlock = parsed.rawAttachmentBlock ?? parsed.attachments;
  return body ? `${body}\n\n${rawBlock}` : rawBlock;
}
