import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  checkRestrictedCommand,
  type Dispatch,
  type Message,
  normalizeThinkingLevel,
  type Role,
  type Task,
  THINKING_LEVELS,
  thinkingLevelName,
  WORKFLOW_ASSIGN_SUBJECT,
  workflowNodeRows,
  workflowProgressLine,
} from '@fynvra/core';
import { type Static, type TSchema, Type } from 'typebox';
import type {
  AssignWorkflowNodeInput,
  CleanupWorktreeInput,
  CleanupWorktreeOutput,
  DispatchRef,
  DispatchTaskInput,
  MergeWorktreeOutput,
  OpenPullRequestInput,
  OpenPullRequestOutput,
  OrchestrationHost,
  OrchestrationToolName,
  ReadWorkerOutputInput,
  RejectWorkInput,
  ReviewDiffOutput,
  RunChecksInput,
  SendToWorkerInput,
  WaitForWorkersInput,
  WaitForWorkersOutput,
  WorkerEntry,
} from '../host';
import {
  type ArgRecord,
  asRecord,
  clamp,
  compact,
  integerish,
  type Parsed,
  pick,
  requiredText,
  stringEnum,
  stringList,
  trimmed,
} from './args';
import {
  inlineCode as code,
  errorResult,
  fence,
  safely,
  type ToolResult,
  textResult,
  truncateHeadChars,
  truncateTailChars,
} from './result';

export const WAIT_TIMEOUT_MIN_MS = 1_000;
export const WAIT_TIMEOUT_MAX_MS = 900_000;
export const WAIT_TIMEOUT_DEFAULT_MS = 300_000;
/** read_worker_output 每页最多返回的字符数 */
export const WORKER_OUTPUT_PAGE_CHARS = 20_000;
export const DIFF_MAX_CHARS = 40_000;
/** run_checks 保留的输出尾部字符数 */
export const CHECK_OUTPUT_MAX_CHARS = 12_000;
export const DEFAULT_ROLE_ID = 'worker';

const MESSAGE_BODY_MAX_CHARS = 6_000;
const TITLE_MAX_CHARS = 120;
const MAX_LISTED_FILES = 50;

export type RoleOption = Pick<Role, 'id' | 'name' | 'description'>;

/** 可用的工作流（Main 在 spawn 时从注册表读取的清单） */
export interface WorkflowOption {
  id: string;
  name: string;
  description?: string;
  steps: readonly { name: string; roleId: string }[];
  /** 图的文字摘要；有值时工具描述显示它而不是按顺序列出步骤 */
  summary?: string;
}

export interface OrchestrationToolsOptions {
  /**
   * 会话开始时的角色清单：只用于工具描述和把已知名称归一为 id；`role` 是普通字符串，
   * 清单之外的值原样交给 Main，按当前注册表实时解析（id 或名称）。
   */
  roles?: readonly RoleOption[];
  /**
   * 会话开始时的工作流清单：只用于工具描述和名称归一；`workflow` 参数始终存在，
   * 清单之外的值原样交给 Main，按当前注册表实时解析。
   */
  workflows?: readonly WorkflowOption[];
  /**
   * 计划模式的实时开关（宿主持有，随时可变），每次 dispatch_task 调用时读取：为 true 时 dispatch_task
   * 不调用 Host，直接返回错误。其他编排工具不受影响，已经在跑的 worker 照常处理。缺省视为关闭。
   */
  planMode?: () => boolean;
  /** restricted 协调者（§7.14）：merge_worktree 直接拒绝，run_checks 只放行白名单命令（Main 侧再查一次） */
  restricted?: boolean;
}

const RESTRICTED_MERGE_REFUSAL =
  'restricted session: merge_worktree is not allowed; deliver the work with open_pull_request instead';

/** 计划模式下 dispatch_task 的拒绝文本 */
const PLAN_MODE_DISPATCH_REFUSAL =
  'Plan mode is on, so dispatch_task is disabled. If the user asked for a document, write it yourself with write_doc. Otherwise save or update the plan with write_plan, end your turn and ask the user to review it; the user turns plan mode off when the plan is approved.';

/**
 * orchestrator 角色的编排工具，与 {@link OrchestrationHost} 方法一一对应。
 *
 * 每个工具都是「先归一化再校验」：`prepareArguments` 在 pi 的 schema 校验前修正参数形状
 * （别名、trim、clamp、默认值），execute 再做语义校验后调用 Host。execute 永不抛异常。
 */
