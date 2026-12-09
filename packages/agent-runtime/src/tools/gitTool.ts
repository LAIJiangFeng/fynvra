import { type Static, Type } from '@earendil-works/pi-ai';
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { type ExecFn, nodeExec } from '../exec';
import { asRecord, compact, pick } from './args';
import type { GitArgsCheck } from './readonlyTools';
import {
  errorResult,
  fence,
  inlineCode,
  safely,
  textResult,
  truncateHeadChars,
  truncateTailChars,
} from './result';

export const GIT_TOOL_NAME = 'git';
export const GIT_EXEC_OUTPUT_MAX_CHARS = 30_000;

const GIT_EXEC_TIMEOUT_MS = 60_000;
const GIT_STDERR_MAX_CHARS = 4_000;

/** 注入子进程的非交互环境变量，避免无 TTY 时卡死在凭据提示或编辑器 */
export const GIT_NON_INTERACTIVE_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GIT_EDITOR: ':',
};

// biome-ignore lint/suspicious/noControlCharactersInRegex: 仅拦截 NUL 与控制字符，保留 \t \n \r 以支持多行提交说明
const DISALLOWED_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** 带独立值参数的 git 全局选项 */
const GIT_GLOBAL_VALUE_OPTIONS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
  '--config-env',
  '--super-prefix',
  '--list-cmds',
]);

/** 不支持 -p / --patch 交互模式的子命令 */
const PATCH_INTERACTIVE_SUBCOMMANDS = new Set(['checkout', 'restore', 'stash', 'commit', 'reset']);

const gitSchema = Type.Object(
  {
    args: Type.Array(Type.String(), {
      minItems: 1,
      description:
        'git arguments without the leading "git", e.g. ["add", "-A"] or ["commit", "-m", "feat: summary"]. ' +
        'All git subcommands and options (including -c) are allowed. Prefer passing an array of strings ' +
        'rather than a single string, especially when arguments contain spaces, quotes, or newlines.',
    }),
  },
  { additionalProperties: false }
);

/** 主工作区 Git 工具：允许执行各类 Git 版本控制操作，非只读操作经审批门按 command 规则把关 */
export function createGitTool(cwd: string, exec: ExecFn = nodeExec): ToolDefinition {
  return defineTool({
    name: GIT_TOOL_NAME,
    label: 'Git',
    description:
      'Run any git command in the main workspace directory (add, commit, mv, rm, stash, push, pull, fetch, ' +
      'checkout, switch, restore, reset, merge, rebase, cherry-pick, tag, branch, status, diff, log, -c, etc.). ' +
      'Prefer passing args as a string array (especially for quoted or multi-line messages).',
    promptSnippet:
      'Run git commands in the main workspace (add, commit, mv, stash, push, status, etc.)',
    parameters: gitSchema,
    prepareArguments: (raw) => normalizeGitArgs(raw) as Static<typeof gitSchema>,
    execute: (_toolCallId, params, signal) =>
      safely(GIT_TOOL_NAME, async () => {
        const args = extractNormalizedGitArgs(params);
        if (!args) {
          return errorResult(GIT_TOOL_NAME, 'args must be an array of strings');
        }
        const check = checkGitExecutionArgs(args);
        if (!check.ok) return errorResult(GIT_TOOL_NAME, check.error);
        const result = await exec('git', ['--no-pager', ...args], cwd, {
          timeoutMs: GIT_EXEC_TIMEOUT_MS,
          env: { ...process.env, ...GIT_NON_INTERACTIVE_ENV },
          ...(signal ? { signal } : {}),
        });
        if (result.code !== 0) {
          const stderr = truncateTailChars(result.stderr.trim(), GIT_STDERR_MAX_CHARS).text;
          const stdout = truncateTailChars(result.stdout.trim(), GIT_STDERR_MAX_CHARS).text;
          const details = [stderr, stdout].filter(Boolean).join('\n');
          return errorResult(
            GIT_TOOL_NAME,
            `git ${args[0]} exited with code ${result.code}${details ? `\n${details}` : ''}`
          );
        }
        const rawOutput =
          result.stdout && result.stderr.trim()
            ? `${result.stdout.trimEnd()}\n${result.stderr.trimEnd()}`
            : result.stdout || result.stderr;
        const output = truncateHeadChars(rawOutput, GIT_EXEC_OUTPUT_MAX_CHARS);
        const commandHeading = `git ${args.join(' ').replace(/[\r\n]+/g, ' ')}`;
        const lines = [`## ${inlineCode(commandHeading)}`, fence(output.text || '(no output)')];
        if (output.truncated) {
          lines.push(
            '',
            `Output truncated: showing ${output.text.length} of ${rawOutput.length} characters. Narrow the command (paths, -n, --stat) to see the rest.`
          );
        }
        return textResult(lines.join('\n'), { args, truncated: output.truncated });
      }),
  });
}

