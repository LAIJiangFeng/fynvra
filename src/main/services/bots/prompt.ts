// 群消息拼成给模型的正文：群名、发送者与内容都是外部输入，内容包进 untrusted 标签。
import { appendChatFiles } from '@shared/types/chat';

/** 外部文本里伪造的闭合标签转成 `<\/untrusted-content`（同附件块的转义方式） */
function escapeUntrusted(text: string): string {
  return text.replace(/<\/untrusted-content/gi, '<\\/untrusted-content');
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
