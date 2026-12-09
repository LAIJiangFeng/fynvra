import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseAgyModelEntries } from '@shared/agy/catalog';
import type { AgyAuthStatus, AgyModelEntry, AgyStatusView } from '@shared/agy/types';
import { asRecord } from '@shared/guards';
import type { ResolvedNetworkProxy } from '@shared/networkProxy';
import { agyEnabledOf, type Preferences } from '@shared/types/settings';
import { app } from 'electron';
import { resolveAgyBinary } from '../../agent/agy/launch';
import { probeAgyAuth } from '../../agent/agy/probe';
import { getSettingsFile } from '../ipc/settings';
import { savedNetworkProxy } from './commandNetwork';

interface AgyCachePayload {
  version: 1;
  updatedAt: number;
  models: AgyModelEntry[];
}

export interface AgyServiceDeps {
  getPreferences(): Preferences;
  updateCustomBinaryPath(nextPath: string | undefined): void;
  cacheFilePath: string;
  getNetworkProxy?: () => ResolvedNetworkProxy | undefined;
  resolveBinary?: typeof resolveAgyBinary;
  probe?: typeof probeAgyAuth;
}

export interface AgyService {
  enabled(): boolean;
  binaryPath(): string | undefined;
  offeredModels(): AgyModelEntry[];
  status(options?: { refresh?: boolean }): Promise<AgyStatusView>;
  setCustomBinaryPath(nextPath: string | undefined): Promise<AgyStatusView>;
}

function readCachedModels(filePath: string): AgyModelEntry[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = asRecord(JSON.parse(readFileSync(filePath, 'utf8')));
    return parsed ? parseAgyModelEntries(parsed.models) : [];
  } catch {
    return [];
  }
}

function writeCachedModels(filePath: string, models: AgyModelEntry[]): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const payload: AgyCachePayload = {
    version: 1,
    updatedAt: Date.now(),
    models,
  };
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  renameSync(tmp, filePath);
}

export function createAgyService(deps: AgyServiceDeps): AgyService {
  const resolveBinary = deps.resolveBinary ?? resolveAgyBinary;
  const runProbe = deps.probe ?? probeAgyAuth;
  let lastAuth: AgyAuthStatus | undefined;
  let cachedModels: AgyModelEntry[] | undefined;
  let inflightRefresh: Promise<AgyStatusView> | undefined;

  const ensureCacheLoaded = (): AgyModelEntry[] => {
    cachedModels ??= readCachedModels(deps.cacheFilePath);
    return cachedModels;
  };

  const buildView = (
    binary: ReturnType<typeof resolveBinary>,
    auth: AgyAuthStatus
  ): AgyStatusView => {
    const models = ensureCacheLoaded();
    return {
      enabled: agyEnabledOf(deps.getPreferences()),
      binarySource: binary.source,
      ...(binary.path ? { binaryLabel: basename(binary.path) } : {}),
      auth,
      cachedModels: [...models],
    };
  };

  const refreshStatus = async (): Promise<AgyStatusView> => {
    if (inflightRefresh) return inflightRefresh;
    inflightRefresh = (async () => {
      const prefs = deps.getPreferences();
      const result = await runProbe({
        binaryPath: prefs.agyBinaryPath,
        networkProxy: deps.getNetworkProxy?.(),
      });
      lastAuth = result.auth;
      if (result.auth.status === 'signed-in') {
        cachedModels = [...result.auth.models];
        try {
          writeCachedModels(deps.cacheFilePath, cachedModels);
        } catch {
          // Cache write failure is non-fatal
        }
      }
      return buildView(result.binary, result.auth);
    })().finally(() => {
      inflightRefresh = undefined;
    });
    return inflightRefresh;
  };

  return {
    enabled: () => agyEnabledOf(deps.getPreferences()),
    binaryPath: () => deps.getPreferences().agyBinaryPath,
    offeredModels() {
      if (lastAuth?.status === 'signed-in') return [...lastAuth.models];
      return [...ensureCacheLoaded()];
    },
    async status(options) {
      if (options?.refresh === true) {
        return refreshStatus();
      }
      const prefs = deps.getPreferences();
      const binary = resolveBinary(prefs.agyBinaryPath);
      const auth: AgyAuthStatus =
        binary.source === 'none'
          ? { status: 'not-installed' }
          : (lastAuth ?? { status: 'unknown' });
      return buildView(binary, auth);
    },
    async setCustomBinaryPath(nextPath) {
      deps.updateCustomBinaryPath(nextPath);
      lastAuth = undefined;
      const binary = resolveBinary(deps.getPreferences().agyBinaryPath);
      if (binary.source !== 'none') {
        return refreshStatus();
      }
      return buildView(binary, { status: 'not-installed' });
    },
  };
}

let singleton: AgyService | null = null;

export function getAgyService(): AgyService {
  singleton ??= createAgyService({
    getPreferences: () => getSettingsFile().read().preferences,
    updateCustomBinaryPath(nextPath) {
      getSettingsFile().update((current) => {
        const { agyBinaryPath: _prev, ...rest } = current.preferences;
        return {
          ...current,
          preferences: nextPath ? { ...rest, agyBinaryPath: nextPath } : rest,
        };
      });
    },
    cacheFilePath: join(app.getPath('userData'), 'agy-models-cache.json'),
    getNetworkProxy: savedNetworkProxy,
  });
  return singleton;
}
