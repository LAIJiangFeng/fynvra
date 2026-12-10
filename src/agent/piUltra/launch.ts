import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  type CommandEnvironment,
  commandEnvironment,
  type ResolvedNetworkProxy,
  SYSTEM_NO_PROXY,
} from '@shared/networkProxy';
import { PI_ULTRA_CLI_PROVIDER_ID } from '@shared/piUltra/constants';
import type { PiUltraBinarySource, PiUltraSupportedThinkingLevel } from '@shared/piUltra/types';

/** 解析本机 `pi` 可执行文件的结果 */
export interface ResolvedPiBinary {
  path?: string;
  source: PiUltraBinarySource;
}

/** 构造可安全 `spawn(..., { shell: false })` 的命令行描述符 */
export interface PiCliLaunchSpec {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
  needsElectronRunAsNode: boolean;
}

/** 判断路径是否为存在的常规可执行文件（经 Node 启动的 JS 脚本跨平台仅要求可读权限） */
export function defaultIsExecutableFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    // `.js` / `.mjs` / `.cjs` 由 resolvePiCliLaunch 固定经 process.execPath 直接加载，无需 POSIX `+x` 执行权限位
    if (/\.(mjs|cjs|js)$/i.test(filePath)) {
      accessSync(filePath, constants.R_OK);
      return true;
    }
    if (platform === 'win32') {
      accessSync(filePath, constants.F_OK);
      return true;
    }
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 判断 PATH 目录段是否位于 node_modules 内部（禁止误抓项目开发依赖 `.bin`） */
export function isNodeModulesPathSegment(dirPath: string): boolean {
  const parts = dirPath.split(/[/\\]+/).filter(Boolean);
  return parts.some((part) => part.toLowerCase() === 'node_modules');
}

/** 读取环境变量中的 PATH（兼容 Windows 大小写键名差异） */
function readEnvPath(env: NodeJS.ProcessEnv): string {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PATH') {
      const value = env[key];
      if (typeof value === 'string' && value.length > 0) return value;
    }
  }
  return '';
}

/** 忽略大小写读取环境变量值（用于 Windows 下的 APPDATA 等变量） */
function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  const exact = env[targetKey];
  if (typeof exact === 'string' && exact.length > 0) return exact;
  const upper = targetKey.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper) {
      const val = env[key];
      if (typeof val === 'string' && val.length > 0) return val;
    }
  }
  return undefined;
}

/**
 * 定位用户本机安装的官方 `pi` CLI 可执行文件：
 * 1. 若配置了 `customPath`，只校验该路径本身，失败直接返回 `source: 'none'`；
 * 2. 扫描 `PATH`（过滤掉任何含 `node_modules` 的目录段，避免命中仓库本地开发依赖）；
 * 3. 检查用户全局常见安装目录。
 */
export function resolvePiBinary(
  customPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = homedir(),
  isExecFile: (filePath: string, p: NodeJS.Platform) => boolean = defaultIsExecutableFile
): ResolvedPiBinary {
  const custom = customPath?.trim();
  if (custom) {
    return isExecFile(custom, platform) ? { path: custom, source: 'custom' } : { source: 'none' };
  }

  const candidates = platform === 'win32' ? ['pi.cmd', 'pi.exe', 'pi'] : ['pi'];
  const pathRaw = readEnvPath(env);
  if (pathRaw) {
    const dirs = pathRaw.split(platform === 'win32' ? ';' : delimiter);
    for (const rawDir of dirs) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
      if (!dir || isNodeModulesPathSegment(dir)) continue;
      for (const name of candidates) {
        const candidate = join(dir, name);
        if (isExecFile(candidate, platform)) {
          return { path: candidate, source: 'path' };
        }
      }
    }
  }

  const defaultCandidates: string[] = [];
  if (platform === 'win32') {
    const appData = readEnvCaseInsensitive(env, 'APPDATA');
    const localAppData = readEnvCaseInsensitive(env, 'LOCALAPPDATA');
    if (appData) defaultCandidates.push(join(appData, 'npm', 'pi.cmd'));
    if (localAppData) defaultCandidates.push(join(localAppData, 'pnpm', 'pi.cmd'));
    defaultCandidates.push(join(homeDir, '.volta', 'bin', 'pi.exe'));
    defaultCandidates.push(join(homeDir, 'scoop', 'shims', 'pi.cmd'));
  } else {
    defaultCandidates.push(
      join(homeDir, '.local', 'bin', 'pi'),
      join(homeDir, '.npm-global', 'bin', 'pi'),
      join(homeDir, '.volta', 'bin', 'pi'),
      '/opt/homebrew/bin/pi',
      '/usr/local/bin/pi'
    );
  }

  for (const candidate of defaultCandidates) {
    if (isExecFile(candidate, platform)) {
      return { path: candidate, source: 'default' };
    }
  }

  return { source: 'none' };
}

