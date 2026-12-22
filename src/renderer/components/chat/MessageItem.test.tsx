import {
  formatChatMessage,
  formatGroupChatDisplay,
  withAttachmentBlocks,
} from '@shared/botChatMessage';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { TimelineMessage } from '@/stores/sessions';
import { translatorOf } from '../../i18n';

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (select: (state: unknown) => unknown) =>
    select({
      sessionsByWorkspace: {},
      archivedByWorkspace: {},
      runtimeBySession: {},
    }),
  selectSessionOf: () => () => undefined,
  selectCompactingOf: () => () => false,
}));
vi.mock('./roles', () => ({
  isOrchestratorRole: () => false,
  isOrchestratorSession: () => false,
  useRoles: () => [],
}));
vi.mock('@/stores/bots', () => ({
  useBotsStore: (select: (state: { view: null }) => unknown) => select({ view: null }),
}));
vi.mock('./MentionMenu', () => ({
  MentionText: ({ text }: { text: string }) => <>{text}</>,
  useMentionOptions: () => ({ options: [] }),
}));
vi.mock('./ChatFileCard', () => ({
  ChatFileCard: ({ name }: { name: string }) => <span data-file-card={name}>{name}</span>,
}));
vi.mock('./ChatMarkdown', () => ({
  ChatMarkdown: ({ text }: { text: string }) => <>{text}</>,
}));
vi.mock('./ImagePreview', () => ({ ImagePreview: () => null }));
vi.mock('./OrchestrationNoticeCard', () => ({ OrchestrationNoticeCard: () => null }));
vi.mock('./ThinkingBlock', () => ({ ThinkingBlock: () => null }));
vi.mock('./ToolCallCard', () => ({ ReadonlyTools: () => null, ToolCallCard: () => null }));
vi.mock('./CopyButton', () => ({ CopyButton: () => null }));

const { MessageItem } = await import('./MessageItem');

function makeUserMessage(text: string): TimelineMessage {
  return {
    id: 'm1',
    sessionId: 's1',
    role: 'user',
    text,
    toolCalls: [],
    createdAt: 100,
    streaming: false,
  };
}

describe('MessageItem 群消息显示', () => {
  it('群消息经投影去包装后渲染为「发送者：内容」与文件卡片，且纯文本转义不渲染 HTML', () => {
    const raw = withAttachmentBlocks(
      formatChatMessage('研发群', 'Ann', '请看 <script>alert(1)</script>'),
      [{ name: 'trace.log', text: 'line1' }]
    );
    const html = renderToStaticMarkup(
      <MessageItem message={makeUserMessage(formatGroupChatDisplay(raw))} />
    );
    expect(html).toContain('data-file-card="trace.log"');
    expect(html).toContain('Ann：请看 &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>');
  });
});
