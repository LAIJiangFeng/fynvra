import { describe, expect, it } from 'vitest';
import {
  contextUsageOf,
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

  it('parses usage_update variants and preserves known context window size', () => {
    expect(contextUsageOf({ used: 42_500, size: 1_048_576 })).toEqual({
      used: 42_500,
      size: 1_048_576,
    });
    expect(contextUsageOf({ usage: { contextTokens: 12_000, contextWindow: 200_000 } })).toEqual({
      used: 12_000,
      size: 200_000,
    });

    let state = emptyTranslatorState();
    state = reduceAgyUpdate(state, {
      sessionUpdate: 'usage_update',
      used: 20_000,
      size: 200_000,
    }).state;
    expect(state.context).toEqual({ used: 20_000, size: 200_000 });

    // Partial follow-up without `size` keeps previously reported window size
    state = reduceAgyUpdate(state, {
      sessionUpdate: 'usage_update',
      used: 31_000,
    }).state;
    expect(state.context).toEqual({ used: 31_000, size: 200_000 });
  });

  it('tracks internal LLM call steps across single, parallel, sequential, and hidden MCP turns', () => {
    // 1. Plain response without tools -> 1 step
    let state = emptyTranslatorState();
    state = reduceAgyUpdate(state, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'thinking' },
    }).state;
    state = reduceAgyUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'answer' },
    }).state;
    expect(state.steps).toBe(1);

    // 2. Parallel tool batch settles together -> only 2 steps total
    state = emptyTranslatorState();
    state = reduceAgyUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      name: 'read_file',
      status: 'in_progress',
    }).state;
    state = reduceAgyUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 't2',
      name: 'read_file',
      status: 'in_progress',
    }).state;
    state = reduceAgyUpdate(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'completed',
    }).state;
    expect(state.steps).toBe(1);
    state = reduceAgyUpdate(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 't2',
      status: 'completed',
    }).state;
    state = reduceAgyUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'done' },
    }).state;
    expect(state.steps).toBe(2);

    // 3. Sequential tool loop -> 3 steps
    state = emptyTranslatorState();
    state = reduceAgyUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 's1',
      name: 'grep_search',
      status: 'completed',
    }).state;
    state = reduceAgyUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 's2',
      name: 'read_file',
      status: 'completed',
    }).state;
    state = reduceAgyUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'summary' },
    }).state;
    expect(state.steps).toBe(3);

    // 4. Hidden own Host MCP tool still advances step when completed
    state = emptyTranslatorState();
    state = reduceAgyUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'mcp-h1',
      name: 'mcp_fynvra_list',
      status: 'in_progress',
    }).state;
    state = reduceAgyUpdate(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'mcp-h1',
      status: 'completed',
    }).state;
    state = reduceAgyUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'after mcp' },
    }).state;
    expect(state.steps).toBe(2);
  });
});
