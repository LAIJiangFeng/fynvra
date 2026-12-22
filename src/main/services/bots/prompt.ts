// 群消息格式化纯函数已整体迁入 @shared/botChatMessage，这里保留转发以免破坏既有导入。
import { COMPLETE_TEXT_PROMPT_MAX } from '@shared/types/agent';

export {
  cleanLabel,
  formatChatMessage,
  formatGroupChatDisplay,
  type ParsedChatMessage,
  parseChatMessage,
  withAttachmentBlocks,
} from '@shared/botChatMessage';

const TRUNCATED_MARK = '\n[… message truncated …]';

/** 超长群消息（含文档附件文字）截断到输入上限内并标明已截断 */
export function truncateChatPrompt(text: string): string {
  const limit = COMPLETE_TEXT_PROMPT_MAX - TRUNCATED_MARK.length;
  return text.length > limit ? `${text.slice(0, limit)}${TRUNCATED_MARK}` : text;
}