export function createOrchestrationTools(
  host: OrchestrationHost,
  options: OrchestrationToolsOptions = {}
): ToolDefinition[] {
  const roles = options.roles ?? [];
  const workflows = options.workflows ?? [];
  const planMode = options.planMode ?? (() => false);
  return [
    tool({
      name: 'dispatch_task',
      label: 'Dispatch task',
      description:
        'Create a task and start a worker agent on it in a fresh git worktree (branch fynvra/<slug>); ' +
        'in a workspace without git the worker edits the workspace directory in place instead. ' +
        "The spec is the worker's entire context, so write it as a complete brief. Returns task_id and " +
        'dispatch_id. Workers run in the background; Fynvra wakes you automatically when they report, ' +
        'and wait_for_workers can also collect their results.',
      promptSnippet: 'Start a worker in its own git worktree on a task brief',
      promptGuidelines: [
        'Delegate every code change with dispatch_task; never edit files or run write commands yourself.',
        'Independent tasks can be dispatched back to back so their workers run in parallel; use depends_on only for real ordering constraints.',
      ],
      parameters: dispatchTaskSchema(roles, workflows),
      executionMode: 'sequential',
      normalize: (raw) => normalizeDispatchArgs(raw, roles, workflows),
      run: async (params, signal) => {
        // 计划模式：每次调用都重新读开关，开着就直接拒绝，不调用 Host
        if (planMode()) return errorResult('dispatch_task', PLAN_MODE_DISPATCH_REFUSAL);
        const input = parseDispatchArgs(params, roles, workflows);
        if (!input.ok) return errorResult('dispatch_task', input.error);
        const result = await host.dispatchTask(input.value, signal);
        if (!result.ok) return errorResult('dispatch_task', result.error);
        return textResult(formatDispatched(result.task, result.dispatch), result);
      },
    }),
    tool({
      name: 'list_workers',
      label: 'List workers',
      description:
        'List every task of this run with its status, role, dispatch_id, branch and, once settled, the outcome reported by the worker.',
      promptSnippet: 'Show all tasks with status, dispatch_id and branch',
      parameters: Type.Object({}, { additionalProperties: false }),
      normalize: () => ({}),
      run: async (_params, signal) => {
        const result = await host.listWorkers(signal);
        if (!result.ok) return errorResult('list_workers', result.error);
        return textResult(formatWorkers(result.workers), result);
      },
    }),
    tool({
      name: 'wait_for_workers',
      label: 'Wait for workers',
      description:
        "Block until workers report. until='all' (default) returns when every running worker has settled, " +
        "until='any' on the first worker_done. Always returns early when a worker asks a question or escalates. " +
        `timeout_ms is clamped to [${WAIT_TIMEOUT_MIN_MS}, ${WAIT_TIMEOUT_MAX_MS}] (default ${WAIT_TIMEOUT_DEFAULT_MS}); ` +
        'a timeout is not a failure and never stops a worker.',
      promptSnippet: 'Block until workers report done, ask a question or escalate',
      promptGuidelines: [
        'You know nothing about a worker result until its worker_done message arrives; never predict or report results before that.',
      ],
      parameters: Type.Object(
        {
          timeout_ms: Type.Optional(
            Type.Integer({
              minimum: WAIT_TIMEOUT_MIN_MS,
              maximum: WAIT_TIMEOUT_MAX_MS,
              description: `Maximum wait in milliseconds. Default ${WAIT_TIMEOUT_DEFAULT_MS}; values outside [${WAIT_TIMEOUT_MIN_MS}, ${WAIT_TIMEOUT_MAX_MS}] are clamped.`,
            })
          ),
          until: Type.Optional(
            stringEnum(['any', 'all'] as const, {
              description:
                "'all' (default): return when every running worker has settled. 'any': return on the first worker_done.",
              default: 'all',
            })
          ),
        },
        { additionalProperties: false }
      ),
      executionMode: 'sequential',
      normalize: normalizeWaitArgs,
      run: async (params, signal) => {
        const input = parseWaitArgs(params);
        if (!input.ok) return errorResult('wait_for_workers', input.error);
        const result = await host.waitForWorkers(input.value, signal);
        if (!result.ok) return errorResult('wait_for_workers', result.error);
        return textResult(formatWait(result, input.value.timeoutMs), result);
      },
    }),
    tool({
      name: 'read_worker_output',
      label: 'Read worker output',
      description:
        "Read a worker's live output (its messages and tool activity) starting at a character cursor. " +
        `Returns at most ${WORKER_OUTPUT_PAGE_CHARS} characters per call; continue with the cursor named in the result.`,
      promptSnippet: "Page through a worker's live output with a cursor",
      parameters: Type.Object(
        {
          dispatch_id: dispatchIdParam(),
          cursor: Type.Optional(
            Type.Integer({
              minimum: 0,
              description:
                'Character offset to continue from, as given by the previous result. Default 0.',
            })
          ),
        },
        { additionalProperties: false }
      ),
      normalize: normalizeReadArgs,
      run: async (params, signal) => {
        const input = parseReadArgs(params);
        if (!input.ok) return errorResult('read_worker_output', input.error);
        const result = await host.readWorkerOutput(input.value, signal);
        if (!result.ok) return errorResult('read_worker_output', result.error);
        return textResult(formatWorkerOutput(input.value, result), result);
      },
    }),
    tool({
      name: 'send_to_worker',
      label: 'Send to worker',
      description:
        'Send a message to a worker. If the worker is blocked on ask_coordinator this is the reply; otherwise it is delivered as an instruction.',
      promptSnippet: 'Answer a worker question or send it an instruction',
      parameters: Type.Object(
        {
          dispatch_id: dispatchIdParam(),
          body: Type.String({
            description:
              "Message text. Answers the worker's pending question if it has one; otherwise it is delivered as an instruction.",
          }),
        },
        { additionalProperties: false }
      ),
      executionMode: 'sequential',
      normalize: (raw) => normalizeTextArgs(raw, 'body'),
      run: async (params, signal) => {
        const input = parseTextArgs(params, 'body');
        if (!input.ok) return errorResult('send_to_worker', input.error);
        const payload: SendToWorkerInput = {
          dispatchId: input.value.dispatchId,
          body: input.value.text,
        };
        const result = await host.sendToWorker(payload, signal);
        if (!result.ok) return errorResult('send_to_worker', result.error);
        return textResult(
          [
            `## Message sent · dispatch ${code(payload.dispatchId)}`,
            `- message_id: ${code(result.messageId)}`,
            `- delivered as: ${result.type === 'reply' ? "reply (answers the worker's pending question)" : result.type}`,
          ].join('\n'),
          result
        );
      },
    }),
    tool({
      name: 'review_diff',
      label: 'Review diff',
      description:
        "Show a worker's changes relative to its base commit: changed files, diffstat and the diff " +
        `(truncated after ${DIFF_MAX_CHARS} characters). Without git there is no diff; it lists the files the worker reported instead.`,
      promptSnippet: "Show a worker's changed files and diff",
      parameters: dispatchRefSchema(),
      normalize: normalizeRefArgs,
      run: async (params, signal) => {
        const input = parseRefArgs(params);
        if (!input.ok) return errorResult('review_diff', input.error);
        const result = await host.reviewDiff(input.value, signal);
        if (!result.ok) return errorResult('review_diff', result.error);
        return textResult(formatDiff(input.value.dispatchId, result), result);
      },
    }),
    tool({
      name: 'run_checks',
      label: 'Run checks',
      description:
        "Run a verification command in a worker's worktree (the workspace directory when there is no git) and return its exit code and the tail of its output. " +
        "Verify work yourself with it instead of trusting the worker's report.",
      promptSnippet: "Run a verification command in a worker's worktree",
      parameters: Type.Object(
        {
          dispatch_id: dispatchIdParam(),
          command: Type.String({
            description:
              "Verification command run in the worker's worktree, e.g. 'pnpm typecheck && pnpm lint && pnpm test'.",
          }),
        },
        { additionalProperties: false }
      ),
      executionMode: 'sequential',
      normalize: (raw) => normalizeTextArgs(raw, 'command'),
      run: async (params, signal) => {
        const input = parseTextArgs(params, 'command');
        if (!input.ok) return errorResult('run_checks', input.error);
        if (options.restricted) {
          // 放行 pnpm typecheck / pnpm lint 和单独、不带参数的 pnpm test，不问人；环境变量由 Main 去掉密钥
          const checked = checkRestrictedCommand(input.value.text, { mode: 'checks' });
          if (!checked.ok)
            return errorResult('run_checks', `restricted session: ${checked.reason}`);
        }
        const payload: RunChecksInput = {
          dispatchId: input.value.dispatchId,
          command: input.value.text,
        };
        const result = await host.runChecks(payload, signal);
        if (!result.ok) return errorResult('run_checks', result.error);
        return textResult(formatChecks(payload.command, result), result);
      },
    }),
    tool({
      name: 'merge_worktree',
      label: 'Merge worktree',
      description:
        "Merge a worker's branch into your current branch with --no-ff. Use it only after review_diff and run_checks pass. " +
        'On conflicts the merge is aborted, the target branch stays unchanged and the conflicting files are listed. ' +
        'Accepts reviewed clean no-change or read-only tasks too. Without git there is nothing to merge: ' +
        'it accepts the work in place and completes the task.',
      promptSnippet: "Merge an accepted worker's branch (--no-ff)",
      promptGuidelines: [
        'Merge only after you reviewed the diff and the checks passed in this conversation.',
      ],
      parameters: dispatchRefSchema(),
      executionMode: 'sequential',
      normalize: normalizeRefArgs,
      run: async (params, signal) => {
        if (options.restricted) return errorResult('merge_worktree', RESTRICTED_MERGE_REFUSAL);
        const input = parseRefArgs(params);
        if (!input.ok) return errorResult('merge_worktree', input.error);
        const result = await host.mergeWorktree(input.value, signal);
        if (!result.ok) return errorResult('merge_worktree', result.error);
        return textResult(formatMerge(input.value.dispatchId, result), result);
      },
    }),
    tool({
      name: 'open_pull_request',
      label: 'Open pull request',
      description:
        "Push a worker's branch to origin and open a GitHub pull request for it (instead of merge_worktree). " +
        'Use it only after review_diff and run_checks pass. Fynvra checks the diff for protected paths, secrets ' +
        'and local machine info before pushing and refuses on any hit. It never merges the PR; if the branch already ' +
        'has an open PR its URL is returned. Requires a git workspace and the GitHub CLI (gh).',
      promptSnippet: "Push an accepted worker's branch and open a GitHub PR (never merges)",
      promptGuidelines: [
        'Open a PR only when the user asked for one or merge_worktree is refused, after you reviewed the diff and the checks passed in this conversation.',
      ],
      parameters: Type.Object(
        {
          dispatch_id: dispatchIdParam(),
          title: Type.String({ description: 'PR title: one line, at most 200 characters.' }),
          summary: Type.String({
            description:
              'What changed and why, at most 4000 characters. Fynvra adds the file list and checks.',
          }),
          base: Type.Optional(
            Type.String({
              description: "Target branch; defaults to the workspace's default branch.",
            })
          ),
          draft: Type.Optional(
            Type.Boolean({ description: 'Open as a draft PR.', default: false })
          ),
        },
        { additionalProperties: false }
      ),
      executionMode: 'sequential',
      normalize: normalizePullRequestArgs,
      run: async (params, signal) => {
        const input = parsePullRequestArgs(params);
        if (!input.ok) return errorResult('open_pull_request', input.error);
        const result = await host.openPullRequest(input.value, signal);
        if (!result.ok) return errorResult('open_pull_request', result.error);
        return textResult(formatPullRequest(input.value.dispatchId, result), result);
      },
    }),
    tool({
      name: 'reject_work',
      label: 'Reject work',
      description:
        'Send review feedback to a worker and put its task back in progress. The worker keeps its worktree, ' +
        'fixes the issues and must report_done again.',
      promptSnippet: 'Send concrete review feedback back to a worker',
      parameters: Type.Object(
        {
          dispatch_id: dispatchIdParam(),
          feedback: Type.String({
            description:
              'Concrete feedback: what is wrong, where (files, failing command output) and what passing looks like.',
          }),
        },
        { additionalProperties: false }
      ),
      executionMode: 'sequential',
      normalize: (raw) => normalizeTextArgs(raw, 'feedback'),
      run: async (params, signal) => {
        const input = parseTextArgs(params, 'feedback');
        if (!input.ok) return errorResult('reject_work', input.error);
        const payload: RejectWorkInput = {
          dispatchId: input.value.dispatchId,
          feedback: input.value.text,
        };
        const result = await host.rejectWork(payload, signal);
        if (!result.ok) return errorResult('reject_work', result.error);
        if (result.workflowRestarted) {
          const first = result.workflowRestarted.dispatchId;
          return textResult(
            [
              `## Workflow restarted · dispatch ${code(payload.dispatchId)}`,
              ...(result.messageId ? [`- message_id: ${code(result.messageId)}`] : []),
              first
                ? `- new dispatch_id: ${code(first)} (a start node)`
                : '- the start nodes are awaiting your assignment (assign_workflow_node)',
              '',
              'The whole workflow graph runs again from its start nodes in the same task worktree, with your feedback in the start node briefs. Fynvra wakes you when a node is ready for assignment and when the whole workflow finishes or fails.',
            ].join('\n'),
            result
          );
        }
        return textResult(
          [
            `## Feedback sent · dispatch ${code(payload.dispatchId)}`,
            `- message_id: ${code(result.messageId ?? '')}`,
            '',
            'The worker continues in the same worktree. You will be woken automatically when it reports again; review its next worker_done like the first.',
          ].join('\n'),
          result
        );
      },
    }),
    tool({
      name: 'cleanup_worktree',
      label: 'Clean up worktree',
      description:
        'Stop the worker and remove its worktree and branch after merge_worktree accepts the task. ' +
        'By default only completed or already abandoned tasks can be cleaned up; success reports still need acceptance. ' +
        'Use abandon: true to explicitly cancel unfinished work and discard its commits and uncommitted changes. ' +
        'Completed tasks stay completed, and cleanup refuses their dirty worktrees or unmerged commits. ' +
        'Use the current dispatch_id from list_workers. Without git it only stops the worker; changes stay in place. ' +
        'A workflow task that has no dispatch yet (its first node awaits assignment) is abandoned with task_id and abandon: true instead.',
      promptSnippet: 'Clean up accepted work, or explicitly abandon unfinished work',
      parameters: Type.Object(
        {
          dispatch_id: Type.Optional(dispatchIdParam()),
          task_id: Type.Optional(
            Type.String({
              description:
                'Only to abandon a workflow task that has no dispatch yet; requires abandon: true. Pass either dispatch_id or task_id.',
            })
          ),
          abandon: Type.Optional(
            Type.Boolean({
              description:
                'Explicitly cancel an unfinished task and discard its worktree, including uncommitted work. Default false; never relabels completed tasks.',
              default: false,
            })
          ),
        },
        { additionalProperties: false }
      ),
      executionMode: 'sequential',
      normalize: normalizeCleanupArgs,
      run: async (params, signal) => {
        const input = parseCleanupArgs(params);
        if (!input.ok) return errorResult('cleanup_worktree', input.error);
        const result = await host.cleanupWorktree(input.value, signal);
        if (!result.ok) return errorResult('cleanup_worktree', result.error);
        const ref = input.value.dispatchId
          ? `dispatch ${code(input.value.dispatchId)}`
          : `task ${code(input.value.taskId ?? '')}`;
        return textResult(formatCleanup(ref, result), result);
      },
    }),
    tool({
      name: 'assign_workflow_node',
      label: 'Assign workflow node',
      description:
        'Assign a workflow node that Fynvra announced as ready (escalation "' +
        WORKFLOW_ASSIGN_SUBJECT +
        '"). Each part starts one worker of the node role with the task brief, the node context and that part\'s spec. ' +
        'One part runs the node exactly like an unsplit node. Several parts run in parallel, each in its own worktree ' +
        'branched from the task worktree, and are merged back one by one; the node passes only when every part passed and was merged, ' +
        'and any failed part fails the node (its onFail rule applies, and a rerun is announced to you again). ' +
        'Identify the task with task_id or any of its dispatch_ids.',
      promptSnippet: 'Assign a ready workflow node to one or more workers of its role',
      parameters: Type.Object(
        {
          task_id: Type.Optional(Type.String({ description: 'task_id of the workflow task.' })),
          dispatch_id: Type.Optional(
            Type.String({
              description: 'Any dispatch_id of the workflow task (instead of task_id).',
            })
          ),
          node_id: Type.String({ description: 'node_id from the ready notification.' }),
          parts: Type.Array(
            Type.Object(
              {
                title: Type.String({
                  description: `Short title of this part (at most ${TITLE_MAX_CHARS} characters).`,
                }),
                spec: Type.String({
                  description:
                    'What this worker does: its scope and the files or directories it owns. Parts should not overlap.',
                }),
              },
              { additionalProperties: false }
            ),
            {
              minItems: 1,
              description: 'Who does what; at least one part. One part = one worker, as usual.',
            }
          ),
        },
        { additionalProperties: false }
      ),
      executionMode: 'sequential',
      normalize: normalizeAssignArgs,
      run: async (params, signal) => {
        const input = parseAssignArgs(params);
        if (!input.ok) return errorResult('assign_workflow_node', input.error);
        const result = await host.assignWorkflowNode(input.value, signal);
        if (!result.ok) return errorResult('assign_workflow_node', result.error);
        return textResult(formatAssigned(result.task, input.value), result);
      },
    }),
  ];
}

