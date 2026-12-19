import type { Message, Task, TaskWorkflow } from '@fynvra/core';
import {
  appendChatFiles,
  type ChatToolCall,
  isOrchestrationNoticeText,
  ORCHESTRATION_NOTICE_PREFIX,
  type SessionSummary,
} from '@shared/types/chat';
import type { OrchestrationSnapshotView } from '@shared/types/orchestration';
import { describe, expect, it } from 'vitest';
import { wakePrompt } from '../../../main/services/agentHost/coordinatorWake';
import type { PendingCoordinatorReview } from '../../../main/services/orchestration/service';
import { translatorOf } from '../../i18n';
import {
  buildWorkerIdentityIndex,
  cleanMarkdownToPlainText,
  parseOrchestrationNotice,
  resolveMessageWorkerIdentity,
  resolveReviewWorkerIdentity,
  shortIdTag,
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

function makeSession(
  overrides: Partial<SessionSummary> & { id: string; roleId: string; title: string }
): SessionSummary {
  return {
    workspaceId: 'ws_1',
    cwd: '/repo',
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    approvalMode: 'auto-edits',
    ...overrides,
  };
}

function makeToolCall(
  overrides: Partial<ChatToolCall> & { id: string; name: string }
): ChatToolCall {
  return {
    args: {},
    status: 'done',
    ...overrides,
  };
}

const TEST_ROLES = [
  { id: 'worker', name: 'Worker' },
  { id: 'dev', name: '开发工程师' },
  { id: 'tester', name: '测试工程师' },
];

describe('buildWorkerIdentityIndex 与多源 Worker 身份解析', () => {
  it('第 1 层快照支持工作流节点映射、reject_work 重试后按 from 回查，且汇总 dispatch 不覆盖节点角色', () => {
    const workflow: TaskWorkflow = {
      id: 'wf_std',
      name: '标准开发',
      maxRounds: 2,
      rounds: 0,
      steps: [
        { id: 'step_dev', name: '开发', roleId: 'dev', instructions: '', needs: [] },
        { id: 'step_test', name: '测试', roleId: 'tester', instructions: '', needs: ['step_dev'] },
      ],
      nodes: [
        {
          id: 'step_dev',
          status: 'passed',
          parts: [{ title: '', spec: '', status: 'passed', dispatchId: 'dispatch_n1' }],
        },
        {
          id: 'step_test',
          status: 'passed',
          parts: [{ title: '', spec: '', status: 'passed', dispatchId: 'dispatch_n2' }],
        },
      ],
      launches: [],
      history: [],
    };
    const tasks: Task[] = [
      {
        id: 'task_retry',
        runId: 'run_1',
        title: '修复重试身份丢失',
        spec: '...',
        roleId: 'dev',
        status: 'in-progress',
        dependsOn: [],
      },
      {
        id: 'task_wf',
        runId: 'run_1',
        title: '知识检索回归测试',
        spec: '...',
        roleId: 'tester',
        status: 'in-review',
        dependsOn: [],
        workflow,
      },
    ];
    const snapshot: OrchestrationSnapshotView = {
      runs: [
        {
          id: 'run_1',
          workspaceId: 'ws_1',
          coordinatorSessionId: 's_coord',
          objective: 'x',
          createdAt: 1,
        },
      ],
      tasks,
      dispatches: [
        {
          id: 'dispatch_old',
          taskId: 'task_retry',
          workerSessionId: 'session_retry_worker',
          worktreeId: 'wt_1',
          branch: 'fynvra/retry',
          startedAt: 1,
        },
        {
          id: 'dispatch_rep',
          taskId: 'task_wf',
          workerSessionId: 'session_wf_test',
          worktreeId: 'wt_2',
          branch: 'fynvra/wf',
          startedAt: 20,
          settledAt: 25,
          outcome: 'succeeded',
        },
        {
          id: 'dispatch_n2',
          taskId: 'task_wf',
          workerSessionId: 'session_wf_test',
          worktreeId: 'wt_2',
          branch: 'fynvra/wf',
          nodeId: 'step_test',
          startedAt: 10,
          settledAt: 18,
          outcome: 'succeeded',
        },
      ],
      worktrees: [],
      messages: [],
    };

    const index = buildWorkerIdentityIndex({ snapshot, roles: TEST_ROLES });

    // reject_work 后 dispatchId 变为 dispatch_new，但消息 from 仍为 session_retry_worker
    const retriedPrompt = wakePrompt([
      workerMsg({
        id: 'm_retry',
        dispatchId: 'dispatch_new_after_reject',
        from: 'session_retry_worker',
        type: 'worker_done',
        subject: 'succeeded',
        body: '已按审查意见修复。',
      }),
    ]);
    const retriedMsg = parseOrchestrationNotice(retriedPrompt)?.messages[0];
    expect(retriedMsg).toBeDefined();
    expect(
      retriedMsg && resolveMessageWorkerIdentity(retriedMsg, index, TEST_ROLES, zh)
    ).toMatchObject({
      roleId: 'dev',
      roleName: '开发工程师',
      roleBadge: '开发工程师',
      workerTitle: '修复重试身份丢失',
      fullLabel: '开发工程师 · 修复重试身份丢失',
      isWorkflow: false,
      taskId: 'task_retry',
    });

    // 工作流节点提问（即使排在汇总 dispatch_rep 之后，nodeName 也不被覆盖）
    const nodeQPrompt = wakePrompt([
      workerMsg({
        id: 'm_node_q',
        dispatchId: 'dispatch_n2',
        from: 'session_wf_test',
        type: 'question',
        subject: undefined,
        body: '[Workflow "标准开发" · node "测试"] 是否需要跑全量？',
      }),
    ]);
    const nodeQMsg = parseOrchestrationNotice(nodeQPrompt)?.messages[0];
    expect(nodeQMsg && resolveMessageWorkerIdentity(nodeQMsg, index, TEST_ROLES, zh)).toMatchObject(
      {
        roleId: 'tester',
        roleName: '测试工程师',
        workflowName: '标准开发',
        nodeName: '测试',
        roleBadge: '标准开发 · 测试',
        workerTitle: '知识检索回归测试',
        fullLabel: '标准开发 · 测试 · 知识检索回归测试',
        isWorkflow: true,
      }
    );

    // 工作流整体汇报（from 为 fynvra）展示工作流徽标
    const wfDonePrompt = wakePrompt([
      workerMsg({
        id: 'm_wf_done',
        dispatchId: 'dispatch_rep',
        from: 'fynvra',
        type: 'worker_done',
        subject: 'succeeded',
        body: 'Workflow "标准开发" finished: every node passed.',
      }),
    ]);
    const wfDoneMsg = parseOrchestrationNotice(wfDonePrompt)?.messages[0];
    expect(
      wfDoneMsg && resolveMessageWorkerIdentity(wfDoneMsg, index, TEST_ROLES, zh)
    ).toMatchObject({
      workflowName: '标准开发',
      roleBadge: '工作流 · 标准开发',
      workerTitle: '知识检索回归测试',
      fullLabel: '工作流 · 标准开发 · 知识检索回归测试',
      isWorkflow: true,
    });
  });

  it('第 2 层从活跃与已归档 SessionSummary（按 from 或 dispatchId）回溯 Worker 标题与角色', () => {
    const sessions: SessionSummary[] = [
      makeSession({
        id: 'session_active_dev',
        roleId: 'dev',
        title: '主栈应用对齐端口配置',
        dispatchId: 'dispatch_active_1',
      }),
    ];
    const archivedSessions: SessionSummary[] = [
      makeSession({
        id: 'session_archived_test',
        roleId: 'tester',
        title: '补充归档回归用例',
        dispatchId: 'dispatch_archived_1',
        archivedAt: 99,
      }),
    ];
    const index = buildWorkerIdentityIndex({
      snapshot: null,
      sessions,
      archivedSessions,
      roles: TEST_ROLES,
    });

    const qPrompt = wakePrompt([
      workerMsg({
        id: 'm_q1',
        // 即使 dispatchId 已因重试而变化，仍能按 from 命中活跃会话
        dispatchId: 'dispatch_active_2',
        from: 'session_active_dev',
        type: 'question',
        subject: undefined,
        body: '端口是否统一改为 5173？',
      }),
      workerMsg({
        id: 'm_f1',
        dispatchId: 'dispatch_archived_1',
        from: 'session_other',
        type: 'worker_done',
        subject: 'failed',
        body: '测试运行超时。',
      }),
    ]);

    const parsed = parseOrchestrationNotice(qPrompt);
    expect(parsed?.messages).toHaveLength(2);
    const id0 = parsed?.messages[0]
      ? resolveMessageWorkerIdentity(parsed.messages[0], index, TEST_ROLES, zh)
      : undefined;
    const id1 = parsed?.messages[1]
      ? resolveMessageWorkerIdentity(parsed.messages[1], index, TEST_ROLES, zh)
      : undefined;
    expect(id0).toMatchObject({
      roleBadge: '开发工程师',
      workerTitle: '主栈应用对齐端口配置',
      fullLabel: '开发工程师 · 主栈应用对齐端口配置',
    });
    expect(id1).toMatchObject({
      roleBadge: '测试工程师',
      workerTitle: '补充归档回归用例',
      fullLabel: '测试工程师 · 补充归档回归用例',
    });
  });

  it('第 3 层从 dispatch_task / list_workers / reject_work 历史工具调用回溯，兼容 MCP 工具名前缀', () => {
    const toolCalls: ChatToolCall[] = [
      makeToolCall({
        id: 'tc_1',
        name: 'dispatch_task',
        args: { title: '默认角色任务', spec: 'do work' },
        output: [
          '## Task dispatched',
          '- task_id: `task_plain`',
          '- dispatch_id: `dispatch_plain_1`',
          '- title: 默认角色任务',
          '- role: worker',
          '- status: in-progress',
        ].join('\n'),
      }),
      makeToolCall({
        id: 'tc_2',
        name: 'mcp__fynvra__dispatch_task',
        args: { title: '自定义角色任务', role: 'dev', spec: 'do dev' },
        output: [
          '## Task dispatched',
          '- task_id: `task_dev`',
          '- dispatch_id: `dispatch_dev_1`',
          '- title: 自定义角色任务',
          '- role: dev',
        ].join('\n'),
      }),
      makeToolCall({
        id: 'tc_3',
        name: 'mcp_fynvra_dispatch_task',
        args: { title: '工作流发布校验', workflow: '标准开发', spec: 'check' },
        output: [
          '## Task dispatched',
          '- task_id: `task_wf_hist`',
          '- dispatch_id: `dispatch_wf_n1`',
          '- title: 工作流发布校验',
          '- role: dev',
          '- workflow 标准开发 · 开发 [dev] → 测试 [tester] · rounds 0/2',
          '- nodes:',
          '  - running · 开发 · role: dev · dispatch_id: `dispatch_wf_n1` · own worktree',
          '  - waiting · 测试 · role: tester',
        ].join('\n'),
      }),
      makeToolCall({
        id: 'tc_4',
        name: 'mcp__fynvra__list_workers',
        args: {},
        output: [
          '## Workers (1)',
          '',
          '### `task_wf_hist` · 工作流发布校验',
          '- status: in-review · role: tester',
          '- workflow 标准开发 · 开发 [dev] → 测试 [tester] · rounds 0/2',
          '- nodes:',
          '  - passed · 开发 · role: dev · dispatch_id: `dispatch_wf_n1` · own worktree',
          '  - passed · 测试 · role: tester · dispatch_id: `dispatch_wf_n2` · own worktree',
          '- whole-workflow result (use it for review / merge / reject):',
          '- dispatch_id: `dispatch_wf_rep` · branch: `fynvra/wf-check`',
        ].join('\n'),
      }),
      makeToolCall({
        id: 'tc_5',
        name: 'reject_work',
        args: { dispatch_id: 'dispatch_wf_rep', feedback: '请补充边界断言' },
        output: [
          '## Workflow restarted · dispatch `dispatch_wf_rep`',
          '- message_id: `msg_r1`',
          '- new dispatch_id: `dispatch_wf_restarted` (a start node)',
        ].join('\n'),
      }),
      // 错误的工具调用应被忽略
      makeToolCall({
        id: 'tc_err',
        name: 'dispatch_task',
        status: 'error',
        args: { title: '失败派发', role: 'dev' },
        output: '- dispatch_id: `dispatch_plain_1`\n- title: 错误标题',
      }),
    ];

    const index = buildWorkerIdentityIndex({
      snapshot: null,
      messages: [{ toolCalls }],
      roles: TEST_ROLES,
    });

    expect(index.byDispatchId.get('dispatch_plain_1')).toMatchObject({
      taskId: 'task_plain',
      title: '默认角色任务',
      roleId: 'worker',
      roleName: 'Worker',
    });
    expect(index.byDispatchId.get('dispatch_dev_1')).toMatchObject({
      taskId: 'task_dev',
      title: '自定义角色任务',
      roleId: 'dev',
      roleName: '开发工程师',
    });
    expect(index.byDispatchId.get('dispatch_wf_n2')).toMatchObject({
      taskId: 'task_wf_hist',
      title: '工作流发布校验',
      workflowName: '标准开发',
      nodeName: '测试',
      roleId: 'tester',
      roleName: '测试工程师',
    });
    expect(index.byDispatchId.get('dispatch_wf_restarted')).toMatchObject({
      taskId: 'task_wf_hist',
      title: '工作流发布校验',
      workflowName: '标准开发',
    });

    // 验证通过 list_workers 回溯出的节点在 question 通知上的完整摘要
    const nodeQuestionPrompt = wakePrompt([
      workerMsg({
        id: 'm_q_hist',
        dispatchId: 'dispatch_wf_n2',
        from: 'session_gone',
        type: 'question',
        subject: undefined,
        body: '[Workflow "标准开发" · node "测试"] 需要补跑 E2E 吗？',
      }),
    ]);
    const summaryZh = summarizeOrchestrationNotice(nodeQuestionPrompt, zh, index, TEST_ROLES);
    expect(summaryZh).toMatchObject({
      tone: 'warning',
      title: '工作流发布校验',
      roleBadge: '标准开发 · 测试',
      isWorkflow: true,
      workerLabel: '标准开发 · 测试 · 工作流发布校验',
      detailPreview: '提问 · 等待答复：需要补跑 E2E 吗？',
      preview: '需要补跑 E2E 吗？',
      summaryLine: '【标准开发 · 测试 · 工作流发布校验】提问：需要补跑 E2E 吗？',
    });
  });

  it('第 4 层为无外部上下文的消息生成短 ID 兜底，并处理批量并行 Worker 汇报', () => {
    expect(shortIdTag('dispatch_0mxnghgg8aub5my2bjt')).toBe('#my2bjt');
    expect(shortIdTag('session_abc')).toBe('#abc');
    expect(shortIdTag(undefined)).toBeUndefined();

    // 没有任何外部上下文时的短 ID 兜底
    const orphanPrompt = wakePrompt([
      workerMsg({
        id: 'm_orphan',
        dispatchId: 'dispatch_0mxnghgg8aub5my2bjt',
        from: 'session_0mxnghgg8abc123456',
        type: 'worker_done',
        subject: 'failed',
        body: '缺少环境变量配置。',
      }),
    ]);
    const orphanSummary = summarizeOrchestrationNotice(orphanPrompt, zh);
    expect(orphanSummary).toMatchObject({
      tone: 'danger',
      title: '#my2bjt',
      workerLabel: '#my2bjt',
      detailPreview: '失败汇报：缺少环境变量配置。',
      summaryLine: 'Worker 失败汇报 · #my2bjt：缺少环境变量配置。',
    });

    // 多条并行 Worker 批量汇报（成功 + 失败 + 提问）
    const index = buildWorkerIdentityIndex({
      sessions: [
        makeSession({ id: 's_w1', roleId: 'dev', title: '重构路由模块', dispatchId: 'd_w1' }),
        makeSession({ id: 's_w2', roleId: 'tester', title: '补全单测矩阵', dispatchId: 'd_w2' }),
        makeSession({ id: 's_w3', roleId: 'worker', title: '清理过时文档', dispatchId: 'd_w3' }),
      ],
      roles: TEST_ROLES,
    });
    const batchPrompt = wakePrompt([
      workerMsg({
        id: 'm_b1',
        dispatchId: 'd_w1',
        from: 's_w1',
        type: 'worker_done',
        subject: 'succeeded',
        body: '路由重构完成。',
      }),
      workerMsg({
        id: 'm_b2',
        dispatchId: 'd_w2',
        from: 's_w2',
        type: 'question',
        subject: undefined,
        body: '是否包含性能基准测试？',
      }),
      workerMsg({
        id: 'm_b3',
        dispatchId: 'd_w3',
        from: 's_w3',
        type: 'worker_done',
        subject: 'failed',
        body: '目标目录不存在。',
      }),
    ]);
    const batchSummaryZh = summarizeOrchestrationNotice(batchPrompt, zh, index, TEST_ROLES);
    expect(batchSummaryZh).toMatchObject({
      tone: 'info',
      workerLabel: '开发工程师 · 重构路由模块、测试工程师 · 补全单测矩阵 +1',
      detailPreview: 'Worker 通知（3 条）',
    });
    expect(batchSummaryZh?.summaryLine).toBe(
      'Worker 通知（3 条）：开发工程师 · 重构路由模块、测试工程师 · 补全单测矩阵、Worker · 清理过时文档'
    );

    const batchSummaryEn = summarizeOrchestrationNotice(batchPrompt, en, index, TEST_ROLES);
    expect(batchSummaryEn?.workerLabel).toBe(
      '开发工程师 · 重构路由模块, 测试工程师 · 补全单测矩阵 +1'
    );

    // 验证 resolveReviewWorkerIdentity 在待验收项上也能补全角色与短码
    const parsedBatch = parseOrchestrationNotice(
      wakePrompt(
        [],
        [
          pendingReview({
            taskId: 't_r',
            title: '独立待验收任务',
            dispatchId: 'dispatch_0mxnghgg8aub5my2bjt',
          }),
        ]
      )
    );
    const review = parsedBatch?.standaloneReviews[0];
    expect(review).toBeDefined();
    expect(
      review &&
        resolveReviewWorkerIdentity(
          review,
          buildWorkerIdentityIndex({
            messages: [
              {
                toolCalls: [
                  makeToolCall({
                    id: 'tc_r',
                    name: 'dispatch_task',
                    args: { title: '独立待验收任务', role: 'dev' },
                    output:
                      '- task_id: `t_r`\n- dispatch_id: `dispatch_0mxnghgg8aub5my2bjt`\n- title: 独立待验收任务\n- role: dev',
                  }),
                ],
              },
            ],
            roles: TEST_ROLES,
          }),
          TEST_ROLES,
          zh
        )
    ).toMatchObject({
      roleBadge: '开发工程师',
      workerTitle: '独立待验收任务',
      fullLabel: '开发工程师 · 独立待验收任务',
      shortId: '#my2bjt',
    });
  });
});
