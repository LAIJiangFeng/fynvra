import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AGY_MCP_SERVER_NAME } from '@shared/agy/constants';

export const AGY_GROUP_APP_DATA_DIR = 'antigravity-cli';
const GROUP_HOOK_SCRIPT_NAME = 'group-pre-tool-hook.cjs';

/** 群会话中阻止 agy 读写文件、执行命令与联网的声明式拒绝规则 */
export const AGY_GROUP_DENY_RULES = [
  'read_file(*)',
  'write_file(*)',
  'command(*)',
  'read_url(*)',
  'execute_url(*)',
] as const;

export interface AgyGroupEnvironment {
  /** 给 agy 进程与 sessionStore 使用的空工作目录：<agentDir>/agy-group/<sessionId>/workspace */
  workspaceDir: string;
  /** 给 agy `--gemini-dir` 使用的隔离配置根：<agentDir>/agy-group/<sessionId>/gemini */
  geminiDir: string;
  /** 给 agy `--app-data-dir` 使用的子目录名 */
  appDataDir: string;
}

const GROUP_SETTINGS = {
  agentMode: '',
  toolPermission: 'request-review',
  allowNonWorkspaceAccess: false,
} as const;

function asPlainObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  try {
    return asPlainObject(JSON.parse(readFileSync(filePath, 'utf8')));
  } catch {
    return {};
  }
}

/** 解析群会话隔离目录路径（只计算并校验路径边界，不写入磁盘） */
export function resolveAgyGroupPaths(agentDir: string, sessionId: string): AgyGroupEnvironment {
  const groupRoot = resolve(agentDir, 'agy-group');
  const rawSafe = sessionId.replace(/[^A-Za-z0-9._-]+/g, '_');
  const safeId = rawSafe && rawSafe !== '.' && rawSafe !== '..' ? rawSafe : 'group-session';
  const sessionBase = resolve(groupRoot, safeId);
  const rel = relative(groupRoot, sessionBase);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Invalid agy group session directory for ${sessionId}`);
  }

  return {
    workspaceDir: join(sessionBase, 'workspace'),
    geminiDir: join(sessionBase, 'gemini'),
    appDataDir: AGY_GROUP_APP_DATA_DIR,
  };
}

/** 生成群会话 PreToolUse hook 脚本内容（仅放行 Fynvra MCP 工具，其余一律返回 deny） */
export function buildAgyGroupPreToolHookScript(serverName = AGY_MCP_SERVER_NAME): string {
  return `'use strict';
const fs = require('node:fs');
const SERVER_NAME = ${JSON.stringify(serverName)};
const MCP_PREFIX = 'mcp_' + SERVER_NAME + '_';
const deny = (reason) => {
  process.stdout.write(JSON.stringify({ decision: 'deny', reason }));
};
try {
  const raw = fs.readFileSync(0, 'utf8');
  const payload = JSON.parse(raw);
  const call = payload && typeof payload === 'object' ? payload.toolCall : null;
  const name = call && typeof call.name === 'string' ? call.name : '';
  const args =
    call && call.args && typeof call.args === 'object' && !Array.isArray(call.args)
      ? call.args
      : null;
  const isDirectOwnMcp = name.startsWith(MCP_PREFIX);
  const isProxiedOwnMcp =
    name === 'call_mcp_tool' &&
    args !== null &&
    args.ServerName === SERVER_NAME &&
    typeof args.ToolName === 'string' &&
    args.ToolName.length > 0 &&
    typeof args.CommandLine !== 'string';
  if (isDirectOwnMcp || isProxiedOwnMcp) {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  } else {
    deny('Built-in tools are disabled in group chat sessions. Use mcp_' + SERVER_NAME + '_* tools instead.');
  }
} catch {
  deny('Tool call could not be verified by group chat policy.');
}
`;
}

/** 构造经 Fynvra 自带运行时（不依赖用户预装 Node）执行 hook 的命令行 */
export function buildAgyGroupHookCommand(
  scriptPath: string,
  execPath = process.execPath,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    return `set "ELECTRON_RUN_AS_NODE=1"&& "${execPath}" "${scriptPath}"`;
  }
  const quoteSh = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  return `ELECTRON_RUN_AS_NODE=1 ${quoteSh(execPath)} ${quoteSh(scriptPath)}`;
}

/**
 * 为群会话准备隔离的 agy 运行环境（`<agentDir>/agy-group/<sessionId>/`）：
 * - `workspace/` 始终为空目录，作为 agy 进程与 ACP `session/new` 的 `cwd`；
 * - `gemini/` 作为 `--gemini-dir`，在保留已有运行状态的前提下更新 `config.json`、`settings.json` 与 `PreToolUse` hook。
 */
export function ensureAgyGroupEnvironment(
  agentDir: string,
  sessionId: string,
  execPath = process.execPath
): AgyGroupEnvironment {
  const { workspaceDir, geminiDir, appDataDir } = resolveAgyGroupPaths(agentDir, sessionId);
  const appDir = join(geminiDir, appDataDir);
  const configDir = join(geminiDir, 'config');

  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(appDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const settingsPath = join(appDir, 'settings.json');
  const existingSettings = readJsonObject(settingsPath);
  const existingPermissions = asPlainObject(existingSettings.permissions);
  const nextSettings = {
    ...existingSettings,
    ...GROUP_SETTINGS,
    permissions: {
      ...existingPermissions,
      deny: [...AGY_GROUP_DENY_RULES],
    },
  };
  writeFileSync(settingsPath, JSON.stringify(nextSettings, null, 2), 'utf8');

  // agy 会把运行状态写回 config.json，因此只增量更新声明式 deny 规则并保留其余字段。
  const configPath = join(configDir, 'config.json');
  const existingConfig = readJsonObject(configPath);
  const existingUserSettings = asPlainObject(existingConfig.userSettings);
  const existingGrants = asPlainObject(existingUserSettings.globalPermissionGrants);
  const nextConfig = {
    ...existingConfig,
    userSettings: {
      ...existingUserSettings,
      globalPermissionGrants: {
        ...existingGrants,
        deny: [...AGY_GROUP_DENY_RULES],
      },
    },
  };
  writeFileSync(configPath, JSON.stringify(nextConfig, null, 2), 'utf8');

  const hookScriptPath = join(configDir, GROUP_HOOK_SCRIPT_NAME);
  writeFileSync(hookScriptPath, buildAgyGroupPreToolHookScript(), 'utf8');

  const hooksPath = join(configDir, 'hooks.json');
  const existingHooks = readJsonObject(hooksPath);
  const hooksConfig = {
    ...existingHooks,
    'fynvra-group-guard': {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: buildAgyGroupHookCommand(hookScriptPath, execPath),
              timeout: 30,
            },
          ],
        },
      ],
    },
  };
  writeFileSync(hooksPath, JSON.stringify(hooksConfig, null, 2), 'utf8');

  return { workspaceDir, geminiDir, appDataDir };
}
