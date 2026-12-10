import { type ChildProcess, spawn as spawnChild } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { errorMessage } from '@shared/guards';
import type { ResolvedNetworkProxy } from '@shared/networkProxy';
import type { IDisposable, IPty } from 'node-pty';
import {
  extractPiGoogleAuthUrl,
  piUltraAuthLoginArgs,
  piUltraChildEnv,
  resolvePiCliJsEntry,
  resolvePiCliLaunch,
} from '../../agent/piUltra/launch';
import { killPiProcessTree } from '../../agent/piUltra/process';

const MAX_LOGIN_OUTPUT_CHARS = 64 * 1024;
const LOGIN_PROCESS_TIMEOUT_MS = 300_000;
const KILL_SETTLE_TIMEOUT_MS = 2_000;
const TTY_SHIM_FILENAME = 'pi-ultra-tty-shim.cjs';
const TTY_SHIM_SOURCE = [
  'process.stdin.isTTY = true;',
  'process.stdout.isTTY = true;',
  'process.stderr.isTTY = true;',
  '',
].join('\n');

/** 启动交互式 `pi auth login` 后台登录的入参 */
export interface PiUltraInteractiveLoginOptions {
  binaryPath: string;
  /** 存放 `pi-ultra-tty-shim.cjs` 垫片的目录（通常为 Electron `userData`） */
  shimDir: string;
  networkProxy?: ResolvedNetworkProxy;
  onAuthUrl: (url: string) => void;
  signal: AbortSignal;
}

/** 交互式 `pi auth login` 进程结束结果 */
export interface PiUltraInteractiveLoginResult {
  exitCode: number;
  output: string;
}

/** 可注入测试替身的交互式登录执行器签名 */
export type PiUltraInteractiveLoginRunner = (
  options: PiUltraInteractiveLoginOptions
) => Promise<PiUltraInteractiveLoginResult>;

/** macOS 上 spawn-helper 丢了执行位时 node-pty 只报 posix_spawnp failed：就地补一次执行位，返回是否值得重试 */
function repairSpawnHelper(error: unknown, platform: NodeJS.Platform): boolean {
  if (platform === 'win32' || !errorMessage(error).includes('posix_spawnp failed')) return false;
  try {
    // node-pty 自身也会把 app.asar 替换为 app.asar.unpacked 查找 helper
    const root = dirname(dirname(createRequire(import.meta.url).resolve('node-pty'))).replace(
      /app\.asar(?=[\\/])/,
      'app.asar.unpacked'
    );
    const helper = [
      join(root, 'prebuilds', `${platform}-${process.arch}`, 'spawn-helper'),
      join(root, 'build', 'Release', 'spawn-helper'),
    ].find((path) => existsSync(path) && (statSync(path).mode & 0o111) === 0);
    if (!helper) return false;
    chmodSync(helper, 0o755);
    return true;
  } catch {
    return false;
  }
}

