import type { McpServerEntryView } from '@shared/types/llm';
import { maskSecrets } from './secretMask';

export type McpBrand =
  | 'context7'
  | 'figma'
  | 'github'
  | 'gitlab'
  | 'feishu'
  | 'telegram'
  | 'notion'
  | 'linear'
  | 'supabase'
  | 'slack'
  | 'default';

const BRAND_PATTERNS: readonly [Exclude<McpBrand, 'default'>, RegExp][] = [
  ['context7', /context7/i],
  ['figma', /\bfigma\b/i],
  ['feishu', /feishu|\blark\b|lark[-_]?mcp|miaoda|飞书|妙搭/i],
  ['telegram', /telegram/i],
  ['notion', /\bnotion\b/i],
  ['linear', /\blinear\b/i],
  ['supabase', /supabase/i],
  ['slack', /\bslack\b/i],
  ['gitlab', /gitlab/i],
  ['github', /github/i],
];

const RUNNERS = new Set([
  'npx',
  'bunx',
  'pnpx',
  'uvx',
  'pnpm',
  'npm',
  'yarn',
  'bun',
  'uv',
  'node',
  'python',
  'python3',
  'deno',
]);

const SUBCOMMANDS = new Set(['dlx', 'exec', 'x', 'run', 'tool']);
const SKIP_VALUE_FLAGS = new Set(['--prefix', '-C', '--cwd', '--python']);
const GENERIC_ENTRY_RE = /^(?:index|server|main|cli)(?:\.[^.]+)?$/i;

/** 从 MCP 服务名称、命令与参数识别常见图标品牌，未命中时回退为 `default` */
export function detectMcpBrand(
  server: Pick<McpServerEntryView, 'name' | 'command' | 'args' | 'url'> & { id?: string }
): McpBrand {
  const nameText = [server.name, server.id].filter(Boolean).join(' ');
  const byName = BRAND_PATTERNS.find(([, pattern]) => pattern.test(nameText))?.[0];
  if (byName) return byName;

  const sourceText = [server.command, ...(server.args ?? []), server.url].filter(Boolean).join(' ');
  return BRAND_PATTERNS.find(([, pattern]) => pattern.test(sourceText))?.[0] ?? 'default';
}

function conciseUrl(rawUrl: string): string {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  try {
    const parsed = new URL(withScheme);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return maskSecrets(pathname ? `${parsed.host}${pathname}` : parsed.host);
  } catch {
    return maskSecrets(rawUrl);
  }
}

function findRunnerTarget(rawArgs: readonly string[]): string {
  const args = rawArgs.map((arg) => arg.trim()).filter(Boolean);
  let skipNext = false;
  let takeNext = false;

  for (const arg of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (takeNext) {
      return arg;
    }
    if (arg.startsWith('--package=')) {
      const value = arg.slice('--package='.length).trim();
      if (value) return value;
      continue;
    }
    if (SKIP_VALUE_FLAGS.has(arg)) {
      skipNext = true;
      continue;
    }
    if (arg === '-p' || arg === '--package' || arg === '-m') {
      takeNext = true;
      continue;
    }
    if (arg.startsWith('-')) continue;
    if (SUBCOMMANDS.has(arg.toLowerCase())) continue;
    return arg;
  }

  return '';
}

function formatTarget(target: string): string {
  const cleaned = target.replace(/@latest$/i, '');
  const norm = cleaned.replace(/\\/g, '/').replace(/\/+$/, '');
  const isScopedPkg = /^@[^/]+\/[^/]+$/.test(norm);
  if (!norm.includes('/') || isScopedPkg) {
    return maskSecrets(cleaned);
  }
  const parts = norm.split('/').filter(Boolean);
  const file = parts.at(-1) ?? norm;
  const parent = parts.at(-2);
  const formatted = GENERIC_ENTRY_RE.test(file) && parent ? `${parent}/${file}` : file;
  return maskSecrets(formatted);
}

/** 提炼 MCP 列表项的单行简短副标题（隐藏冗余包管理器开关与 URL query） */
export function mcpConciseSubtitle(
  server: Pick<McpServerEntryView, 'transport' | 'command' | 'args' | 'url'>
): string {
  const rawUrl = server.url?.trim();
  if (rawUrl) {
    return conciseUrl(rawUrl);
  }

  const rawCmd = server.command?.trim();
  if (!rawCmd) return '';
  const normCmd = rawCmd.replace(/\\/g, '/').replace(/\/+$/, '');
  const cmdBase = normCmd.slice(normCmd.lastIndexOf('/') + 1);
  const bin = cmdBase.replace(/\.(?:exe|cmd|bat|ps1)$/i, '');

  if (!RUNNERS.has(bin.toLowerCase())) {
    return maskSecrets(bin);
  }
  const target = findRunnerTarget(server.args ?? []);
  return target ? formatTarget(target) : maskSecrets(bin);
}
