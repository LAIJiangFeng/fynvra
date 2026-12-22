import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { AgyBinarySource } from '@shared/agy/types';
import { commandEnvironment, type ResolvedNetworkProxy } from '@shared/networkProxy';

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (platform !== 'win32') accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAgyBinary(
  customPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): { path?: string; source: AgyBinarySource } {
  const trimmed = customPath?.trim();
  if (trimmed) {
    return isExecutableFile(trimmed, platform)
      ? { path: trimmed, source: 'custom' }
      : { source: 'none' };
  }

  const rawPath = env.PATH ?? env.Path ?? '';
  const names = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
  for (const dir of rawPath.split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate, platform)) return { path: candidate, source: 'path' };
    }
  }

  const home = homedir();
  const defaultPath =
    platform === 'win32'
      ? join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
      : join(home, '.local', 'bin', 'agy');
  if (isExecutableFile(defaultPath, platform)) return { path: defaultPath, source: 'default' };

  return { source: 'none' };
}

export function agyCommandArgs(options?: { geminiDir?: string; appDataDir?: string }): string[] {
  const args = ['acp', '--disable-telemetry', '--include-default-customizations=false'];
  if (options?.geminiDir) {
    args.push('--gemini-dir', options.geminiDir);
  }
  if (options?.appDataDir) {
    args.push('--app-data-dir', options.appDataDir);
  }
  return args;
}

export function agyChildEnv(
  networkProxy?: ResolvedNetworkProxy,
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const base = commandEnvironment(
    baseEnv as Record<string, string | undefined>,
    networkProxy,
    process.platform === 'win32'
  );
  return {
    ...base,
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  };
}