/** 在指定目录原子写入 TTY 垫片脚本，使官方 `pi` CLI 在无 ConPTY 的直连管道中通过交互终端检查 */
export function ensurePiUltraTtyShim(shimDir: string): string {
  mkdirSync(shimDir, { recursive: true });
  const shimPath = join(shimDir, TTY_SHIM_FILENAME);
  try {
    if (existsSync(shimPath) && readFileSync(shimPath, 'utf8') === TTY_SHIM_SOURCE) {
      return shimPath;
    }
  } catch {
    // 读旧垫片失败时直接按原子写入覆盖
  }
  const tmpPath = `${shimPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, TTY_SHIM_SOURCE, 'utf8');
  renameSync(tmpPath, shimPath);
  return shimPath;
}

function createLoginOutputTracker(onAuthUrl: (url: string) => void) {
  let buffer = '';
  let authUrlNotified = false;
  return {
    append(chunk: string) {
      if (buffer.length < MAX_LOGIN_OUTPUT_CHARS) {
        buffer += chunk.slice(0, MAX_LOGIN_OUTPUT_CHARS - buffer.length);
      }
      if (!authUrlNotified) {
        const authUrl = extractPiGoogleAuthUrl(buffer);
        if (authUrl) {
          authUrlNotified = true;
          onAuthUrl(authUrl);
        }
      }
    },
    output() {
      return buffer;
    },
  };
}

/**
 * 首选方案：绕过 Windows ConPTY，直接通过 `process.execPath` + `--require pi-ultra-tty-shim.cjs`
 * 以标准 UTF-8 管道启动官方 `pi` JS 入口，保持 `stdin` 开启以免 `readline` 误判 EOF 中断授权等待。
 */
async function runDirectPipeLogin(
  jsEntry: string,
  options: PiUltraInteractiveLoginOptions
): Promise<PiUltraInteractiveLoginResult> {
  const shimPath = ensurePiUltraTtyShim(options.shimDir);
  if (options.signal.aborted) {
    return { exitCode: 1, output: '' };
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...piUltraChildEnv(process.env, {
      needsElectronRunAsNode: true,
      networkProxy: options.networkProxy,
    }),
    ELECTRON_RUN_AS_NODE: '1',
  };

  const child: ChildProcess = spawnChild(
    process.execPath,
    ['--require', shimPath, jsEntry, ...piUltraAuthLoginArgs()],
    {
      cwd: homedir(),
      env: childEnv,
      // 必须保持 stdin 处于打开且不调用 end()，让官方 pi 内部的 readline.question 挂起等待回环回调
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    }
  );

  return new Promise<PiUltraInteractiveLoginResult>((resolve, reject) => {
    let settled = false;
    let terminating = false;
    let killSettleTimer: ReturnType<typeof setTimeout> | undefined;
    const tracker = createLoginOutputTracker(options.onAuthUrl);

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (killSettleTimer) clearTimeout(killSettleTimer);
      options.signal.removeEventListener('abort', terminateChild);
      child.stdout?.off('data', onChunk);
      child.stderr?.off('data', onChunk);
    };

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ exitCode, output: tracker.output() });
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const terminateChild = () => {
      terminating = true;
      killPiProcessTree(child);
      if (!killSettleTimer) {
        killSettleTimer = setTimeout(() => {
          finish(1);
        }, KILL_SETTLE_TIMEOUT_MS);
        killSettleTimer.unref();
      }
    };

    const onChunk = (chunk: Buffer | string) => {
      tracker.append(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    };

    child.stdin?.on('error', () => undefined);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);

    child.on('error', (err) => {
      if (terminating) {
        finish(1);
        return;
      }
      fail(err);
    });

    child.on('close', (code) => {
      finish(code ?? 1);
    });

    const timeoutTimer = setTimeout(() => {
      terminateChild();
    }, LOGIN_PROCESS_TIMEOUT_MS);
    timeoutTimer.unref();

    options.signal.addEventListener('abort', terminateChild, { once: true });
    if (options.signal.aborted) {
      terminateChild();
    }
  });
}

/** 回退方案：当未解析出 JS 入口（例如用户自定义原生二进制）时，通过 `node-pty` 伪终端运行 */
async function runPtyFallbackLogin(
  options: PiUltraInteractiveLoginOptions
): Promise<PiUltraInteractiveLoginResult> {
  const { spawn } = await import('node-pty');
  if (options.signal.aborted) {
    return { exitCode: 1, output: '' };
  }

  const launch = resolvePiCliLaunch(options.binaryPath, piUltraAuthLoginArgs());
  const rawEnv = {
    ...piUltraChildEnv(process.env, {
      needsElectronRunAsNode: launch.needsElectronRunAsNode,
      networkProxy: options.networkProxy,
    }),
    TERM: 'xterm-256color',
  };
  // 过滤 undefined 环境变量键，避免 node-pty 在 Windows 下环境变量构造异常
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (typeof value === 'string') {
      childEnv[key] = value;
    }
  }

  const start = () =>
    spawn(launch.command, launch.windowsVerbatimArguments ? launch.args.join(' ') : launch.args, {
      name: 'xterm-256color',
      cols: 2048,
      rows: 40,
      cwd: homedir(),
      env: childEnv,
    });

  let pty: IPty;
  try {
    pty = start();
  } catch (error) {
    if (!repairSpawnHelper(error, process.platform)) throw error;
    pty = start();
  }

  return new Promise<PiUltraInteractiveLoginResult>((resolve) => {
    let settled = false;
    let killSettleTimer: ReturnType<typeof setTimeout> | undefined;
    let dataDisposable: IDisposable | undefined;
    let exitDisposable: IDisposable | undefined;
    const tracker = createLoginOutputTracker(options.onAuthUrl);

    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killSettleTimer) clearTimeout(killSettleTimer);
      options.signal.removeEventListener('abort', terminatePty);
      dataDisposable?.dispose();
      exitDisposable?.dispose();
      resolve({ exitCode, output: tracker.output() });
    };

    const terminatePty = () => {
      try {
        pty.kill();
      } catch {
        // 忽略已退出进程的异常
      }
      if (!killSettleTimer) {
        killSettleTimer = setTimeout(() => {
          finish(1);
        }, KILL_SETTLE_TIMEOUT_MS);
        killSettleTimer.unref();
      }
    };

    dataDisposable = pty.onData((chunk) => {
      tracker.append(chunk);
    });

    exitDisposable = pty.onExit(({ exitCode }) => {
      finish(exitCode);
    });

    const timeoutTimer = setTimeout(() => {
      terminatePty();
    }, LOGIN_PROCESS_TIMEOUT_MS);
    timeoutTimer.unref();

    options.signal.addEventListener('abort', terminatePty, { once: true });
    if (options.signal.aborted) {
      terminatePty();
    }
  });
}

/**
 * 在后台运行本机官方 `pi auth login google-ai-ultra --no-browser`：
 * - 优先解析 JS 入口并采用无 ConPTY 直连管道 + `--require` TTY 垫片，彻底避免 Windows ConPTY 光标定位乱序；
 * - 仅当找不到 JS 入口（如自定义原生二进制）时回退 `node-pty` 伪终端；
 * - 捕获完整授权链接后立即回调 `onAuthUrl`，并继续等待用户在外部浏览器完成授权及回环回调保存凭据。
 */
export async function runPiUltraInteractiveLogin(
  options: PiUltraInteractiveLoginOptions
): Promise<PiUltraInteractiveLoginResult> {
  if (options.signal.aborted) {
    return { exitCode: 1, output: '' };
  }

  const jsEntry = resolvePiCliJsEntry(options.binaryPath);
  if (jsEntry) {
    return runDirectPipeLogin(jsEntry, options);
  }
  return runPtyFallbackLogin(options);
}
