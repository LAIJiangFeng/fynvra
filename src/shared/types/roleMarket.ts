// 角色市场契约 v1（ARCHITECTURE「角色市场」）：索引解析、role.json 逐条校验、角色包结构校验、视图类型与 IPC 入参解析。
// 本文件不得 import Node / Electron。
import {
  type ApprovalMode,
  isRoleMarketId,
  isRoleMarketVersion,
  isValidRoleId,
  type ThinkingLevel,
  type ToolPolicy,
} from '@fynvra/core';
import { asRecord } from '../guards';
import {
  compareSemver as compareRoleVersion,
  isMarketPluginId,
  isSafeMarketPath,
  isSha256,
  MAX_MARKET_PACKAGE_BYTES,
  MAX_MARKET_README_BYTES,
  type MarketFile,
  type MarketRevocation,
} from './pluginMarket';

/** 版本比较同插件市场的 compareSemver */
export { compareRoleVersion, isRoleMarketId, isRoleMarketVersion };

/** 单个技能目录上限 5 MB；systemPrompt 的 UTF-8 编码上限 64 KB */
export const MAX_ROLE_SKILL_BYTES = 5 * 1024 * 1024;
export const MAX_ROLE_PROMPT_BYTES = 64 * 1024;
/** 技能、MCP、插件、args 的条数上限 */
export const MAX_ROLE_LIST_ITEMS = 50;
export const ROLE_MANIFEST_FILE = 'role.json';
export const ROLE_SKILLS_DIR = 'skills';

// ---------------------------------------------------------------- 索引

export interface RoleMarketVersion {
  version: string;
  commit: string;
  changelog: string;
  publishedAt: string;
  package: MarketFile;
  readme?: MarketFile;
}

export interface RoleMarketRole {
  id: string;
  name: string;
  description: string;
  author: string;
  /** 按版本号从新到旧排序 */
  versions: RoleMarketVersion[];
}

export interface RoleMarketIndex {
  schemaVersion: 1;
  sequence: number;
  generatedAt: string;
  roles: RoleMarketRole[];
  revoked: MarketRevocation[];
}

const COMMIT = /^[0-9a-f]{40}$/i;

function isText(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max;
}

function parseFile(raw: unknown, maxSize: number): MarketFile | null {
  const record = asRecord(raw);
  if (!record) return null;
  const { path, sha256, size } = record;
  if (!isSafeMarketPath(path) || !isSha256(sha256)) return null;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0 || size > maxSize) {
    return null;
  }
  return { path, sha256, size };
}

function parseIndexVersion(raw: unknown): RoleMarketVersion | null {
  const record = asRecord(raw);
  if (!record) return null;
  const { version, commit, changelog, publishedAt } = record;
  if (!isRoleMarketVersion(version)) return null;
  if (typeof commit !== 'string' || !COMMIT.test(commit)) return null;
  if (!isText(changelog, 0, 2000) || !isText(publishedAt, 1, 64)) return null;
  const pkg = parseFile(record.package, MAX_MARKET_PACKAGE_BYTES);
  if (!pkg) return null;
  const readme =
    record.readme === undefined ? undefined : parseFile(record.readme, MAX_MARKET_README_BYTES);
  if (readme === null) return null;
  return { version, commit, changelog, publishedAt, package: pkg, ...(readme ? { readme } : {}) };
}

function parseIndexRole(raw: unknown): RoleMarketRole | null {
  const record = asRecord(raw);
  if (!record) return null;
  const { id, name, description, author } = record;
  if (!isRoleMarketId(id) || !isText(name, 1, 60) || !isText(description, 0, 1000)) return null;
  if (!isText(author, 1, 100) || !Array.isArray(record.versions)) return null;
  const versions: RoleMarketVersion[] = [];
  for (const item of record.versions) {
    const version = parseIndexVersion(item);
    if (version && !versions.some((existing) => existing.version === version.version)) {
      versions.push(version);
    }
  }
  if (versions.length === 0) return null;
  versions.sort((a, b) => compareRoleVersion(b.version, a.version));
  return { id, name, description, author, versions };
}

function parseIndexRevocation(raw: unknown): MarketRevocation | null {
  const record = asRecord(raw);
  if (!record) return null;
  const { id, versions, reason } = record;
  if (!isRoleMarketId(id) || !isText(reason, 0, 200)) return null;
  if (versions === 'all') return { id, versions, reason };
  if (!Array.isArray(versions) || !versions.every(isRoleMarketVersion)) return null;
  return { id, versions: [...versions], reason };
}

