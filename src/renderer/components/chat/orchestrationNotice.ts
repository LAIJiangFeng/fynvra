import { BUILTIN_ROLES, type Role } from '@fynvra/core';
import {
  isOrchestrationNoticeText,
  ORCHESTRATION_NOTICE_PREFIX,
  type SessionSummary,
  splitChatFiles,
} from '@shared/types/chat';
import type { OrchestrationSnapshotView } from '@shared/types/orchestration';
import type { T } from '../../i18n';
import type { TimelineMessage } from '../../stores/sessions/reducer';
import { dispatchTaskView } from './toolDisplay';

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
  workflowName?: string;
  nodeName?: string;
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

/** 单条或合并后的 Worker 身份元数据（可由多源合并得到） */
export interface WorkerIdentity {
  title?: string;
  roleId?: string;
  roleName?: string;
  workflowName?: string;
  nodeName?: string;
  taskId?: string;
}

/** 多源回溯得到的 Worker 身份查询索引 */
export interface WorkerIdentityIndex {
  byDispatchId: ReadonlyMap<string, WorkerIdentity>;
  bySessionId: ReadonlyMap<string, WorkerIdentity>;
  byTaskId: ReadonlyMap<string, WorkerIdentity>;
}

/** 兼容旧版 `taskTitlesByDispatch`（仅标题 Map）与新版多源身份索引 */
export type WorkerIdentitySource = WorkerIdentityIndex | ReadonlyMap<string, string>;

/** 构建多源 Worker 身份索引的输入 */
export interface BuildWorkerIdentityIndexInput {
  snapshot?: OrchestrationSnapshotView | null;
  sessions?: readonly SessionSummary[];
  archivedSessions?: readonly SessionSummary[];
  messages?: readonly Pick<TimelineMessage, 'toolCalls'>[];
  roles?: readonly Pick<Role, 'id' | 'name'>[];
}

/** 面向展示的结构化 Worker 身份标签 */
export interface ResolvedWorkerIdentity {
  /** 任务简短描述；极端情况下无标题时退回到短 ID（如 `#my2bjt`） */
  workerTitle: string;
  /** 是否来自工作流任务或工作流节点 */
  isWorkflow: boolean;
  /** 角色或工作流徽标文案（如 `开发工程师`、`Worker`、`标准开发 · 测试`、`工作流 · 标准开发`） */
  roleBadge?: string;
  /** 合并角色/工作流与任务简短描述的完整标签（如 `开发工程师 · 主栈应用对齐端口配置`） */
  fullLabel: string;
  roleId?: string;
  roleName?: string;
  workflowName?: string;
  nodeName?: string;
  taskId?: string;
  /** 紧凑短码（如 `#my2bjt`） */
  shortId?: string;
}

/** 单行可读摘要，供折叠卡片头部、历史轮次标题与右侧导航使用 */
export interface OrchestrationNoticeSummary {
  tone: OrchestrationNoticeTone;
  label: string;
  title?: string;
  roleBadge?: string;
  isWorkflow?: boolean;
  /** 简洁的 Worker 身份短标签（单条为完整身份，多条为主要 Worker 列表） */
  workerLabel?: string;
  /** 去除重复身份前缀后的动作与正文预览（供导航条两行视图使用） */
  detailPreview?: string;
  statusLabel?: string;
  preview: string;
  summaryLine: string;
}

const PREVIEW_MAX_CHARS = 180;
const HOST_SENDER = 'fynvra';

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

// 第 4 层：单条消息正文内嵌线索提取规则
const WORKFLOW_QUESTION_RE = /^\[Workflow "([^"]+)" · node "([^"]+)"\]\s*/;
const WORKFLOW_DONE_RE = /^Workflow "([^"]+)" (?:finished|failed)/;
const ESCALATION_TASK_RE = /^Task\s+(task_[^\s(]+)\s+\("([^"]+)"\)/;