interface ToolSpec<S extends TSchema> {
  name: OrchestrationToolName;
  label: string;
  description: string;
  promptSnippet: string;
  promptGuidelines?: string[];
  parameters: S;
  executionMode?: 'sequential' | 'parallel';
  /** 归一化（prepareArguments）：不抛异常，类型不对的值留给 schema 校验 */
  normalize: (raw: unknown) => ArgRecord;
  /** 语义校验 + 调用 Host；异常由 safely 兜底 */
  run: (params: unknown, signal: AbortSignal | undefined) => Promise<ToolResult>;
}

function tool<S extends TSchema>(spec: ToolSpec<S>): ToolDefinition {
  return defineTool({
    name: spec.name,
    label: spec.label,
    description: spec.description,
    promptSnippet: spec.promptSnippet,
    ...(spec.promptGuidelines ? { promptGuidelines: spec.promptGuidelines } : {}),
    parameters: spec.parameters,
    ...(spec.executionMode ? { executionMode: spec.executionMode } : {}),
    prepareArguments: (raw) => {
      try {
        return spec.normalize(raw) as Static<S>;
      } catch {
        return raw as Static<S>;
      }
    },
    execute: (_toolCallId, params, signal) => safely(spec.name, () => spec.run(params, signal)),
  });
}