/**
 * 解析并校验 roles-index.json（契约 v1）。顶层不合法返回 null；单个角色、版本或撤回项不合法只丢弃那一项
 * （重复的 id / 版本保留第一个），做法同 parseMarketIndex。
 */
export function parseRoleIndex(raw: unknown): RoleMarketIndex | null {
  const record = asRecord(raw);
  if (record?.schemaVersion !== 1) return null;
  const { sequence, generatedAt, roles, revoked } = record;
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence <= 0) return null;
  if (!isText(generatedAt, 1, 64)) return null;
  if (!Array.isArray(roles) || !Array.isArray(revoked)) return null;
  const parsed: RoleMarketRole[] = [];
  for (const item of roles) {
    const role = parseIndexRole(item);
    if (role && !parsed.some((existing) => existing.id === role.id)) parsed.push(role);
  }
  return {
    schemaVersion: 1,
    sequence,
    generatedAt,
    roles: parsed,
    revoked: revoked.flatMap((item) => parseIndexRevocation(item) ?? []),
  };
}

/** 某角色的某版本是否被撤回；返回撤回原因，没有撤回时 null */
export function roleRevocationOf(
  index: RoleMarketIndex,
  id: string,
  version: string
): string | null {
  for (const item of index.revoked) {
    if (item.id !== id) continue;
    if (item.versions === 'all' || item.versions.includes(version)) return item.reason;
  }
  return null;
}

/** 最新的未撤回版本 */
export function latestRoleVersion(
  index: RoleMarketIndex,
  role: RoleMarketRole
): RoleMarketVersion | undefined {
  return role.versions.find(
    (version) => roleRevocationOf(index, role.id, version.version) === null
  );
}

// ---------------------------------------------------------------- role.json

export type RoleMarketMcpServer =
  | { name: string; transport: 'stdio'; command: 'npx' | 'uvx'; args: string[]; envKeys: string[] }
  | { name: string; transport: 'http' | 'sse'; url: string; headerKeys: string[] };

export interface RoleManifest {
  schemaVersion: 1;
  id: string;
  version: string;
  name: string;
  description: string;
  author: string;
  changelog: string;
  role: {
    systemPrompt?: string;
    tools: ToolPolicy;
    approvalMode: ApprovalMode;
    model?: { modelId: string; thinking?: ThinkingLevel };
    skills: string[];
    mcpServers: RoleMarketMcpServer[];
    plugins: Array<{ source: string }>;
  };
}

/** 一条校验失败：field 是字段路径（如 `role.mcpServers[0].args[1]`），reason 是原因 */
export interface RoleManifestIssue {
  field: string;
  reason: string;
}

export type RoleManifestResult =
  | { ok: true; manifest: RoleManifest }
  | { ok: false; issues: RoleManifestIssue[] };

const TOOL_POLICIES: readonly ToolPolicy[] = ['all', 'readonly', 'orchestrator'];
const APPROVAL_MODES: readonly ApprovalMode[] = ['supervised', 'auto-edits', 'full'];
const STANDARD_THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_THINKING = /^effort:[a-z][a-z0-9+._-]{0,31}$/;
const SKILL_DIR = /^[A-Za-z0-9._-]{1,64}$/;
const SECRET_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 契约要求 MCP 名称不含控制字符，匹配它们正是用途
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const NPM_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const NPM_RANGE = /^[A-Za-z0-9._~^*<>=+-]{1,64}$/;

export function isRoleSkillDir(value: unknown): value is string {
  return typeof value === 'string' && SKILL_DIR.test(value) && value !== '.' && value !== '..';
}

export function isRoleSecretKey(value: unknown): value is string {
  return typeof value === 'string' && SECRET_KEY.test(value);
}

/** 本机路径：以 . / \ ~ 开头、含盘符（如 C: 或 --x=C:\a）、或以 file: 开头（与注册表侧 isLocalPath 一致） */
export function isLocalPathArg(arg: string): boolean {
  return (
    /^[./\\~]/.test(arg) || /(^|[^A-Za-z0-9])[A-Za-z]:([\\/]|$)/.test(arg) || /^file:/i.test(arg)
  );
}

function isHttpsUrl(value: unknown): value is string {
  if (!isText(value, 9, 500) || !value.startsWith('https://')) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/** role.plugins[].source：`market:<id>`、`npm:<包名>[@<版本或标签>]`、`git:https://…[#ref]` */
export function isRolePluginSource(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.startsWith('market:')) return isMarketPluginId(value.slice(7));
  if (value.startsWith('npm:')) {
    const spec = value.slice(4);
    // 带 scope 的包名以 @ 开头，版本分隔符是第一个字符之后的 @
    const at = spec.indexOf('@', 1);
    const name = at === -1 ? spec : spec.slice(0, at);
    if (name.length > 214 || !NPM_NAME.test(name)) return false;
    return at === -1 || NPM_RANGE.test(spec.slice(at + 1));
  }
  if (value.startsWith('git:')) return isHttpsUrl(value.slice(4));
  return false;
}

