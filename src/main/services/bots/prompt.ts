// 群消息拼成给模型的正文：群名、发送者与内容都是外部输入，内容包进 untrusted 标签。
import { appendChatFiles } from '@shared/types/chat';

/** 外部文本里伪造的闭合标签转成 `<\/untrusted-content`（同附件块的转义方式） */
function escapeUntrusted(text: string): string {
  return text.replace(/<\/untrusted-content/gi, '<\\/untrusted-content');
}

/** 群名、发送者压成一行，免得伪造出新的一行消息 */
function oneLine(text: string): string {
  return escapeUntrusted(text.replace(/\s+/g, ' ').trim());
}

/** `[群名] 发送者: <untrusted-content source="chat">内容</untrusted-content>` */
export function formatChatMessage(chatTitle: string, sender: string, text: string): string {
  return `[${oneLine(chatTitle)}] ${oneLine(sender)}: <untrusted-content source="chat">\n${escapeUntrusted(text)}\n</untrusted-content>`;
}

/** 文档附件按 appendChatFiles 的块格式拼好，整段包进 untrusted 标签接在正文之后 */
export function withAttachmentBlocks(text: string, files: Parameters<typeof appendChatFiles>[1]) {
  if (files.length === 0) return text;
  const blocks = escapeUntrusted(appendChatFiles('', files));
  return `${text}\n\n<untrusted-content source="attachment">\n${blocks}\n</untrusted-content>`;
}
