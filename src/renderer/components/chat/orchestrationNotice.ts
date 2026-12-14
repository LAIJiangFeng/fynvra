import {
  isOrchestrationNoticeText,
  ORCHESTRATION_NOTICE_PREFIX,
  splitChatFiles,
} from '@shared/types/chat';
import type { T } from '../../i18n';

export type OrchestrationNoticeMessageType = 'worker_done' | 'question' | 'escalation';
export type OrchestrationNoticeTone = 'success' | 'danger' | 'warning' | 'info';

/** 解析后的单条 Worker 编排消息 */
export interface ParsedOrchestrationMessage {
  type: OrchestrationNoticeMessageType;
  dispatchId?: string;
  subject?: string;
  outcome?: 'succeeded' | 'failed';
  followUp?: boolean;
  from: string;
  messageId: string;
  body: string;
  filesModified: string[];
  taskTitle?: string;
  taskId?: string;
}

/** 解析后的单条待验收任务提醒 */
export interface ParsedOrchestrationReview {
  title: string;
  taskId: string;
  dispatchId: string;
  summary: string;
}

/** 解析后的完整编排唤醒通知结构 */
export interface ParsedOrchestrationNotice {
  messages: ParsedOrchestrationMessage[];
  reviews: ParsedOrchestrationReview[];
  /** 去重后的独立待验收提醒（仅保留正文未在 messages 中展示的项） */
  standaloneReviews: ParsedOrchestrationReview[];
  /** 未能解析出结构化条目时的兜底正文 */
  fallbackBody?: string;
}

/** 单行可读摘要，供折叠卡片头部、历史轮次标题与右侧导航使用 */
export interface OrchestrationNoticeSummary {
  tone: OrchestrationNoticeTone;
  label: string;
  title?: string;
  statusLabel?: string;
  preview: string;
  summaryLine: string;
}

const PREVIEW_MAX_CHARS = 180;

const MESSAGES_HEADER_RE = /^New worker messages \(\d+\):$/;
const REVIEWS_HEADER =
  'Successful attempts still awaiting review (in-review; message delivery is not acceptance):';
const MSG_HEAD_1_RE =
  /^### \d+\.\s+(worker_done|question|escalation)(?: · dispatch `([^`]+)`)?(?: — (.+))?$/;