class Issues {
  readonly list: RoleManifestIssue[] = [];
  add(field: string, reason: string): void {
    this.list.push({ field, reason });
  }
}

function has(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key) && record[key] !== undefined;
}

function checkText(
  issues: Issues,
  record: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  prefix = ''
): string {
  const value = record[key];
  if (!isText(value, min, max)) {
    issues.add(`${prefix}${key}`, `must be a string of ${min}-${max} characters`);
    return '';
  }
  return value;
}

/** 键名数组：每项匹配键名规则，同一服务器内不重复 */
function checkKeys(issues: Issues, value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    issues.add(field, 'must be an array of key names');
    return [];
  }
  const keys: string[] = [];
  value.forEach((key, i) => {
    if (!isRoleSecretKey(key)) issues.add(`${field}[${i}]`, 'invalid key name');
    else if (keys.includes(key)) issues.add(`${field}[${i}]`, 'duplicate key name');
    else keys.push(key);
  });
  return keys;
}

function checkMcpServer(
  issues: Issues,
  raw: unknown,
  field: string,
  names: Set<string>
): RoleMarketMcpServer | null {
  const record = asRecord(raw);
  if (!record) {
    issues.add(field, 'must be an object');
    return null;
  }
  const before = issues.list.length;
  const { name, transport } = record;
  if (!isText(name, 1, 64) || CONTROL_CHARS.test(name)) {
    issues.add(`${field}.name`, 'must be 1-64 characters without control characters');
  } else if (names.has(name)) {
    issues.add(`${field}.name`, 'duplicate server name');
  } else {
    names.add(name);
  }
  // 只写键名，不写值
  if (has(record, 'env')) issues.add(`${field}.env`, 'values are not allowed; use envKeys');
  if (has(record, 'headers')) {
    issues.add(`${field}.headers`, 'values are not allowed; use headerKeys');
  }
  if (transport === 'stdio') {
    for (const key of ['url', 'headerKeys']) {
      if (has(record, key)) issues.add(`${field}.${key}`, 'not allowed for stdio');
    }
    const { command, args } = record;
    if (command !== 'npx' && command !== 'uvx') {
      issues.add(`${field}.command`, "must be 'npx' or 'uvx'");
    }
    const parsedArgs: string[] = [];
    if (args !== undefined && !Array.isArray(args)) {
      issues.add(`${field}.args`, 'must be an array of strings');
    } else if (Array.isArray(args)) {
      if (args.length > MAX_ROLE_LIST_ITEMS) {
        issues.add(`${field}.args`, `at most ${MAX_ROLE_LIST_ITEMS} items`);
      }
      args.forEach((arg, i) => {
        if (!isText(arg, 0, 500))
          issues.add(`${field}.args[${i}]`, 'must be a string up to 500 characters');
        else if (isLocalPathArg(arg))
          issues.add(`${field}.args[${i}]`, 'local paths are not allowed');
        else parsedArgs.push(arg);
      });
    }
    const envKeys = checkKeys(issues, record.envKeys, `${field}.envKeys`);
    if (issues.list.length > before) return null;
    return {
      name: name as string,
      transport: 'stdio',
      command: command as 'npx' | 'uvx',
      args: parsedArgs,
      envKeys,
    };
  }
  if (transport === 'http' || transport === 'sse') {
    for (const key of ['command', 'args', 'envKeys']) {
      if (has(record, key)) issues.add(`${field}.${key}`, `not allowed for ${transport}`);
    }
    if (!isHttpsUrl(record.url)) {
      issues.add(`${field}.url`, 'must be an https:// URL up to 500 characters');
    }
    const headerKeys = checkKeys(issues, record.headerKeys, `${field}.headerKeys`);
    if (issues.list.length > before) return null;
    return { name: name as string, transport, url: record.url as string, headerKeys };
  }
  issues.add(`${field}.transport`, "must be 'stdio', 'http' or 'sse'");
  return null;
}

