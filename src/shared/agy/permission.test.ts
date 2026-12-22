import { describe, expect, it } from 'vitest';
import {
  agyPermissionOutcome,
  agySessionModeFor,
  decideAgyPermission,
  isAllowedOrchestratorGitCommand,
} from './permission';
import type { AgyPermissionOption, AgyPermissionRequest } from './types';

const OPTIONS: AgyPermissionOption[] = [
  { optionId: 'allow-once', kind: 'allow_once' },
  { optionId: 'allow-always', kind: 'allow_always' },
  { optionId: 'reject-once', kind: 'reject_once' },
];

function req(toolCall: Partial<AgyPermissionRequest['toolCall']>): AgyPermissionRequest {
  return {
    toolCall: { toolCallId: 'call-1', ...toolCall },
    options: OPTIONS,
  };
}

describe('decideAgyPermission', () => {
  it('auto-allows calls for exposed Fynvra host MCP tools', () => {
    const decision = decideAgyPermission({
      request: req({ name: 'mcp_fynvra_dispatch_task', title: 'Run mcp_fynvra_dispatch_task' }),
      roleTools: 'orchestrator',
      isWorker: false,
      approvalMode: 'supervised',
      planMode: false,
      confirmDangerousActions: true,
      workspaceRoot: 'D:/repo',
      ownMcpTools: ['dispatch_task'],
    });
    expect(decision).toEqual({ kind: 'selected', optionId: 'allow-once' });
  });

  it('blocks native subagents in orchestrator and worker sessions', () => {
    expect(
      decideAgyPermission({
        request: req({ name: 'invoke_subagent', rawInput: { Prompt: 'help' } }),
        roleTools: 'orchestrator',
        isWorker: false,
        approvalMode: 'full',
        planMode: false,
        confirmDangerousActions: false,
        workspaceRoot: 'D:/repo',
      })
    ).toEqual({ kind: 'selected', optionId: 'reject-once' });

    expect(
      decideAgyPermission({
        request: req({ name: 'swarm', rawInput: { action: 'add' } }),
        roleTools: 'all',
        isWorker: true,
        approvalMode: 'full',
        planMode: false,
        confirmDangerousActions: false,
        workspaceRoot: 'D:/repo',
      })
    ).toEqual({ kind: 'selected', optionId: 'reject-once' });
  });

  it('rejects direct edits and non-git commands for orchestrator and all edits/commands for readonly roles', () => {
    for (const roleTools of ['orchestrator', 'readonly'] as const) {
      expect(
        decideAgyPermission({
          request: req({ kind: 'edit', name: 'edit_file', rawInput: { Path: 'D:/repo/a.ts' } }),
          roleTools,
          isWorker: false,
          approvalMode: 'full',
          planMode: false,
          confirmDangerousActions: false,
          workspaceRoot: 'D:/repo',
        })
      ).toEqual({ kind: 'selected', optionId: 'reject-once' });

      expect(
        decideAgyPermission({
          request: req({ kind: 'execute', name: 'run_command', rawInput: { CommandLine: 'dir' } }),
          roleTools,
          isWorker: false,
          approvalMode: 'full',
          planMode: false,
          confirmDangerousActions: false,
          workspaceRoot: 'D:/repo',
        })
      ).toEqual({ kind: 'selected', optionId: 'reject-once' });
    }

    // 分派者对非 Git 命令（如 npm test / 混入非 Git 段）仍拒绝；readonly 角色连 git 命令也拒绝
    expect(
      decideAgyPermission({
        request: req({
          kind: 'execute',
          name: 'run_command',
          rawInput: { CommandLine: 'npm test' },
        }),
        roleTools: 'orchestrator',
        isWorker: false,
        approvalMode: 'full',
        planMode: false,
        confirmDangerousActions: false,
        workspaceRoot: 'D:/repo',
      })
    ).toEqual({ kind: 'selected', optionId: 'reject-once' });

    for (const cmd of ['git status', 'git commit -m "x"']) {
      expect(
        decideAgyPermission({
          request: req({ kind: 'execute', name: 'run_command', rawInput: { CommandLine: cmd } }),
          roleTools: 'readonly',
          isWorker: false,
          approvalMode: 'full',
          planMode: false,
          confirmDangerousActions: false,
          workspaceRoot: 'D:/repo',
        })
      ).toEqual({ kind: 'selected', optionId: 'reject-once' });
    }
  });

  it('allows valid git commands for orchestrator under approvalMode, planMode and protected baseline', () => {
    for (const cmd of [
      'git status',
      'git add -A; git commit -m "fix: a; b"',
      'cd D:/repo; git add -A; git commit -m "x"',
      'if ($LASTEXITCODE -eq 0) { git commit -m "x" }',
    ]) {
      expect(
        decideAgyPermission({
          request: req({ kind: 'execute', name: 'run_command', rawInput: { CommandLine: cmd } }),
          roleTools: 'orchestrator',
          isWorker: false,
          approvalMode: 'full',
          planMode: false,
          confirmDangerousActions: false,
          workspaceRoot: 'D:/repo',
        })
      ).toEqual({ kind: 'selected', optionId: 'allow-once' });
    }

    // supervised 与 planMode 下按规则询问而非拒绝
    expect(
      decideAgyPermission({
        request: req({
          kind: 'execute',
          name: 'run_command',
          rawInput: { CommandLine: 'git commit -m "x"' },
        }),
        roleTools: 'orchestrator',
        isWorker: false,
        approvalMode: 'supervised',
        planMode: false,
        confirmDangerousActions: false,
        workspaceRoot: 'D:/repo',
      })
    ).toEqual({ kind: 'ask' });

    expect(
      decideAgyPermission({
        request: req({
          kind: 'execute',
          name: 'run_command',
          rawInput: { CommandLine: 'git status' },
        }),
        roleTools: 'orchestrator',
        isWorker: false,
        approvalMode: 'full',
        planMode: true,
        confirmDangerousActions: false,
        workspaceRoot: 'D:/repo',
      })
    ).toEqual({ kind: 'ask' });

    // 开启确认危险操作时，git push 命中保护底线
    expect(
      decideAgyPermission({
        request: req({
          kind: 'execute',
          name: 'run_command',
          rawInput: { CommandLine: 'git push origin main' },
        }),
        roleTools: 'orchestrator',
        isWorker: false,
        approvalMode: 'full',
        planMode: false,
        confirmDangerousActions: true,
        workspaceRoot: 'D:/repo',
      })
    ).toEqual({ kind: 'ask', protectedAction: 'git push' });
  });

  it('enforces planMode Markdown restriction and protected command baseline', () => {
    expect(
      decideAgyPermission({
        request: req({ kind: 'edit', name: 'edit_file', rawInput: { Path: 'D:/repo/src/a.ts' } }),
        roleTools: 'all',
        isWorker: false,
        approvalMode: 'auto-edits',
        planMode: true,
        confirmDangerousActions: true,
        workspaceRoot: 'D:/repo',
      })
    ).toEqual({ kind: 'selected', optionId: 'reject-once' });

    expect(
      decideAgyPermission({
        request: req({ kind: 'edit', name: 'write_file', rawInput: { Path: 'D:/repo/PLAN.md' } }),
        roleTools: 'all',
        isWorker: false,
        approvalMode: 'auto-edits',
        planMode: true,
        confirmDangerousActions: true,
        workspaceRoot: 'D:/repo',
      })
    ).toEqual({ kind: 'selected', optionId: 'allow-once' });

    const pushAsk = decideAgyPermission({
      request: req({
        kind: 'execute',
        name: 'run_command',
        rawInput: { CommandLine: 'git push origin main' },
      }),
      roleTools: 'all',
      isWorker: false,
      approvalMode: 'full',
      planMode: false,
      confirmDangerousActions: true,
      workspaceRoot: 'D:/repo',
    });
    expect(pushAsk.kind).toBe('ask');
    expect(pushAsk.kind === 'ask' && pushAsk.protectedAction).toBeTruthy();

    expect(agyPermissionOutcome('allowSession', OPTIONS)).toEqual({
      outcome: 'selected',
      optionId: 'allow-always',
    });
    expect(agySessionModeFor(true)).toBe('plan');
    expect(agySessionModeFor(false)).toBe('default');
  });

  it('在所有审批模式、计划模式与角色下一律自动拒绝原生 ask_question', () => {
    const requests: AgyPermissionRequest[] = [
      req({ name: 'ask_question', rawInput: { questions: [{ question: '选哪个？' }] } }),
      req({ name: 'ASK_QUESTION' }),
      req({ title: 'Running ask_question' }),
      req({ title: 'Run ask_question?' }),
    ];
    const approvalModes = ['full', 'supervised', 'auto-edits'] as const;
    const rolePolicies = ['all', 'orchestrator', 'readonly'] as const;

    for (const request of requests) {
      for (const approvalMode of approvalModes) {
        for (const roleTools of rolePolicies) {
          for (const planMode of [false, true]) {
            for (const isWorker of [false, true]) {
              expect(
                decideAgyPermission({
                  request,
                  roleTools,
                  isWorker,
                  approvalMode,
                  planMode,
                  confirmDangerousActions: false,
                  workspaceRoot: 'D:/repo',
                  ownMcpTools: ['ask_coordinator', 'report_done'],
                })
              ).toEqual({ kind: 'selected', optionId: 'reject-once' });
            }
          }
        }
      }
    }

    // 自有宿主 MCP 提问工具 mcp_fynvra_ask_coordinator 仍正常放行
    expect(
      decideAgyPermission({
        request: req({
          name: 'mcp_fynvra_ask_coordinator',
          title: 'Run mcp_fynvra_ask_coordinator',
        }),
        roleTools: 'all',
        isWorker: true,
        approvalMode: 'supervised',
        planMode: false,
        confirmDangerousActions: true,
        workspaceRoot: 'D:/repo',
        ownMcpTools: ['ask_coordinator'],
      })
    ).toEqual({ kind: 'selected', optionId: 'allow-once' });
  });

  it('群会话拒绝一切自带工具（含 full 档与无 reject 选项返回 cancelled），仅放行 Fynvra MCP 工具且不影响非群会话', () => {
    const builtinRequests: AgyPermissionRequest[] = [
      req({ kind: 'edit', name: 'edit_file', rawInput: { Path: 'D:/repo/a.ts' } }),
      req({ kind: 'edit', name: 'write_file', rawInput: { Path: 'D:/repo/PLAN.md' } }),
      req({ kind: 'execute', name: 'run_command', rawInput: { CommandLine: 'echo hi' } }),
      req({ kind: 'read', name: 'read_file', rawInput: { Path: 'D:/repo/a.ts' } }),
      req({ kind: 'search', name: 'web_fetch', rawInput: { Url: 'https://example.com' } }),
      req({ name: 'read_url_content', rawInput: { Url: 'https://example.com' } }),
      req({ name: 'invoke_subagent', rawInput: { Prompt: 'help' } }),
      req({ name: 'swarm', rawInput: { action: 'add' } }),
      req({ name: 'ask_question' }),
      req({ name: 'mcp_fynvra_fynvra_config', title: 'Run mcp_fynvra_fynvra_config' }),
    ];

    for (const request of builtinRequests) {
      for (const approvalMode of ['supervised', 'auto-edits', 'full'] as const) {
        for (const planMode of [false, true]) {
          expect(
            decideAgyPermission({
              request,
              roleTools: 'all',
              isWorker: false,
              isGroup: true,
              approvalMode,
              planMode,
              confirmDangerousActions: false,
              workspaceRoot: 'D:/repo',
              ownMcpTools: ['read', 'write', 'edit', 'bash'],
            })
          ).toEqual({ kind: 'selected', optionId: 'reject-once' });
        }
      }
    }

    // 请求中不含 reject 选项时，群会话必须返回 cancelled，绝不变成 ask
    const allowOnlyRequest: AgyPermissionRequest = {
      toolCall: { toolCallId: 'call-no-reject', kind: 'edit', name: 'edit_file' },
      options: [{ optionId: 'allow-once', kind: 'allow_once' }],
    };
    expect(
      decideAgyPermission({
        request: allowOnlyRequest,
        roleTools: 'all',
        isWorker: false,
        isGroup: true,
        approvalMode: 'full',
        planMode: false,
        confirmDangerousActions: false,
        workspaceRoot: 'D:/repo',
        ownMcpTools: ['read', 'edit'],
      })
    ).toEqual({ kind: 'cancelled' });

    // 群会话暴露的 Fynvra MCP 工具（直呼或经 call_mcp_tool 代理）正常选 allow_once 放行
    expect(
      decideAgyPermission({
        request: req({ name: 'mcp_fynvra_read', title: 'Run mcp_fynvra_read' }),
        roleTools: 'all',
        isWorker: false,
        isGroup: true,
        approvalMode: 'supervised',
        planMode: false,
        confirmDangerousActions: true,
        workspaceRoot: 'D:/repo',
        ownMcpTools: ['read', 'bash'],
      })
    ).toEqual({ kind: 'selected', optionId: 'allow-once' });
    expect(
      decideAgyPermission({
        request: req({
          name: 'call_mcp_tool',
          title: 'MCP Tool bash',
          rawInput: { ServerName: 'fynvra', ToolName: 'bash' },
        }),
        roleTools: 'all',
        isWorker: false,
        isGroup: true,
        approvalMode: 'supervised',
        planMode: false,
        confirmDangerousActions: true,
        workspaceRoot: 'D:/repo',
        ownMcpTools: ['read', 'bash'],
      })
    ).toEqual({ kind: 'selected', optionId: 'allow-once' });

    // 非群会话结果保持不变
    expect(
      decideAgyPermission({
        request: req({ kind: 'edit', name: 'edit_file', rawInput: { Path: 'D:/repo/a.ts' } }),
        roleTools: 'all',
        isWorker: false,
        approvalMode: 'full',
        planMode: false,
        confirmDangerousActions: false,
        workspaceRoot: 'D:/repo',
      })
    ).toEqual({ kind: 'selected', optionId: 'allow-once' });
    expect(
      decideAgyPermission({
        request: allowOnlyRequest,
        roleTools: 'readonly',
        isWorker: false,
        approvalMode: 'supervised',
        planMode: false,
        confirmDangerousActions: true,
        workspaceRoot: 'D:/repo',
      })
    ).toEqual({ kind: 'ask' });
  });
});

