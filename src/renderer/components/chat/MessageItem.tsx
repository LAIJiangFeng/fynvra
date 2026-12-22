import type { CompactionState } from '@fynvra/core';
import { isOrchestrationNoticeText, splitChatFiles } from '@shared/types/chat';
import { Archive, CircleAlert } from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { useBotsStore } from '@/stores/bots';
import {
  selectCompactingOf,
  selectSessionOf,
  type TimelineMessage,
  useSessionsStore,
} from '@/stores/sessions';
import type { ToolItem } from '@/stores/sessions/timeline';
import { ChatFileCard } from './ChatFileCard';
import { ChatMarkdown } from './ChatMarkdown';
import { CopyButton } from './CopyButton';
import { ImagePreview } from './ImagePreview';
import { MentionText, useMentionOptions } from './MentionMenu';
import { OrchestrationNoticeCard } from './OrchestrationNoticeCard';
import { isOrchestratorSession, useRoles } from './roles';
import { ThinkingBlock } from './ThinkingBlock';
import { ReadonlyTools, ToolCallCard } from './ToolCallCard';

/**
 * 一条消息。assistant 的工具调用由时间线分好组传进来（`tools`：连续的只读调用可能合成一组，
 * 后面只有工具调用的消息也并在这里）；不传时按消息自己的工具调用逐个画卡片。
 * `live`：消息属于正在跑的这一轮（文件修改卡片按设置自动展开）。
 */
export const MessageItem = memo(function MessageItem({
  message,
  tools,
  live = false,
}: {
  message: TimelineMessage;
  tools?: ToolItem[];
  live?: boolean;
}) {
  if (message.compaction) return <CompactionResultLine state={message.compaction} />;
  if (message.notice) return <NoticeLine message={message} />;
  if (message.role === 'user') {
    return isOrchestrationNoticeText(message.text) ? (
      <OrchestrationNoticeCard message={message} />
    ) : (
      <UserMessage message={message} />
    );
  }
  return <AssistantMessage message={message} tools={tools} live={live} />;
});

/** 用户的消息：粘贴的图片画在气泡上方（右对齐），正文为空（只有图片）时不画气泡 */
function UserMessage({ message }: { message: TimelineMessage }) {
  const t = useT();
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const sending = message.optimistic && !message.failed;
  // 编排会话里的 `/工作流`、`@角色` 显示成标签；只改显示，原文不变
  const session = useSessionsStore(selectSessionOf(message.sessionId));
  const roles = useRoles();
  const bots = useBotsStore((state) => state.view?.bots);
  const { options: mentionTargets } = useMentionOptions(
    isOrchestratorSession(session, roles, bots)
  );
  // 正文开头的附件块显示成文件标签，气泡里只放用户写的话
  const { text, files } = useMemo(() => splitChatFiles(message.text), [message.text]);
  return (
    <div className="flex flex-col items-end gap-1">
      {files.length > 0 && (
        <div className="flex max-w-[85%] flex-wrap justify-end gap-2">
          {files.map((file, index) => (
            <ChatFileCard
              // biome-ignore lint/suspicious/noArrayIndexKey: 消息里的附件没有 id，也不会重排
              key={index}
              name={file.name}
              className={cn(sending && 'opacity-70', message.failed && 'border-destructive/50')}
            />
          ))}
        </div>
      )}
      {message.images?.map((image, index) => (
        <button
          // biome-ignore lint/suspicious/noArrayIndexKey: 消息里的图片没有 id，也不会重排
          key={index}
          type="button"
          aria-label={t('chat.previewImage', { index: index + 1 })}
          onClick={() => setPreviewIndex(index)}
          className="max-w-full rounded-lg outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <img
            src={`data:${image.mimeType};base64,${image.data}`}
            alt={t('chat.image', { index: index + 1 })}
            className={cn(
              'max-h-48 max-w-full rounded-lg border object-contain',
              sending && 'opacity-70',
              message.failed && 'border-destructive/50'
            )}
          />
        </button>
      ))}
      {message.images && (
        <ImagePreview
          images={message.images}
          index={previewIndex}
          onIndexChange={setPreviewIndex}
        />
      )}
      {text.trim() && (
        <div
          className={cn(
            'max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-secondary px-4 py-2 text-secondary-foreground text-sm',
            sending && 'opacity-70',
            message.failed && 'border border-destructive/50'
          )}
        >
          <MentionText text={text} targets={mentionTargets} />
        </div>
      )}
      {message.optimistic && <PendingDelivery message={message} />}
    </div>
  );
}