// 第 3 层：历史工具调用解析规则
const TOOL_TASK_ID_RE = /^- task_id: `([^`]+)`/m;
const TOOL_DISPATCH_ID_RE = /^- dispatch_id: `([^`]+)`/m;
const TOOL_TITLE_RE = /^- title: (.+)$/m;
const TOOL_ROLE_RE = /^- role: (.+)$/m;
const TOOL_WORKFLOW_RE = /^- workflow ([^·\n]+?) · /m;
const WORKFLOW_NODE_LINE_RE = /· ([^·\n]+) · role: ([^\s·]+) · dispatch_id: `([^`]+)`/g;
const LIST_WORKER_HEADER_RE = /^### `([^`\s]+)` · (.+)$/gm;
const LIST_WORKER_ROLE_RE = /^- status: [^\s·]+ · role: ([^\s·\n]+)/m;
const REJECT_RESTART_OLD_RE = /^## Workflow restarted · dispatch `([^`]+)`/m;
const REJECT_RESTART_NEW_RE = /^- new dispatch_id: `([^`]+)`/m;

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function clipPreview(text: string, max = PREVIEW_MAX_CHARS): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** 将超长的实体 ID 转为紧凑短码（如 `dispatch_0mxnghgg8aub5my2bjt` → `#my2bjt`） */
export function shortIdTag(id: string | undefined): string | undefined {
  const trimmed = nonEmpty(id);
  if (!trimmed) return undefined;
  const stripped = trimmed.replace(/^(?:dispatch|session|task)_/i, '');
  const code = stripped.length > 6 ? stripped.slice(-6) : stripped;
  return `#${code}`;
}

/** 判断工具调用名是否匹配目标编排工具（兼容裸名与 `mcp__*__xxx` / `mcp_*_xxx` 前缀） */
export function isOrchestrationToolName(
  name: string,
  target: 'dispatch_task' | 'list_workers' | 'reject_work'
): boolean {
  return name === target || name.endsWith(`__${target}`) || name.endsWith(`_${target}`);
}

