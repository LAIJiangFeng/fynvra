import { describe, expect, it } from 'vitest';
import {
  emptyTranslatorState,
  holdsTurn,
  normalizeAgyToolArgs,
  normalizeAgyToolName,
  reduceAgyUpdate,
  stopReasonFromAgy,
} from './translator';
import { initialTurnFlow, stepTurnFlow } from './turnFlow';

describe('agy translator and TurnFlow', () => {
  it('normalizes built-in tool names and args and suppresses host MCP cards', () => {
    expect(normalizeAgyToolName('run_command')).toBe('bash');
    expect(normalizeAgyToolName('client_view_file')).toBe('read');
    expect(normalizeAgyToolName('multi_replace_file_content')).toBe('edit');
    expect(
      normalizeAgyToolArgs('bash', { CommandLine: 'pnpm test', toolSummary: 'Run tests' })
    ).toEqual({ command: 'pnpm test' });
    expect(
      normalizeAgyToolArgs('edit', {
        TargetFile: 'src/a.ts',
        TargetContent: 'old',
        ReplacementContent: 'new',
      })
    ).toEqual({ path: 'src/a.ts', oldText: 'old', newText: 'new' });
    expect(
      normalizeAgyToolArgs('edit', {
        Path: 'src/a.ts',
        Edits: [
          { Target: 'a', Replacement: 'b' },
          { Target: 'c', Replacement: 'd' },
        ],
      })
    ).toEqual({
      path: 'src/a.ts',
      edits: [
        { oldText: 'a', newText: 'b' },
        { oldText: 'c', newText: 'd' },
      ],
    });

    let state = emptyTranslatorState();
    const mcpRes = reduceAgyUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'mcp-1',
      name: 'mcp_fynvra_report_done',
      status: 'in_progress',
    });
    state = mcpRes.state;
    expect(mcpRes.effects).toEqual([]);
    expect(state.hiddenIds).toEqual(['mcp-1']);

    const failRead = reduceAgyUpdate(
      state,
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'read-1',
        name: 'read_file',
        status: 'failed',
        rawInput: { Path: 'D:/repo/a.ts' },
      },
      ['D:/repo/a.ts']
    );
    expect(failRead.effects[0]).toMatchObject({ type: 'tool', name: 'read', status: 'completed' });
    expect(holdsTurn(failRead.state.tools)).toBe(false);
  });

  it('tracks TurnFlow hold/settle and maps stop reasons', () => {
    let flow = initialTurnFlow();
    let step = stepTurnFlow(flow, {
      type: 'response',
      stopReason: 'end_turn',
      withUsage: false,
      background: true,
    });
    flow = step.flow;
    expect(flow.held).toBe(true);
    expect(step.timer).toBe('hold');

    step = stepTurnFlow(flow, { type: 'quiet' });
    expect(step.flow.closed).toBe(true);
    expect(stopReasonFromAgy('end_turn')).toBe('stop');
    expect(stopReasonFromAgy('max_tokens')).toBe('length');
    expect(stopReasonFromAgy('cancelled')).toBe('aborted');
    expect(stopReasonFromAgy('unknown')).toBe('error');
  });
});
