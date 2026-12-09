import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyAuthProbe, versionAtLeast } from '@shared/agy/catalog';
import { AGY_MIN_VERSION, AGY_PROBE_TIMEOUT_MS } from '@shared/agy/constants';
import type { AgyAuthStatus, AgyBinarySource } from '@shared/agy/types';
import { errorMessage } from '@shared/guards';
import type { ResolvedNetworkProxy } from '@shared/networkProxy';
import { AgyRpcError, createAgyRpcConnection } from './connection';
import { agyChildEnv, resolveAgyBinary } from './launch';
import { startAgyProcess } from './process';
import { parseInitialize, parseSessionSetup } from './protocol';

export interface AgyProbeOptions {
  binaryPath?: string;
  networkProxy?: ResolvedNetworkProxy;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface AgyProbeResult {
  binary: { path?: string; source: AgyBinarySource };
  auth: AgyAuthStatus;
}

/**
 * Ephemeral `agy acp` probe (`initialize` + `session/new`) used ONLY on explicit user Detect
 * or binary selection—never on startup or window focus.
 */
export async function probeAgyAuth(options: AgyProbeOptions = {}): Promise<AgyProbeResult> {
  const binary = resolveAgyBinary(options.binaryPath, options.env, options.platform);
  if (!binary.path) {
    return { binary, auth: classifyAuthProbe({ found: false }) };
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'fynvra-agy-probe-'));
  const proc = startAgyProcess({
    binaryPath: binary.path,
    cwd: tempDir,
    env: agyChildEnv(options.networkProxy, options.env),
  });
  const conn = createAgyRpcConnection(proc.stdout, proc.stdin);
  const timeoutMs = options.timeoutMs ?? AGY_PROBE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let version: string | undefined;

  try {
    const outcome = await Promise.race([
      (async (): Promise<AgyAuthStatus> => {
        const initRaw = await conn.request('initialize', {
          protocolVersion: 1,
          clientInfo: { name: 'fynvra', version: '0.1.0' },
          clientCapabilities: { fs: { readTextFile: true } },
        });
        const init = parseInitialize(initRaw);
        version = init.version;
        if (!versionAtLeast(init.version, AGY_MIN_VERSION)) {
          return classifyAuthProbe({ found: true, version: init.version });
        }
        const sessionRaw = await conn.request('session/new', {
          cwd: tempDir,
          mcpServers: [],
        });
        const setup = parseSessionSetup(sessionRaw);
        return classifyAuthProbe({
          found: true,
          version: init.version,
          sessionId: setup?.sessionId,
          result: sessionRaw,
        });
      })(),
      new Promise<AgyAuthStatus>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(classifyAuthProbe({ found: true, timedOut: true }));
        }, timeoutMs);
      }),
    ]);
    return { binary, auth: outcome };
  } catch (error) {
    const tail = proc.stderrTail();
    if (error instanceof AgyRpcError) {
      return {
        binary,
        auth: classifyAuthProbe({
          found: true,
          version,
          errorCode: error.code,
          errorMessage: error.message || tail,
          timedOut,
        }),
      };
    }
    const msg = errorMessage(error);
    return {
      binary,
      auth: classifyAuthProbe({
        found: true,
        version,
        errorMessage: tail || msg,
        timedOut,
      }),
    };
  } finally {
    if (timer) clearTimeout(timer);
    conn.close();
    await proc.kill().catch(() => undefined);
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup
    }
  }
}