// ---------------------------------------------------------------------------
// 参数 schema

function dispatchIdParam() {
  return Type.String({
    description: 'dispatch_id returned by dispatch_task (also shown by list_workers).',
  });
}

function dispatchRefSchema() {
  return Type.Object({ dispatch_id: dispatchIdParam() }, { additionalProperties: false });
}

function describeWorkflow(workflow: WorkflowOption): string {
  const name = workflow.name !== workflow.id ? ` (${workflow.name})` : '';
  const steps =
    workflow.summary ?? workflow.steps.map((step) => `${step.name} [${step.roleId}]`).join(' → ');
  return `${workflow.id}${name}: ${steps}${workflow.description ? ` — ${oneLine(workflow.description)}` : ''}`;
}

function workflowParam(workflows: readonly WorkflowOption[]) {
  const available =
    workflows.length > 0
      ? `Available when this session started: ${workflows.map(describeWorkflow).join('; ')}. Workflows the user created later in Settings also work, by id or name.`
      : 'No workflows existed when this session started; you can still pass the id or name of a workflow the user created in Settings since.';
  return Type.String({
    description:
      'Run the task through a user-defined workflow (id or case-insensitive name) instead of a single worker. ' +
      'Only set it when the user asks for a workflow (e.g. /name); do not combine with role (each step has its own role). ' +
      available,
  });
}

function dispatchTaskSchema(
  roles: readonly RoleOption[],
  workflows: readonly WorkflowOption[] = []
) {
  const roleDescription =
    roles.length > 0
      ? `Role id or case-insensitive name of the worker. Default "${DEFAULT_ROLE_ID}". Available when this session started: ${roles.map(describeRole).join('; ')}. Roles the user created later in Settings also work, by id or name.`
      : `Role id or case-insensitive name of the worker. Default "${DEFAULT_ROLE_ID}" (plain worker without extra prompt, skills or MCP). Roles the user created in Settings also work.`;
  return Type.Object(
    {
      title: Type.String({
        description:
          'Short task title (under 80 characters), used for the worker card and the branch name.',
      }),
      spec: Type.String({
        description:
          "Complete task brief in Markdown; it is the worker's only context. Cover Target, Change, " +
          'Constraints, Ownership (files and directories it may change) and Acceptance (commands that must pass).',
      }),
      // 不用 enum：会话开始后新建的角色也要能通过 schema 校验，存在性由 Main 实时判断
      role: Type.Optional(Type.String({ description: roleDescription })),
      depends_on: Type.Optional(
        Type.Array(Type.String(), {
          description:
            'task_ids from earlier dispatch_task results that must be completed (merged) before this task starts.',
        })
      ),
      model: Type.Optional(
        Type.String({
          description:
            'Model for the worker: a configured model id (e.g. "gpt-5.5") or "providerId/modelId" to disambiguate. ' +
            "Only set it when the user names a model for this task; omitted = the role's model, else your current model.",
        })
      ),
      thinking: Type.Optional(
        Type.String({
          pattern: `^(?:${THINKING_LEVELS.join('|')}|effort:[a-z][a-z0-9+._-]{0,31})$`,
          description:
            'Thinking level for the worker. Use effort:<name> only for extra efforts explicitly listed by the selected model. Only set it when the user names one; omitted = the default of the model, role or your session.',
        })
      ),
      fast: Type.Optional(
        Type.Boolean({
          description:
            'Fast priority-service request for the worker. Only set it when the user explicitly asks to enable or disable Fast. ' +
            'true = request Fast if the selected model protocol supports it; unsupported protocols ignore it and keep the same model. ' +
            'false = disable inherited Fast; omitted = keep the model, role or session default. ' +
            'Can be combined with model and thinking; does not guarantee provider acceleration.',
        })
      ),
      workflow: Type.Optional(workflowParam(workflows)),
    },
    { additionalProperties: false }
  );
}

function describeRole(role: RoleOption): string {
  const name = role.name && role.name !== role.id ? ` (${role.name})` : '';
  return `${role.id}${name}${role.description ? `: ${role.description}` : ''}`;
}

// ---------------------------------------------------------------------------
// 归一化（prepareArguments）与语义校验（execute）

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ');
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function normalizeRole(value: unknown, roles: readonly RoleOption[]): unknown {
  if (value === undefined || value === null) return DEFAULT_ROLE_ID;
  if (typeof value !== 'string') return value;
  const wanted = value.trim();
  if (!wanted) return DEFAULT_ROLE_ID;
  const lower = wanted.toLowerCase();
  const match = roles.find(
    (role) => role.id.toLowerCase() === lower || role.name?.trim().toLowerCase() === lower
  );
  return match ? match.id : wanted;
}

/** 工作流按 id 或名称（不区分大小写）归一为 id；空值视同未传，认不出的原样留给校验 */
function normalizeWorkflow(value: unknown, workflows: readonly WorkflowOption[]): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return value;
  const wanted = value.trim();
  if (!wanted) return undefined;
  const lower = wanted.toLowerCase();
  const match =
    workflows.find((workflow) => workflow.id.toLowerCase() === lower) ??
    workflows.find((workflow) => workflow.name.trim().toLowerCase() === lower);
  return match ? match.id : wanted;
}

