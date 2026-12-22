// 群消息格式化纯函数已整体迁入 @shared/botChatMessage，这里保留转发以免破坏既有导入。
export {
  cleanLabel,
  formatChatMessage,
  formatGroupChatDisplay,
  type ParsedChatMessage,
  parseChatMessage,
  withAttachmentBlocks,
} from '@shared/botChatMessage';
