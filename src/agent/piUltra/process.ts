import { type ChildProcess, type StdioOptions, spawn } from 'node:child_process';
import type { ResolvedNetworkProxy } from '@shared/networkProxy';
import { PI_ULTRA_PROBE_TIMEOUT_MS } from '@shared/piUltra/constants';
import { piUltraChildEnv, resolvePiCliLaunch } from './launch';

const MAX_CAPTURE_BYTES = 512 * 1024;

/** 探测命令执行结果 */
export interface PiCliExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

/** 启动已解析的 `pi` CLI 子进程，自动处理 Windows `.cmd` 安全启动与环境隔离 */
export function spawnPiCliProcess(
  binaryPath: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    extraEnv?: NodeJS.ProcessEnv;
    stdio?: StdioOptions;
    networkProxy?: ResolvedNetworkProxy;
  } = {}
): ChildProcess {
  const launch = resolvePiCliLaunch(binaryPath, args, { env: options.env });
  const env: NodeJS.ProcessEnv = {
    ...piUltraChildEnv(options.env, {
      needsElectronRunAsNode: launch.needsElectronRunAsNode,
      networkProxy: options.networkProxy,
    }),
    ...options.extraEnv,
  };
  return spawn(launch.command, launch.args, {
    cwd: options.cwd,
    env,
    stdio: options.stdio ?? ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}

/** 终止 `pi` CLI 子进程及其整棵后代进程树，防止 Windows/POSIX 留下孤儿进程 */
export function killPiProcessTree(
  child: ChildProcess,
  platform: NodeJS.Platform = process.platform
): void {
  try {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  } catch {
    // 忽略管道销毁失败
  }

  const pid = child.pid;
  if (!pid) return;

  if (platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref();
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // 忽略已退出进程的错误
      }
    }
    return;
  }

  try {
    child.kill('SIGTERM');
  } catch {
    // 忽略已退出进程的错误
  }
  const timer = setTimeout(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // 忽略已退出进程的错误
    }
  }, 1500);
  timer.unref();
}

/** 执行短生命周期的官方 `pi` CLI 探测命令并收集输出（带超时保护） */
export function execPiCli(
  binaryPath: string,
  args: readonly string[],
  options: {
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    networkProxy?: ResolvedNetworkProxy;
  } = {}
): Promise<PiCliExecResult> {
  const timeoutMs = options.timeoutMs ?? PI_ULTRA_PROBE_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let child: ChildProcess;

    try {
      child = spawnPiCliProcess(binaryPath, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        networkProxy: options.networkProxy,
      });
    } catch (err) {
      resolve({
        code: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const finish = (result: PiCliExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killPiProcessTree(child);
      finish({
        code: null,
        stdout,
        stderr,
        timedOut: true,
        error: `Timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);
    timer.unref();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length >= MAX_CAPTURE_BYTES) return;
      stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length >= MAX_CAPTURE_BYTES) return;
      stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });

    child.on('error', (err) => {
      finish({
        code: null,
        stdout,
        stderr,
        timedOut,
        error: err.message,
      });
    });

    child.on('close', (code) => {
      finish({
        code,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}
