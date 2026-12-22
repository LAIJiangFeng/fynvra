import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AGY_MCP_SERVER_NAME } from '@shared/agy/constants';

export const AGY_GROUP_APP_DATA_DIR = 'antigravity-cli';
const GROUP_HOOK_SCRIPT_NAME = 'group-pre-tool-hook.cjs';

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
 * - `gemini/` 作为 `--gemini-dir`，写入禁用自动放行的 `settings.json` 与拦截全部内置工具的 `PreToolUse` hook。
 */
export function ensureAgyGroupEnvironment(
  agentDir: string,
  sessionId: string,
  execPath = process.execPath
): AgyGroupEnvironment {
  const groupRoot = resolve(agentDir, 'agy-group');
  const rawSafe = sessionId.replace(/[^A-Za-z0-9._-]+/g, '_');
  const safeId = rawSafe && rawSafe !== '.' && rawSafe !== '..' ? rawSafe : 'group-session';
  const sessionBase = resolve(groupRoot, safeId);
  const rel = relative(groupRoot, sessionBase);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Invalid agy group session directory for ${sessionId}`);
  }

  const workspaceDir = join(sessionBase, 'workspace');
  const geminiDir = join(sessionBase, 'gemini');
  const appDataDir = AGY_GROUP_APP_DATA_DIR;
  const appDir = join(geminiDir, appDataDir);
  const configDir = join(geminiDir, 'config');

  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(appDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  writeFileSync(join(appDir, 'settings.json'), JSON.stringify(GROUP_SETTINGS, null, 2), 'utf8');

  const hookScriptPath = join(configDir, GROUP_HOOK_SCRIPT_NAME);
  writeFileSync(hookScriptPath, buildAgyGroupPreToolHookScript(), 'utf8');

  const hooksConfig = {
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
  writeFileSync(join(configDir, 'hooks.json'), JSON.stringify(hooksConfig, null, 2), 'utf8');

  return { workspaceDir, geminiDir, appDataDir };
}