function checkList<T>(
  issues: Issues,
  value: unknown,
  field: string,
  each: (item: unknown, itemField: string) => T | null
): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    issues.add(field, 'must be an array');
    return [];
  }
  if (value.length > MAX_ROLE_LIST_ITEMS) issues.add(field, `at most ${MAX_ROLE_LIST_ITEMS} items`);
  return value.flatMap((item, i) => each(item, `${field}[${i}]`) ?? []);
}

/**
 * 校验 role.json（契约 v1），逐条返回失败原因。未知字段忽略；但作者本机的角色 id、instructionFileId、
 * providerId 和 env / header 的值属于「不允许出现的内容」，单独报出来。
 */
export function validateRoleManifest(raw: unknown): RoleManifestResult {
  const issues = new Issues();
  const record = asRecord(raw);
  if (!record) return { ok: false, issues: [{ field: '', reason: 'must be an object' }] };
  if (record.schemaVersion !== 1) issues.add('schemaVersion', 'must be 1');
  if (!isRoleMarketId(record.id)) issues.add('id', 'must be a role market id');
  if (!isRoleMarketVersion(record.version)) issues.add('version', 'must be x.y.z[-pre]');
  const name = checkText(issues, record, 'name', 1, 60);
  // description / changelog 可选，缺省当空串（与注册表一致）
  const description =
    record.description === undefined ? '' : checkText(issues, record, 'description', 0, 1000);
  const author = checkText(issues, record, 'author', 1, 100);
  // 全是空白的 name / author 会在保存角色时被 parseRole 拒绝，提前在这里拦下
  if (name !== '' && name.trim() === '') issues.add('name', 'must not be blank');
  if (author !== '' && author.trim() === '') {
    issues.add('author', 'must not be blank');
  }
  const changelog =
    record.changelog === undefined ? '' : checkText(issues, record, 'changelog', 0, 2000);

  const role = asRecord(record.role);
  if (!role) {
    issues.add('role', 'must be an object');
    return { ok: false, issues: issues.list };
  }
  for (const key of ['id', 'instructionFileId', 'providerId']) {
    if (has(role, key)) issues.add(`role.${key}`, 'not allowed');
  }
  const { systemPrompt, tools, approvalMode } = role;
  if (
    systemPrompt !== undefined &&
    (typeof systemPrompt !== 'string' ||
      new TextEncoder().encode(systemPrompt).length > MAX_ROLE_PROMPT_BYTES)
  ) {
    issues.add('role.systemPrompt', 'must be a string up to 64 KB (UTF-8)');
  }
  if (!TOOL_POLICIES.includes(tools as ToolPolicy)) {
    issues.add('role.tools', "must be 'all', 'readonly' or 'orchestrator'");
  }
  if (!APPROVAL_MODES.includes(approvalMode as ApprovalMode)) {
    issues.add('role.approvalMode', "must be 'supervised', 'auto-edits' or 'full'");
  }
  let model: RoleManifest['role']['model'];
  if (role.model !== undefined) {
    const raw = asRecord(role.model);
    if (!raw) {
      issues.add('role.model', 'must be an object');
    } else {
      if (has(raw, 'providerId')) issues.add('role.model.providerId', 'not allowed');
      const modelId = checkText(issues, raw, 'modelId', 1, 200, 'role.model.');
      const { thinking } = raw;
      const thinkingOk =
        thinking === undefined ||
        (typeof thinking === 'string' &&
          (STANDARD_THINKING.includes(thinking) || EFFORT_THINKING.test(thinking)));
      if (!thinkingOk) issues.add('role.model.thinking', 'invalid thinking level');
      if (modelId && thinkingOk) {
        model = {
          modelId,
          ...(thinking === undefined ? {} : { thinking: thinking as ThinkingLevel }),
        };
      }
    }
  }
  const skillNames = new Set<string>();
  const skills = checkList(issues, role.skills, 'role.skills', (item, field) => {
    if (!isRoleSkillDir(item)) {
      issues.add(field, 'invalid skill directory name');
      return null;
    }
    if (skillNames.has(item)) {
      issues.add(field, 'duplicate skill');
      return null;
    }
    skillNames.add(item);
    return item;
  });
  const serverNames = new Set<string>();
  const mcpServers = checkList(issues, role.mcpServers, 'role.mcpServers', (item, field) =>
    checkMcpServer(issues, item, field, serverNames)
  );
  const sources = new Set<string>();
  const plugins = checkList(issues, role.plugins, 'role.plugins', (item, field) => {
    const source = asRecord(item)?.source;
    if (!isRolePluginSource(source)) {
      issues.add(
        `${field}.source`,
        'must be market:<id>, npm:<package>[@<version>] or git:https://…'
      );
      return null;
    }
    if (sources.has(source)) {
      issues.add(`${field}.source`, 'duplicate plugin source');
      return null;
    }
    sources.add(source);
    return { source };
  });

  if (issues.list.length > 0) return { ok: false, issues: issues.list };
  return {
    ok: true,
    manifest: {
      schemaVersion: 1,
      id: record.id as string,
      version: record.version as string,
      name,
      description,
      author,
      changelog,
      role: {
        ...(typeof systemPrompt === 'string' ? { systemPrompt } : {}),
        tools: tools as ToolPolicy,
        approvalMode: approvalMode as ApprovalMode,
        ...(model ? { model } : {}),
        skills,
        mcpServers,
        plugins,
      },
    },
  };
}