function normalizeDispatchArgs(
  raw: unknown,
  roles: readonly RoleOption[],
  workflows: readonly WorkflowOption[] = []
): ArgRecord {
  const args = asRecord(raw);
  const title = trimmed(pick(args, 'title'));
  const fast = [args.fast, args.fast_mode, args.fastMode].find((value) => value !== undefined);
  const workflow = normalizeWorkflow(
    pick(args, 'workflow', 'workflow_id', 'workflowId'),
    workflows
  );
  const rawRole = pick(args, 'role', 'role_id', 'roleId');
  // 指定了工作流时不补默认角色：保留「模型是否显式传了 role」，以便按互斥报错
  const explicitRole =
    rawRole === undefined || rawRole === null || (typeof rawRole === 'string' && !rawRole.trim())
      ? undefined
      : normalizeRole(rawRole, roles);
  return compact({
    title:
      typeof title === 'string' ? truncateHeadChars(oneLine(title), TITLE_MAX_CHARS).text : title,
    spec: trimmed(pick(args, 'spec')),
    role: workflow === undefined ? normalizeRole(rawRole, roles) : explicitRole,
    ...(workflow === undefined ? {} : { workflow }),
    depends_on: stringList(pick(args, 'depends_on', 'dependsOn')) ?? [],
    model: emptyToUndefined(trimmed(pick(args, 'model', 'model_id', 'modelId'))),
    thinking: normalizeThinking(
      pick(args, 'thinking', 'thinking_level', 'thinkingLevel', 'reasoning_effort')
    ),
    // 保留 false；非法值包成对象，避免 pi 的 schema 校验把 "true" / 1 等强转 boolean。
    fast: fast === undefined || typeof fast === 'boolean' ? fast : { invalidBoolean: fast },
  });
}

function emptyToUndefined(value: unknown): unknown {
  return value === '' || value === null ? undefined : value;
}

/** 档位不区分大小写、去空白；`none` 归一为 `off`；认不出的原样留给校验报错 */
function normalizeThinking(value: unknown): unknown {
  if (value === null) return undefined;
  if (typeof value !== 'string') return value;
  if (value.includes(':')) return value;
  const wanted = value.trim().toLowerCase();
  if (wanted === '') return undefined;
  return normalizeThinkingLevel(wanted) ?? wanted;
}

function parseDispatchArgs(
  params: unknown,
  roles: readonly RoleOption[],
  workflows: readonly WorkflowOption[] = []
): Parsed<DispatchTaskInput> {
  const args = normalizeDispatchArgs(params, roles, workflows);
  const title = requiredText(args.title, 'title');
  if (!title.ok) return title;
  const spec = requiredText(args.spec, 'spec');
  if (!spec.ok) return spec;
  if (args.workflow !== undefined) {
    if (typeof args.workflow !== 'string') {
      return { ok: false, error: 'workflow must be a workflow id or name' };
    }
    if (args.role !== undefined) {
      return {
        ok: false,
        error:
          'workflow and role cannot be combined: each workflow step runs with its own role. Pass only workflow, or only role.',
      };
    }
    // 存在性以 Main 的注册表为准（清单是 spawn 时的快照，可能已过时）
  }
  // 角色存在性同样以 Main 的注册表为准（会话开始后新建的角色不在清单里）
  const role = requiredText(args.workflow !== undefined ? DEFAULT_ROLE_ID : args.role, 'role');
  if (!role.ok) return role;
  if (!isStringArray(args.depends_on)) {
    return { ok: false, error: 'depends_on must be an array of task ids' };
  }
  if (args.model !== undefined && typeof args.model !== 'string') {
    return { ok: false, error: 'model must be a model id string' };
  }
  const thinking = args.thinking === undefined ? undefined : normalizeThinkingLevel(args.thinking);
  if (args.thinking !== undefined && thinking === undefined) {
    return {
      ok: false,
      error: `thinking must be one of ${THINKING_LEVELS.join(', ')} or a declared model effort`,
    };
  }
  if (args.fast !== undefined && typeof args.fast !== 'boolean') {
    return { ok: false, error: 'fast must be a boolean' };
  }
  return {
    ok: true,
    value: {
      title: title.value,
      spec: spec.value,
      roleId: role.value,
      dependsOn: args.depends_on,
      ...(args.model !== undefined ? { model: args.model } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
      ...(args.fast !== undefined ? { fastMode: args.fast } : {}),
      ...(typeof args.workflow === 'string' ? { workflowId: args.workflow } : {}),
    },
  };
}

function normalizeWaitArgs(raw: unknown): ArgRecord {
  const args = asRecord(raw);
  const timeout = integerish(pick(args, 'timeout_ms', 'timeoutMs'));
  const until = trimmed(pick(args, 'until'));
  return {
    timeout_ms:
      timeout === undefined
        ? WAIT_TIMEOUT_DEFAULT_MS
        : typeof timeout === 'number' && Number.isFinite(timeout)
          ? clamp(timeout, WAIT_TIMEOUT_MIN_MS, WAIT_TIMEOUT_MAX_MS)
          : timeout,
    until:
      until === undefined || until === ''
        ? 'all'
        : typeof until === 'string'
          ? until.toLowerCase()
          : until,
  };
}

function parseWaitArgs(params: unknown): Parsed<WaitForWorkersInput> {
  const args = normalizeWaitArgs(params);
  const timeoutMs = args.timeout_ms;
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs)) {
    return { ok: false, error: 'timeout_ms must be an integer number of milliseconds' };
  }
  if (args.until !== 'any' && args.until !== 'all') {
    return { ok: false, error: `until must be 'any' or 'all'` };
  }
  return { ok: true, value: { timeoutMs, until: args.until } };
}

function normalizeRefArgs(raw: unknown): ArgRecord {
  return compact({ dispatch_id: trimmed(pick(asRecord(raw), 'dispatch_id', 'dispatchId')) });
}

function parseRefArgs(params: unknown): Parsed<DispatchRef> {
  const id = requiredText(normalizeRefArgs(params).dispatch_id, 'dispatch_id');
  return id.ok ? { ok: true, value: { dispatchId: id.value } } : id;
}

function normalizeCleanupArgs(raw: unknown): ArgRecord {
  const { abandon } = asRecord(raw);
  return compact({
    ...normalizeRefArgs(raw),
    task_id: emptyToUndefined(trimmed(pick(asRecord(raw), 'task_id', 'taskId'))),
    // pi 的 schema 校验会强转 "true" / 1 等标量；取消意图只接受真正的 boolean。
    abandon:
      abandon === undefined || typeof abandon === 'boolean' ? abandon : { invalidBoolean: abandon },
  });
}

function parseCleanupArgs(params: unknown): Parsed<CleanupWorktreeInput> {
  const args = normalizeCleanupArgs(params);
  const { abandon } = args;
  if (abandon !== undefined && typeof abandon !== 'boolean') {
    return { ok: false, error: 'abandon must be a boolean' };
  }
  const flag = abandon === undefined ? {} : { abandon };
  if (args.task_id !== undefined) {
    if (args.dispatch_id !== undefined) {
      return { ok: false, error: 'pass either dispatch_id or task_id, not both' };
    }
    const taskId = requiredText(args.task_id, 'task_id');
    if (!taskId.ok) return taskId;
    if (abandon !== true) {
      return {
        ok: false,
        error:
          'task_id only abandons a workflow task that has no dispatch yet and requires abandon: true; otherwise use dispatch_id',
      };
    }
    return { ok: true, value: { taskId: taskId.value, ...flag } };
  }
  if (args.dispatch_id === undefined) {
    return { ok: false, error: 'dispatch_id is required (or task_id with abandon: true)' };
  }
  const ref = parseRefArgs(params);
  if (!ref.ok) return ref;
  return { ok: true, value: { ...ref.value, ...flag } };
}

const ASSIGN_KEYS = new Set([
  'task_id',
  'taskId',
  'dispatch_id',
  'dispatchId',
  'node_id',
  'nodeId',
  'parts',
]);
const PART_KEYS = new Set(['title', 'spec']);

