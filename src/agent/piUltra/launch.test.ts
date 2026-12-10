import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  defaultIsExecutableFile,
  extractPiGoogleAuthUrl,
  isNodeModulesPathSegment,
  piUltraAuthLoginArgs,
  piUltraChildEnv,
  resolvePiBinary,
  resolvePiCliJsEntry,
  resolvePiCliLaunch,
  stripAnsiSequences,
  summarizePiAuthFailure,
} from './launch';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Pi CLI 定位与环境变量隔离', () => {
  it('拒绝自定义路径无效时回落到 PATH，必须明确返回 source=none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-launch-custom-'));
    tempDirs.push(dir);
    const missing = join(dir, 'nonexistent-pi.exe');
    const pathBin = join(dir, 'pi');
    writeFileSync(pathBin, 'bin', 'utf8');

    expect(resolvePiBinary(missing, { PATH: dir }, 'linux', dir, (p) => p === pathBin)).toEqual({
      source: 'none',
    });

    const custom = join(dir, 'custom-pi.exe');
    writeFileSync(custom, 'bin', 'utf8');
    expect(
      resolvePiBinary(custom, { PATH: dir }, 'win32', dir, (p) => p === custom || p === pathBin)
    ).toEqual({ path: custom, source: 'custom' });
  });

  it('Linux/macOS 下无 +x 执行权限位的 .mjs/.cjs/.js 脚本仍可通过 defaultIsExecutableFile 与 resolvePiBinary 校验', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-pi-launch-js-perm-'));
    tempDirs.push(dir);

    const mjsPath = join(dir, 'fake-pi-cli.mjs');
    writeFileSync(mjsPath, 'console.log("1.9.0");\n', 'utf8');
    // 显式设为 0o644，模拟 Linux CI 或包管理器解压后不带 +x 位的脚本文件
    chmodSync(mjsPath, 0o644);

    expect(defaultIsExecutableFile(mjsPath, 'linux')).toBe(true);
    expect(resolvePiBinary(mjsPath, {}, 'linux')).toEqual({
      path: mjsPath,
      source: 'custom',
    });

    const cjsPath = join(dir, 'fake-pi-cli.cjs');
    const jsPath = join(dir, 'fake-pi-cli.js');
    writeFileSync(cjsPath, 'console.log("1.9.0");\n', 'utf8');
    writeFileSync(jsPath, 'console.log("1.9.0");\n', 'utf8');
    chmodSync(cjsPath, 0o644);
    chmodSync(jsPath, 0o644);

    expect(defaultIsExecutableFile(cjsPath, 'linux')).toBe(true);
    expect(defaultIsExecutableFile(jsPath, 'darwin')).toBe(true);
    expect(defaultIsExecutableFile(join(dir, 'missing.mjs'), 'linux')).toBe(false);
    expect(defaultIsExecutableFile(dir, 'linux')).toBe(false);
  });

  it('扫描 PATH 时跳过 node_modules 目录段，只接受全局安装位置', () => {
    const root = mkdtempSync(join(tmpdir(), 'fynvra-pi-launch-path-'));
    tempDirs.push(root);
    const localBinDir = join(root, 'repo', 'node_modules', '.bin');
    const globalBinDir = join(root, 'global-bin');
    mkdirSync(localBinDir, { recursive: true });
    mkdirSync(globalBinDir, { recursive: true });

    const localPi = join(localBinDir, 'pi.cmd');
    const globalPi = join(globalBinDir, 'pi.cmd');
    writeFileSync(localPi, 'local', 'utf8');
    writeFileSync(globalPi, 'global', 'utf8');

    expect(isNodeModulesPathSegment(localBinDir)).toBe(true);
    expect(isNodeModulesPathSegment(globalBinDir)).toBe(false);

    const found = resolvePiBinary(
      undefined,
      { Path: `${localBinDir};${globalBinDir}` },
      'win32',
      root,
      (p) => p === localPi || p === globalPi
    );
    expect(found).toEqual({ path: globalPi, source: 'path' });
  });

  it('PATH 未命中时检查 Windows 与 POSIX 默认全局路径', () => {
    const root = mkdtempSync(join(tmpdir(), 'fynvra-pi-launch-default-'));
    tempDirs.push(root);
    const pnpmDir = join(root, 'localappdata', 'pnpm');
    mkdirSync(pnpmDir, { recursive: true });
    const winDefault = join(pnpmDir, 'pi.cmd');
    writeFileSync(winDefault, 'cmd', 'utf8');

    expect(
      resolvePiBinary(
        undefined,
        { PATH: '', LOCALAPPDATA: join(root, 'localappdata') },
        'win32',
        join(root, 'home'),
        (p) => p === winDefault
      )
    ).toEqual({ path: winDefault, source: 'default' });

    const posixDefault = join(root, 'home', '.npm-global', 'bin', 'pi');
    mkdirSync(join(root, 'home', '.npm-global', 'bin'), { recursive: true });
    writeFileSync(posixDefault, 'sh', 'utf8');

    expect(
      resolvePiBinary(
        undefined,
        { PATH: '' },
        'darwin',
        join(root, 'home'),
        (p) => p === posixDefault
      )
    ).toEqual({ path: posixDefault, source: 'default' });
  });

  it('Windows .cmd shim 若同级存在 pi-coding-agent 入口则直接由 Node/Electron 无 Shell 执行', () => {
    const root = mkdtempSync(join(tmpdir(), 'fynvra-pi-launch-cmd-'));
    tempDirs.push(root);
    const npmDir = join(root, 'npm');
    const cliDir = join(
      npmDir,
      'node_modules',
      '@earendil-works',
      'pi-coding-agent',
      'dist',
      'bundle'
    );
    mkdirSync(cliDir, { recursive: true });
    const cmdPath = join(npmDir, 'pi.cmd');
    const cliJs = join(cliDir, 'cli.js');
    writeFileSync(cmdPath, '@echo off\r\n', 'utf8');
    writeFileSync(cliJs, 'console.log("1.9.0");\n', 'utf8');

    const launch = resolvePiCliLaunch(cmdPath, ['--version'], {
      platform: 'win32',
      execPath: 'C:/App/Fynvra.exe',
    });
    expect(launch).toEqual({
      command: 'C:/App/Fynvra.exe',
      args: [cliJs, '--version'],
      needsElectronRunAsNode: true,
    });
  });

  it('resolvePiCliJsEntry 支持直接 JS 入口、POSIX shell shim 及软链解析', () => {
    const root = mkdtempSync(join(tmpdir(), 'fynvra-pi-launch-js-entry-'));
    tempDirs.push(root);
    const cliDir = join(root, 'pkg', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist');
    mkdirSync(cliDir, { recursive: true });
    const cliJs = join(cliDir, 'cli.js');
    writeFileSync(cliJs, 'console.log("ok");\n', 'utf8');

    expect(resolvePiCliJsEntry(cliJs)).toBe(cliJs);

    // 模拟 POSIX pnpm 全局 shell shim（使用 $basedir 变量引用 cli.js）
    const pnpmShim = join(root, 'pkg', 'pi');
    writeFileSync(
      pnpmShim,
      '#!/bin/sh\nexec node "$basedir/node_modules/@earendil-works/pi-coding-agent/dist/cli.js" "$@"\n',
      'utf8'
    );
    expect(resolvePiCliJsEntry(pnpmShim)).toBe(cliJs);

    // 若当前系统允许创建文件软链，则一并校验通过 realpathSync 解析到真实 JS 入口
    const symlinkBin = join(root, 'pi-link');
    let linked = false;
    try {
      symlinkSync(cliJs, symlinkBin);
      linked = true;
    } catch {
      // 未开启开发者模式的 Windows 环境创建软链会报 EPERM，跳过软链断言
    }
    if (linked) {
      expect(resolvePiCliJsEntry(symlinkBin)).toBe(cliJs);
    }
  });

  it('piUltraChildEnv 清除 Fynvra 覆写的 PI_CODING_AGENT_DIR 并支持还原宿主原始目录', () => {
    const envWithoutHost = piUltraChildEnv(
      {
        PATH: '/usr/bin',
        PI_CODING_AGENT_DIR: '/tmp/fynvra-userdata/agent',
        FYNVRA_PI_ULTRA_BRIDGE_TOKEN: 'secret',
      },
      { needsElectronRunAsNode: true }
    );
    expect(envWithoutHost.PI_CODING_AGENT_DIR).toBeUndefined();
    expect(envWithoutHost.FYNVRA_PI_ULTRA_BRIDGE_TOKEN).toBeUndefined();
    expect(envWithoutHost.PI_OFFLINE).toBe('1');
    expect(envWithoutHost.ELECTRON_RUN_AS_NODE).toBe('1');

    const envWithHost = piUltraChildEnv({
      PI_CODING_AGENT_DIR: '/tmp/fynvra-userdata/agent',
      FYNVRA_HOST_PI_AGENT_DIR: 'D:/Users/me/.pi/agent',
    });
    expect(envWithHost.PI_CODING_AGENT_DIR).toBe('D:/Users/me/.pi/agent');
    expect(envWithHost.FYNVRA_HOST_PI_AGENT_DIR).toBeUndefined();
  });

  it('piUltraChildEnv 在 system 与 manual 代理模式下透传 HTTP/HTTPS 代理并始终保留回环 NO_PROXY', () => {
    const systemEnv = piUltraChildEnv(
      { PATH: '/usr/bin', NO_PROXY: 'corp.internal' },
      {
        platform: 'win32',
        networkProxy: { mode: 'system', url: 'http://127.0.0.1:7890', gitCompatibility: false },
      }
    );
    expect(systemEnv.HTTP_PROXY).toBe('http://127.0.0.1:7890');
    expect(systemEnv.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
    expect(systemEnv.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    expect(systemEnv.no_proxy).toBe('localhost,127.0.0.1,::1');

    const manualEnv = piUltraChildEnv(
      { PATH: '/usr/bin', No_Proxy: 'legacy.local' },
      {
        platform: 'win32',
        networkProxy: { mode: 'manual', url: 'http://127.0.0.1:8888', gitCompatibility: false },
      }
    );
    expect(manualEnv.HTTP_PROXY).toBe('http://127.0.0.1:8888');
    expect(manualEnv.http_proxy).toBe('http://127.0.0.1:8888');
    expect(manualEnv.HTTPS_PROXY).toBe('http://127.0.0.1:8888');
    expect(manualEnv.https_proxy).toBe('http://127.0.0.1:8888');
    expect(manualEnv.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    expect(manualEnv.no_proxy).toBe('localhost,127.0.0.1,::1');

    // environment 模式下保留已有 NO_PROXY 条目并去重追加回环地址
    const inheritedEnv = piUltraChildEnv(
      { HTTP_PROXY: 'http://127.0.0.1:9000', NO_PROXY: 'corp.internal, 127.0.0.1' },
      {
        platform: 'linux',
        networkProxy: { mode: 'environment', gitCompatibility: false },
      }
    );
    expect(inheritedEnv.NO_PROXY).toBe('corp.internal,127.0.0.1,localhost,::1');
    expect(inheritedEnv.no_proxy).toBe('corp.internal,127.0.0.1,localhost,::1');
  });

  it('piUltraAuthLoginArgs 返回非弹窗登录命令参数', () => {
    expect(piUltraAuthLoginArgs()).toEqual(['auth', 'login', 'google-ai-ultra', '--no-browser']);
  });
});

describe('Google OAuth 授权链接安全提取与 ANSI 清理', () => {
  const validAuthUrl =
    'https://accounts.google.com/o/oauth2/v2/auth?client_id=test-client.apps.googleusercontent.com&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Foauth2callback&response_type=code&scope=openid%20email&code_challenge=abc&code_challenge_method=S256&state=state-123&nonce=nonce-456';

  it('未出现换行符的半截 URL 分片必须返回 null，防止提前截断', () => {
    const partialSingleLine = `Open this URL to sign in:\r\n  https://accounts.google.com/o/oauth2/v2/auth?client_id=test-client&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Foauth2callback&state=partial`;
    expect(extractPiGoogleAuthUrl(partialSingleLine)).toBeNull();

    const partialWrapped =
      'Open this URL to sign in:\r\n  https://accounts.google.com/o/oauth2/v2/auth?client_id=test-client\r\n&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Foauth2callback&state=partial';
    expect(extractPiGoogleAuthUrl(partialWrapped)).toBeNull();
  });

  it('带 ANSI 控制序列及后续免责声明时精准提取授权链接且不误抓条款链接', () => {
    const raw =
      '\u001b]0;pi auth login\u0007' +
      '\u001b[36mOpen this URL to sign in:\u001b[0m\r\n' +
      `  \u001b]8;;${validAuthUrl}\u001b\\${validAuthUrl}\u001b]8;;\u001b\\\r\n` +
      'Requests on the Google AI Ultra plan follow Google\u2019s Unpaid Services terms: Google may log and review prompts and responses.\r\n' +
      '  Unpaid Services terms: https://ai.google.dev/gemini-api/terms#unpaid-services\r\n' +
      'Continue with Google in your browser. If the browser is on another machine, paste the final URL from its address bar here: (http://127.0.0.1:54321/oauth2callback): ';

    expect(stripAnsiSequences('\u001b[31mhi\u001b[0m\r\n')).toBe('hi\n');
    expect(extractPiGoogleAuthUrl(raw)).toBe(validAuthUrl);
  });

  it('兼容窄终端软折行的多行 URL 并完整拼接', () => {
    const part1 = validAuthUrl.slice(0, 72);
    const part2 = validAuthUrl.slice(72, 144);
    const part3 = validAuthUrl.slice(144);
    const wrapped = [
      'Open this URL to sign in:',
      `  ${part1}`,
      part2,
      part3,
      'Requests on the Google AI Ultra plan follow terms.',
    ].join('\r\n');

    expect(extractPiGoogleAuthUrl(wrapped)).toBe(validAuthUrl);
  });

  it('Windows ConPTY 无 CRLF 全靠光标定位序列分行时仍能完整提取授权链接', () => {
    const conptyOutput =
      '\u001b[?25l\u001b[1;1HOpen\u001b[1Cthis URL to sign in:\u001b[K' +
      `\u001b[2;3H${validAuthUrl}\u001b[K` +
      '\u001b[3;1HRequests on the Google AI Ultra plan follow Google\u2019s Unpaid Services terms.\u001b[K' +
      '\u001b[1B  Unpaid Services terms: https://ai.google.dev/gemini-api/terms#unpaid-services';

    const cleaned = stripAnsiSequences(conptyOutput);
    expect(cleaned).toContain('\nOpen this URL to sign in:\n');
    expect(extractPiGoogleAuthUrl(conptyOutput)).toBe(validAuthUrl);
  });

  it('严格拒绝非 accounts.google.com、缺少参数或非回环回调的链接', () => {
    const wrongHost =
      'Open this URL to sign in:\n  https://evil.example.com/o/oauth2/v2/auth?client_id=c&redirect_uri=http%3A%2F%2F127.0.0.1%3A9000%2Foauth2callback&state=s\n';
    expect(extractPiGoogleAuthUrl(wrongHost)).toBeNull();

    const missingState =
      'Open this URL to sign in:\n  https://accounts.google.com/o/oauth2/v2/auth?client_id=c&redirect_uri=http%3A%2F%2F127.0.0.1%3A9000%2Foauth2callback\n';
    expect(extractPiGoogleAuthUrl(missingState)).toBeNull();

    const badRedirect =
      'Open this URL to sign in:\n  https://accounts.google.com/o/oauth2/v2/auth?client_id=c&redirect_uri=https%3A%2F%2Fattacker.example%2Fcb&state=s\n';
    expect(extractPiGoogleAuthUrl(badRedirect)).toBeNull();

    const localhostLoopback =
      'Open this URL to sign in:\n  https://accounts.google.com/o/oauth2/v2/auth?client_id=c&redirect_uri=http%3A%2F%2Flocalhost%3A4321%2Foauth2callback&state=s\n';
    expect(extractPiGoogleAuthUrl(localhostLoopback)).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth?client_id=c&redirect_uri=http%3A%2F%2Flocalhost%3A4321%2Foauth2callback&state=s'
    );
  });

  it('summarizePiAuthFailure 过滤授权链接与条款文本后保留核心错误行', () => {
    const output = [
      'Open this URL to sign in:',
      `  ${validAuthUrl}`,
      'Requests on the Google AI Ultra plan follow terms.',
      '  Unpaid Services terms: https://ai.google.dev/gemini-api/terms#unpaid-services',
      '\u001b[31mFailed to log in to Google AI Ultra: Google did not grant access\u001b[0m',
    ].join('\r\n');

    expect(summarizePiAuthFailure(output)).toBe(
      'Failed to log in to Google AI Ultra: Google did not grant access'
    );
  });
});