/** 逐条原因拼成一行，用在错误提示里 */
export function formatRoleManifestIssues(issues: readonly RoleManifestIssue[]): string {
  return issues
    .map((issue) => (issue.field ? `${issue.field}: ${issue.reason}` : issue.reason))
    .join('; ');
}

// ---------------------------------------------------------------- 角色包结构

// biome-ignore lint/suspicious/noControlCharactersInRegex: 文件名不许含控制字符，匹配它们正是用途
const BAD_NAME_CHARS = /[\\:*?"<>|\u0000-\u001f\u007f]/;
const RESERVED_NAME = /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i;

/** 不分大小写比较包内路径的键：NFC 规整后转大写（与注册表一致，σ / ς、NFC / NFD 也算重名） */
export function rolePackagePathKey(path: string): string {
  return path.normalize('NFC').toUpperCase();
}

/**
 * 包内的文件名 / 目录名在各平台都能落盘：非空，不含 `\ : * ? " < > |` 与控制字符，不是 Windows 保留名，
 * 不以 `.` 或空格结尾（`.`、`..` 也因此被拒）。
 */
export function isPortableFileName(name: string): boolean {
  return (
    name !== '' && !BAD_NAME_CHARS.test(name) && !RESERVED_NAME.test(name) && !/[. ]$/.test(name)
  );
}

/** 角色包里的一个条目：segments 是路径段，size 为 null 表示目录 */
export interface RolePackageEntry {
  segments: readonly string[];
  size: number | null;
}

/**
 * 角色包结构校验（契约 v1）：根目录只有 role.json 和 `skills/<目录>/…`；`skills/` 下的目录与
 * manifest.role.skills 一一对应，每个都有 SKILL.md，单个目录总大小不超过 5 MB；每段名字都要
 * {@link isPortableFileName}，整个包里的路径不分大小写也不能重名。
 */
export function validateRolePackage(
  skills: readonly string[],
  entries: readonly RolePackageEntry[]
): RoleManifestIssue[] {
  const issues = new Issues();
  const sizes = new Map<string, number>();
  const withManifest = new Set<string>();
  const seen = new Set<string>();
  let hasManifest = false;
  for (const entry of entries) {
    const [first, dir, ...rest] = entry.segments;
    const path = entry.segments.join('/');
    if (!entry.segments.every(isPortableFileName)) {
      issues.add(path, 'invalid file or directory name');
      continue;
    }
    const key = rolePackagePathKey(path);
    if (seen.has(key)) {
      issues.add(path, 'duplicate path (case-insensitive)');
      continue;
    }
    seen.add(key);
    if (entry.segments.length === 1 && first === ROLE_MANIFEST_FILE && entry.size !== null) {
      hasManifest = true;
      continue;
    }
    if (first !== ROLE_SKILLS_DIR || (dir === undefined && entry.size !== null)) {
      issues.add(path, 'unexpected file in package root');
      continue;
    }
    if (dir === undefined) continue;
    if (!skills.includes(dir)) {
      issues.add(path, 'skill directory not listed in role.skills');
      continue;
    }
    if (rest.length === 0 && entry.size !== null) {
      issues.add(path, 'skills/<dir> must be a directory');
      continue;
    }
    sizes.set(dir, (sizes.get(dir) ?? 0) + (entry.size ?? 0));
    if (rest.length === 1 && rest[0] === 'SKILL.md' && entry.size !== null) withManifest.add(dir);
  }
  if (!hasManifest) issues.add(ROLE_MANIFEST_FILE, 'missing');
  for (const dir of skills) {
    if (!withManifest.has(dir)) issues.add(`skills/${dir}/SKILL.md`, 'missing');
    if ((sizes.get(dir) ?? 0) > MAX_ROLE_SKILL_BYTES)
      issues.add(`skills/${dir}`, 'larger than 5 MB');
  }
  return issues.list;
}

// ---------------------------------------------------------------- 视图（Renderer 用）

export interface RoleMarketRoleView {
  id: string;
  name: string;
  description: string;
  author: string;
  /** 最新的、未撤回的版本；没有可用版本时缺省 */
  latest?: {
    version: string;
    changelog: string;
    publishedAt: string;
    size: number;
    hasReadme: boolean;
  };
  /** 本机已安装（按 Role.market.id 匹配） */
  installed?: { roleId: string; version: string };
  updateAvailable: boolean;
  /** 已安装的版本被撤回时才有 */
  revoked?: { reason: string };
}

export interface RoleMarketStateView {
  /** false = 没配公钥：不发任何网络请求 */
  configured: boolean;
  fetchedAt?: number;
  /** 上次刷新失败的错误（同插件市场） */
  error?: string;
  sequence?: number;
  roles: RoleMarketRoleView[];
}

export type RoleMarketMcpPreview =
  | {
      name: string;
      transport: 'stdio';
      command: 'npx' | 'uvx';
      args: string[];
      envKeys: string[];
      reuse: boolean;
    }
  | { name: string; transport: 'http' | 'sse'; url: string; headerKeys: string[]; reuse: boolean };

export interface RoleInstallPreview {
  marketId: string;
  version: string;
  name: string;
  description: string;
  author: string;
  changelog: string;
  /** 没有时为空串 */
  systemPrompt: string;
  tools: ToolPolicy;
  approvalMode: ApprovalMode;
  /** matched = 本机有同 modelId 的模型 */
  model?: { modelId: string; thinking?: ThinkingLevel; matched: boolean };
  skills: Array<{ name: string; size: number }>;
  /** reuse = 本机已有 mcpDedupeKey 相同的服务器，会直接复用 */
  mcpServers: RoleMarketMcpPreview[];
  /** reuse = 本机已装同来源插件 */
  plugins: Array<{ source: string; reuse: boolean }>;
  /** 本机已装同一市场 id 时才有：这次是更新 */
  update?: { roleId: string; fromVersion: string };
}

export interface RoleMarketInstallInput {
  marketId: string;
  version: string;
  /** 本机角色 id；更新时必须等于已安装角色的 id */
  roleId: string;
  /** 只给需要新建的 MCP：键是 mcpServers[].name，值是 { 键名: 值 }（stdio 是 env，http / sse 是 header）；空值不写入 */
  secrets: Record<string, Record<string, string>>;
}

export type RoleInstallStep = 'download' | 'verify' | 'skills' | 'mcp' | 'plugins' | 'role';

// ---------------------------------------------------------------- IPC 入参

/** secrets 的总量上限：单个值 8 KB，全部值合计 256 KB */
export const MAX_ROLE_SECRET_VALUE_LENGTH = 8 * 1024;
export const MAX_ROLE_SECRETS_TOTAL_LENGTH = 256 * 1024;

function onlyKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(record).every((key) => keys.includes(key));
}