/** 判断工具调用是否参与回溯 Worker 身份，便于选择器过滤减少流式渲染开销 */
export function isIdentityToolCallName(name: string): boolean {
  return (
    isOrchestrationToolName(name, 'dispatch_task') ||
    isOrchestrationToolName(name, 'list_workers') ||
    isOrchestrationToolName(name, 'reject_work')
  );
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

/** 从单条通知正文提取内嵌的工作流、节点或任务线索（只读，不修改正文） */
function extractBodyIdentityClues(
  type: OrchestrationNoticeMessageType,
  body: string
): Partial<Pick<ParsedOrchestrationMessage, 'workflowName' | 'nodeName' | 'taskId' | 'taskTitle'>> {
  if (type === 'question') {
    const match = WORKFLOW_QUESTION_RE.exec(body);
    if (match) {
      return {
        ...(nonEmpty(match[1]) ? { workflowName: nonEmpty(match[1]) } : {}),
        ...(nonEmpty(match[2]) ? { nodeName: nonEmpty(match[2]) } : {}),
      };
    }
  } else if (type === 'worker_done') {
    const match = WORKFLOW_DONE_RE.exec(body);
    if (match && nonEmpty(match[1])) {
      return { workflowName: nonEmpty(match[1]) };
    }
  } else if (type === 'escalation') {
    const match = ESCALATION_TASK_RE.exec(body);
    if (match) {
      return {
        ...(nonEmpty(match[1]) ? { taskId: nonEmpty(match[1]) } : {}),
        ...(nonEmpty(match[2]) ? { taskTitle: nonEmpty(match[2]) } : {}),
      };
    }
  }
  return {};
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
    const clues = extractBodyIdentityClues(head.type, body);
    parsed.push({
      type: head.type,
      ...(head.dispatchId ? { dispatchId: head.dispatchId } : {}),
      ...(head.subject ? { subject: head.subject } : {}),
      ...meta,
      ...clues,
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

// ---------------------------------------------------------------------------
// 多源 Worker 身份回溯索引与解析

/** 通过角色列表解析角色 id 与展示名（兼容内置角色回退与名称匹配） */
function resolveRoleInfo(
  roleIdOrName: string | undefined,
  roles?: readonly Pick<Role, 'id' | 'name'>[]
): { roleId?: string; roleName?: string } {
  const wanted = nonEmpty(roleIdOrName);
  if (!wanted) return {};
  const lower = wanted.toLowerCase();
  const pool = [...(roles ?? []), ...BUILTIN_ROLES];
  const matched =
    pool.find((role) => role.id === wanted) ??
    pool.find((role) => role.id.toLowerCase() === lower) ??
    pool.find((role) => role.name.trim().toLowerCase() === lower);
  if (matched) {
    return {
      roleId: matched.id,
      roleName: nonEmpty(matched.name) ?? matched.id,
    };
  }
  return { roleId: wanted };
}

/** 将增量身份字段合并到已有记录中：高优先级来源先写入，低优先级仅补全缺失字段 */
function mergeWorkerIdentity(
  target: WorkerIdentity | undefined,
  patch: WorkerIdentity
): WorkerIdentity {
  const title = target?.title ?? patch.title;
  const roleId = target?.roleId ?? patch.roleId;
  const roleName = target?.roleName ?? patch.roleName;
  const workflowName = target?.workflowName ?? patch.workflowName;
  const nodeName = target?.nodeName ?? patch.nodeName;
  const taskId = target?.taskId ?? patch.taskId;
  return {
    ...(title ? { title } : {}),
    ...(roleId ? { roleId } : {}),
    ...(roleName ? { roleName } : {}),
    ...(workflowName ? { workflowName } : {}),
    ...(nodeName ? { nodeName } : {}),
    ...(taskId ? { taskId } : {}),
  };
}

function upsertIdentity(
  map: Map<string, WorkerIdentity>,
  key: string | undefined,
  patch: WorkerIdentity
): void {
  const normalizedKey = nonEmpty(key);
  if (!normalizedKey) return;
  map.set(normalizedKey, mergeWorkerIdentity(map.get(normalizedKey), patch));
}

function extractWorkflowNodeLines(
  output: string
): Array<{ nodeName: string; roleId: string; dispatchId: string }> {
  const results: Array<{ nodeName: string; roleId: string; dispatchId: string }> = [];
  WORKFLOW_NODE_LINE_RE.lastIndex = 0;
  let match = WORKFLOW_NODE_LINE_RE.exec(output);
  while (match !== null) {
    const nodeName = nonEmpty(match[1]);
    const roleId = nonEmpty(match[2]);
    const dispatchId = nonEmpty(match[3]);
    if (nodeName && roleId && dispatchId) {
      results.push({ nodeName, roleId, dispatchId });
    }
    match = WORKFLOW_NODE_LINE_RE.exec(output);
  }
  return results;
}

/**
 * 按 4 层数据源（实时编排快照 → 活跃/归档会话列表 → 当前会话工具调用历史 → 单条消息内嵌线索）
 * 构建多维度 Worker 身份索引（按 `dispatchId`、`workerSessionId` 与 `taskId`）。
 */
export function buildWorkerIdentityIndex(
  input: BuildWorkerIdentityIndexInput
): WorkerIdentityIndex {
  const byDispatchId = new Map<string, WorkerIdentity>();
  const bySessionId = new Map<string, WorkerIdentity>();
  const byTaskId = new Map<string, WorkerIdentity>();
  const { snapshot, sessions, archivedSessions, messages, roles } = input;

  // 第 1 层：实时编排快照 snapshot
  if (snapshot) {
    const taskById = new Map(snapshot.tasks.map((task) => [task.id, task]));
    const nodeIdByDispatchId = new Map<string, string>();
    for (const task of snapshot.tasks) {
      const workflowName = nonEmpty(task.workflow?.name);
      const roleInfo = resolveRoleInfo(task.roleId, roles);
      upsertIdentity(byTaskId, task.id, {
        taskId: task.id,
        title: nonEmpty(task.title),
        ...(workflowName ? { workflowName } : {}),
        ...roleInfo,
      });
      if (task.workflow) {
        for (const node of task.workflow.nodes) {
          for (const part of Array.isArray(node.parts) ? node.parts : []) {
            if (part?.dispatchId) nodeIdByDispatchId.set(part.dispatchId, node.id);
          }
        }
        for (const entry of task.workflow.history) {
          if (entry.dispatchId) nodeIdByDispatchId.set(entry.dispatchId, entry.nodeId);
        }
      }
    }

    // 先处理带具体工作流节点的尝试，避免汇总合成 dispatch 覆盖节点会话的角色与节点名
    const orderedDispatches = [...snapshot.dispatches].sort((a, b) => {
      const aHasNode = a.nodeId !== undefined || nodeIdByDispatchId.has(a.id) ? 0 : 1;
      const bHasNode = b.nodeId !== undefined || nodeIdByDispatchId.has(b.id) ? 0 : 1;
      return aHasNode - bHasNode;
    });

    for (const dispatch of orderedDispatches) {
      const task = taskById.get(dispatch.taskId);
      const nodeId = dispatch.nodeId ?? nodeIdByDispatchId.get(dispatch.id);
      const step = nodeId ? task?.workflow?.steps.find((item) => item.id === nodeId) : undefined;
      const rawRole = step?.roleId ?? task?.roleId;
      const roleInfo = resolveRoleInfo(rawRole, roles);
      const workflowName = nonEmpty(task?.workflow?.name);
      const nodeName = nonEmpty(step?.name);
      const identity: WorkerIdentity = {
        taskId: dispatch.taskId,
        title: nonEmpty(task?.title),
        ...(workflowName ? { workflowName } : {}),
        ...(nodeName ? { nodeName } : {}),
        ...roleInfo,
      };
      upsertIdentity(byDispatchId, dispatch.id, identity);

      if (dispatch.workerSessionId && dispatch.workerSessionId !== HOST_SENDER) {
        // 工作流汇总 dispatch 借用了末位节点会话 ID，但自身没有 nodeId，不污染节点会话的节点名与角色
        const isWorkflowSummaryDispatch = Boolean(task?.workflow && !nodeId);
        upsertIdentity(
          bySessionId,
          dispatch.workerSessionId,
          isWorkflowSummaryDispatch
            ? {
                taskId: dispatch.taskId,
                title: nonEmpty(task?.title),
                ...(workflowName ? { workflowName } : {}),
              }
            : identity
        );
      }
    }
  }

  // 第 2 层：工作区活跃会话与已归档会话列表
  for (const session of [...(sessions ?? []), ...(archivedSessions ?? [])]) {
    const title = nonEmpty(session.title);
    const roleInfo = resolveRoleInfo(session.roleId, roles);
    const patch: WorkerIdentity = {
      ...(title ? { title } : {}),
      ...roleInfo,
    };
    if (session.id && session.id !== HOST_SENDER) {
      upsertIdentity(bySessionId, session.id, patch);
    }
    if (session.dispatchId) {
      upsertIdentity(byDispatchId, session.dispatchId, patch);
    }
  }

  // 第 3 层：当前分派者会话自身的历史工具调用记录
  const workflowRestarts: Array<{ oldDispatchId: string; newDispatchId: string }> = [];
  for (const message of messages ?? []) {
    for (const call of message.toolCalls) {
      if (call.status === 'error') continue;
      const output = typeof call.output === 'string' ? call.output : '';

      if (isOrchestrationToolName(call.name, 'dispatch_task')) {
        const view = dispatchTaskView(call.args);
        const taskId = nonEmpty(TOOL_TASK_ID_RE.exec(output)?.[1]);
        const dispatchId = nonEmpty(TOOL_DISPATCH_ID_RE.exec(output)?.[1]);
        const outputTitle = nonEmpty(TOOL_TITLE_RE.exec(output)?.[1]);
        const outputRole = nonEmpty(TOOL_ROLE_RE.exec(output)?.[1]);
        const outputWorkflow = nonEmpty(TOOL_WORKFLOW_RE.exec(output)?.[1]);
        const title = outputTitle ?? nonEmpty(view.title);
        const workflowName = outputWorkflow ?? nonEmpty(view.workflow);
        const rawRole = outputRole ?? (workflowName ? undefined : nonEmpty(view.role));
        const roleInfo = resolveRoleInfo(rawRole, roles);

        if (taskId) {
          upsertIdentity(byTaskId, taskId, {
            taskId,
            ...(title ? { title } : {}),
            ...(workflowName ? { workflowName } : {}),
            ...roleInfo,
          });
        }
        for (const node of extractWorkflowNodeLines(output)) {
          upsertIdentity(byDispatchId, node.dispatchId, {
            ...(taskId ? { taskId } : {}),
            ...(title ? { title } : {}),
            ...(workflowName ? { workflowName } : {}),
            nodeName: node.nodeName,
            ...resolveRoleInfo(node.roleId, roles),
          });
        }
        if (dispatchId) {
          upsertIdentity(byDispatchId, dispatchId, {
            ...(taskId ? { taskId } : {}),
            ...(title ? { title } : {}),
            ...(workflowName ? { workflowName } : {}),
            ...roleInfo,
          });
        }
        continue;
      }

      if (isOrchestrationToolName(call.name, 'list_workers') && output) {
        LIST_WORKER_HEADER_RE.lastIndex = 0;
        const headers: Array<{ index: number; taskId: string; title: string }> = [];
        let headerMatch = LIST_WORKER_HEADER_RE.exec(output);
        while (headerMatch !== null) {
          const taskId = nonEmpty(headerMatch[1]);
          const title = nonEmpty(headerMatch[2]);
          if (taskId && title) {
            headers.push({ index: headerMatch.index, taskId, title });
          }
          headerMatch = LIST_WORKER_HEADER_RE.exec(output);
        }
        for (let i = 0; i < headers.length; i += 1) {
          const current = headers[i];
          if (!current) continue;
          const next = headers[i + 1];
          const block = output.slice(current.index, next ? next.index : output.length);
          const rawRole = nonEmpty(LIST_WORKER_ROLE_RE.exec(block)?.[1]);
          const workflowName = nonEmpty(TOOL_WORKFLOW_RE.exec(block)?.[1]);
          const roleInfo = resolveRoleInfo(rawRole, roles);

          upsertIdentity(byTaskId, current.taskId, {
            taskId: current.taskId,
            title: current.title,
            ...(workflowName ? { workflowName } : {}),
            ...roleInfo,
          });
          for (const node of extractWorkflowNodeLines(block)) {
            upsertIdentity(byDispatchId, node.dispatchId, {
              taskId: current.taskId,
              title: current.title,
              ...(workflowName ? { workflowName } : {}),
              nodeName: node.nodeName,
              ...resolveRoleInfo(node.roleId, roles),
            });
          }
          const topDispatchId = nonEmpty(TOOL_DISPATCH_ID_RE.exec(block)?.[1]);
          if (topDispatchId) {
            upsertIdentity(byDispatchId, topDispatchId, {
              taskId: current.taskId,
              title: current.title,
              ...(workflowName ? { workflowName } : {}),
              ...roleInfo,
            });
          }
        }
        continue;
      }

      if (isOrchestrationToolName(call.name, 'reject_work') && output) {
        const oldDispatchId = nonEmpty(REJECT_RESTART_OLD_RE.exec(output)?.[1]);
        const newDispatchId = nonEmpty(REJECT_RESTART_NEW_RE.exec(output)?.[1]);
        if (oldDispatchId && newDispatchId) {
          workflowRestarts.push({ oldDispatchId, newDispatchId });
        }
      }
    }
  }

  // 将工作流打回重启前的任务身份延续给新的起始节点 dispatch_id
  for (const { oldDispatchId, newDispatchId } of workflowRestarts) {
    const oldIdentity = byDispatchId.get(oldDispatchId);
    if (!oldIdentity) continue;
    upsertIdentity(byDispatchId, newDispatchId, {
      ...(oldIdentity.taskId ? { taskId: oldIdentity.taskId } : {}),
      ...(oldIdentity.title ? { title: oldIdentity.title } : {}),
      ...(oldIdentity.workflowName ? { workflowName: oldIdentity.workflowName } : {}),
      // 普通任务或未知节点时才继承角色，避免把旧节点的角色误标给重启后的首节点
      ...(!oldIdentity.workflowName && !oldIdentity.nodeName
        ? {
            ...(oldIdentity.roleId ? { roleId: oldIdentity.roleId } : {}),
            ...(oldIdentity.roleName ? { roleName: oldIdentity.roleName } : {}),
          }
        : {}),
    });
  }

  return { byDispatchId, bySessionId, byTaskId };
}

function isWorkerIdentityIndex(source: WorkerIdentitySource): source is WorkerIdentityIndex {
  return 'byDispatchId' in source && 'bySessionId' in source && 'byTaskId' in source;
}

function lookupDispatchTitle(
  source: WorkerIdentitySource | undefined,
  dispatchId: string | undefined
): WorkerIdentity | undefined {
  if (!source || !dispatchId) return undefined;
  if (isWorkerIdentityIndex(source)) return source.byDispatchId.get(dispatchId);
  const title = nonEmpty(source.get(dispatchId));
  return title ? { title } : undefined;
}

function finalizeResolvedIdentity(
  merged: WorkerIdentity,
  roles: readonly Pick<Role, 'id' | 'name'>[] | undefined,
  shortId: string | undefined,
  t?: T
): ResolvedWorkerIdentity {
  const roleResolved = resolveRoleInfo(merged.roleId ?? merged.roleName, roles);
  const roleId = roleResolved.roleId ?? merged.roleId;
  const roleName = roleResolved.roleName ?? merged.roleName;
  const workflowName = nonEmpty(merged.workflowName);
  const nodeName = nonEmpty(merged.nodeName);
  const isWorkflow = Boolean(workflowName);

  let roleBadge: string | undefined;
  if (workflowName && nodeName) {
    roleBadge = `${workflowName} · ${nodeName}`;
  } else if (workflowName) {
    roleBadge = t ? t('tools.workflowBadge', { name: workflowName }) : workflowName;
  } else {
    roleBadge = nonEmpty(roleName) ?? nonEmpty(roleId);
  }

  const workerTitle = nonEmpty(merged.title) ?? shortId ?? '';
  const fullLabel =
    roleBadge && workerTitle ? `${roleBadge} · ${workerTitle}` : workerTitle || roleBadge || '';

  return {
    workerTitle,
    isWorkflow,
    ...(roleBadge ? { roleBadge } : {}),
    fullLabel,
    ...(roleId ? { roleId } : {}),
    ...(roleName ? { roleName } : {}),
    ...(workflowName ? { workflowName } : {}),
    ...(nodeName ? { nodeName } : {}),
    ...(merged.taskId ? { taskId: merged.taskId } : {}),
    ...(shortId ? { shortId } : {}),
  };
}

/**
 * 综合 4 层来源为单条 Worker 消息解析结构化身份（含角色/工作流徽标、任务简短描述与兜底短码）。
 */
export function resolveMessageWorkerIdentity(
  msg: ParsedOrchestrationMessage,
  index?: WorkerIdentitySource | null,
  roles?: readonly Pick<Role, 'id' | 'name'>[],
  t?: T
): ResolvedWorkerIdentity {
  let merged: WorkerIdentity = {};
  if (index) {
    const byDispatch = lookupDispatchTitle(index, msg.dispatchId);
    if (byDispatch) merged = mergeWorkerIdentity(merged, byDispatch);
    if (isWorkerIdentityIndex(index) && msg.from && msg.from !== HOST_SENDER) {
      const bySession = index.bySessionId.get(msg.from);
      if (bySession) merged = mergeWorkerIdentity(merged, bySession);
    }
    const taskId = merged.taskId ?? msg.taskId;
    if (isWorkerIdentityIndex(index) && taskId) {
      const byTask = index.byTaskId.get(taskId);
      if (byTask) merged = mergeWorkerIdentity(merged, byTask);
    }
  }

  // 第 4 层：补全通知正文与同批待验收中携带的内嵌线索
  merged = mergeWorkerIdentity(merged, {
    ...(msg.taskTitle ? { title: msg.taskTitle } : {}),
    ...(msg.taskId ? { taskId: msg.taskId } : {}),
    ...(msg.workflowName ? { workflowName: msg.workflowName } : {}),
    ...(msg.nodeName ? { nodeName: msg.nodeName } : {}),
  });

  const shortId =
    shortIdTag(msg.dispatchId) ??
    (msg.from && msg.from !== HOST_SENDER ? shortIdTag(msg.from) : undefined);

  return finalizeResolvedIdentity(merged, roles, shortId, t);
}

/**
 * 综合多源索引为待验收条目解析结构化 Worker 身份。
 */
export function resolveReviewWorkerIdentity(
  review: ParsedOrchestrationReview,
  index?: WorkerIdentitySource | null,
  roles?: readonly Pick<Role, 'id' | 'name'>[],
  t?: T
): ResolvedWorkerIdentity {
  let merged: WorkerIdentity = {};
  if (index) {
    const byDispatch = lookupDispatchTitle(index, review.dispatchId);
    if (byDispatch) merged = mergeWorkerIdentity(merged, byDispatch);
    if (isWorkerIdentityIndex(index) && review.taskId) {
      const byTask = index.byTaskId.get(review.taskId);
      if (byTask) merged = mergeWorkerIdentity(merged, byTask);
    }
  }
  merged = mergeWorkerIdentity(merged, {
    title: nonEmpty(review.title),
    taskId: nonEmpty(review.taskId),
  });
  return finalizeResolvedIdentity(merged, roles, shortIdTag(review.dispatchId), t);
}

// ---------------------------------------------------------------------------
// 动作标签与单行摘要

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

function formatIdentitySummaryLine(
  t: T,
  identity: ResolvedWorkerIdentity,
  fallbackLabel: string,
  shortAction: string,
  preview: string
): string {
  if (identity.roleBadge) {
    return preview
      ? t('chat.orchestrationNotice.summaryWithIdentity', {
          identity: identity.fullLabel,
          action: shortAction,
          preview,
        })
      : t('chat.orchestrationNotice.summaryWithIdentityOnly', {
          identity: identity.fullLabel,
          action: shortAction,
        });
  }
  return formatSummaryLine(t, fallbackLabel, identity.workerTitle || undefined, preview);
}

function workerDoneStatusLabel(msg: ParsedOrchestrationMessage, t: T): string | undefined {
  if (msg.outcome === 'succeeded' || msg.outcome === 'failed') {
    const base = t(`orchestration.outcome.${msg.outcome}`);
    return msg.followUp ? t('orchestration.followUp', { outcome: base }) : base;
  }
  return msg.subject;
}

/** 统一计算单条消息的语气、标题文案、短动作与徽标文本，避免卡片头部与展开详情重复判断 */
export function messageActionMeta(
  msg: ParsedOrchestrationMessage,
  t: T
): {
  tone: OrchestrationNoticeTone;
  label: string;
  shortAction: string;
  statusLabel?: string;
  actionStatusBadge: string;
} {
  if (msg.type === 'worker_done') {
    if (msg.outcome === 'succeeded') {
      const shortAction = t('orchestration.messageTypes.worker_done');
      const statusLabel = workerDoneStatusLabel(msg, t) ?? t('orchestration.outcome.succeeded');
      return {
        tone: 'success',
        label: t('chat.orchestrationNotice.workerReport'),
        shortAction,
        statusLabel,
        actionStatusBadge: t('chat.orchestrationNotice.actionStatusPair', {
          action: shortAction,
          status: statusLabel,
        }),
      };
    }
    if (msg.outcome === 'failed') {
      const shortAction = t('chat.orchestrationNotice.failedReport');
      const statusLabel = workerDoneStatusLabel(msg, t);
      return {
        tone: 'danger',
        label: t('chat.orchestrationNotice.workerFailedReport'),
        shortAction,
        ...(statusLabel ? { statusLabel } : {}),
        actionStatusBadge: msg.followUp
          ? t('orchestration.followUp', { outcome: shortAction })
          : shortAction,
      };
    }
    const shortAction = t('orchestration.messageTypes.worker_done');
    return {
      tone: 'info',
      label: t('chat.orchestrationNotice.workerReport'),
      shortAction,
      ...(msg.subject ? { statusLabel: msg.subject } : {}),
      actionStatusBadge: msg.subject
        ? t('chat.orchestrationNotice.actionStatusPair', {
            action: shortAction,
            status: msg.subject,
          })
        : shortAction,
    };
  }
  if (msg.type === 'question') {
    const shortAction = t('orchestration.messageTypes.question');
    const statusLabel = t('orchestration.awaitingReply');
    return {
      tone: 'warning',
      label: t('chat.orchestrationNotice.workerQuestion'),
      shortAction,
      statusLabel,
      actionStatusBadge: t('chat.orchestrationNotice.actionStatusPair', {
        action: shortAction,
        status: statusLabel,
      }),
    };
  }
  const shortAction = t('orchestration.messageTypes.escalation');
  const statusLabel = msg.subject || t('chat.orchestrationNotice.waitingDecision');
  return {
    tone: 'danger',
    label: t('chat.orchestrationNotice.escalation'),
    shortAction,
    statusLabel,
    actionStatusBadge: t('chat.orchestrationNotice.actionStatusPair', {
      action: shortAction,
      status: statusLabel,
    }),
  };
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

function previewBodyOfMessage(msg: ParsedOrchestrationMessage): string {
  // 提问前缀里的工作流与节点已显示在身份徽标中，单行预览去掉该前缀避免重复
  if (msg.type === 'question') {
    return msg.body.replace(WORKFLOW_QUESTION_RE, '');
  }
  return msg.body;
}

/**
 * 为编排唤醒通知生成人类可读的单行摘要与卡片色调元数据；
 * 可传入多源 `WorkerIdentityIndex`（或兼容旧版的 `taskTitlesByDispatch`）与 `roles`。
 */
export function summarizeOrchestrationNotice(
  rawText: string,
  t: T,
  identityOrTitles?: WorkerIdentitySource | null,
  roles?: readonly Pick<Role, 'id' | 'name'>[]
): OrchestrationNoticeSummary | null {
  const parsed = parseOrchestrationNotice(rawText);
  if (!parsed) return null;

  const previewOfMessage = (msg: ParsedOrchestrationMessage): string => {
    const plain = cleanMarkdownToPlainText(previewBodyOfMessage(msg));
    if (plain) return clipPreview(plain);
    if (msg.filesModified.length > 0) {
      return t('chat.orchestrationNotice.filesSummary', { count: msg.filesModified.length });
    }
    return '';
  };

  if (parsed.messages.length === 1 && parsed.standaloneReviews.length === 0) {
    const msg = parsed.messages[0];
    if (msg) {
      const identity = resolveMessageWorkerIdentity(msg, identityOrTitles, roles, t);
      const meta = messageActionMeta(msg, t);
      const preview = previewOfMessage(msg);
      const workerLabel = identity.fullLabel || undefined;
      const detailPreview = preview
        ? t('common.labeled', { label: meta.actionStatusBadge, text: preview })
        : meta.actionStatusBadge;

      return {
        tone: meta.tone,
        label: meta.label,
        ...(identity.workerTitle ? { title: identity.workerTitle } : {}),
        ...(identity.roleBadge ? { roleBadge: identity.roleBadge } : {}),
        ...(identity.isWorkflow ? { isWorkflow: true } : {}),
        ...(workerLabel ? { workerLabel } : {}),
        detailPreview,
        ...(meta.statusLabel ? { statusLabel: meta.statusLabel } : {}),
        preview,
        summaryLine: formatIdentitySummaryLine(t, identity, meta.label, meta.shortAction, preview),
      };
    }
  }

  if (parsed.messages.length === 0 && parsed.standaloneReviews.length > 0) {
    const label = t('chat.orchestrationNotice.pendingReview');
    const statusLabel = t('tools.taskStatus.in-review');
    if (parsed.standaloneReviews.length === 1) {
      const review = parsed.standaloneReviews[0];
      if (review) {
        const identity = resolveReviewWorkerIdentity(review, identityOrTitles, roles, t);
        const preview = clipPreview(cleanMarkdownToPlainText(review.summary));
        const workerLabel = identity.fullLabel || undefined;
        const detailPreview = preview
          ? t('common.labeled', { label: statusLabel, text: preview })
          : statusLabel;
        return {
          tone: 'info',
          label,
          title: identity.workerTitle || review.title,
          ...(identity.roleBadge ? { roleBadge: identity.roleBadge } : {}),
          ...(identity.isWorkflow ? { isWorkflow: true } : {}),
          ...(workerLabel ? { workerLabel } : {}),
          detailPreview,
          statusLabel,
          preview,
          summaryLine: formatIdentitySummaryLine(t, identity, label, statusLabel, preview),
        };
      }
    }
    const separator = t('orchestration.nameSeparator');
    const reviewLabels = parsed.standaloneReviews.map((review) => {
      const identity = resolveReviewWorkerIdentity(review, identityOrTitles, roles, t);
      return identity.fullLabel || review.title;
    });
    const preview = clipPreview(reviewLabels.join(separator));
    const countLabel = t('chat.orchestrationNotice.pendingReviewCount', {
      count: parsed.standaloneReviews.length,
    });
    const workerLabel =
      reviewLabels.length <= 2
        ? reviewLabels.join(separator)
        : `${reviewLabels.slice(0, 2).join(separator)} ${t('chat.orchestrationNotice.moreWorkers', {
            count: reviewLabels.length - 2,
          })}`;
    return {
      tone: 'info',
      label,
      statusLabel,
      workerLabel,
      detailPreview: countLabel,
      preview,
      summaryLine: formatSummaryLine(t, countLabel, undefined, preview),
    };
  }

  if (parsed.messages.length > 0 || parsed.standaloneReviews.length > 0) {
    const tone = resolveBatchTone(parsed.messages, parsed.standaloneReviews);
    const label = t('chat.orchestrationNotice.batchSummary');
    const totalCount = parsed.messages.length + parsed.standaloneReviews.length;
    const separator = t('orchestration.nameSeparator');
    const identities = [
      ...parsed.messages.map((msg) => ({
        identity: resolveMessageWorkerIdentity(msg, identityOrTitles, roles, t),
        fallbackPreview: previewOfMessage(msg),
      })),
      ...parsed.standaloneReviews.map((review) => ({
        identity: resolveReviewWorkerIdentity(review, identityOrTitles, roles, t),
        fallbackPreview: review.title,
      })),
    ];
    const parts = identities
      .map((item) => item.identity.fullLabel || item.fallbackPreview)
      .filter((part) => part !== '');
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
    const countLabel = t('chat.orchestrationNotice.batchSummaryCount', { count: totalCount });
    const workerLabel =
      parts.length === 0
        ? undefined
        : parts.length <= 2
          ? parts.join(separator)
          : `${parts.slice(0, 2).join(separator)} ${t('chat.orchestrationNotice.moreWorkers', {
              count: parts.length - 2,
            })}`;
    const detailPreview = statusLabel
      ? t('chat.orchestrationNotice.actionStatusPair', { action: countLabel, status: statusLabel })
      : countLabel;
    return {
      tone,
      label,
      ...(workerLabel ? { workerLabel } : {}),
      detailPreview,
      ...(statusLabel ? { statusLabel } : {}),
      preview,
      summaryLine: formatSummaryLine(t, countLabel, undefined, preview),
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