const MSG_HEAD_2_RE = /^- from: (\S+) · message_id: `([^`]+)`$/;
const REVIEW_HEAD_RE = /^- (.+) · task `([^`]+)` · current dispatch_id `([^`]+)`$/;
// 匹配消息末尾给 AI 看的两段英文验收规则（兼容弯引号与直引号）
const TRAILING_INSTRUCTIONS_RE =
  /(?:^|\n+)Handle these now\. Check list_workers for current status and dispatch IDs before acting;[^\n]*(?:\nRespect the user[’']s latest instructions[^\n]*)?\s*$/;
const FILES_MODIFIED_RE =
  /(?:^|\n\n)Files modified(?: across all nodes)? \(\d+\):\n((?:- .+(?:\n|$))+)$/;

function clipPreview(text: string, max = PREVIEW_MAX_CHARS): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** 将 Markdown 正文清理为适合单行预览的纯文本，同时保留标识符内的下划线 */
export function cleanMarkdownToPlainText(markdown: string): string {
  if (!markdown) return '';
  let text = markdown.replace(/\r\n?/g, '\n');
  // 去掉围栏代码块的起止标记行，保留可读内容
  text = text.replace(/^```[^\n]*\n?/gm, '').replace(/^```\s*$/gm, '');
  // 去掉行首水平线、标题、引用与列表前缀
  text = text
    .replace(/^\s*[-*_]{3,}\s*$/gm, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm, '');
  // 保留图片 alt 与链接显示文本
  text = text.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  // 去掉行内代码反引号
  text = text.replace(/`([^`\n]+)`/g, '$1');
  // 去掉粗斜体包裹（避免破坏 foo_bar.ts 中的下划线）
  text = text
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/(^|[\s(（【[「"'])\*([^*\n]+)\*(?=$|[\s.,;:!?，。；：！？)）】\]」"'])/g, '$1$2')
    .replace(/(^|[\s(（【[「"'])__([^_\n]+)__(?=$|[\s.,;:!?，。；：！？)）】\]」"'])/g, '$1$2');
  return text.replace(/\s+/g, ' ').trim();
}

function parseSubjectMeta(
  type: OrchestrationNoticeMessageType,
  subject: string | undefined
): { outcome?: 'succeeded' | 'failed'; followUp?: boolean } {
  if (!subject || type !== 'worker_done') return {};
  const followUp = subject.endsWith(' (follow-up)');
  const base = followUp ? subject.slice(0, -' (follow-up)'.length) : subject;
  const outcome = base === 'succeeded' || base === 'failed' ? base : undefined;
  return {
    ...(outcome ? { outcome } : {}),
    ...(followUp ? { followUp: true } : {}),
  };
}

/** 拆出消息正文末尾可选的 `Files modified (...)` 文件清单 */
function extractFilesModified(rawBody: string): { body: string; filesModified: string[] } {
  const trimmed = rawBody.trimEnd();
  const match = FILES_MODIFIED_RE.exec(trimmed);
  if (!match) {
    return { body: trimmed.trim(), filesModified: [] };
  }
  const filesModified = (match[1] ?? '')
    .split('\n')
    .map((line) => (line.startsWith('- ') ? line.slice(2).trim() : line.trim()))
    .filter((line) => line !== '');
  return {
    body: trimmed.slice(0, match.index).trim(),
    filesModified,
  };
}

/** 向上查找最近的非空行，用于判定是否为上一条消息的 Next 结束行 */
function previousNonEmptyLine(lines: readonly string[], index: number): string | undefined {
  for (let i = index - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line !== undefined && line.trim() !== '') return line;
  }
  return undefined;
}

/** 定位 `New worker messages` 之后真正的 `reviews` 节起始行索引 */
function findReviewsSectionStart(lines: readonly string[], lastHeadIndex: number): number {
  for (let i = lines.length - 1; i > lastHeadIndex; i -= 1) {
    if (lines[i] !== REVIEWS_HEADER) continue;
    const prev = previousNonEmptyLine(lines, i);
    const next = lines[i + 1];
    if (prev?.startsWith('Next: ') && next !== undefined && REVIEW_HEAD_RE.test(next)) {
      return i;
    }
  }
  return -1;
}

interface MessageHeadMatch {
  index: number;
  type: OrchestrationNoticeMessageType;
  dispatchId?: string;
  subject?: string;
  from: string;
  messageId: string;
}

function collectMessageHeads(lines: readonly string[]): MessageHeadMatch[] {
  const heads: MessageHeadMatch[] = [];
  for (let i = 0; i + 1 < lines.length; i += 1) {
    const line1 = lines[i];
    const line2 = lines[i + 1];
    if (line1 === undefined || line2 === undefined) continue;
    const match1 = MSG_HEAD_1_RE.exec(line1);
    if (!match1) continue;
    const match2 = MSG_HEAD_2_RE.exec(line2);
    if (!match2) continue;
    heads.push({
      index: i,
      type: match1[1] as OrchestrationNoticeMessageType,
      ...(match1[2] ? { dispatchId: match1[2] } : {}),
      ...(match1[3] ? { subject: match1[3] } : {}),
      from: match2[1] ?? '',
      messageId: match2[2] ?? '',
    });
    // 跳过已匹配的双行头部
    i += 1;
  }
  return heads;
}

function parseMessagesSection(lines: readonly string[]): ParsedOrchestrationMessage[] {
  const heads = collectMessageHeads(lines);
  if (heads.length === 0) return [];
  const parsed: ParsedOrchestrationMessage[] = [];
  for (let i = 0; i < heads.length; i += 1) {
    const head = heads[i];
    if (!head) continue;
    const nextHead = heads[i + 1];
    const endIndex = nextHead ? nextHead.index : lines.length;
    const rawSegment = lines.slice(head.index + 2, endIndex).join('\n');
    // 去掉头部第 2 行后的空行、条目间多余空行，以及末尾的 Next 调度行
    const withoutHeaderGap = rawSegment.replace(/^\n/, '').replace(/\n+$/, '');
    const withoutNext = withoutHeaderGap.replace(/(?:\n\n|\n|^)Next: [^\n]+$/, '');
    const { body, filesModified } = extractFilesModified(withoutNext);
    const meta = parseSubjectMeta(head.type, head.subject);
    parsed.push({
      type: head.type,
      ...(head.dispatchId ? { dispatchId: head.dispatchId } : {}),
      ...(head.subject ? { subject: head.subject } : {}),
      ...meta,
      from: head.from,
      messageId: head.messageId,
      body,
      filesModified,
    });
  }
  return parsed;
}

function parseReviewsSection(lines: readonly string[]): ParsedOrchestrationReview[] {
  const reviews: ParsedOrchestrationReview[] = [];
  let current: {
    title: string;
    taskId: string;
    dispatchId: string;
    summaryLines: string[];
  } | null = null;
  for (const line of lines) {
    const match = REVIEW_HEAD_RE.exec(line);
    if (match) {
      if (current) {
        reviews.push({
          title: current.title,
          taskId: current.taskId,
          dispatchId: current.dispatchId,
          summary: current.summaryLines.join('\n').trim(),
        });
      }
      current = {
        title: match[1] ?? '',
        taskId: match[2] ?? '',
        dispatchId: match[3] ?? '',
        summaryLines: [],
      };
      continue;
    }
    if (current) current.summaryLines.push(line);
  }
  if (current) {
    reviews.push({
      title: current.title,
      taskId: current.taskId,
      dispatchId: current.dispatchId,
      summary: current.summaryLines.join('\n').trim(),
    });
  }
  return reviews;
}

/**
 * 解析分派者会话中的编排唤醒通知消息；非编排通知返回 `null`。
 * 保持对底层 `wakePrompt` 的只读解析，不改变任何持久化的消息正文。
 */
export function parseOrchestrationNotice(rawText: string): ParsedOrchestrationNotice | null {
  if (!isOrchestrationNoticeText(rawText)) return null;
  const plain = rawText.startsWith(ORCHESTRATION_NOTICE_PREFIX)
    ? rawText
    : splitChatFiles(rawText).text;
  const normalized = plain.replace(/\r\n?/g, '\n');
  const withoutPrefix = normalized.slice(ORCHESTRATION_NOTICE_PREFIX.length).replace(/^\n+/, '');
  const middle = withoutPrefix.replace(TRAILING_INSTRUCTIONS_RE, '').replace(/\n+$/, '');

  const lines = middle === '' ? [] : middle.split('\n');
  let messageLines: string[] = [];
  let reviewLines: string[] = [];

  if (lines[0] && MESSAGES_HEADER_RE.test(lines[0])) {
    const candidateLines = lines.slice(1);
    const heads = collectMessageHeads(candidateLines);
    const lastHeadIndex = heads.at(-1)?.index ?? 0;
    const reviewStart = findReviewsSectionStart(candidateLines, lastHeadIndex);
    if (reviewStart >= 0) {
      messageLines = candidateLines.slice(0, reviewStart);
      reviewLines = candidateLines.slice(reviewStart + 1);
    } else {
      messageLines = candidateLines;
    }
  } else if (lines[0] === REVIEWS_HEADER) {
    reviewLines = lines.slice(1);
  }

  const messages = parseMessagesSection(messageLines);
  const reviews = parseReviewsSection(reviewLines);

  // 将待验收项中的标题、taskId 与 outcome 关联补全到同批 Worker 消息，并做正文去重
  const reviewByDispatchId = new Map<string, ParsedOrchestrationReview>();
  for (const review of reviews) {
    reviewByDispatchId.set(review.dispatchId, review);
  }
  const coveredDispatchIds = new Set<string>();
  for (const msg of messages) {
    if (!msg.dispatchId) continue;
    coveredDispatchIds.add(msg.dispatchId);
    const review = reviewByDispatchId.get(msg.dispatchId);
    if (review) {
      msg.taskTitle = msg.taskTitle ?? review.title;
      msg.taskId = msg.taskId ?? review.taskId;
      if (msg.type === 'worker_done' && msg.outcome === undefined) {
        msg.outcome = 'succeeded';
      }
    }
  }
  const standaloneReviews = reviews.filter((review) => !coveredDispatchIds.has(review.dispatchId));
  const fallbackBody =
    messages.length === 0 && reviews.length === 0 ? middle.trim() || undefined : undefined;

  return {
    messages,
    reviews,
    standaloneReviews,
    ...(fallbackBody ? { fallbackBody } : {}),
  };
}

function formatSummaryLine(
  t: T,
  label: string,
  title: string | undefined,
  preview: string
): string {
  if (title && preview) {
    return t('chat.orchestrationNotice.summaryWithTitle', { label, title, preview });
  }
  if (title) {
    return t('chat.orchestrationNotice.summaryWithTitleOnly', { label, title });
  }
  if (preview) {
    return t('chat.orchestrationNotice.summaryWithoutTitle', { label, preview });
  }
  return label;
}

function workerDoneStatusLabel(msg: ParsedOrchestrationMessage, t: T): string | undefined {
  if (msg.outcome === 'succeeded' || msg.outcome === 'failed') {
    const base = t(`orchestration.outcome.${msg.outcome}`);
    return msg.followUp ? t('orchestration.followUp', { outcome: base }) : base;
  }
  return msg.subject;
}

function resolveBatchTone(
  messages: readonly ParsedOrchestrationMessage[],
  standaloneReviews: readonly ParsedOrchestrationReview[]
): OrchestrationNoticeTone {
  if (standaloneReviews.length > 0 || messages.length === 0) return 'info';
  const kinds = new Set(
    messages.map((msg) => {
      if (msg.type === 'worker_done') return `done:${msg.outcome ?? 'unknown'}`;
      return msg.type;
    })
  );
  if (kinds.size !== 1) return 'info';
  const only = [...kinds][0];
  if (only === 'done:succeeded') return 'success';
  if (only === 'done:failed' || only === 'escalation') return 'danger';
  if (only === 'question') return 'warning';
  return 'info';
}

/**
 * 为编排唤醒通知生成人类可读的单行摘要与卡片色调元数据；
 * 可传入 `taskTitlesByDispatch`（来自实时编排快照）为提问/失败/上报补全任务标题。
 */
export function summarizeOrchestrationNotice(
  rawText: string,
  t: T,
  taskTitlesByDispatch?: ReadonlyMap<string, string>
): OrchestrationNoticeSummary | null {
  const parsed = parseOrchestrationNotice(rawText);
  if (!parsed) return null;

  const titleOfMessage = (msg: ParsedOrchestrationMessage): string | undefined =>
    msg.taskTitle ?? (msg.dispatchId ? taskTitlesByDispatch?.get(msg.dispatchId) : undefined);

  const previewOfMessage = (msg: ParsedOrchestrationMessage): string => {
    const plain = cleanMarkdownToPlainText(msg.body);
    if (plain) return clipPreview(plain);
    if (msg.filesModified.length > 0) {
      return t('chat.orchestrationNotice.filesSummary', { count: msg.filesModified.length });
    }
    return '';
  };

  if (parsed.messages.length === 1 && parsed.standaloneReviews.length === 0) {
    const msg = parsed.messages[0];
    if (msg) {
      const title = titleOfMessage(msg);
      const preview = previewOfMessage(msg);
      let tone: OrchestrationNoticeTone = 'info';
      let label = t('chat.orchestrationNotice.workerReport');
      let statusLabel: string | undefined;

      if (msg.type === 'worker_done') {
        if (msg.outcome === 'succeeded') {
          tone = 'success';
          label = t('chat.orchestrationNotice.workerReport');
          statusLabel = workerDoneStatusLabel(msg, t);
        } else if (msg.outcome === 'failed') {
          tone = 'danger';
          label = t('chat.orchestrationNotice.workerFailedReport');
          statusLabel = workerDoneStatusLabel(msg, t);
        } else {
          tone = 'info';
          label = t('chat.orchestrationNotice.workerReport');
          statusLabel = msg.subject;
        }
      } else if (msg.type === 'question') {
        tone = 'warning';
        label = t('chat.orchestrationNotice.workerQuestion');
        statusLabel = t('orchestration.awaitingReply');
      } else {
        tone = 'danger';
        label = t('chat.orchestrationNotice.escalation');
        statusLabel = msg.subject || t('chat.orchestrationNotice.waitingDecision');
      }

      return {
        tone,
        label,
        ...(title ? { title } : {}),
        ...(statusLabel ? { statusLabel } : {}),
        preview,
        summaryLine: formatSummaryLine(t, label, title, preview),
      };
    }
  }

  if (parsed.messages.length === 0 && parsed.standaloneReviews.length > 0) {
    const label = t('chat.orchestrationNotice.pendingReview');
    const statusLabel = t('tools.taskStatus.in-review');
    if (parsed.standaloneReviews.length === 1) {
      const review = parsed.standaloneReviews[0];
      if (review) {
        const preview = clipPreview(cleanMarkdownToPlainText(review.summary));
        return {
          tone: 'info',
          label,
          title: review.title,
          statusLabel,
          preview,
          summaryLine: formatSummaryLine(t, label, review.title, preview),
        };
      }
    }
    const separator = t('orchestration.nameSeparator');
    const preview = clipPreview(
      parsed.standaloneReviews.map((review) => review.title).join(separator)
    );
    return {
      tone: 'info',
      label,
      statusLabel,
      preview,
      summaryLine: formatSummaryLine(
        t,
        t('chat.orchestrationNotice.pendingReviewCount', {
          count: parsed.standaloneReviews.length,
        }),
        undefined,
        preview
      ),
    };
  }

  if (parsed.messages.length > 0 || parsed.standaloneReviews.length > 0) {
    const tone = resolveBatchTone(parsed.messages, parsed.standaloneReviews);
    const label = t('chat.orchestrationNotice.batchSummary');
    const totalCount = parsed.messages.length + parsed.standaloneReviews.length;
    const separator = t('orchestration.nameSeparator');
    const parts = [
      ...parsed.messages.map((msg) => titleOfMessage(msg) || previewOfMessage(msg)),
      ...parsed.standaloneReviews.map((review) => review.title),
    ].filter((part) => part !== '');
    const preview = clipPreview(parts.join(separator));
    const statusLabel =
      tone === 'success'
        ? t('orchestration.outcome.succeeded')
        : tone === 'danger' &&
            parsed.standaloneReviews.length === 0 &&
            parsed.messages.every((m) => m.type === 'worker_done' && m.outcome === 'failed')
          ? t('orchestration.outcome.failed')
          : tone === 'warning'
            ? t('orchestration.awaitingReply')
            : undefined;
    return {
      tone,
      label,
      ...(statusLabel ? { statusLabel } : {}),
      preview,
      summaryLine: formatSummaryLine(
        t,
        t('chat.orchestrationNotice.batchSummaryCount', { count: totalCount }),
        undefined,
        preview
      ),
    };
  }

  const label = t('chat.orchestrationNotice.notice');
  const preview = clipPreview(cleanMarkdownToPlainText(parsed.fallbackBody ?? ''));
  return {
    tone: 'info',
    label,
    preview,
    summaryLine: formatSummaryLine(t, label, undefined, preview),
  };
}