/** `roles:market-refresh` 入参：undefined、`{}` 或 `{ force: boolean }` */
export function parseRoleMarketRefreshInput(raw: unknown): { force: boolean } | null {
  if (raw === undefined) return { force: false };
  const record = asRecord(raw);
  if (!record || !onlyKeys(record, ['force'])) return null;
  if (record.force !== undefined && typeof record.force !== 'boolean') return null;
  return { force: record.force === true };
}

/** `roles:market-readme` / `roles:market-prepare` 入参：`{ marketId, version }`，拒绝多余键 */
export function parseRoleMarketVersionInput(
  raw: unknown
): { marketId: string; version: string } | null {
  const record = asRecord(raw);
  if (!record || !onlyKeys(record, ['marketId', 'version'])) return null;
  const { marketId, version } = record;
  return isRoleMarketId(marketId) && isRoleMarketVersion(version) ? { marketId, version } : null;
}

/** `roles:market-install` 入参：拒绝多余键；secrets 限制条数、键名、单值长度和总量 */
export function parseRoleMarketInstallInput(raw: unknown): RoleMarketInstallInput | null {
  const record = asRecord(raw);
  if (!record || !onlyKeys(record, ['marketId', 'version', 'roleId', 'secrets'])) return null;
  const { marketId, version, roleId } = record;
  if (!isRoleMarketId(marketId) || !isRoleMarketVersion(version) || !isValidRoleId(roleId)) {
    return null;
  }
  const rawSecrets = asRecord(record.secrets);
  if (!rawSecrets) return null;
  const servers = Object.entries(rawSecrets);
  if (servers.length > MAX_ROLE_LIST_ITEMS) return null;
  // 用 Object.fromEntries 建对象：`__proto__` 之类的键只会成为自有属性，不会改原型
  const secrets: Array<[string, Record<string, string>]> = [];
  let total = 0;
  for (const [server, rawValues] of servers) {
    if (!isText(server, 1, 64) || CONTROL_CHARS.test(server)) return null;
    const values = asRecord(rawValues);
    if (!values) return null;
    const entries = Object.entries(values);
    if (entries.length > MAX_ROLE_LIST_ITEMS) return null;
    const parsed: Array<[string, string]> = [];
    for (const [key, value] of entries) {
      if (!isRoleSecretKey(key) || typeof value !== 'string') return null;
      if (value.length > MAX_ROLE_SECRET_VALUE_LENGTH) return null;
      total += value.length;
      if (total > MAX_ROLE_SECRETS_TOTAL_LENGTH) return null;
      parsed.push([key, value]);
    }
    secrets.push([server, Object.fromEntries(parsed)]);
  }
  return { marketId, version, roleId, secrets: Object.fromEntries(secrets) };
}

