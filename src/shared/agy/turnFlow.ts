export interface TurnFlow {
  response?: { stopReason: unknown; withUsage: boolean };
  steered: boolean;
  held: boolean;
  replyOpen: boolean;
  closed: boolean;
}

export type FlowEvent =
  | { type: 'response'; stopReason: unknown; withUsage: boolean; background: boolean }
  | { type: 'steer' }
  | { type: 'update'; kind: string; background: boolean }
  | { type: 'quiet' };

export type FlowTimer = 'none' | 'hold' | 'reply' | 'settle';

export const FLOW_TIMER_MS: Record<Exclude<FlowTimer, 'none'>, number> = {
  hold: 30 * 60_000,
  reply: 2 * 60_000,
  settle: 3_000,
};

const OUTPUT_UPDATES = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
]);

export function initialTurnFlow(): TurnFlow {
  return { steered: false, held: false, replyOpen: false, closed: false };
}

function close(flow: TurnFlow): TurnFlow {
  return { ...flow, closed: true };
}

function nextFlow(flow: TurnFlow, event: FlowEvent): TurnFlow {
  switch (event.type) {
    case 'response': {
      const settled = {
        ...flow,
        response: { stopReason: event.stopReason, withUsage: event.withUsage },
      };
      if (event.stopReason !== 'end_turn') return close(settled);
      if (flow.steered) return event.withUsage ? close(settled) : settled;
      return event.background ? { ...settled, held: true } : close(settled);
    }
    case 'steer':
      return flow.response ? close(flow) : { ...flow, steered: true };
    case 'update':
      if (event.kind === 'usage_update') {
        const quiet = { ...flow, replyOpen: false };
        return flow.steered && flow.response ? close(quiet) : quiet;
      }
      return OUTPUT_UPDATES.has(event.kind) ? { ...flow, replyOpen: true } : flow;
    case 'quiet':
      return flow.held ? close(flow) : flow;
  }
}

export function stepTurnFlow(
  flow: TurnFlow,
  event: FlowEvent
): { flow: TurnFlow; timer: FlowTimer } {
  if (flow.closed) return { flow, timer: 'none' };
  const after = nextFlow(flow, event);
  if (after.closed || !after.held) return { flow: after, timer: 'none' };
  if ((event.type === 'response' || event.type === 'update') && event.background) {
    return { flow: after, timer: 'hold' };
  }
  return { flow: after, timer: after.replyOpen ? 'reply' : 'settle' };
}
