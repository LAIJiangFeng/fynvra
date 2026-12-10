import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { asRecord, errorMessage } from '@shared/guards';
import type { ResolvedNetworkProxy } from '@shared/networkProxy';
import { listPiUltraModels, parsePiUltraAuthStatus, parseSemver } from '@shared/piUltra/catalog';
import type {
  PiUltraAuthStatus,
  PiUltraBinarySource,
  PiUltraModelEntry,
  PiUltraStatusView,
} from '@shared/piUltra/types';
import { type Preferences, piUltraEnabledOf } from '@shared/types/settings';
import { app, shell } from 'electron';
import { resolvePiBinary, summarizePiAuthFailure } from '../../agent/piUltra/launch';
import { probePiUltraAuth } from '../../agent/piUltra/probe';
import { translate } from '../i18n';
import { getSettingsFile } from '../ipc/settings';
import { freshCommandEnvironment, savedNetworkProxy } from './commandNetwork';
import { type PiUltraInteractiveLoginRunner, runPiUltraInteractiveLogin } from './piUltraLogin';

const VALID_SOURCES: ReadonlySet<string> = new Set(['custom', 'path', 'default', 'none']);
const AUTH_URL_TIMEOUT_MS = 15_000;

/** 落盘在 `userData/pi-ultra-status-cache.json` 的最近状态快照 */
interface PiUltraCachePayload {
  version: 1;
  status: PiUltraAuthStatus;
  cliVersion?: string;
  resolvedBinaryPath?: string;
  binarySource?: PiUltraBinarySource;
  reason?: string;
  error?: string;
  checkedAt: number;
}

/** `createPiUltraService` 依赖注入项 */
export interface PiUltraServiceDeps {
  getPreferences(): Preferences;
  updateCustomBinaryPath(nextPath: string | undefined): void;
  cacheFilePath: string;
  resolveBinary?: typeof resolvePiBinary;
  probe?: typeof probePiUltraAuth;
  getNetworkProxy?: () => ResolvedNetworkProxy | undefined;
  refreshNetworkProxy?: () => Promise<ResolvedNetworkProxy | undefined>;
  openExternal?: (url: string) => Promise<void>;
  onChanged?: () => void;
  runInteractiveLogin?: PiUltraInteractiveLoginRunner;
}

/** Main 进程管理的 Google AI Ultra (Pi CLI) 状态与模型供给服务 */
export interface PiUltraService {
  enabled(): boolean;
  binaryPath(): string | undefined;
  offeredModels(): PiUltraModelEntry[];
  status(options?: { refresh?: boolean; autoLogin?: boolean }): Promise<PiUltraStatusView>;
  setCustomBinaryPath(nextPath: string | undefined): Promise<PiUltraStatusView>;
  /** 启动期后台轻量校验（带 `--no-refresh`），仅在状态变化时返回 true */
  verifyInBackground(): Promise<boolean>;
  /** 启动后台 OAuth 浏览器登录，或重开当前在途授权页 */
  startLogin(): Promise<PiUltraStatusView>;
  /** 取消当前在途的后台登录进程 */
  cancelLogin(): Promise<PiUltraStatusView>;
  /** 清理在途后台登录进程（应用退出时调用） */
  dispose(): void;
}

function readStatusCache(filePath: string): PiUltraCachePayload | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = asRecord(JSON.parse(readFileSync(filePath, 'utf8')));
    if (parsed?.version !== 1) return null;
    const status = parsePiUltraAuthStatus(parsed.status);
    if (!status) return null;
    const checkedAt =
      typeof parsed.checkedAt === 'number' && Number.isFinite(parsed.checkedAt)
        ? parsed.checkedAt
        : 0;
    const cliVersion =
      typeof parsed.cliVersion === 'string' && parseSemver(parsed.cliVersion)
        ? parsed.cliVersion
        : undefined;
    const resolvedBinaryPath =
      typeof parsed.resolvedBinaryPath === 'string' && parsed.resolvedBinaryPath.trim().length > 0
        ? parsed.resolvedBinaryPath.trim()
        : undefined;
    const binarySource =
      typeof parsed.binarySource === 'string' && VALID_SOURCES.has(parsed.binarySource)
        ? (parsed.binarySource as PiUltraBinarySource)
        : undefined;
    const reason =
      typeof parsed.reason === 'string' && parsed.reason.trim().length > 0
        ? parsed.reason.trim()
        : undefined;
    const error =
      typeof parsed.error === 'string' && parsed.error.trim().length > 0
        ? parsed.error.trim()
        : undefined;

    return {
      version: 1,
      status,
      ...(cliVersion ? { cliVersion } : {}),
      ...(resolvedBinaryPath ? { resolvedBinaryPath } : {}),
      ...(binarySource ? { binarySource } : {}),
      ...(reason ? { reason } : {}),
      ...(error ? { error } : {}),
      checkedAt,
    };
  } catch {
    return null;
  }
}

