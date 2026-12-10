import type { ResolvedNetworkProxy } from '@shared/networkProxy';
import {
  classifyPiUltraAuthProbe,
  extractPiVersion,
  parsePiAuthCheckJson,
  versionAtLeast,
} from '@shared/piUltra/catalog';
import {
  PI_ULTRA_CLI_PROVIDER_ID,
  PI_ULTRA_MIN_VERSION,
  PI_ULTRA_PROBE_TIMEOUT_MS,
} from '@shared/piUltra/constants';
import type { PiUltraProbeResult } from '@shared/piUltra/types';
import { resolvePiBinary } from './launch';
import { execPiCli } from './process';

/** 探测配置参数 */
export interface ProbePiUltraOptions {
  customBinaryPath?: string;
  /** true 时向 `pi auth check` 追加 `--no-refresh`，用于启动后台静默校验 */
  noRefresh?: boolean;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  networkProxy?: ResolvedNetworkProxy;
}

/**
 * 检测本机官方 `pi` CLI 版本与 `google-ai-ultra` OAuth 登录状态。
 * 全程只调用用户本机官方 `pi` CLI，绝不直接读取或解析 `auth.json` 中的 OAuth Token。
 */
export async function probePiUltraAuth(
  options: ProbePiUltraOptions = {}
): Promise<PiUltraProbeResult> {
  const checkedAt = Date.now();
  const binary = resolvePiBinary(
    options.customBinaryPath,
    options.env,
    options.platform,
    options.homeDir
  );
  if (binary.source === 'none' || !binary.path) {
    return {
      binarySource: 'none',
      status: 'not-installed',
      models: [],
      checkedAt,
    };
  }

  const timeoutMs = options.timeoutMs ?? PI_ULTRA_PROBE_TIMEOUT_MS;
  const verRes = await execPiCli(binary.path, ['--version'], {
    timeoutMs,
    env: options.env,
    networkProxy: options.networkProxy,
  });
  const version = extractPiVersion(`${verRes.stdout}\n${verRes.stderr}`);
  if (!version) {
    const rawError =
      verRes.error ??
      (verRes.stderr.trim() || `pi --version exited with code ${String(verRes.code)}`);
    return {
      resolvedBinaryPath: binary.path,
      binarySource: binary.source,
      status: 'unknown',
      models: [],
      error: rawError,
      checkedAt: Date.now(),
    };
  }

  if (!versionAtLeast(version, PI_ULTRA_MIN_VERSION)) {
    return {
      resolvedBinaryPath: binary.path,
      binarySource: binary.source,
      version,
      status: 'too-old',
      models: [],
      checkedAt: Date.now(),
    };
  }

  const authArgs = [
    'auth',
    'check',
    '--provider',
    PI_ULTRA_CLI_PROVIDER_ID,
    '--json',
    ...(options.noRefresh ? ['--no-refresh'] : []),
  ];
  const authRes = await execPiCli(binary.path, authArgs, {
    timeoutMs,
    env: options.env,
    networkProxy: options.networkProxy,
  });
  const payload = parsePiAuthCheckJson(authRes.stdout);
  const rawError =
    authRes.error ??
    (authRes.stderr.trim() ||
      (authRes.code !== null ? `pi auth check exited with code ${authRes.code}` : undefined));
  const classified = classifyPiUltraAuthProbe(payload, version, rawError);

  return {
    resolvedBinaryPath: binary.path,
    binarySource: binary.source,
    version,
    status: classified.status,
    models: classified.models,
    ...(classified.reason ? { reason: classified.reason } : {}),
    ...(classified.error ? { error: classified.error } : {}),
    checkedAt: Date.now(),
  };
}