/** 归一化 git 参数：兼容整条命令字符串或前导 "git" */
export function normalizeGitArgs(raw: unknown) {
  let args = pick(asRecord(raw), 'args', 'argv');
  // 模型偶尔传整条命令字符串；含引号或空白的参数建议优先传字符串数组
  if (typeof args === 'string') args = args.trim().split(/\s+/).filter(Boolean);
  if (Array.isArray(args) && args[0] === 'git') args = args.slice(1);
  return compact({ args });
}

/** 提取并校验归一化后的字符串数组参数 */
export function extractNormalizedGitArgs(raw: unknown): string[] | undefined {
  const args = normalizeGitArgs(raw).args;
  if (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === 'string')) {
    return undefined;
  }
  return args;
}

/**
 * 基础防挂起参数校验（纯函数）：不限制子命令白名单，仅拦截空参数、非法控制字符（允许提交信息中的换行与制表符）
 * 以及依赖交互式 TTY 的参数。
 */
export function checkGitExecutionArgs(args: readonly string[]): GitArgsCheck {
  const fail = (error: string): GitArgsCheck => ({ ok: false, error });
  if (args.length === 0) return fail('args must not be empty');
  if (args.some((arg) => arg.length === 0)) return fail('args must not contain empty strings');
  if (args.some((arg) => DISALLOWED_CONTROL_CHARS.test(arg))) {
    return fail('args must not contain control characters');
  }

  let subcommand: string | undefined;
  let expectValue = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    if (arg === '--') break;
    if (expectValue) {
      expectValue = false;
      continue;
    }
    if (subcommand === undefined) {
      if (arg.startsWith('-')) {
        if (GIT_GLOBAL_VALUE_OPTIONS.has(arg)) index++;
        continue;
      }
      subcommand = arg;
      continue;
    }
    // 跳过 -m / --message / -F / --file / commit -am 的取值，避免把提交说明正文误判为参数开关
    if (arg === '-m' || arg === '--message' || arg === '-F' || arg === '--file') {
      expectValue = true;
      continue;
    }
    if (subcommand === 'commit' && /^-[a-zA-Z]*m$/.test(arg)) {
      expectValue = true;
      continue;
    }
    if (arg === '--interactive') {
      return fail(
        '--interactive requires a TTY and is not supported; pass non-interactive flags or explicit paths instead'
      );
    }
    if (subcommand === 'rebase' && (arg === '-i' || /^-[a-zA-Z]*i[a-zA-Z]*$/.test(arg))) {
      return fail(
        'git rebase -i requires a TTY editor and is not supported; use non-interactive rebase arguments instead'
      );
    }
    if (
      subcommand === 'add' &&
      (arg === '-i' ||
        arg === '-p' ||
        arg === '--patch' ||
        /^-[nvfipeuA]*[ip][nvfipeuA]*$/.test(arg))
    ) {
      return fail(
        `git add ${arg} is interactive and requires a TTY; pass explicit paths, -A, or -u instead`
      );
    }
    if (subcommand === 'clean' && (arg === '-i' || /^-[dfqxXn]*i[dfqxXn]*$/.test(arg))) {
      return fail(
        `git clean ${arg} is interactive and requires a TTY; pass explicit paths or -f instead`
      );
    }
    if (PATCH_INTERACTIVE_SUBCOMMANDS.has(subcommand) && (arg === '-p' || arg === '--patch')) {
      return fail(
        `git ${subcommand} ${arg} is interactive and requires a TTY; pass explicit paths or refs instead`
      );
    }
  }
  return { ok: true };
}
