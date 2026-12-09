import { describe, expect, it } from 'vitest';
import { agyPermissionOutcome, agySessionModeFor, decideAgyPermission } from './permission';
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

  it('rejects direct edits and commands for orchestrator and readonly roles', () => {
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
});
