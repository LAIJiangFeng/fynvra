import type { Message } from '@fynvra/core';
import {
  appendChatFiles,
  isOrchestrationNoticeText,
  ORCHESTRATION_NOTICE_PREFIX,
} from '@shared/types/chat';
import { describe, expect, it } from 'vitest';
import { wakePrompt } from '../../../main/services/agentHost/coordinatorWake';
import type { PendingCoordinatorReview } from '../../../main/services/orchestration/service';
import { translatorOf } from '../../i18n';
import {
  cleanMarkdownToPlainText,
  parseOrchestrationNotice,
  summarizeOrchestrationNotice,
} from './orchestrationNotice';

const zh = translatorOf('zh-CN');
const en = translatorOf('en');

function workerMsg(overrides: Partial<Message> & { id: string }): Message {
  return {
    runId: 'run_1',
    from: 'session_worker_1',
    to: 'session_coord',
    type: 'worker_done',
    body: '已完成任务。',
    createdAt: 1,
    ...overrides,
  };
}

function pendingReview(overrides?: {
  taskId?: string;
  title?: string;
  dispatchId?: string;
  summary?: string;
}): PendingCoordinatorReview {
  const dispatchId = overrides?.dispatchId ?? 'dispatch_1';
  const taskId = overrides?.taskId ?? 'task_1';
  return {
    taskId,
    title: overrides?.title ?? '实现消息折叠卡片',
    dispatch: {
      id: dispatchId,
      taskId,
      workerSessionId: 'session_worker_1',
      worktreeId: 'wt_1',
      branch: 'fynvra/worker',
      startedAt: 1,
      settledAt: 2,
      outcome: 'succeeded',
      summary: overrides?.summary ?? '完成核心逻辑与单元测试。',
    },
  };
}

describe('isOrchestrationNoticeText', () => {
  it('识别普通编排前缀及带附件头部的编排通知，不误伤普通消息', () => {
    expect(isOrchestrationNoticeText(`${ORCHESTRATION_NOTICE_PREFIX}\n\nhi`)).toBe(true);
    expect(
      isOrchestrationNoticeText(
        appendChatFiles(`${ORCHESTRATION_NOTICE_PREFIX}\n\nhi`, [
          { name: 'note.md', text: 'content' },
        ])
      )
    ).toBe(true);
    expect(isOrchestrationNoticeText('请帮我修复这个问题')).toBe(false);
  });
});

describe('cleanMarkdownToPlainText', () => {
  it('清理常见 Markdown 标记并保留文件名与标识符中的下划线', () => {
    const raw = [
      '### 1. 修改完成',
      '- 更新了 **user_message_nav.ts** 中的 `buildUserNavEntries()`',
      '- 查看 [设计文档](https://example.com/doc)',
      '```ts',
      'const foo_bar = 1;',
      '```',
    ].join('\n');
    expect(cleanMarkdownToPlainText(raw)).toBe(
      '修改完成 更新了 user_message_nav.ts 中的 buildUserNavEntries() 查看 设计文档 const foo_bar = 1;'
    );
  });
});

