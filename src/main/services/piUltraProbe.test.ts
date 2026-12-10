import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PI_ULTRA_MODELS } from '@shared/piUltra/catalog';
import type { PiUltraProbeResult } from '@shared/piUltra/types';
import type { Preferences } from '@shared/types/settings';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractPiGoogleAuthUrl } from '../../agent/piUltra/launch';
import { type PiUltraInteractiveLoginResult, runPiUltraInteractiveLogin } from './piUltraLogin';
import { createPiUltraService } from './piUltraProbe';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('PiUltraService 缓存与探测生命周期', () => {
  it('启动不阻塞探测即可复用磁盘已登录缓存提供 4 款试点模型', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-ultra-probe-'));
    dirs.push(dir);
    const cacheFilePath = join(dir, 'pi-ultra-status-cache.json');
    writeFileSync(
      cacheFilePath,
      JSON.stringify({
        version: 1,
        status: 'signed-in',
        cliVersion: '1.9.0',
        resolvedBinaryPath: 'C:/npm/pi.cmd',
        binarySource: 'path',
        checkedAt: 1700000000000,
      }),
      'utf8'
    );

    let prefs: Preferences = { theme: 'system', sidePanelOpen: true, piUltraEnabled: true };
    const probeMock = vi.fn<() => Promise<PiUltraProbeResult>>(async () => ({
      resolvedBinaryPath: 'C:/npm/pi.cmd',
      binarySource: 'path',
      version: '1.9.0',
      status: 'signed-out',
      models: [],
      reason: 'expired',
      checkedAt: 1700000001000,
    }));

    const svc = createPiUltraService({
      getPreferences: () => prefs,
      updateCustomBinaryPath(next) {
        prefs = next
          ? { ...prefs, piBinaryPath: next }
          : { theme: prefs.theme, sidePanelOpen: prefs.sidePanelOpen };
      },
      cacheFilePath,
      resolveBinary: (custom) => ({
        path: custom ?? 'C:/npm/pi.cmd',
        source: custom ? 'custom' : 'path',
      }),
      probe: probeMock,
    });

    // 启动立即暴露已缓存的模型，未调用子进程探测
    expect(svc.offeredModels()).toEqual(PI_ULTRA_MODELS);
    expect(probeMock).not.toHaveBeenCalled();

    const cachedView = await svc.status();
    expect(cachedView.status).toBe('signed-in');
    expect(cachedView.version).toBe('1.9.0');
    expect(cachedView.models).toEqual(PI_ULTRA_MODELS);
    expect(probeMock).not.toHaveBeenCalled();

    // 后台静默校验使用 --no-refresh，检测到状态变更时返回 true 并更新缓存
    const changed = await svc.verifyInBackground();
    expect(changed).toBe(true);
    expect(probeMock).toHaveBeenCalledWith({
      customBinaryPath: undefined,
      noRefresh: true,
    });
    expect(svc.offeredModels()).toEqual([]);

    // 主动刷新允许自动刷新凭据（noRefresh: false）
    probeMock.mockResolvedValueOnce({
      resolvedBinaryPath: 'D:/custom/pi.exe',
      binarySource: 'custom',
      version: '1.9.1',
      status: 'signed-in',
      models: [...PI_ULTRA_MODELS],
      checkedAt: 1700000002000,
    });
    const customView = await svc.setCustomBinaryPath('D:/custom/pi.exe');
    expect(customView.status).toBe('signed-in');
    expect(prefs.piBinaryPath).toBe('D:/custom/pi.exe');
    expect(probeMock).toHaveBeenLastCalledWith({
      customBinaryPath: 'D:/custom/pi.exe',
      noRefresh: false,
    });
  });

  it('startLogin 调起一次 PTY 并打开浏览器，支持重开同一授权页并在回调退出 0 后自动变为已登录', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-ultra-login-ok-'));
    dirs.push(dir);
    const cacheFilePath = join(dir, 'pi-ultra-status-cache.json');
    writeFileSync(
      cacheFilePath,
      JSON.stringify({
        version: 1,
        status: 'signed-out',
        cliVersion: '1.9.0',
        resolvedBinaryPath: 'C:/npm/pi.cmd',
        binarySource: 'path',
        checkedAt: 1700000000000,
      }),
      'utf8'
    );

    const rawAuthUrl =
      'https://accounts.google.com/o/oauth2/v2/auth?client_id=test-client&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Foauth2callback&response_type=code&state=state-ok&nonce=nonce-ok';
    const ptyOutput =
      '\u001b[36mOpen this URL to sign in:\u001b[0m\r\n' +
      `  ${rawAuthUrl}\r\n` +
      'Requests on the Google AI Ultra plan follow terms.\r\n';
    const expectedUrl = extractPiGoogleAuthUrl(ptyOutput);
    expect(expectedUrl).toBe(rawAuthUrl);

    let signedIn = false;
    const probeMock = vi.fn(async () => ({
      resolvedBinaryPath: 'C:/npm/pi.cmd',
      binarySource: 'path' as const,
      version: '1.9.0',
      status: signedIn ? ('signed-in' as const) : ('signed-out' as const),
      models: signedIn ? [...PI_ULTRA_MODELS] : [],
      checkedAt: 1700000005000,
    }));

    const openExternal = vi.fn(async (_url: string) => undefined);
    const onChanged = vi.fn();
    let finishLoginProcess!: (res: PiUltraInteractiveLoginResult) => void;
    const runInteractiveLogin = vi.fn(
      ({ onAuthUrl }: { onAuthUrl: (url: string) => void }) =>
        new Promise<PiUltraInteractiveLoginResult>((resolve) => {
          finishLoginProcess = resolve;
          queueMicrotask(() => {
            const parsed = extractPiGoogleAuthUrl(ptyOutput);
            if (parsed) onAuthUrl(parsed);
          });
        })
    );

    const svc = createPiUltraService({
      getPreferences: () => ({ theme: 'system', sidePanelOpen: true, piUltraEnabled: true }),
      updateCustomBinaryPath: () => undefined,
      cacheFilePath,
      resolveBinary: () => ({ path: 'C:/npm/pi.cmd', source: 'path' }),
      probe: probeMock,
      getNetworkProxy: () => ({
        mode: 'manual',
        url: 'http://127.0.0.1:7890',
        gitCompatibility: false,
      }),
      openExternal,
      onChanged,
      runInteractiveLogin,
    });

    const initialView = await svc.startLogin();
    expect(initialView.loginInProgress).toBe(true);
    expect(initialView.status).toBe('signed-out');
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith(rawAuthUrl);
    expect(runInteractiveLogin).toHaveBeenCalledTimes(1);
    expect(onChanged).toHaveBeenCalledTimes(1);

    // 在途期间再次调用 startLogin 只重开当前授权页，绝不重复拉起后台登录进程
    const reopenView = await svc.startLogin();
    expect(reopenView.loginInProgress).toBe(true);
    expect(openExternal).toHaveBeenCalledTimes(2);
    expect(openExternal).toHaveBeenLastCalledWith(rawAuthUrl);
    expect(runInteractiveLogin).toHaveBeenCalledTimes(1);

    // 模拟用户在浏览器点击同意，pi 写入 auth.json 并退出 0
    signedIn = true;
    finishLoginProcess({ exitCode: 0, output: 'Google AI Ultra plan connected.' });

    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));
    const finalView = await svc.status();
    expect(finalView.status).toBe('signed-in');
    expect(finalView.loginInProgress).toBeUndefined();
    expect(finalView.loginError).toBeUndefined();
    expect(finalView.models).toEqual(PI_ULTRA_MODELS);
    expect(svc.offeredModels()).toEqual(PI_ULTRA_MODELS);
  });

  it('cancelLogin 中止在途进程并静默恢复 loginInProgress 为未登录状态', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-ultra-login-cancel-'));
    dirs.push(dir);
    const cacheFilePath = join(dir, 'pi-ultra-status-cache.json');
    writeFileSync(
      cacheFilePath,
      JSON.stringify({
        version: 1,
        status: 'signed-out',
        cliVersion: '1.9.0',
        resolvedBinaryPath: 'C:/npm/pi.cmd',
        binarySource: 'path',
        checkedAt: 1700000000000,
      }),
      'utf8'
    );

    const authUrl =
      'https://accounts.google.com/o/oauth2/v2/auth?client_id=test-client&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Foauth2callback&state=state-cancel';
    const openExternal = vi.fn(async () => undefined);
    const onChanged = vi.fn();
    let capturedSignal: AbortSignal | undefined;

    const runInteractiveLogin = vi.fn(
      ({ onAuthUrl, signal }: { onAuthUrl: (url: string) => void; signal: AbortSignal }) =>
        new Promise<PiUltraInteractiveLoginResult>((resolve) => {
          capturedSignal = signal;
          signal.addEventListener(
            'abort',
            () => resolve({ exitCode: 1, output: 'Login cancelled.' }),
            {
              once: true,
            }
          );
          queueMicrotask(() => onAuthUrl(authUrl));
        })
    );

    const svc = createPiUltraService({
      getPreferences: () => ({ theme: 'system', sidePanelOpen: true, piUltraEnabled: true }),
      updateCustomBinaryPath: () => undefined,
      cacheFilePath,
      resolveBinary: () => ({ path: 'C:/npm/pi.cmd', source: 'path' }),
      openExternal,
      onChanged,
      runInteractiveLogin,
    });

    const started = await svc.startLogin();
    expect(started.loginInProgress).toBe(true);

    const canceled = await svc.cancelLogin();
    expect(capturedSignal?.aborted).toBe(true);
    expect(canceled.loginInProgress).toBeUndefined();
    expect(canceled.loginError).toBeUndefined();
    expect(canceled.status).toBe('signed-out');
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it('进程未输出合法授权链接即报错退出时返回明确错误并记录 loginError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-ultra-login-fail-'));
    dirs.push(dir);
    const cacheFilePath = join(dir, 'pi-ultra-status-cache.json');
    writeFileSync(
      cacheFilePath,
      JSON.stringify({
        version: 1,
        status: 'signed-out',
        cliVersion: '1.9.0',
        resolvedBinaryPath: 'C:/npm/pi.cmd',
        binarySource: 'path',
        checkedAt: 1700000000000,
      }),
      'utf8'
    );

    const openExternal = vi.fn(async () => undefined);
    const onChanged = vi.fn();
    const runInteractiveLogin = vi.fn(async () => ({
      exitCode: 1,
      output: 'Failed to log in to Google AI Ultra: Network unreachable',
    }));

    const svc = createPiUltraService({
      getPreferences: () => ({ theme: 'system', sidePanelOpen: true, piUltraEnabled: true }),
      updateCustomBinaryPath: () => undefined,
      cacheFilePath,
      resolveBinary: () => ({ path: 'C:/npm/pi.cmd', source: 'path' }),
      openExternal,
      onChanged,
      runInteractiveLogin,
    });

    await expect(svc.startLogin()).rejects.toThrow(
      /Failed to log in to Google AI Ultra: Network unreachable/
    );
    expect(openExternal).not.toHaveBeenCalled();

    const view = await svc.status();
    expect(view.loginInProgress).toBeUndefined();
    expect(view.loginError).toContain('Network unreachable');
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('弹出浏览器后若后台登录进程非 0 退出，则清理在途状态并写入 loginError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-ultra-login-post-fail-'));
    dirs.push(dir);
    const cacheFilePath = join(dir, 'pi-ultra-status-cache.json');
    writeFileSync(
      cacheFilePath,
      JSON.stringify({
        version: 1,
        status: 'signed-out',
        cliVersion: '1.9.0',
        resolvedBinaryPath: 'C:/npm/pi.cmd',
        binarySource: 'path',
        checkedAt: 1700000000000,
      }),
      'utf8'
    );

    const authUrl =
      'https://accounts.google.com/o/oauth2/v2/auth?client_id=test-client&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Foauth2callback&state=state-fail';
    const probeMock = vi.fn(async () => ({
      resolvedBinaryPath: 'C:/npm/pi.cmd',
      binarySource: 'path' as const,
      version: '1.9.0',
      status: 'signed-out' as const,
      models: [],
      checkedAt: 1700000006000,
    }));
    const openExternal = vi.fn(async () => undefined);
    const onChanged = vi.fn();
    let finishLoginProcess!: (res: PiUltraInteractiveLoginResult) => void;
    const runInteractiveLogin = vi.fn(
      ({ onAuthUrl }: { onAuthUrl: (url: string) => void }) =>
        new Promise<PiUltraInteractiveLoginResult>((resolve) => {
          finishLoginProcess = resolve;
          queueMicrotask(() => onAuthUrl(authUrl));
        })
    );

    const svc = createPiUltraService({
      getPreferences: () => ({ theme: 'system', sidePanelOpen: true, piUltraEnabled: true }),
      updateCustomBinaryPath: () => undefined,
      cacheFilePath,
      resolveBinary: () => ({ path: 'C:/npm/pi.cmd', source: 'path' }),
      probe: probeMock,
      openExternal,
      onChanged,
      runInteractiveLogin,
    });

    const view1 = await svc.startLogin();
    expect(view1.loginInProgress).toBe(true);

    finishLoginProcess({
      exitCode: 1,
      output: 'Failed to log in to Google AI Ultra: Google did not grant access',
    });

    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));
    expect(probeMock).toHaveBeenCalledWith({ customBinaryPath: undefined, noRefresh: true });
    const view2 = await svc.status();
    expect(view2.loginInProgress).toBeUndefined();
    expect(view2.loginError).toContain('Google did not grant access');
  });

  it('status({ refresh: true, autoLogin: true }) 在未登录时自动弹起外部浏览器，已登录时中止在途授权进程', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-ultra-autologin-'));
    dirs.push(dir);
    const cacheFilePath = join(dir, 'pi-ultra-status-cache.json');

    const authUrl =
      'https://accounts.google.com/o/oauth2/v2/auth?client_id=test-client&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Foauth2callback&state=state-auto';
    let signedIn = false;
    const probeMock = vi.fn(async () => ({
      resolvedBinaryPath: 'C:/npm/pi.cmd',
      binarySource: 'path' as const,
      version: '1.9.0',
      status: signedIn ? ('signed-in' as const) : ('signed-out' as const),
      models: signedIn ? [...PI_ULTRA_MODELS] : [],
      checkedAt: 1700000010000,
    }));
    const openExternal = vi.fn(async () => undefined);
    const onChanged = vi.fn();
    let capturedSignal: AbortSignal | undefined;

    const runInteractiveLogin = vi.fn(
      ({ onAuthUrl, signal }: { onAuthUrl: (url: string) => void; signal: AbortSignal }) =>
        new Promise<PiUltraInteractiveLoginResult>((resolve) => {
          capturedSignal = signal;
          signal.addEventListener('abort', () => resolve({ exitCode: 1, output: 'aborted' }), {
            once: true,
          });
          queueMicrotask(() => onAuthUrl(authUrl));
        })
    );

    const svc = createPiUltraService({
      getPreferences: () => ({ theme: 'system', sidePanelOpen: true, piUltraEnabled: true }),
      updateCustomBinaryPath: () => undefined,
      cacheFilePath,
      resolveBinary: () => ({ path: 'C:/npm/pi.cmd', source: 'path' }),
      probe: probeMock,
      openExternal,
      onChanged,
      runInteractiveLogin,
    });

    // 首次刷新且为 signed-out：自动启动交互登录并调用 openExternal
    const first = await svc.status({ refresh: true, autoLogin: true });
    expect(first.status).toBe('signed-out');
    expect(first.loginInProgress).toBe(true);
    expect(probeMock).toHaveBeenCalledTimes(1);
    expect(runInteractiveLogin).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenLastCalledWith(authUrl);

    // 在途等待时再次点击刷新仍为 signed-out：直接重开同一授权页，不重复启动登录子进程
    const second = await svc.status({ refresh: true, autoLogin: true });
    expect(second.loginInProgress).toBe(true);
    expect(probeMock).toHaveBeenCalledTimes(2);
    expect(runInteractiveLogin).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledTimes(2);

    // 刷新检测到已登录：清理并中止在途登录进程，返回已登录视图
    signedIn = true;
    const third = await svc.status({ refresh: true, autoLogin: true });
    expect(third.status).toBe('signed-in');
    expect(third.loginInProgress).toBeUndefined();
    expect(third.models).toEqual(PI_ULTRA_MODELS);
    expect(capturedSignal?.aborted).toBe(true);
    expect(openExternal).toHaveBeenCalledTimes(2);
  });

  it('真实调用本地 @earendil-works/pi-coding-agent CLI 可捕获 Google OAuth 授权链接并可干净中止', {
    timeout: 15_000,
  }, async () => {
    const cliEntry = resolve(
      process.cwd(),
      'node_modules/@earendil-works/pi-coding-agent/dist/cli.js'
    );
    expect(existsSync(cliEntry)).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-ultra-real-cli-'));
    dirs.push(dir);
    const shimDir = join(dir, 'userdata');
    const isolatedAgentDir = join(dir, 'agent');
    const prevHostDir = process.env.FYNVRA_HOST_PI_AGENT_DIR;
    process.env.FYNVRA_HOST_PI_AGENT_DIR = isolatedAgentDir;

    const controller = new AbortController();
    let resolveUrl!: (url: string) => void;
    let rejectUrl!: (err: Error) => void;
    const urlPromise = new Promise<string>((resolveFn, rejectFn) => {
      resolveUrl = resolveFn;
      rejectUrl = rejectFn;
    });

    const loginPromise = runPiUltraInteractiveLogin({
      binaryPath: cliEntry,
      shimDir,
      onAuthUrl: (url) => resolveUrl(url),
      signal: controller.signal,
    });
    void loginPromise.then(
      (res) => rejectUrl(new Error(`pi auth login 提前退出(${res.exitCode}): ${res.output}`)),
      (err) => rejectUrl(err instanceof Error ? err : new Error(String(err)))
    );

    try {
      const authUrl = await urlPromise;
      const parsed = new URL(authUrl);
      expect(parsed.origin).toBe('https://accounts.google.com');
      expect(parsed.pathname).toBe('/o/oauth2/v2/auth');
      expect(parsed.searchParams.get('redirect_uri')).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/oauth2callback$/
      );
      expect(parsed.searchParams.get('state')).toBeTruthy();

      const shimPath = join(shimDir, 'pi-ultra-tty-shim.cjs');
      expect(existsSync(shimPath)).toBe(true);
      expect(readFileSync(shimPath, 'utf8')).toContain('process.stdin.isTTY = true;');
    } finally {
      controller.abort();
      const result = await loginPromise;
      expect(result.exitCode).not.toBe(0);
      if (prevHostDir === undefined) {
        delete process.env.FYNVRA_HOST_PI_AGENT_DIR;
      } else {
        process.env.FYNVRA_HOST_PI_AGENT_DIR = prevHostDir;
      }
    }
  });
});