describe('isAllowedOrchestratorGitCommand', () => {
  it('放行合法的单一与串联 git 命令、PowerShell 条件包裹与只读查看管道', () => {
    const allowed = [
      'git status',
      'git add -A; git commit -m "fix: a; b"',
      'git add -A && git commit -m "feat: ok"',
      'git commit -m "fix \\"quote\\"; part2"',
      'git commit -m "line1\n\nline2"',
      "git commit -m 'keep `tick` and $(expr) and > pipe literal'",
      "git commit -m 'it''s fine; ok'",
      'cd D:\\repo; git add -A; git commit -m "x"',
      'Set-Location "D:\\my repo"; git -c core.ignorecase=false mv Foo.txt foo.txt',
      'Push-Location D:/repo; git status; Pop-Location',
      'sl D:/repo; git diff --stat',
      'if ($?) { git commit -m "x" }',
      'if ($LASTEXITCODE -eq 0) { git commit -m "x" }',
      'git add -A; if ($?) { git commit -m "fix: {braces}; ok" }',
      '& git status',
      '& "C:\\Program Files\\Git\\cmd\\git.exe" status --short',
      '/usr/bin/git log --oneline -5',
      'git status 2>&1 | Out-String',
      'git rev-parse --verify HEAD 2>$null',
      'git status 1>&2',
      'git status >/dev/null 2>&1',
      'git log --oneline | head -n 10',
      'git log --oneline | tail -n 10',
      'git log --oneline | cat',
      'git log --oneline | Select-Object -First 5',
      'git status | Select-String "modified"',
    ];
    for (const cmd of allowed) {
      expect(isAllowedOrchestratorGitCommand(cmd)).toBe(true);
    }
  });

  it('拦截非 git 命令、命令替换、文件重定向、恶意管道与不安全条件分支', () => {
    const rejected: (string | undefined)[] = [
      undefined,
      '',
      '   ',
      'dir',
      'npm test',
      'cd D:/repo',
      'git status; dir',
      'cd D:/repo; pnpm test',
      'git status `whoami`',
      'git status $(whoami)',
      'git commit -m "$(whoami)"',
      'git commit -m "`whoami`"',
      'git status > out.txt',
      'git log >> out.txt',
      'git status 2> err.txt',
      'git status < input.txt',
      'git status & calc',
      'git status | ForEach-Object { $_ }',
      'git status | iex',
      'git status | grep foo',
      'if ($?) { git commit -m "x" } else { dir }',
      'if (whoami) { git status }',
      'if ($?) { npm test }',
      'git status; { calc }',
      'git commit -m "unclosed',
      'git status --% ; calc',
      'git status; “calc”',
    ];
    for (const cmd of rejected) {
      expect(isAllowedOrchestratorGitCommand(cmd)).toBe(false);
    }
  });
});