describe('parseOrchestrationNotice 与 summarizeOrchestrationNotice', () => {
  it('非编排通知返回 null', () => {
    expect(parseOrchestrationNotice('普通用户提问')).toBeNull();
    expect(summarizeOrchestrationNotice('普通用户提问', zh)).toBeNull();
  });

  it('解析真实 wakePrompt 的 worker_done 成功汇报，保留内嵌 ### 标题并剥离文件段与调度指令', () => {
    const body = [
      '### 1. question — 这只是正文里的三级标题',
      '正文里甚至提到了 Next: fake instruction 与 Handle these now. Check list_workers for current status and dispatch IDs before acting;',
      '',
      '### 2. 完成细节',
      '- 修复了 **card_state** 的边界条件',
      '',
      'Files modified (2):',
      '- src/renderer/components/chat/OrchestrationNoticeCard.tsx',
      '- src/renderer/components/chat/MessageItem.tsx',
    ].join('\n');

    const prompt = wakePrompt(
      [
        workerMsg({
          id: 'msg_done_1',
          dispatchId: 'disp_1',
          subject: 'succeeded',
          body,
        }),
      ],
      [
        pendingReview({
          taskId: 'task_ui',
          title: '优化通知卡片',
          dispatchId: 'disp_1',
          summary: body,
        }),
      ]
    );

    const parsed = parseOrchestrationNotice(prompt);
    expect(parsed).not.toBeNull();
    expect(parsed?.messages).toHaveLength(1);
    expect(parsed?.standaloneReviews).toEqual([]);

    const item = parsed?.messages[0];
    expect(item).toMatchObject({
      type: 'worker_done',
      dispatchId: 'disp_1',
      subject: 'succeeded',
      outcome: 'succeeded',
      from: 'session_worker_1',
      messageId: 'msg_done_1',
      taskTitle: '优化通知卡片',
      taskId: 'task_ui',
      filesModified: [
        'src/renderer/components/chat/OrchestrationNoticeCard.tsx',
        'src/renderer/components/chat/MessageItem.tsx',
      ],
    });
    expect(item?.body).toContain('### 1. question — 这只是正文里的三级标题');
    expect(item?.body).toContain('### 2. 完成细节');
    expect(item?.body).not.toContain('Files modified (2):');
    expect(item?.body).not.toContain('check list_workers for the current task');
    expect(item?.body).not.toContain('Respect the user');

    const summary = summarizeOrchestrationNotice(prompt, zh);
    expect(summary).toMatchObject({
      tone: 'success',
      label: 'Worker 完成汇报',
      title: '优化通知卡片',
      statusLabel: '成功',
    });
    expect(summary?.summaryLine).toContain('Worker 完成汇报 · 优化通知卡片：');
    expect(summary?.preview).toContain('card_state');
  });

  it('解析工作流跨节点汇总的 Files modified across all nodes 与 follow-up 失败汇报', () => {
    const prompt = wakePrompt([
      workerMsg({
        id: 'msg_fail_1',
        dispatchId: 'disp_wf',
        subject: 'failed (follow-up)',
        body: [
          'Workflow "ci" failed (rounds 1/2).',
          '',
          'Files modified across all nodes (2):',
          '- src/a.ts',
          '- src/b.ts',
        ].join('\n'),
      }),
    ]);

    const parsed = parseOrchestrationNotice(prompt);
    expect(parsed?.messages).toHaveLength(1);
    expect(parsed?.messages[0]).toMatchObject({
      type: 'worker_done',
      outcome: 'failed',
      followUp: true,
      filesModified: ['src/a.ts', 'src/b.ts'],
    });
    expect(parsed?.messages[0]?.body).toBe('Workflow "ci" failed (rounds 1/2).');

    const titles = new Map([['disp_wf', '运行工作流检查']]);
    const summaryZh = summarizeOrchestrationNotice(prompt, zh, titles);
    expect(summaryZh).toMatchObject({
      tone: 'danger',
      label: 'Worker 失败汇报',
      title: '运行工作流检查',
      statusLabel: '失败（追加）',
    });

    const summaryEn = summarizeOrchestrationNotice(prompt, en, titles);
    expect(summaryEn).toMatchObject({
      tone: 'danger',
      label: 'Worker failed',
      title: '运行工作流检查',
      statusLabel: 'Failed (follow-up)',
    });
  });

  it('解析 question 与 escalation 并从外部映射补全标题，彻底剥离尾部指令', () => {
    const questionPrompt = wakePrompt([
      workerMsg({
        id: 'msg_q',
        dispatchId: 'disp_q',
        type: 'question',
        subject: undefined,
        body: '接口返回字段使用 `camelCase` 还是 `snake_case`？',
      }),
    ]);
    const parsedQ = parseOrchestrationNotice(questionPrompt);
    expect(parsedQ?.messages[0]).toMatchObject({
      type: 'question',
      dispatchId: 'disp_q',
      body: '接口返回字段使用 `camelCase` 还是 `snake_case`？',
    });
    const summaryQ = summarizeOrchestrationNotice(
      questionPrompt,
      zh,
      new Map([['disp_q', '对齐接口结构']])
    );
    expect(summaryQ).toMatchObject({
      tone: 'warning',
      label: 'Worker 提问',
      title: '对齐接口结构',
      statusLabel: '等待答复',
      preview: '接口返回字段使用 camelCase 还是 snake_case？',
    });

    const escalationPrompt = wakePrompt([
      workerMsg({
        id: 'msg_esc',
        dispatchId: undefined,
        from: 'fynvra',
        type: 'escalation',
        subject: 'queued task abandoned',
        body: 'Task task_9 ("清理旧配置") was abandoned before it started.',
      }),
    ]);
    const parsedEsc = parseOrchestrationNotice(escalationPrompt);
    expect(parsedEsc?.messages[0]).toMatchObject({
      type: 'escalation',
      from: 'fynvra',
      subject: 'queued task abandoned',
    });
    expect(parsedEsc?.messages[0]?.dispatchId).toBeUndefined();
    const summaryEsc = summarizeOrchestrationNotice(escalationPrompt, zh);
    expect(summaryEsc).toMatchObject({
      tone: 'danger',
      label: '编排上报',
      statusLabel: 'queued task abandoned',
    });
  });

  it('同批 messages + reviews 补全缺失 outcome 并按 dispatchId 去重，其余待验收保留在 standaloneReviews', () => {
    const prompt = wakePrompt(
      [
        workerMsg({
          id: 'msg_1',
          dispatchId: 'disp_new',
          // 刻意省略 subject，验证可由待验收区补全 outcome 为 succeeded
          subject: undefined,
          body: '本次刚完成的新汇报正文。',
        }),
      ],
      [
        pendingReview({
          taskId: 'task_new',
          title: '新完成任务',
          dispatchId: 'disp_new',
          summary: '本次刚完成的新汇报正文（不应在 standaloneReviews 重复出现）。',
        }),
        pendingReview({
          taskId: 'task_old',
          title: '早前待验收任务',
          dispatchId: 'disp_old',
          summary: '早前已完成等待合并的总结。',
        }),
      ]
    );

    const parsed = parseOrchestrationNotice(prompt);
    expect(parsed?.messages).toHaveLength(1);
    expect(parsed?.messages[0]).toMatchObject({
      dispatchId: 'disp_new',
      taskTitle: '新完成任务',
      taskId: 'task_new',
      outcome: 'succeeded',
    });
    expect(parsed?.reviews).toHaveLength(2);
    expect(parsed?.standaloneReviews).toEqual([
      {
        taskId: 'task_old',
        title: '早前待验收任务',
        dispatchId: 'disp_old',
        summary: '早前已完成等待合并的总结。',
      },
    ]);

    const summary = summarizeOrchestrationNotice(prompt, zh);
    expect(summary?.tone).toBe('info');
    expect(summary?.summaryLine).toContain('Worker 通知（2 条）');
    expect(summary?.summaryLine).toContain('新完成任务');
    expect(summary?.summaryLine).toContain('早前待验收任务');
  });

  it('仅含待验收提醒时解析 standaloneReviews 并生成待验收摘要', () => {
    const prompt = wakePrompt(
      [],
      [
        pendingReview({
          taskId: 'task_r1',
          title: '补充文档说明',
          dispatchId: 'disp_r1',
          summary: '已更新 README 与架构图。',
        }),
      ]
    );

    const parsed = parseOrchestrationNotice(prompt);
    expect(parsed?.messages).toEqual([]);
    expect(parsed?.standaloneReviews).toEqual([
      {
        taskId: 'task_r1',
        title: '补充文档说明',
        dispatchId: 'disp_r1',
        summary: '已更新 README 与架构图。',
      },
    ]);

    const summary = summarizeOrchestrationNotice(prompt, zh);
    expect(summary).toMatchObject({
      tone: 'info',
      label: '待验收提醒',
      title: '补充文档说明',
      statusLabel: '待验收',
      preview: '已更新 README 与架构图。',
      summaryLine: '待验收提醒 · 补充文档说明：已更新 README 与架构图。',
    });
  });

  it('非标准文本走 fallbackBody 兜底，且剥离直引号版本的尾部英文指令', () => {
    const customNotice = [
      ORCHESTRATION_NOTICE_PREFIX,
      '',
      '自定义系统提醒：**请核对上下文**',
      '',
      'Handle these now. Check list_workers for current status and dispatch IDs before acting; extra tail',
      "Respect the user's latest instructions, stop requests and required approvals.",
    ].join('\n');

    const parsed = parseOrchestrationNotice(customNotice);
    expect(parsed).toEqual({
      messages: [],
      reviews: [],
      standaloneReviews: [],
      fallbackBody: '自定义系统提醒：**请核对上下文**',
    });

    const summary = summarizeOrchestrationNotice(customNotice, zh);
    expect(summary).toEqual({
      tone: 'info',
      label: '编排通知',
      preview: '自定义系统提醒：请核对上下文',
      summaryLine: '编排通知：自定义系统提醒：请核对上下文',
    });
  });
});