function normalizePart(raw: unknown): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const { title, spec, ...rest } = raw as ArgRecord;
  const text = trimmed(title);
  return compact({
    // 多余的键原样保留，交给 schema 与校验拒绝
    ...rest,
    title: typeof text === 'string' ? truncateHeadChars(oneLine(text), TITLE_MAX_CHARS).text : text,
    spec: trimmed(spec),
  });
}

function normalizeAssignArgs(raw: unknown): ArgRecord {
  const args = asRecord(raw);
  const extra = Object.fromEntries(Object.entries(args).filter(([key]) => !ASSIGN_KEYS.has(key)));
  const parts = pick(args, 'parts');
  return compact({
    ...extra,
    task_id: emptyToUndefined(trimmed(pick(args, 'task_id', 'taskId'))),
    dispatch_id: emptyToUndefined(trimmed(pick(args, 'dispatch_id', 'dispatchId'))),
    node_id: trimmed(pick(args, 'node_id', 'nodeId')),
    parts: Array.isArray(parts) ? parts.map(normalizePart) : parts,
  });
}

function parseAssignArgs(params: unknown): Parsed<AssignWorkflowNodeInput> {
  const args = normalizeAssignArgs(params);
  const unknown = Object.keys(args).filter((key) => !ASSIGN_KEYS.has(key));
  if (unknown.length > 0) return { ok: false, error: `unknown argument ${unknown.join(', ')}` };
  if ((args.task_id === undefined) === (args.dispatch_id === undefined)) {
    return { ok: false, error: 'pass exactly one of task_id or dispatch_id' };
  }
  const ref =
    args.task_id !== undefined
      ? requiredText(args.task_id, 'task_id')
      : requiredText(args.dispatch_id, 'dispatch_id');
  if (!ref.ok) return ref;
  const nodeId = requiredText(args.node_id, 'node_id');
  if (!nodeId.ok) return nodeId;
  if (!Array.isArray(args.parts) || args.parts.length === 0) {
    return { ok: false, error: 'parts must be a non-empty array of { title, spec }' };
  }
  const parts: AssignWorkflowNodeInput['parts'] = [];
  for (const [index, raw] of args.parts.entries()) {
    const part = asRecord(raw);
    const where = `parts[${index}]`;
    if (part !== raw) return { ok: false, error: `${where} must be an object { title, spec }` };
    const extra = Object.keys(part).filter((key) => !PART_KEYS.has(key));
    if (extra.length > 0) return { ok: false, error: `${where}: unknown key ${extra.join(', ')}` };
    const title = requiredText(part.title, `${where}.title`);
    if (!title.ok) return title;
    if (title.value.length > TITLE_MAX_CHARS) {
      return { ok: false, error: `${where}.title must be at most ${TITLE_MAX_CHARS} characters` };
    }
    const spec = requiredText(part.spec, `${where}.spec`);
    if (!spec.ok) return spec;
    parts.push({ title: title.value, spec: spec.value });
  }
  return {
    ok: true,
    value: {
      ...(args.task_id !== undefined ? { taskId: ref.value } : { dispatchId: ref.value }),
      nodeId: nodeId.value,
      parts,
    },
  };
}

function normalizePullRequestArgs(raw: unknown): ArgRecord {
  const args = asRecord(raw);
  const draft = pick(args, 'draft');
  return compact({
    ...normalizeRefArgs(raw),
    title: trimmed(pick(args, 'title')),
    summary: trimmed(pick(args, 'summary')),
    base: emptyToUndefined(trimmed(pick(args, 'base'))),
    draft: draft === undefined || typeof draft === 'boolean' ? draft : { invalidBoolean: draft },
  });
}

function parsePullRequestArgs(params: unknown): Parsed<OpenPullRequestInput> {
  const ref = parseRefArgs(params);
  if (!ref.ok) return ref;
  const args = normalizePullRequestArgs(params);
  const title = requiredText(args.title, 'title');
  if (!title.ok) return title;
  const summary = requiredText(args.summary, 'summary');
  if (!summary.ok) return summary;
  if (args.base !== undefined && typeof args.base !== 'string') {
    return { ok: false, error: 'base must be a branch name' };
  }
  if (args.draft !== undefined && typeof args.draft !== 'boolean') {
    return { ok: false, error: 'draft must be a boolean' };
  }
  return {
    ok: true,
    value: {
      ...ref.value,
      title: title.value,
      summary: summary.value,
      ...(args.base === undefined ? {} : { base: args.base }),
      ...(args.draft === undefined ? {} : { draft: args.draft }),
    },
  };
}

function normalizeReadArgs(raw: unknown): ArgRecord {
  const cursor = integerish(pick(asRecord(raw), 'cursor'));
  return compact({
    ...normalizeRefArgs(raw),
    cursor: typeof cursor === 'number' && Number.isFinite(cursor) ? Math.max(0, cursor) : cursor,
  });
}

function parseReadArgs(params: unknown): Parsed<ReadWorkerOutputInput> {
  const ref = parseRefArgs(params);
  if (!ref.ok) return ref;
  const cursor = normalizeReadArgs(params).cursor ?? 0;
  if (typeof cursor !== 'number' || !Number.isInteger(cursor)) {
    return { ok: false, error: 'cursor must be a non-negative integer from a previous result' };
  }
  return { ok: true, value: { dispatchId: ref.value.dispatchId, cursor } };
}

function normalizeTextArgs(raw: unknown, key: string): ArgRecord {
  return compact({ ...normalizeRefArgs(raw), [key]: trimmed(pick(asRecord(raw), key)) });
}

function parseTextArgs(params: unknown, key: string): Parsed<{ dispatchId: string; text: string }> {
  const ref = parseRefArgs(params);
  if (!ref.ok) return ref;
  const text = requiredText(normalizeTextArgs(params, key)[key], key);
  if (!text.ok) return text;
  return { ok: true, value: { dispatchId: ref.value.dispatchId, text: text.value } };
}

// ---------------------------------------------------------------------------
// 给模型的结构化文本（Markdown 小节）