function isJsCliFile(filePath: string): boolean {
  if (!/\.(mjs|cjs|js)$/i.test(filePath)) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * 在 `.js` 入口、POSIX 软链、Windows `.cmd`/`.bat` shim 旁或脚本文本内查找 `@earendil-works/pi-coding-agent` 的真实 JS 入口。
 * 找到后可直接通过 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` 启动，绕过 `cmd.exe` 与 Windows ConPTY。
 */
export function resolvePiCliJsEntry(binaryPath: string): string | undefined {
  if (isJsCliFile(binaryPath)) {
    return binaryPath;
  }

  let realPath: string | undefined;
  try {
    realPath = realpathSync(binaryPath);
    if (isJsCliFile(realPath)) {
      return realPath;
    }
  } catch {
    // 软链解析失败时继续按原路径扫描同级与脚本内容
  }

  const candidateDirs = [dirname(binaryPath)];
  if (realPath) {
    const realDir = dirname(realPath);
    if (realDir !== candidateDirs[0]) {
      candidateDirs.push(realDir);
    }
  }

  for (const dir of candidateDirs) {
    const directCandidates = [
      join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js'),
      join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'cli.js'),
    ];
    for (const candidate of directCandidates) {
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // 继续尝试其它候选路径
      }
    }
  }

  // 解析 npm / pnpm / volta 生成的 `.cmd` 或 POSIX shell shim 内容中的脚本路径引用
  const shimPath = realPath ?? binaryPath;
  const baseDir = dirname(shimPath);
  try {
    const stat = statSync(shimPath);
    // 跳过非文件或过大的原生二进制文件，避免无意义读取
    if (!stat.isFile() || stat.size > 256 * 1024) {
      return undefined;
    }
    const content = readFileSync(shimPath, 'utf8');
    const pattern =
      /([^\s"'=;]*@earendil-works[/\\]pi-coding-agent[/\\]dist[/\\][^\s"'=;]*?cli\.js)/gi;
    for (const match of content.matchAll(pattern)) {
      const raw = match[1];
      if (!raw) continue;
      // 将 %dp0%\ / %basedir%\（Windows）及 $basedir/ / ${basedir}/（POSIX）展开到脚本所在目录
      const expanded = raw
        .replace(/^%(?:~)?dp0%[/\\]?/i, `${baseDir}\\`)
        .replace(/^%basedir%[/\\]?/i, `${baseDir}\\`)
        .replace(/^\$\{?basedir\}?[/\\]/i, `${baseDir}/`);
      const resolved = isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
      try {
        if (statSync(resolved).isFile()) return resolved;
      } catch {
        // 忽略无效候选
      }
    }
  } catch {
    // 不可读时回退其它启动路径
  }
  return undefined;
}

/** 为 Windows `cmd.exe /d /s /c` 构造双引号参数字面量 */
function quoteForCmd(arg: string): string {
  if (arg.length === 0) return '""';
  // 含空白或 cmd 元字符时包裹双引号，并转义内部双引号/百分号
  if (/[\s"&|<>^()%!]/.test(arg)) {
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  return arg;
}

/**
 * 将 `binaryPath` + `args` 解析为不经 Node `shell: true` 的安全启动方案：
 * - `.js` / `.mjs` / `.cjs`（常见于自定义封装或单测假 CLI）直接用 `execPath` 执行；
 * - Windows `.cmd` / `.bat` 优先直连解析出的 `@earendil-works/pi-coding-agent` JS 入口；
 * - 若无可用 JS 入口才回退经 `ComSpec` (`cmd.exe /d /s /c`) 执行。
 */
export function resolvePiCliLaunch(
  binaryPath: string,
  args: readonly string[],
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    execPath?: string;
    findJsEntry?: (bin: string) => string | undefined;
  } = {}
): PiCliLaunchSpec {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const findJsEntry = options.findJsEntry ?? resolvePiCliJsEntry;

  if (/\.(mjs|cjs|js)$/i.test(binaryPath)) {
    return {
      command: execPath,
      args: [binaryPath, ...args],
      needsElectronRunAsNode: true,
    };
  }

  if (platform === 'win32' && /\.(cmd|bat)$/i.test(binaryPath)) {
    const jsEntry = findJsEntry(binaryPath);
    if (jsEntry) {
      return {
        command: execPath,
        args: [jsEntry, ...args],
        needsElectronRunAsNode: true,
      };
    }

    const comspec = readEnvCaseInsensitive(env, 'ComSpec') ?? 'cmd.exe';
    const commandLine = [quoteForCmd(binaryPath), ...args.map(quoteForCmd)].join(' ');
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `"${commandLine}"`],
      windowsVerbatimArguments: true,
      needsElectronRunAsNode: false,
    };
  }

  return {
    command: binaryPath,
    args: [...args],
    needsElectronRunAsNode: false,
  };
}

/**
 * 构造官方 `pi` 子进程环境变量，彻底与 Fynvra 内部隔离：
 * - 先应用 Fynvra 网络代理配置（`ResolvedNetworkProxy`），并在存在代理时确保 `NO_PROXY` / `no_proxy` 包含本机回环地址；
 * - 移除 Fynvra worker 注入的 `PI_CODING_AGENT_DIR`；
 * - 若宿主启动时保存过外部 `FYNVRA_HOST_PI_AGENT_DIR` 则还原它，让官方 `pi` 读到用户真实凭证；
 * - 默认写入 `PI_OFFLINE=1` 禁止后台目录/版本联网请求；
 * - 使用 `process.execPath` 跑 JS 脚本时附加 `ELECTRON_RUN_AS_NODE=1`。
 */
export function piUltraChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: {
    needsElectronRunAsNode?: boolean;
    networkProxy?: ResolvedNetworkProxy;
    platform?: NodeJS.Platform;
  } = {}
): NodeJS.ProcessEnv {
  const isWin32 = (options.platform ?? process.platform) === 'win32';
  const next: NodeJS.ProcessEnv = commandEnvironment(
    baseEnv as CommandEnvironment,
    options.networkProxy,
    isWin32
  );
  let hostAgentDir: string | undefined;

  for (const key of Object.keys(next)) {
    const upper = key.toUpperCase();
    if (upper === 'PI_CODING_AGENT_DIR') {
      delete next[key];
    } else if (upper === 'FYNVRA_HOST_PI_AGENT_DIR') {
      const val = next[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        hostAgentDir = val.trim();
      }
      delete next[key];
    } else if (upper === 'FYNVRA_PI_ULTRA_BRIDGE_URL' || upper === 'FYNVRA_PI_ULTRA_BRIDGE_TOKEN') {
      delete next[key];
    }
  }

  // 若启用了代理，强制确保 NO_PROXY 与 no_proxy 合并包含本机回环地址，防止 OAuth 回调或 RPC 桥接误走代理
  const hasProxy = Object.entries(next).some(
    ([key, val]) =>
      (key.toLowerCase() === 'http_proxy' || key.toLowerCase() === 'https_proxy') &&
      typeof val === 'string' &&
      val.trim().length > 0
  );
  if (hasProxy) {
    const merged: string[] = [];
    const seen = new Set<string>();
    const appendNoProxyItem = (item: string) => {
      const trimmed = item.trim();
      if (!trimmed) return;
      const lower = trimmed.toLowerCase();
      if (seen.has(lower)) return;
      seen.add(lower);
      merged.push(trimmed);
    };
    for (const key of Object.keys(next)) {
      if (key.toLowerCase() === 'no_proxy') {
        const val = next[key];
        if (typeof val === 'string') {
          for (const part of val.split(',')) appendNoProxyItem(part);
        }
        delete next[key];
      }
    }
    for (const part of SYSTEM_NO_PROXY.split(',')) {
      appendNoProxyItem(part);
    }
    const noProxyValue = merged.join(',');
    next.NO_PROXY = noProxyValue;
    next.no_proxy = noProxyValue;
  }

  if (hostAgentDir) {
    next.PI_CODING_AGENT_DIR = hostAgentDir;
  }

  next.PI_OFFLINE = '1';
  next.PI_SKIP_VERSION_CHECK = '1';
  if (options.needsElectronRunAsNode) {
    next.ELECTRON_RUN_AS_NODE = '1';
  }
  return next;
}

/** 生成调用官方 `pi auth login google-ai-ultra --no-browser` 的命令行参数列表 */
export function piUltraAuthLoginArgs(): string[] {
  return ['auth', 'login', PI_ULTRA_CLI_PROVIDER_ID, '--no-browser'];
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: 剥离终端 ANSI OSC 控制序列正是本函数的用途
const ANSI_OSC_REGEX = /\u001b\][\s\S]*?(?:\u0007|\u001b\\)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 将 Windows ConPTY 光标定位与下移 CSI 序列转换为换行正是本函数的用途
const ANSI_CURSOR_NEWLINE_REGEX = /(?:\u001b\[|\u009b)(?:\d*(?:;\d*)?[Hf]|\d*[BEd])/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 将 Windows ConPTY 光标右移 CSI 序列转换为空格正是本函数的用途
const ANSI_CURSOR_SPACE_REGEX = /(?:\u001b\[|\u009b)\d*C/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 剥离终端 ANSI CSI 控制序列正是本函数的用途
const ANSI_CSI_REGEX = /(?:\u001b\[|\u009b)[0-9;?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 剥离残余单字符 ESC 控制序列正是本函数的用途
const ANSI_ESC_REGEX = /\u001b[@-Z\\-_]/g;
const AUTH_URL_MARKER = 'Open this URL to sign in:';
const URL_CHARS_ONLY_REGEX = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/;
const AUTH_NOISE_PREFIXES = [
  'open this url to sign in:',
  'requests on the google ai ultra plan',
  'unpaid services terms:',
  'continue with google in your browser',
  'other sign-in methods:',
  'to use "',
  'https://accounts.google.com/',
  'https://ai.google.dev/',
  'http://127.0.0.1:',
  'http://localhost:',
];

/** 剥离 PTY 输出中的 ANSI OSC / CSI 等控制序列，还原 ConPTY 光标换行/右移，并将换行符统一为 `\n` */
export function stripAnsiSequences(text: string): string {
  return text
    .replace(ANSI_OSC_REGEX, '')
    .replace(ANSI_CURSOR_NEWLINE_REGEX, '\n')
    .replace(ANSI_CURSOR_SPACE_REGEX, ' ')
    .replace(ANSI_CSI_REGEX, '')
    .replace(ANSI_ESC_REGEX, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

function isValidLoopbackRedirectUri(raw: string): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:') return false;
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return false;
    if (parsed.pathname !== '/oauth2callback') return false;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    return parsed.port !== '' || /:\d+\/oauth2callback$/i.test(raw);
  } catch {
    return false;
  }
}

function validatePiGoogleAuthUrl(candidate: string): string | null {
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.hostname !== 'accounts.google.com') return null;
    const clientId = parsed.searchParams.get('client_id')?.trim();
    const redirectUri = parsed.searchParams.get('redirect_uri')?.trim();
    const state = parsed.searchParams.get('state')?.trim();
    if (!clientId || !redirectUri || !state) return null;
    if (!isValidLoopbackRedirectUri(redirectUri)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * 从官方 `pi auth login` 的 PTY 输出中安全提取 Google OAuth 授权链接：
 * - 兼容宽终端单行与窄终端软折行；
 * - 必须确认 URL 行之后已经出现至少一个换行符/后续提示行，避免在半截未刷完的分片上提前截断；
 * - 严格校验域名、必须查询参数及本机回环回调地址。
 */
export function extractPiGoogleAuthUrl(rawOutput: string): string | null {
  const clean = stripAnsiSequences(rawOutput);
  let searchFrom = 0;

  while (true) {
    const markerIdx = clean.indexOf(AUTH_URL_MARKER, searchFrom);
    if (markerIdx < 0) return null;
    searchFrom = markerIdx + AUTH_URL_MARKER.length;

    const afterMarker = clean.slice(searchFrom);
    const lines = afterMarker.split('\n');

    let startLineIdx = -1;
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i]?.trim().length) {
        startLineIdx = i;
        break;
      }
    }
    if (startLineIdx < 0) continue;

    const firstLineTrimmed = (lines[startLineIdx] ?? '').trim();
    if (!/^https?:\/\//i.test(firstLineTrimmed)) continue;
    // 起始行之后尚无换行符时，说明 URL 仍在刷新过程中，不能提前截断
    if (startLineIdx >= lines.length - 1) return null;

    const chunks = [firstLineTrimmed];
    let endLineIdx = startLineIdx;
    let unterminated = false;

    for (let i = startLineIdx + 1; i < lines.length; i += 1) {
      const rawLine = lines[i] ?? '';
      const trimmed = rawLine.trim();
      if (!trimmed || /\s/.test(rawLine) || !URL_CHARS_ONLY_REGEX.test(trimmed)) {
        break;
      }
      if (i === lines.length - 1) {
        unterminated = true;
        break;
      }
      chunks.push(trimmed);
      endLineIdx = i;
    }

    if (unterminated || endLineIdx >= lines.length - 1) {
      return null;
    }

    const validated = validatePiGoogleAuthUrl(chunks.join(''));
    if (validated) return validated;
  }
}

/** 从剥离 ANSI 后的登录 PTY 输出中提取简明可读的失败原因，过滤授权链接与免责声明长句 */
export function summarizePiAuthFailure(rawOutput: string): string | undefined {
  const clean = stripAnsiSequences(rawOutput);
  const lines = clean
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      const lower = line.toLowerCase();
      if (AUTH_NOISE_PREFIXES.some((prefix) => lower.startsWith(prefix))) return false;
      if (!/\s/.test(line) && URL_CHARS_ONLY_REGEX.test(line) && line.length > 64) return false;
      return true;
    });

  if (lines.length === 0) return undefined;

  const preferred = [...lines]
    .reverse()
    .find((line) =>
      /(?:failed|error|cancel|denied|unknown provider|interactive terminal|mismatch|timed out|did not grant|invalid)/i.test(
        line
      )
    );
  const chosen = preferred ?? lines[lines.length - 1];
  if (!chosen) return undefined;
  return chosen.length > 300 ? `${chosen.slice(0, 297)}...` : chosen;
}

/**
 * 生成启动官方 `pi --mode rpc` 子进程的完整命令行参数列表。
 * 使用 `--no-builtin-tools` 与 `--no-extensions` 屏蔽子进程自有扩展和裸工具，仅保留 `-e` 挂载的宿主桥接扩展。
 */
export function piUltraRpcArgs(options: {
  modelId: string;
  thinking: PiUltraSupportedThinkingLevel;
  sessionFile: string;
  bridgeExtensionPath: string;
}): string[] {
  return [
    '--mode',
    'rpc',
    '--provider',
    PI_ULTRA_CLI_PROVIDER_ID,
    '--model',
    options.modelId,
    '--thinking',
    options.thinking,
    '--session',
    options.sessionFile,
    '--no-builtin-tools',
    '--no-extensions',
    '-e',
    options.bridgeExtensionPath,
    '--no-mcp',
    '--no-skills',
    '--no-prompt-templates',
    '--no-context-files',
    '--offline',
  ];
}