function writeStatusCache(filePath: string, payload: PiUltraCachePayload): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  renameSync(tmp, filePath);
}

interface ActiveLoginState {
  controller: AbortController;
  canceled: boolean;
  authUrl?: string;
  startPromise: Promise<PiUltraStatusView>;
}

type AuthUrlWaitOutcome =
  | { kind: 'url'; url: string }
  | { kind: 'exited'; exitCode: number; output: string }
  | { kind: 'error'; error: unknown }
  | { kind: 'timeout' }
  | { kind: 'canceled' };

/** 创建可注入依赖的 Pi Ultra 状态检测与持久化缓存服务 */
export function createPiUltraService(deps: PiUltraServiceDeps): PiUltraService {
  const resolveBinary = deps.resolveBinary ?? resolvePiBinary;
  const runProbe = deps.probe ?? probePiUltraAuth;
  const openExternal = deps.openExternal ?? ((url: string) => shell.openExternal(url));
  const runInteractiveLogin = deps.runInteractiveLogin ?? runPiUltraInteractiveLogin;
  let cacheLoaded = false;
  let diskCache: PiUltraCachePayload | null = null;
  let inflightRefresh: Promise<PiUltraStatusView> | undefined;
  let loginInProgress = false;
  let loginError: string | undefined;
  let activeLogin: ActiveLoginState | undefined;

  const emitChanged = () => {
    try {
      deps.onChanged?.();
    } catch {
      // 忽略通知监听异常，避免影响主状态流
    }
  };

  const ensureCacheLoaded = (): PiUltraCachePayload | null => {
    if (!cacheLoaded) {
      cacheLoaded = true;
      diskCache = readStatusCache(deps.cacheFilePath);
    }
    return diskCache;
  };

  const buildView = (
    binary: ReturnType<typeof resolveBinary>,
    snap: PiUltraCachePayload | null
  ): PiUltraStatusView => {
    const prefs = deps.getPreferences();
    const enabled = piUltraEnabledOf(prefs);
    const customBinaryPath = prefs.piBinaryPath;

    if (binary.source === 'none') {
      return {
        enabled,
        ...(customBinaryPath ? { customBinaryPath } : {}),
        binarySource: 'none',
        status: 'not-installed',
        models: [],
        ...(snap?.checkedAt ? { checkedAt: snap.checkedAt } : {}),
        ...(loginInProgress ? { loginInProgress: true } : {}),
        ...(loginError ? { loginError } : {}),
      };
    }

    const status = snap?.status ?? 'unknown';
    return {
      enabled,
      ...(customBinaryPath ? { customBinaryPath } : {}),
      resolvedBinaryPath: binary.path ?? snap?.resolvedBinaryPath,
      binarySource: binary.source,
      ...(snap?.cliVersion ? { version: snap.cliVersion } : {}),
      status,
      models: status === 'signed-in' ? listPiUltraModels() : [],
      ...(snap?.reason ? { reason: snap.reason } : {}),
      ...(snap?.error ? { error: snap.error } : {}),
      ...(snap?.checkedAt ? { checkedAt: snap.checkedAt } : {}),
      ...(loginInProgress ? { loginInProgress: true } : {}),
      ...(loginError ? { loginError } : {}),
    };
  };

  const currentView = (): PiUltraStatusView => {
    const prefs = deps.getPreferences();
    const binary = resolveBinary(prefs.piBinaryPath);
    const snap = ensureCacheLoaded();
    return buildView(binary, snap);
  };

  const resolveProxyForOperation = async (
    refreshProxy: boolean
  ): Promise<ResolvedNetworkProxy | undefined> => {
    if (refreshProxy && deps.refreshNetworkProxy) {
      return deps.refreshNetworkProxy();
    }
    return deps.getNetworkProxy?.();
  };

  const refreshStatus = async (noRefresh: boolean): Promise<PiUltraStatusView> => {
    if (inflightRefresh) return inflightRefresh;
    inflightRefresh = (async () => {
      const prefs = deps.getPreferences();
      const networkProxy = await resolveProxyForOperation(!noRefresh);
      const result = await runProbe({
        customBinaryPath: prefs.piBinaryPath,
        noRefresh,
        ...(networkProxy ? { networkProxy } : {}),
      });
      if (result.status === 'signed-in') {
        loginError = undefined;
      }
      const payload: PiUltraCachePayload = {
        version: 1,
        status: result.status,
        ...(result.version ? { cliVersion: result.version } : {}),
        ...(result.resolvedBinaryPath ? { resolvedBinaryPath: result.resolvedBinaryPath } : {}),
        binarySource: result.binarySource,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.error ? { error: result.error } : {}),
        checkedAt: result.checkedAt,
      };
      cacheLoaded = true;
      diskCache = payload;
      try {
        writeStatusCache(deps.cacheFilePath, payload);
      } catch {
        // 缓存写盘失败不影响当次状态返回
      }
      return buildView(
        {
          ...(result.resolvedBinaryPath ? { path: result.resolvedBinaryPath } : {}),
          source: result.binarySource,
        },
        payload
      );
    })().finally(() => {
      inflightRefresh = undefined;
    });
    return inflightRefresh;
  };

  const cleanupActiveLogin = (state: ActiveLoginState) => {
    if (activeLogin === state) {
      activeLogin = undefined;
      loginInProgress = false;
    }
  };

  const withLoginFlags = (view: PiUltraStatusView): PiUltraStatusView => ({
    ...view,
    ...(loginInProgress ? { loginInProgress: true } : {}),
    ...(loginError ? { loginError } : {}),
  });

  const runStartLogin = async (prechecked?: PiUltraStatusView): Promise<PiUltraStatusView> => {
    if (activeLogin) {
      // 已拿到授权链接时直接重开外部系统浏览器，不重复启动登录进程；仍在等待首条链接时复用同一次启动
      if (activeLogin.authUrl) {
        await openExternal(activeLogin.authUrl);
        return prechecked ? withLoginFlags(prechecked) : currentView();
      }
      return activeLogin.startPromise;
    }

    const controller = new AbortController();
    const state: ActiveLoginState = {
      controller,
      canceled: false,
      startPromise: undefined as unknown as Promise<PiUltraStatusView>,
    };
    activeLogin = state;

    state.startPromise = (async () => {
      try {
        let precheck: PiUltraStatusView;
        let fallbackBinaryPath: string | undefined;
        if (prechecked) {
          precheck = prechecked;
        } else {
          const binary = resolveBinary(deps.getPreferences().piBinaryPath);
          fallbackBinaryPath = binary.path;
          const snap = ensureCacheLoaded();
          if (
            binary.source === 'none' ||
            !snap ||
            snap.status !== 'signed-out' ||
            snap.resolvedBinaryPath !== binary.path
          ) {
            precheck = await refreshStatus(false);
          } else {
            precheck = buildView(binary, snap);
          }
        }

        if (state.canceled || controller.signal.aborted) {
          cleanupActiveLogin(state);
          return currentView();
        }

        if (precheck.status === 'not-installed' || precheck.status === 'too-old') {
          cleanupActiveLogin(state);
          return precheck;
        }
        if (precheck.status === 'signed-in') {
          cleanupActiveLogin(state);
          emitChanged();
          return precheck;
        }
        const binaryPath = precheck.resolvedBinaryPath ?? fallbackBinaryPath;
        if (!binaryPath || (precheck.status === 'unknown' && !precheck.version)) {
          cleanupActiveLogin(state);
          return precheck;
        }

        loginError = undefined;
        loginInProgress = true;
        const networkProxy = await resolveProxyForOperation(true);

        if (state.canceled || controller.signal.aborted) {
          cleanupActiveLogin(state);
          return currentView();
        }

        let settleWait: ((outcome: AuthUrlWaitOutcome) => void) | undefined;
        let waitSettled = false;
        let browserOpened = false;

        const finishWait = (outcome: AuthUrlWaitOutcome) => {
          if (waitSettled) return;
          waitSettled = true;
          settleWait?.(outcome);
        };

        const waitForUrl = new Promise<AuthUrlWaitOutcome>((resolve) => {
          settleWait = resolve;
        });

        const urlTimer = setTimeout(() => {
          finishWait({ kind: 'timeout' });
        }, AUTH_URL_TIMEOUT_MS);
        urlTimer.unref();

        const onAbort = () => {
          finishWait({ kind: 'canceled' });
        };
        controller.signal.addEventListener('abort', onAbort, { once: true });

        const processPromise = runInteractiveLogin({
          binaryPath,
          shimDir: dirname(deps.cacheFilePath),
          networkProxy,
          onAuthUrl: (url) => {
            if (!state.authUrl) {
              state.authUrl = url;
              finishWait({ kind: 'url', url });
            }
          },
          signal: controller.signal,
        });

        // 在外部浏览器成功弹出之后，由后台回调监听进程退出并自动刷新、广播状态
        void processPromise.then(
          async ({ exitCode, output }) => {
            if (!waitSettled) {
              finishWait({ kind: 'exited', exitCode, output });
              return;
            }
            if (!browserOpened || state.canceled) return;

            cleanupActiveLogin(state);
            if (exitCode === 0) {
              loginError = undefined;
              await refreshStatus(false);
              emitChanged();
              return;
            }

            const detail =
              summarizePiAuthFailure(output) ??
              translate('piUltra.loginExitedEarly', { code: exitCode });
            loginError = translate('piUltra.loginFailed', { error: detail });
            await refreshStatus(true);
            emitChanged();
          },
          async (err) => {
            if (!waitSettled) {
              finishWait({ kind: 'error', error: err });
              return;
            }
            if (!browserOpened || state.canceled) return;

            cleanupActiveLogin(state);
            loginError = translate('piUltra.loginFailed', { error: errorMessage(err) });
            await refreshStatus(true).catch(() => undefined);
            emitChanged();
          }
        );

        const outcome = await waitForUrl;
        clearTimeout(urlTimer);
        controller.signal.removeEventListener('abort', onAbort);

        if (state.canceled || outcome.kind === 'canceled') {
          cleanupActiveLogin(state);
          controller.abort();
          return currentView();
        }

        if (outcome.kind === 'timeout') {
          state.canceled = true;
          controller.abort();
          cleanupActiveLogin(state);
          loginError = translate('piUltra.loginTimeout');
          emitChanged();
          throw new Error(loginError);
        }

        if (outcome.kind === 'exited') {
          cleanupActiveLogin(state);
          if (outcome.exitCode === 0) {
            loginError = undefined;
            const refreshed = await refreshStatus(false);
            if (refreshed.status === 'signed-in') {
              emitChanged();
              return refreshed;
            }
          }
          const detail =
            summarizePiAuthFailure(outcome.output) ??
            translate('piUltra.loginExitedEarly', { code: outcome.exitCode });
          loginError = translate('piUltra.loginFailed', { error: detail });
          emitChanged();
          throw new Error(loginError);
        }

        if (outcome.kind === 'error') {
          cleanupActiveLogin(state);
          loginError = translate('piUltra.loginFailed', { error: errorMessage(outcome.error) });
          emitChanged();
          throw new Error(loginError);
        }

        try {
          await openExternal(outcome.url);
        } catch (err) {
          state.canceled = true;
          controller.abort();
          cleanupActiveLogin(state);
          loginError = translate('piUltra.loginFailed', { error: errorMessage(err) });
          emitChanged();
          throw new Error(loginError);
        }

        browserOpened = true;
        emitChanged();
        return prechecked ? withLoginFlags(prechecked) : currentView();
      } catch (err) {
        cleanupActiveLogin(state);
        throw err;
      }
    })();

    return state.startPromise;
  };

  return {
    enabled: () => piUltraEnabledOf(deps.getPreferences()),
    binaryPath: () => deps.getPreferences().piBinaryPath,
    offeredModels() {
      const snap = ensureCacheLoaded();
      return snap?.status === 'signed-in' ? listPiUltraModels() : [];
    },
    async status(options) {
      if (options?.refresh === true) {
        if (!loginInProgress) loginError = undefined;
        const view = await refreshStatus(false);
        if (view.status === 'signed-in' && activeLogin) {
          // 刷新确认已完成登录时，主动中止并清理残留的后台授权进程
          const state = activeLogin;
          state.canceled = true;
          activeLogin = undefined;
          loginInProgress = false;
          loginError = undefined;
          state.controller.abort();
          const { loginInProgress: _lip, loginError: _le, ...cleanView } = view;
          return cleanView;
        }
        if (options.autoLogin === true && view.status === 'signed-out') {
          return runStartLogin(view);
        }
        return view;
      }
      return currentView();
    },
    async setCustomBinaryPath(nextPath) {
      if (activeLogin) {
        activeLogin.canceled = true;
        activeLogin.controller.abort();
        activeLogin = undefined;
      }
      loginInProgress = false;
      loginError = undefined;
      deps.updateCustomBinaryPath(nextPath);
      cacheLoaded = true;
      diskCache = null;
      const binary = resolveBinary(deps.getPreferences().piBinaryPath);
      if (binary.source !== 'none') {
        return refreshStatus(false);
      }
      const payload: PiUltraCachePayload = {
        version: 1,
        status: 'not-installed',
        binarySource: 'none',
        checkedAt: Date.now(),
      };
      diskCache = payload;
      try {
        writeStatusCache(deps.cacheFilePath, payload);
      } catch {
        // 写缓存失败忽略
      }
      return buildView(binary, payload);
    },
    async verifyInBackground() {
      if (!piUltraEnabledOf(deps.getPreferences())) return false;
      const prev = ensureCacheLoaded();
      const prevStatus = prev?.status;
      const prevVersion = prev?.cliVersion;
      const view = await refreshStatus(true);
      return view.status !== prevStatus || view.version !== prevVersion;
    },
    startLogin() {
      return runStartLogin();
    },
    async cancelLogin() {
      const state = activeLogin;
      if (state) {
        state.canceled = true;
        activeLogin = undefined;
        loginInProgress = false;
        loginError = undefined;
        state.controller.abort();
        emitChanged();
      }
      return currentView();
    },
    dispose() {
      const state = activeLogin;
      if (!state) return;
      state.canceled = true;
      activeLogin = undefined;
      loginInProgress = false;
      state.controller.abort();
    },
  };
}

let singleton: PiUltraService | null = null;
let changedListener: (() => void) | undefined;

/** 注册单例状态变更通知回调（由 IPC 层挂载广播逻辑） */
export function setPiUltraChangedListener(listener: (() => void) | undefined): void {
  changedListener = listener;
}

/** 获取 Main 进程单例 `PiUltraService` */
export function getPiUltraService(): PiUltraService {
  singleton ??= createPiUltraService({
    getPreferences: () => getSettingsFile().read().preferences,
    updateCustomBinaryPath(nextPath) {
      getSettingsFile().update((current) => {
        const { piBinaryPath: _prev, ...rest } = current.preferences;
        return {
          ...current,
          preferences: nextPath ? { ...rest, piBinaryPath: nextPath } : rest,
        };
      });
    },
    cacheFilePath: join(app.getPath('userData'), 'pi-ultra-status-cache.json'),
    getNetworkProxy: savedNetworkProxy,
    refreshNetworkProxy: async () => {
      await freshCommandEnvironment();
      return savedNetworkProxy();
    },
    openExternal: (url) => shell.openExternal(url),
    onChanged: () => changedListener?.(),
  });
  return singleton;
}