function shortSha(commit: string): string {
  return commit.slice(0, 7);
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function firstLine(text: string): string {
  return text.trim().split('\n', 1)[0] ?? '';
}

/** 派发请求的模型 / 思考档位 / Fast；Task 不是实际生效的会话模型。 */
function modelLines(task: Task): string[] {
  if (task.model === undefined && task.thinking === undefined && task.fastMode === undefined)
    return [];
  const thinking = task.thinking ? ` · thinking: ${thinkingLevelName(task.thinking)}` : '';
  const fast =
    task.fastMode === undefined
      ? ''
      : ` · fast requested: ${task.fastMode ? 'true (auto-if-supported)' : 'false (disabled)'}`;
  return [`- model: ${task.model ?? 'default'}${thinking}${fast}`];
}

function formatDispatched(task: Task, dispatch: Dispatch | undefined): string {
  if (!dispatch && task.workflow && task.status === 'in-progress') {
    return [
      '## Workflow task started',
      `- task_id: ${code(task.id)}`,
      `- title: ${task.title}`,
      ...workflowLines(task),
      ...modelLines(task),
      `- status: ${task.status}`,
      '',
      awaitingAssignment(task)
        ? 'Its ready nodes await your assignment: call assign_workflow_node for each (see the nodes above; one part = one worker as usual, several parts run in parallel). You also get a notification per ready node. You receive worker_done only when the whole workflow finishes or fails.'
        : 'Fynvra schedules the nodes along the graph. You receive worker_done only when the whole workflow finishes or fails.',
    ].join('\n');
  }
  if (!dispatch) {
    return [
      '## Task queued',
      `- task_id: ${code(task.id)}`,
      `- title: ${task.title}`,
      `- role: ${task.roleId}`,
      ...workflowLines(task),
      ...modelLines(task),
      `- status: ${task.status}`,
      `- depends_on: ${task.dependsOn.map(code).join(', ') || 'none'}`,
      '',
      'Its worker starts automatically once the dependencies are completed. Keep monitoring with wait_for_workers.',
    ].join('\n');
  }
  const inPlace = dispatch.mode === 'in-place';
  return [
    '## Task dispatched',
    `- task_id: ${code(task.id)}`,
    `- dispatch_id: ${code(dispatch.id)}`,
    `- title: ${task.title}`,
    `- role: ${task.roleId}`,
    ...workflowLines(task),
    ...modelLines(task),
    inPlace
      ? '- works in: the workspace directory itself (no git: no worktree or branch)'
      : `- branch: ${code(dispatch.branch)}`,
    `- status: ${task.status}`,
    '',
    inPlace
      ? 'No git: the worker edits files directly in the workspace directory, and every running worker shares it. Dispatch one task at a time unless their files are strictly disjoint. You know nothing about its result until its worker_done message arrives; you will be woken automatically when it reports.'
      : 'The worker runs in the background in its own worktree. You know nothing about its result until its worker_done message arrives; you will be woken automatically when it reports, so keep working with the user or dispatch more tasks.',
    ...(task.workflow
      ? [
          '',
          'Workflow: Fynvra schedules the nodes automatically along the graph (parallel nodes in their own worktrees, merged back into this task worktree). You receive worker_done only when the whole workflow finishes (every node passed) or fails; its dispatch_id covers the combined result for review_diff / run_checks / merge_worktree.',
        ]
      : []),
  ].join('\n');
}

/** 工作流任务里有等待编排者分配的节点 */
function awaitingAssignment(task: Task): boolean {
  return task.workflow?.nodes.some((node) => node.status === 'assigning') ?? false;
}

/**
 * 工作流任务的进度：工作流名、图摘要、回退次数，每个节点一行（状态、名称、角色、node_id、dispatch_id），
 * 多份分工时节点行下面每一份一行；普通任务没有
 */
function workflowLines(task: Task): string[] {
  const workflow = task.workflow;
  if (!workflow) return [];
  const nodes = workflowNodeRows(workflow).flatMap((row) => {
    const dispatch = row.dispatchId ? ` · dispatch_id: ${code(row.dispatchId)}` : '';
    const own = row.isolated ? ' · own worktree' : '';
    const count = row.parts.length > 1 ? ` · ${row.parts.length} parts` : '';
    return [
      `  - ${row.status} · ${row.step.name} · role: ${row.step.roleId} · node_id: ${code(row.step.id)}${dispatch}${own}${count}`,
      ...row.parts.map(
        (part) =>
          `    - part ${part.index + 1}/${row.parts.length} · ${part.status} · ${part.title}${part.dispatchId ? ` · dispatch_id: ${code(part.dispatchId)}` : ''}${part.isolated ? ' · own worktree' : ''}`
      ),
    ];
  });
  return [`- ${workflowProgressLine(workflow)}`, '- nodes:', ...nodes];
}

function formatAssigned(task: Task, input: AssignWorkflowNodeInput): string {
  const count = input.parts.length;
  return [
    `## Workflow node assigned · ${code(input.nodeId)}`,
    `- task_id: ${code(task.id)}`,
    `- parts: ${count}${count > 1 ? ' (parallel workers, merged back one by one)' : ''}`,
    ...workflowLines(task),
    `- status: ${task.status}`,
    '',
    'The workers run in the background. Use send_to_worker / read_worker_output with a part dispatch_id to steer or watch one. You receive worker_done only when the whole workflow finishes or fails, and a new notification when another node is ready.',
  ].join('\n');
}

function formatWorkers(workers: readonly WorkerEntry[]): string {
  if (workers.length === 0) {
    return '## Workers (0)\nNo tasks have been dispatched in this run yet.';
  }
  const blocks = workers.map(({ task, dispatch }) => {
    const lines = [
      `### ${code(task.id)} · ${task.title}`,
      `- status: ${task.status} · role: ${task.roleId}`,
      ...workflowLines(task),
      ...modelLines(task),
    ];
    if (task.dependsOn.length > 0)
      lines.push(`- depends_on: ${task.dependsOn.map(code).join(', ')}`);
    if (!dispatch) {
      if (task.workflow && task.status === 'in-progress') return lines.join('\n');
      lines.push('- not started yet (waiting for dependencies)');
      return lines.join('\n');
    }
    // 运行中的工作流看节点行；结束后这里的 dispatch 代表整个工作流（集成 worktree）
    if (task.workflow && task.status === 'in-progress') return lines.join('\n');
    if (task.workflow) lines.push('- whole-workflow result (use it for review / merge / reject):');
    lines.push(
      dispatch.mode === 'in-place'
        ? `- dispatch_id: ${code(dispatch.id)} · in place (no git)`
        : `- dispatch_id: ${code(dispatch.id)} · branch: ${code(dispatch.branch)}`
    );
    if (dispatch.outcome) {
      const summary = dispatch.summary ? ` — ${firstLine(dispatch.summary)}` : '';
      lines.push(`- outcome: ${dispatch.outcome}${summary}`);
    }
    if (dispatch.filesModified && dispatch.filesModified.length > 0) {
      lines.push(`- files modified: ${dispatch.filesModified.length}`);
    }
    return lines.join('\n');
  });
  return [`## Workers (${workers.length})`, ...blocks].join('\n\n');
}

function formatWait(result: WaitForWorkersOutput, timeoutMs: number): string {
  const lines = [
    '## Wait result',
    `- timed out: ${result.timedOut ? 'yes' : 'no'}`,
    `- still running: ${result.pending}`,
  ];
  if (result.messages.length === 0) {
    lines.push(
      '',
      result.timedOut
        ? `The wait timed out after ${seconds(timeoutMs)} without new messages. This is not a failure: workers keep running. Call wait_for_workers again, or check progress with list_workers / read_worker_output.`
        : 'No new messages.'
    );
    return lines.join('\n');
  }
  lines.push('', `## Messages (${result.messages.length})`);
  for (const message of result.messages) lines.push('', formatMessage(message));
  if (result.timedOut) {
    lines.push('', 'The wait timed out; this is not a failure and the other workers keep running.');
  }
  return lines.join('\n');
}

function formatMessage(message: Message): string {
  const ref = message.dispatchId ? ` · dispatch ${code(message.dispatchId)}` : '';
  const subject = message.subject ? ` · ${message.subject}` : '';
  const body = truncateHeadChars(message.body, MESSAGE_BODY_MAX_CHARS);
  return [
    `### ${message.type}${ref}${subject}`,
    `- from: ${message.from} · message_id: ${code(message.id)}`,
    '',
    body.truncated ? `${body.text}\n…(${body.omitted} more characters)` : body.text,
    '',
    `Next: ${nextStep(message)}`,
  ].join('\n');
}

function nextStep(message: Message): string {
  const target = message.dispatchId ? `dispatch_id "${message.dispatchId}"` : 'its dispatch_id';
  switch (message.type) {
    case 'question':
      return `answer with send_to_worker (${target}); the worker is blocked until you reply.`;
    case 'escalation':
      if (message.subject === WORKFLOW_ASSIGN_SUBJECT) {
        return 'assign the node with assign_workflow_node (task_id and node_id are in the message); the workflow waits until you do.';
      }
      return `decide how to proceed (ask the user when the decision is theirs), then send_to_worker, reject_work or explicitly cancel with cleanup_worktree and abandon: true (${target}).`;
    case 'worker_done':
      if (message.subject === 'failed') {
        return `read_worker_output to diagnose (${target}), then reject_work to retry on the same worktree, or cleanup_worktree with abandon: true.`;
      }
      return `review_diff and run_checks (${target}), then merge_worktree if it passes or reject_work with concrete feedback.`;
    default:
      return 'no action required.';
  }
}

function formatWorkerOutput(
  input: ReadWorkerOutputInput,
  result: { text: string; total: number; done: boolean }
): string {
  const page = truncateHeadChars(result.text, WORKER_OUTPUT_PAGE_CHARS);
  const end = input.cursor + page.text.length;
  const state = result.done ? 'worker settled' : 'worker still running';
  const lines = [
    `## Worker output · dispatch ${code(input.dispatchId)}`,
    `Characters ${input.cursor}–${end} of ${result.total} (${state}).`,
    '',
    page.text ? fence(page.text) : '(no new output)',
  ];
  if (page.truncated || end < result.total) {
    lines.push(
      '',
      '## More output',
      `Output truncated. Call read_worker_output with dispatch_id "${input.dispatchId}" and cursor ${end} to continue.`
    );
  }
  return lines.join('\n');
}

function listFiles(files: readonly string[]): string {
  const listed = files.slice(0, MAX_LISTED_FILES).map(code);
  if (files.length > MAX_LISTED_FILES) listed.push(`… and ${files.length - MAX_LISTED_FILES} more`);
  return listed.join(', ');
}

/** 普通目录没有 diff：给出 worker 汇报的改动文件，让主 agent 自己读、自己跑检查。 */
function formatInPlaceReview(dispatchId: string, files: readonly string[]): string {
  return [
    `## Diff · dispatch ${code(dispatchId)}`,
    'No git: this workspace is not a git repository, so there is no diff to show.',
    files.length === 0
      ? '- files reported by the worker: none'
      : `- files reported by the worker (${files.length}): ${listFiles(files)}`,
    '',
    files.length === 0
      ? 'The worker listed no modified files in report_done. Check read_worker_output: accept intended read-only or no-change work with merge_worktree after review, or reject_work asking it to finish and list every file it changed.'
      : 'Read those files with read and grep to review the work, then verify it with run_checks.',
  ].join('\n');
}

function formatDiff(dispatchId: string, result: ReviewDiffOutput): string {
  if (result.mode === 'in-place') return formatInPlaceReview(dispatchId, result.files);
  const header = [
    `## Diff · dispatch ${code(dispatchId)}`,
    `- branch: ${code(result.branch)} (base ${code(shortSha(result.baseCommit))})`,
  ];
  if (result.files.length === 0 && !result.diff.trim()) {
    return [
      ...header,
      '',
      `No changes on ${code(result.branch)} relative to its base. Check read_worker_output: if this is an intended read-only or no-change result, review it and accept with merge_worktree before cleanup. If changes were expected, reject_work asking the worker to finish and commit them.`,
    ].join('\n');
  }
  const diff = truncateHeadChars(result.diff, DIFF_MAX_CHARS);
  const lines = [
    ...header,
    `- files changed (${result.files.length}): ${listFiles(result.files)}`,
    '',
    '### Stat',
    fence(result.stat || '(empty)'),
    '',
    '### Diff',
    fence(diff.text, 'diff'),
  ];
  if (diff.truncated) {
    lines.push(
      '',
      `Diff truncated: showing ${diff.text.length} of ${result.diff.length} characters. Read single files with git_readonly, e.g. args ["diff", "${shortSha(result.baseCommit)}..${result.branch}", "--", "<path>"].`
    );
  }
  return lines.join('\n');
}

function formatChecks(
  command: string,
  result: { exitCode: number; output: string; durationMs: number }
): string {
  const passed = result.exitCode === 0;
  const output = truncateTailChars(result.output, CHECK_OUTPUT_MAX_CHARS);
  const lines = [
    passed ? '## Checks passed' : `## Checks FAILED (exit code ${result.exitCode})`,
    `- command: ${code(command)}`,
    `- duration: ${seconds(result.durationMs)}`,
    '',
    output.truncated
      ? `### Output (last ${output.text.length} of ${result.output.length} characters)`
      : '### Output',
    fence(output.text || '(no output)'),
  ];
  if (!passed) {
    lines.push(
      '',
      'Do not merge. Send the failing output to the worker with reject_work, or rerun if the failure is unrelated to its change.'
    );
  }
  return lines.join('\n');
}

function formatMerge(dispatchId: string, result: MergeWorktreeOutput): string {
  if (result.mode === 'in-place') {
    return [
      '## Accepted (no git)',
      `- dispatch ${code(dispatchId)}: nothing to merge, its changes are already in the workspace directory; the task is completed`,
      '',
      'Next: cleanup_worktree for this dispatch to stop its worker, then report the result to the user.',
    ].join('\n');
  }
  if (result.merged) {
    const commit = result.commit ? ` as ${code(shortSha(result.commit))}` : '';
    return [
      '## Merged',
      `- dispatch ${code(dispatchId)} merged into ${code(result.targetBranch)}${commit}`,
      '',
      'Next: cleanup_worktree for this dispatch, then report the result to the user.',
    ].join('\n');
  }
  const conflicts = result.conflicts?.map(code).join(', ') || 'unknown';
  return [
    '## Not merged — conflicts, merge aborted',
    `- target: ${code(result.targetBranch)} (unchanged)`,
    `- conflicting files: ${conflicts}`,
    '',
    'Ask the worker to merge or rebase onto the target branch and resolve the conflicts (reject_work), then review again.',
  ].join('\n');
}

function formatPullRequest(dispatchId: string, result: OpenPullRequestOutput): string {
  return [
    '## Pull request opened',
    `- dispatch ${code(dispatchId)}: ${code(result.branch)} → ${code(result.base)} at ${code(shortSha(result.headCommit))}`,
    `- url: ${result.url}`,
    '',
    'The task is completed. Fynvra does not merge the PR; tell the user the URL. cleanup_worktree removes the worktree but keeps the local branch.',
  ].join('\n');
}

function formatCleanup(ref: string, result: CleanupWorktreeOutput): string {
  const title = `## Cleaned up · ${ref}`;
  if (result.mode === 'in-place') {
    return [
      title,
      '- no git: there is no worktree or branch to remove; nothing to clean up',
      '- the worker was stopped; the changes it made stay in the workspace directory',
    ].join('\n');
  }
  return [
    title,
    `- worktree removed: ${result.removedWorktree ? 'yes' : 'no'}`,
    `- branch deleted: ${result.deletedBranch ? 'yes' : 'no'}`,
  ].join('\n');
}
