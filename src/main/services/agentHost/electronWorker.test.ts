import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { forkAgentWorker } from './electronWorker';

const { fork } = vi.hoisted(() => ({ fork: vi.fn() }));
vi.mock('electron', () => ({ utilityProcess: { fork } }));
vi.mock('../../../agent/index?modulePath', () => ({ default: 'test-entry' }));
vi.mock('./magicContextHost', () => ({ prepareMagicContextHost: () => ({}) }));

function setup() {
  const child = Object.assign(new EventEmitter(), {
    pid: undefined as number | undefined,
    kill: vi.fn(),
  });
  fork.mockReturnValueOnce(child);
  const worker = forkAgentWorker('test-dir');
  const exit = vi.fn();
  worker.onExit(exit);
  return { child, worker, exit };
}

it('retains a pre-spawn kill for this child only', () => {
  const first = setup();
  first.worker.kill();
  first.worker.kill();
  expect(first.child.kill).not.toHaveBeenCalled();
  const next = setup();
  next.child.pid = 101;
  next.child.emit('spawn');
  first.child.pid = 102;
  first.child.emit('spawn');
  expect(first.child.kill).toHaveBeenCalledTimes(1);
  expect(next.child.kill).not.toHaveBeenCalled();
});

it('reports only a fatal error marker for the affected worker and settles only on exit', () => {
  const first = setup();
  const next = setup();
  first.child.emit('error', 'FatalError', 'private-location', 'private-report');
  expect(first.exit).not.toHaveBeenCalled();
  first.child.emit('exit', 4294930435);
  expect(first.exit.mock.calls).toEqual([[4294930435, 'V8 FatalError']]);
  next.child.emit('exit', 4294930435);
  expect(next.exit).toHaveBeenCalledTimes(1);
  expect(next.exit.mock.calls[0]?.[1]).toBeUndefined();
});