/** Output of a slash command: a muted line, URLs clickable through the chat Markdown. */
function NoticeLine({ message }: { message: TimelineMessage }) {
  return (
    <div
      className={cn(
        'min-w-0 whitespace-pre-wrap break-words text-xs',
        message.notice === 'error' ? 'text-destructive' : 'text-muted-foreground'
      )}
    >
      <ChatMarkdown sessionId={message.sessionId} text={message.text} />
    </div>
  );
}

/** A manual compaction's result: one localized line, never the plugin's own text. */
function CompactionResultLine({ state }: { state: CompactionState }) {
  const t = useT();
  const failed = state.phase === 'failed';
  const count = state.outcome?.compactedMessages;
  const text = failed
    ? t('chat.compactFailed', { error: state.errorMessage ?? '' })
    : state.phase === 'cancelled'
      ? t('chat.compactCancelled')
      : count === undefined
        ? t('chat.compactDone')
        : count === 0
          ? t('chat.compactNothing')
          : t('chat.compactDoneMagic', { count });
  const Icon = failed ? CircleAlert : Archive;
  return (
    <div
      className={cn(
        'flex min-w-0 items-center gap-1.5 text-xs',
        failed ? 'text-destructive' : 'text-muted-foreground'
      )}
    >
      <Icon className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">{text}</span>
    </div>
  );
}

function PendingDelivery({ message }: { message: TimelineMessage }) {
  const compacting = useSessionsStore(selectCompactingOf(message.sessionId));
  const pending = useSessionsStore(
    (state) => state.runtimeBySession[message.sessionId]?.pendingPromptCount ?? 0
  );
  const recovery = useSessionsStore(
    (state) => state.runtimeBySession[message.sessionId]?.recoveryRequired
  );
  const t = useT();
  const key = compacting
    ? 'chat.queuedForCompaction'
    : pending > 0 && recovery
      ? 'chat.pendingForRecovery'
      : pending > 0
        ? 'chat.acceptedPending'
        : message.failed
          ? 'chat.undelivered'
          : 'chat.sending';
  return (
    <span
      className={cn(
        'text-xs',
        message.failed && pending === 0 ? 'text-destructive' : 'text-muted-foreground'
      )}
    >
      {t(key)}
    </span>
  );
}

function AssistantMessage({
  message,
  tools,
  live,
}: {
  message: TimelineMessage;
  tools?: ToolItem[];
  live: boolean;
}) {
  const { text, thinking, streaming } = message;
  const t = useT();
  const items = tools ?? message.toolCalls.map((call): ToolItem => ({ kind: 'call', call }));
  return (
    <div className="group/assistant min-w-0 space-y-2">
      {thinking && <ThinkingBlock text={thinking} active={streaming && !text} />}
      {text && <ChatMarkdown sessionId={message.sessionId} text={text} streaming={streaming} />}
      {items.length > 0 && (
        <div className="space-y-1.5">
          {items.map((item) =>
            item.kind === 'call' ? (
              <ToolCallCard key={item.call.id} call={item.call} live={live} />
            ) : (
              <ReadonlyTools key={item.key} calls={item.calls} />
            )
          )}
        </div>
      )}
      {text && !streaming && (
        <div className="flex opacity-0 transition-opacity focus-within:opacity-100 group-hover/assistant:opacity-100">
          <CopyButton text={text} label={t('chat.copyReply')} />
        </div>
      )}
    </div>
  );
}
