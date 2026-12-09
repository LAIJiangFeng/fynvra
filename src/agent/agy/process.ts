import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { agyCommandArgs } from './launch';

const STDERR_TAIL_LIMIT = 4096;
const KILL_WAIT_MS = 2000;

export interface AgyProcess {
  readonly pid: number | undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;
  stderrTail(): string;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>;
  kill(): Promise<void>;
}

/**
 * Spawn `agy acp` cleanly without flashing console windows on Windows and kill child trees
 * before closing stdin so child MCP servers never leak.
 */
export function startAgyProcess(options: {
  binaryPath: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  args?: readonly string[];
}): AgyProcess {
  const isWin = process.platform === 'win32';
  const rawArgs = options.args ? [...options.args] : agyCommandArgs();
  const isBatchScript = isWin && /\.(?:cmd|bat)$/i.test(options.binaryPath);
  const child = isBatchScript
    ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', options.binaryPath, ...rawArgs], {
        cwd: options.cwd,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: false,
        windowsHide: true,
      })
    : spawn(options.binaryPath, rawArgs, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: !isWin,
        windowsHide: true,
      });

  let stderrBuffer = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderrBuffer += chunk;
    if (stderrBuffer.length > STDERR_TAIL_LIMIT) {
      stderrBuffer = stderrBuffer.slice(stderrBuffer.length - STDERR_TAIL_LIMIT);
    }
  });

  let exitState: { code: number | null; signal: NodeJS.Signals | null; error?: Error } | undefined;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(
    (resolve) => {
      const settle = (state: {
        code: number | null;
        signal: NodeJS.Signals | null;
        error?: Error;
      }) => {
        if (exitState) return;
        exitState = state;
        resolve(state);
      };
      child.once('exit', (code, signal) => settle({ code, signal }));
      child.once('error', (error) => settle({ code: null, signal: null, error }));
    }
  );

  let killPromise: Promise<void> | undefined;
  const waitExit = (ms: number) =>
    Promise.race([exited.then(() => undefined), new Promise<void>((r) => setTimeout(r, ms))]);

  const kill = (): Promise<void> => {
    if (exitState) return Promise.resolve();
    if (killPromise) return killPromise;

    killPromise = (async () => {
      if (isWin) {
        if (child.pid !== undefined) {
          await new Promise<void>((resolve) => {
            const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
            });
            const timer = setTimeout(resolve, KILL_WAIT_MS);
            killer.once('exit', () => {
              clearTimeout(timer);
              resolve();
            });
            killer.once('error', () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        await waitExit(KILL_WAIT_MS);
        if (!exitState && !child.stdin.destroyed && !child.stdin.writableEnded) {
          child.stdin.end();
        }
        if (!exitState) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already gone
          }
          await waitExit(500);
        }
        return;
      }

      if (!child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
      }
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch {
          // Process group already exited
        }
      }
      await waitExit(1500);
      if (!exitState && child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // Ignore ESRCH
        }
        await waitExit(500);
      }
    })();

    return killPromise;
  };

  return {
    pid: child.pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderrTail: () => stderrBuffer.trim(),
    exited,
    kill,
  };
}