// ---------------------------------------------------------------- 发布（作者侧）

/** 更新说明上限（同 role.json 的 changelog） */
export const MAX_ROLE_CHANGELOG_LENGTH = 2000;

/** 可发布检查的失败项；英文 reason 不出 Main，界面按 code 本地化 */
export type RolePublishIssueCode =
  | 'builtin'
  | 'skillMissing'
  | 'skillDirMissing'
  | 'skillNoManifest'
  | 'skillTooLarge'
  /** 符号链接或非普通文件 */
  | 'skillSymlink'
  /** 文件名不合规（见 isPortableFileName） */
  | 'skillBadName'
  | 'skillCaseConflict'
  /** 合计超过包上限或条目数上限 */
  | 'packageTooLarge'
  | 'mcpMissing'
  /** stdio 命令不是 npx / uvx */
  | 'mcpCommand'
  | 'mcpLocalPath'
  | 'mcpNotHttps'
  | 'mcpInvalid'
  | 'pluginMissing'
  | 'pluginLocal'
  | 'pluginSource'
  | 'nameInvalid'
  | 'descriptionInvalid'
  | 'promptTooLarge'
  | 'modelInvalid'
  | 'tooMany'
  /** 技能里有常见的密钥文件名（.env、*.pem、id_rsa、.npmrc…），detail 是相对路径 */
  | 'secretFile'
  /** 发布内容里可能有密钥；detail 是位置（`role.json`、`skills/…` 或 `PR`），不带命中的值 */
  | 'secretContent'
  /** 发布内容里有本机路径、主机名等本机信息；detail 同上 */
  | 'localInfo'
  /** MCP 地址、参数或 git 插件来源的 URL 带账号密码；ref 是 MCP 或插件名 */
  | 'urlCredentials'
  /** 兜底：契约校验没通过的字段，detail 是字段路径 */
  | 'field';

/** ref：技能名、MCP 名、插件名或缺失的 id；detail：出问题的相对路径、参数或字段路径 */
export interface RolePublishIssue {
  code: RolePublishIssueCode;
  ref?: string;
  detail?: string;
}

export interface RolePublishPreview {
  /** `role.json`、`skills/<目录>/<相对路径>` */
  files: Array<{ path: string; size: number }>;
  totalSize: number;
  tools: ToolPolicy;
  approvalMode: ApprovalMode;
  model?: { modelId: string; thinking?: ThinkingLevel };
  /** 完整命令、参数或地址，以及键名 */
  mcpServers: RoleMarketMcpServer[];
  /** 契约来源串 */
  plugins: string[];
  skills: Array<{ dir: string; name: string; size: number }>;
  /** 角色设了指令文件，但不发布 */
  instructionFileDropped: boolean;
}

/** 市场索引里可用于关联发布的角色摘要 */
export interface RolePublishMarketRole {
  id: string;
  name: string;
  version: string;
  author: string;
}

export interface RolePublishCheck {
  /** false：对话框提示「注册表仓库未配置」，禁用提交 */
  repositoryConfigured: boolean;
  name: string;
  /** 来自 Role.market */
  market?: { id: string; version: string };
  /** 本机未关联市场时：索引里名称相同的已上架角色（去首尾空白、不分大小写） */
  sameNameMarket?: RolePublishMarketRole[];
  /** 为空表示可以发布 */
  issues: RolePublishIssue[];
  /** 只在 issues 为空时有 */
  preview?: RolePublishPreview;
  /** 只在 issues 为空时有：确认内容的摘要，发布时原样传回，Main 重算不一致就拒绝 */
  digest?: string;
}

export interface RolePublishInput {
  roleId: string;
  version: string;
  changelog: string;
  /** true：生成新的市场 id，作为新角色发布 */
  asNew: boolean;
  /** 本机角色未关联市场时：指定要更新的已有市场角色 id */
  linkMarketId?: string;
  /** 可发布检查返回的 digest（64 位小写 hex） */
  digest: string;
}

export type RolePublishStep =
  | 'check'
  | 'gh'
  | 'fork'
  | 'clone'
  | 'write'
  | 'commit'
  | 'push'
  | 'pr';

/** 发布失败的错误码（文案已在 Main 本地化，码给界面和测试分支用） */
export type RolePublishErrorCode =
  | 'notConfigured'
  | 'ghMissing'
  | 'ghLoggedOut'
  | 'contentChanged'
  | 'linkNotFound'
  | 'otherAuthor'
  | 'unsafeClone'
  | 'notFork'
  | 'prExists'
  | 'manifestInvalid'
  | 'notAFile';

export type RolePublishOutcome =
  | {
      ok: true;
      url: string;
      market: { id: string; version: string };
      /** PR 已开好，但写回本机角色的 market 失败 */
      warning?: string;
    }
  | {
      ok: false;
      error: string;
      step?: RolePublishStep;
      code?: RolePublishErrorCode;
      issues?: RolePublishIssue[];
    };

/** 默认版本号：上次版本的补丁号加 1；第一次发布为 1.0.0 */
export function nextRoleVersion(previous?: string): string {
  const match = previous ? /^(\d+)\.(\d+)\.(\d+)/.exec(previous) : null;
  if (!match) return '1.0.0';
  return `${match[1]}.${match[2]}.${(BigInt(match[3] ?? '0') + 1n).toString()}`;
}

/** 版本号检查：格式不对为 invalid；有上一版时必须比它新 */
export function rolePublishVersionError(
  version: string,
  previous?: string
): 'invalid' | 'notNewer' | null {
  if (!isRoleMarketVersion(version)) return 'invalid';
  if (previous !== undefined && compareRoleVersion(version, previous) <= 0) return 'notNewer';
  return null;
}

/** 技能目录名：不合规字符换成 `-`，去掉首尾的 `-` 与结尾的 `.`，保留名加前缀；规整后为空时用 `skill` */
export function roleSkillDirName(base: string): string {
  let name = base
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/[.-]+$/, '');
  if (name === '') name = 'skill';
  if (RESERVED_NAME.test(name)) name = `skill-${name}`.slice(0, 64).replace(/\.+$/, '');
  return name;
}

/** 一组技能目录名：逐个规整，不分大小写重名时加 `-2`、`-3`… */
export function roleSkillDirNames(bases: readonly string[]): string[] {
  const used = new Set<string>();
  return bases.map((base) => {
    const name = roleSkillDirName(base);
    let candidate = name;
    for (let n = 2; used.has(candidate.toLowerCase()); n += 1) {
      const suffix = `-${n}`;
      candidate = `${name.slice(0, 64 - suffix.length)}${suffix}`;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

/** `roles:market-publish-check` 入参：`{ roleId }`，拒绝多余键 */
export function parseRolePublishCheckInput(raw: unknown): { roleId: string } | null {
  const record = asRecord(raw);
  if (!record || !onlyKeys(record, ['roleId'])) return null;
  return isValidRoleId(record.roleId) ? { roleId: record.roleId } : null;
}

/** `roles:market-publish` 入参：`{ roleId, version, changelog, asNew, linkMarketId?, digest }`，拒绝多余键 */
export function parseRolePublishInput(raw: unknown): RolePublishInput | null {
  const record = asRecord(raw);
  if (
    !record ||
    !onlyKeys(record, ['roleId', 'version', 'changelog', 'asNew', 'linkMarketId', 'digest'])
  ) {
    return null;
  }
  const { roleId, version, changelog, asNew, linkMarketId, digest } = record;
  if (!isValidRoleId(roleId) || !isRoleMarketVersion(version)) return null;
  if (!isText(changelog, 0, MAX_ROLE_CHANGELOG_LENGTH) || typeof asNew !== 'boolean') return null;
  if (linkMarketId !== undefined && !isRoleMarketId(linkMarketId)) return null;
  if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return null;
  return {
    roleId,
    version,
    changelog,
    asNew,
    ...(linkMarketId !== undefined ? { linkMarketId } : {}),
    digest,
  };
}
