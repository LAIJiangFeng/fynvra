// 「发布到市场」（ARCHITECTURE「角色市场 · 发布」）：用本机角色及其引用的技能、MCP、插件生成将要发布的 role.json
// 和文件列表，按契约 v1 做可发布检查；通过后经 rolePublishGit 向注册表仓库开 PR，成功后把 market 写回本机角色。
// 原样发布：提示词、工具策略、审批档位不改不降。发布内容里不出现 env / header 的值、本机路径、providerId、本机角色 id。
import { createHash, randomBytes } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isBuiltinRoleId, type Role, type RoleStore } from '@fynvra/core';
import type { SkillEntry } from '@shared/types/llm';
import type { PluginEntry } from '@shared/types/plugins';
import {
  isLocalPathArg,
  isPortableFileName,
  isRolePluginSource,
  isRoleSecretKey,
  MAX_ROLE_SKILL_BYTES,
  nextRoleVersion,
  ROLE_MANIFEST_FILE,
  ROLE_SKILLS_DIR,
  type RoleManifest,
  type RoleMarketMcpServer,
  type RolePublishCheck,
  type RolePublishInput,
  type RolePublishIssue,
  type RolePublishMarketRole,
  type RolePublishOutcome,
  type RolePublishPreview,
  rolePackagePathKey,
  rolePublishVersionError,
  roleSkillDirNames,
  validateRoleManifest,
  validateRolePackage,
} from '@shared/types/roleMarket';
import { translate } from '../../i18n';
import type { StoredMcpServer } from '../mcp/mcpRegistry';
import { errorCode, MAX_UNZIPPED_BYTES, MAX_ZIP_ENTRIES } from '../plugins/market';
import { toSlug } from '../providers/jsonRegistry';
import { findLocalInfo, type LocalInfoContext, scanSecrets } from '../secrets';
import { contractGitSource } from './roleMarket';
import {
  isRoleRegistryRepository,
  type RolePublishExec,
  RolePublishWriteError,
  submitRolePullRequest,
} from './rolePublishGit';

/** 检查阶段 role.json 里还不知道的作者（gh 登录名），先用占位 */
const PENDING_AUTHOR = 'author';

/** 市场 id：`<名称 slug>-<6 位 hex>`，名称规整后为空（如纯中文）时用 `role`，总长 ≤ 64 */
export function generateRoleMarketId(name: string, hex: string): string {
  return `${toSlug(name, 'role').slice(0, 57).replace(/-+$/, '')}-${hex}`;
}

/** 文本里有带账号密码的 URL（`scheme://user[:pass]@…`） */
export function hasUrlCredentials(text: string): boolean {
  return /[a-z][a-z0-9+.-]*:\/\/[^/\s?#@]*@/i.test(text);
}

const SECRET_FILE_NAMES = new Set([
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
]);

/** 常见的密钥文件名：.env / .env.*（.example、.sample、.template 结尾的放行）、证书私钥、ssh 私钥、包管理器凭据 */
export function isSecretFileName(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === '.env') return true;
  if (lower.startsWith('.env.')) return !/\.(example|sample|template)$/.test(lower);
  return /\.(pem|key|p12|pfx)$/.test(lower) || SECRET_FILE_NAMES.has(lower);
}

/** 推送闸门（ARCHITECTURE §7.14）：已知密钥和本机信息 */
export interface RolePublishGate {
  known: readonly string[];
  local: LocalInfoContext;
}

/** 一段将要公开的文本过闸门；只报位置，不带命中的值。用户名不查（同 pushGateError，避免误报） */
export function gateIssues(
  text: string,
  location: string,
  gate: RolePublishGate
): RolePublishIssue[] {
  const issues: RolePublishIssue[] = [];
  if (scanSecrets(text, gate.known).hit) issues.push({ code: 'secretContent', detail: location });
  if (findLocalInfo(text, { ...gate.local, userName: undefined }).hit) {
    issues.push({ code: 'localInfo', detail: location });
  }
  return issues;
}

/** 插件 → 契约来源：市场插件 `market:<id>`，npm 原样，git 转成 `git:https://…[#ref]`；本地插件不能发布 */
export function contractPluginSource(
  entry: Pick<PluginEntry, 'kind' | 'source' | 'market'>
):
  | { ok: true; source: string }
  | { ok: false; code: 'pluginLocal' | 'pluginSource' | 'urlCredentials' } {
  if (entry.kind === 'local') return { ok: false, code: 'pluginLocal' };
  if (hasUrlCredentials(entry.source)) return { ok: false, code: 'urlCredentials' };
  const source =
    entry.kind === 'market'
      ? entry.market
        ? `market:${entry.market.id}`
        : null
      : entry.kind === 'git'
        ? contractGitSource(entry.source)
        : entry.source;
  return source !== null && isRolePluginSource(source)
    ? { ok: true, source }
    : { ok: false, code: 'pluginSource' };
}

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

/** MCP → 契约：保留名称、传输、命令、参数、地址；env / header 只取键名 */
export function contractMcpServer(
  server: StoredMcpServer
): { ok: true; server: RoleMarketMcpServer } | { ok: false; issues: RolePublishIssue[] } {
  const ref = server.name;
  const issues: RolePublishIssue[] = [];
  if (server.transport === 'stdio') {
    const command = server.command ?? '';
    if (command !== 'npx' && command !== 'uvx') {
      issues.push({ code: 'mcpCommand', ref, detail: command });
    }
    const args = server.args ?? [];
    for (const arg of args) {
      if (isLocalPathArg(arg)) issues.push({ code: 'mcpLocalPath', ref, detail: arg });
      // 参数本身就是密钥，不进 detail
      else if (hasUrlCredentials(arg)) issues.push({ code: 'urlCredentials', ref });
    }
    const envKeys = Object.keys(server.env ?? {});
    for (const key of envKeys) {
      if (!isRoleSecretKey(key)) issues.push({ code: 'mcpInvalid', ref, detail: key });
    }
    if (issues.length > 0) return { ok: false, issues };
    return {
      ok: true,
      server: {
        name: server.name,
        transport: 'stdio',
        command: command as 'npx' | 'uvx',
        args: [...args],
        envKeys,
      },
    };
  }
  const url = server.url ?? '';
  if (hasUrlCredentials(url)) issues.push({ code: 'urlCredentials', ref });
  else if (!isHttps(url)) issues.push({ code: 'mcpNotHttps', ref, detail: url });
  const headerKeys = Object.keys(server.headers ?? {});
  for (const key of headerKeys) {
    if (!isRoleSecretKey(key)) issues.push({ code: 'mcpInvalid', ref, detail: key });
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, server: { name: server.name, transport: server.transport, url, headerKeys } };
}

/** 一个将要上传的技能文件：path 是包内路径 `skills/<目录>/<相对路径>`，abs 是本机源文件 */
interface PublishFile {
  path: string;
  abs: string;
  size: number;
}

interface SkillScan {
  files: PublishFile[];
  /** 子目录数（算进条目数） */
  dirs: number;
  size: number;
  issues: RolePublishIssue[];
}

/** 遍历一个技能目录：不跟随符号链接，只收普通文件；数到上限就停 */
async function scanSkill(
  root: string,
  dir: string,
  ref: string,
  budget: number
): Promise<SkillScan> {
  const scan: SkillScan = { files: [], dirs: 0, size: 0, issues: [] };
  let rootStat: Awaited<ReturnType<typeof lstat>>;
  try {
    rootStat = await lstat(root);
  } catch {
    scan.issues.push({ code: 'skillDirMissing', ref });
    return scan;
  }
  if (rootStat.isSymbolicLink()) {
    scan.issues.push({ code: 'skillSymlink', ref, detail: '.' });
    return scan;
  }
  if (!rootStat.isDirectory()) {
    scan.issues.push({ code: 'skillDirMissing', ref });
    return scan;
  }
  const seen = new Set<string>();
  const walk = async (abs: string, rel: string[]): Promise<void> => {
    for (const name of (await readdir(abs)).sort()) {
      if (scan.files.length + scan.dirs >= budget) return;
      const parts = [...rel, name];
      const relPath = parts.join('/');
      const child = join(abs, name);
      if (!isPortableFileName(name)) {
        scan.issues.push({ code: 'skillBadName', ref, detail: relPath });
        continue;
      }
      if (seen.has(rolePackagePathKey(relPath))) {
        scan.issues.push({ code: 'skillCaseConflict', ref, detail: relPath });
        continue;
      }
      seen.add(rolePackagePathKey(relPath));
      const stat = await lstat(child);
      if (stat.isDirectory()) {
        scan.dirs += 1;
        await walk(child, parts);
      } else if (stat.isFile() && isSecretFileName(name)) {
        scan.issues.push({ code: 'secretFile', ref, detail: relPath });
      } else if (stat.isFile()) {
        scan.files.push({
          path: `${ROLE_SKILLS_DIR}/${dir}/${relPath}`,
          abs: child,
          size: stat.size,
        });
        scan.size += stat.size;
      } else {
        scan.issues.push({ code: 'skillSymlink', ref, detail: relPath });
      }
    }
  };
  try {
    await walk(root, []);
  } catch (error) {
    scan.issues.push({ code: 'skillDirMissing', ref, detail: errorCode(error) });
    return scan;
  }
  if (!scan.files.some((file) => file.path === `${ROLE_SKILLS_DIR}/${dir}/SKILL.md`)) {
    scan.issues.push({ code: 'skillNoManifest', ref });
  }
  if (scan.size > MAX_ROLE_SKILL_BYTES) scan.issues.push({ code: 'skillTooLarge', ref });
  return scan;
}

/** validateRoleManifest 的兜底失败项 → 错误码；按字段路径找回是哪个引用 */
function fromManifestIssue(field: string, manifest: RoleManifest): RolePublishIssue {
  const item = /^role\.(skills|mcpServers|plugins)\[(\d+)\]/.exec(field);
  if (item) {
    const index = Number(item[2]);
    const list = item[1];
    if (list === 'skills')
      return { code: 'skillBadName', ref: manifest.role.skills[index], detail: field };
    if (list === 'mcpServers') {
      return { code: 'mcpInvalid', ref: manifest.role.mcpServers[index]?.name, detail: field };
    }
    return { code: 'pluginSource', ref: manifest.role.plugins[index]?.source, detail: field };
  }
  if (/^role\.(skills|mcpServers|plugins)$/.test(field)) return { code: 'tooMany', detail: field };
  if (field === 'name') return { code: 'nameInvalid' };
  if (field === 'description') return { code: 'descriptionInvalid' };
  if (field === 'role.systemPrompt') return { code: 'promptTooLarge' };
  if (field.startsWith('role.model')) return { code: 'modelInvalid', detail: field };
  return { code: 'field', detail: field };
}

export interface RolePublication {
  issues: RolePublishIssue[];
  manifest: RoleManifest;
  files: PublishFile[];
  preview: RolePublishPreview;
  /** 只在 issues 为空时有，见 rolePublishDigest */
  digest?: string;
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/**
 * 确认内容的摘要：规范化的 role.json 加按路径排序的「文件路径 + sha256」。
 * 规范化去掉 id / version / changelog / author：这几项检查时还不知道，发布时才定，作者在对话框里另行确认。
 */
export function rolePublishDigest(
  manifest: RoleManifest,
  files: readonly { path: string; sha256: string }[]
): string {
  const { name, description, role } = manifest;
  const lines = files
    .map((file) => `${file.path}\t${file.sha256}`)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256(`${JSON.stringify({ name, description, role })}\n${lines.join('\n')}`);
}

/** 文本文件：前 8 KB 里没有 NUL 字节 */
function isTextBuffer(data: Buffer): boolean {
  return !data.subarray(0, 8192).includes(0);
}

interface Sources {
  skills: readonly SkillEntry[];
  mcp: readonly StoredMcpServer[];
  plugins: readonly PluginEntry[];
}

/**
 * 生成将要发布的 role.json 与文件列表并做可发布检查。本机侧检查（缺引用、本地插件、MCP 规则、技能目录）给出具体错误码；
 * 都通过后再用契约的 validateRoleManifest / validateRolePackage 兜底。
 */
export async function buildRolePublication(
  role: Role,
  sources: Sources,
  meta: { id: string; version: string; changelog: string; author: string },
  /** 推送闸门；发布流程总是传，只有映射规则的单元测试省略 */
  gate?: RolePublishGate
): Promise<RolePublication> {
  const issues: RolePublishIssue[] = [];
  if (isBuiltinRoleId(role.id) || role.builtin) issues.push({ code: 'builtin' });

  const skillEntries: SkillEntry[] = [];
  for (const id of new Set(role.skillIds)) {
    const entry = sources.skills.find((skill) => skill.id === id);
    if (entry) skillEntries.push(entry);
    else issues.push({ code: 'skillMissing', ref: id });
  }
  const dirs = roleSkillDirNames(skillEntries.map((entry) => basename(entry.path)));
  const files: PublishFile[] = [];
  const skills: RolePublishPreview['skills'] = [];
  let entryCount = 1 + (dirs.length > 0 ? 1 : 0);
  let totalSize = 0;
  for (const [i, entry] of skillEntries.entries()) {
    const dir = dirs[i] ?? 'skill';
    const scan = await scanSkill(entry.path, dir, entry.name, MAX_ZIP_ENTRIES - entryCount + 1);
    issues.push(...scan.issues);
    files.push(...scan.files);
    skills.push({ dir, name: entry.name, size: scan.size });
    entryCount += 1 + scan.dirs + scan.files.length;
    totalSize += scan.size;
  }
  // shortcut: 包上限 50 MB 是压缩后的大小，本机不打包，只按解压后的上限检查；超限由注册表 CI 拦下
  if (entryCount > MAX_ZIP_ENTRIES || totalSize > MAX_UNZIPPED_BYTES) {
    issues.push({ code: 'packageTooLarge' });
  }

  const mcpServers: RoleMarketMcpServer[] = [];
  for (const id of new Set(role.mcpServerIds)) {
    const server = sources.mcp.find((item) => item.id === id);
    if (!server) {
      issues.push({ code: 'mcpMissing', ref: id });
      continue;
    }
    const mapped = contractMcpServer(server);
    if (mapped.ok) mcpServers.push(mapped.server);
    else issues.push(...mapped.issues);
  }

  const plugins: string[] = [];
  for (const id of new Set(role.pluginIds ?? [])) {
    const entry = sources.plugins.find((item) => item.id === id);
    if (!entry) {
      issues.push({ code: 'pluginMissing', ref: id });
      continue;
    }
    const mapped = contractPluginSource(entry);
    if (mapped.ok) plugins.push(mapped.source);
    else
      issues.push({
        code: mapped.code,
        ref: entry.name,
        // 带账号密码的来源不进界面
        detail: mapped.code === 'pluginSource' ? entry.source : undefined,
      });
  }

  const model = role.model
    ? {
        modelId: role.model.modelId,
        ...(role.model.thinking !== undefined ? { thinking: role.model.thinking } : {}),
      }
    : undefined;
  const manifest: RoleManifest = {
    schemaVersion: 1,
    id: meta.id,
    version: meta.version,
    name: role.name,
    description: role.description ?? '',
    author: meta.author,
    changelog: meta.changelog,
    role: {
      ...(role.systemPrompt !== undefined ? { systemPrompt: role.systemPrompt } : {}),
      tools: role.tools,
      approvalMode: role.approvalMode,
      ...(model ? { model } : {}),
      skills: dirs,
      mcpServers,
      plugins: plugins.map((source) => ({ source })),
    },
  };

  const manifestJson = manifestText(manifest);
  // 技能文件：算 sha256（进 digest），文本文件过闸门；超限时不读
  const hashes: { path: string; sha256: string }[] = [];
  const oversized = issues.some(
    (issue) => issue.code === 'skillTooLarge' || issue.code === 'packageTooLarge'
  );
  if (gate) issues.push(...gateIssues(manifestJson, ROLE_MANIFEST_FILE, gate));
  if (!oversized) {
    for (const file of files) {
      let data: Buffer;
      try {
        data = await readFile(file.abs);
      } catch (error) {
        issues.push({ code: 'skillDirMissing', detail: `${file.path}: ${errorCode(error)}` });
        continue;
      }
      hashes.push({ path: file.path, sha256: sha256(data) });
      if (gate && isTextBuffer(data)) {
        issues.push(...gateIssues(data.toString('utf8'), file.path, gate));
      }
    }
  }

  if (issues.length === 0) {
    const checked = validateRoleManifest(manifest);
    if (!checked.ok)
      issues.push(...checked.issues.map((issue) => fromManifestIssue(issue.field, manifest)));
    const entries = [
      { segments: [ROLE_MANIFEST_FILE], size: 0 },
      ...dirs.map((dir) => ({ segments: [ROLE_SKILLS_DIR, dir], size: null })),
      ...files.map((file) => ({ segments: file.path.split('/'), size: file.size })),
    ];
    for (const issue of validateRolePackage(dirs, entries)) {
      issues.push({ code: 'field', detail: issue.field });
    }
  }

  const manifestSize = Buffer.byteLength(manifestJson);
  return {
    issues,
    manifest,
    files,
    ...(issues.length === 0 ? { digest: rolePublishDigest(manifest, hashes) } : {}),
    preview: {
      files: [
        { path: ROLE_MANIFEST_FILE, size: manifestSize },
        ...files.map(({ path, size }) => ({ path, size })),
      ],
      totalSize: manifestSize + totalSize,
      tools: role.tools,
      approvalMode: role.approvalMode,
      ...(model ? { model } : {}),
      mcpServers,
      plugins,
      skills,
      instructionFileDropped: typeof role.instructionFileId === 'string',
    },
  };
}

function manifestText(manifest: RoleManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** PR 标题：单行、去掉控制字符，≤ 200 */
function pullRequestTitle(manifest: RoleManifest, update: boolean): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 标题里的控制字符换成空格
  const name = manifest.name.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return `${update ? 'Update' : 'Add'} role: ${name} ${manifest.version}`.slice(0, 200);
}

/** PR 正文：更新说明，再附 MCP 命令、插件来源、审批档位等摘要，方便维护者审核 */
export function rolePullRequestBody(manifest: RoleManifest): string {
  const { role } = manifest;
  const mcp = role.mcpServers.map((server) =>
    server.transport === 'stdio'
      ? `${server.name} (stdio): ${[server.command, ...server.args].join(' ')}${server.envKeys.length ? `  [env: ${server.envKeys.join(', ')}]` : ''}`
      : `${server.name} (${server.transport}): ${server.url}${server.headerKeys.length ? `  [headers: ${server.headerKeys.join(', ')}]` : ''}`
  );
  const list = (items: readonly string[]) =>
    items.length > 0 ? `\`\`\`\n${items.join('\n')}\n\`\`\`` : '(none)';
  return [
    `## Changelog\n\n${manifest.changelog.trim() || '(none)'}`,
    [
      '## Review summary',
      '',
      `- Market id: \`${manifest.id}\``,
      `- Version: \`${manifest.version}\``,
      `- Approval mode: \`${role.approvalMode}\``,
      `- Tool policy: \`${role.tools}\``,
      `- Model: ${role.model ? `\`${role.model.modelId}\`` : '(session default)'}`,
      `- Skills: ${role.skills.length > 0 ? role.skills.map((dir) => `\`${dir}\``).join(', ') : '(none)'}`,
    ].join('\n'),
    `### MCP servers\n\n${list(mcp)}`,
    `### Plugins\n\n${list(role.plugins.map((plugin) => plugin.source))}`,
    '_Submitted from Fynvra._',
  ].join('\n\n');
}

export interface RolePublisherDeps {
  /** 注册表仓库 `owner/name`；为空时不调用任何命令 */
  repository: string;
  roles: Pick<RoleStore, 'get' | 'save'>;
  skills: { list(): Promise<SkillEntry[]> };
  mcp: { list(): Promise<StoredMcpServer[]> };
  plugins: { list(): Promise<PluginEntry[]> };
  /** 已知密钥（生产为 collectAppSecrets）；读取失败照常抛出，发布随之失败 */
  knownSecrets: () => Promise<readonly string[]>;
  /** 本机信息（生产为 collectLocalInfo） */
  localInfo: () => Promise<LocalInfoContext>;
  /** 读取当前已验签市场索引里的角色列表；取不到时返回空数组 */
  marketRoles: () => Promise<readonly RolePublishMarketRole[]>;
  exec: RolePublishExec;
  tmpRoot: () => string;
  /** 角色的 market 写回后广播 */
  onRoleSaved: () => void;
  randomHex?: () => string;
  sleep?: (ms: number) => Promise<void>;
}

export interface RolePublisher {
  check(
    roleId: string
  ): Promise<{ ok: true; check: RolePublishCheck } | { ok: false; error: string }>;
  publish(input: RolePublishInput): Promise<RolePublishOutcome>;
}

export function createRolePublisher(deps: RolePublisherDeps): RolePublisher {
  const randomHex = deps.randomHex ?? (() => randomBytes(3).toString('hex'));
  const configured = () => isRoleRegistryRepository(deps.repository);
  // 发布串行：同一时刻只跑一个
  let tail: Promise<unknown> = Promise.resolve();

  async function sources(): Promise<Sources> {
    const [skills, mcp, plugins] = await Promise.all([
      deps.skills.list(),
      deps.mcp.list(),
      deps.plugins.list(),
    ]);
    return { skills, mcp, plugins };
  }

  async function gate(): Promise<RolePublishGate> {
    const [known, local] = await Promise.all([deps.knownSecrets(), deps.localInfo()]);
    return { known, local };
  }

  async function readMarketRoles(): Promise<readonly RolePublishMarketRole[]> {
    try {
      return await deps.marketRoles();
    } catch {
      return [];
    }
  }

  async function check(roleId: string) {
    const role = await deps.roles.get(roleId);
    if (!role) return { ok: false as const, error: translate('roles.notFound') };
    const [sourceData, gateData, marketList] = await Promise.all([
      sources(),
      gate(),
      role.market ? Promise.resolve<readonly RolePublishMarketRole[]>([]) : readMarketRoles(),
    ]);
    const targetName = role.name.trim().toLowerCase();
    const sameNameMarket = role.market
      ? undefined
      : targetName === ''
        ? []
        : marketList
            .filter((item) => item.name.trim().toLowerCase() === targetName)
            .map(({ id, name, version, author }) => ({ id, name, version, author }));
    const built = await buildRolePublication(
      role,
      sourceData,
      {
        id: role.market?.id ?? generateRoleMarketId(role.name, '000000'),
        version: nextRoleVersion(role.market?.version),
        changelog: '',
        author: PENDING_AUTHOR,
      },
      gateData
    );
    const result: RolePublishCheck = {
      repositoryConfigured: configured(),
      name: role.name,
      ...(role.market ? { market: { ...role.market } } : {}),
      ...(sameNameMarket !== undefined ? { sameNameMarket } : {}),
      issues: built.issues,
      ...(built.issues.length === 0 && built.digest
        ? { preview: built.preview, digest: built.digest }
        : {}),
    };
    return { ok: true as const, check: result };
  }

  async function doPublish(input: RolePublishInput): Promise<RolePublishOutcome> {
    if (!configured()) {
      return {
        ok: false,
        step: 'check',
        code: 'notConfigured',
        error: translate('roles.publishNotConfigured'),
      };
    }
    const role = await deps.roles.get(input.roleId);
    if (!role) return { ok: false, step: 'check', error: translate('roles.notFound') };

    let marketId: string;
    let previous: string | undefined;
    let update: boolean;

    if (role.market) {
      // 角色已关联市场来源时忽略 linkMarketId；除非选「作为新角色发布」，否则沿用已有 market.id
      update = !input.asNew;
      previous = update ? role.market.version : undefined;
      marketId = update ? role.market.id : generateRoleMarketId(role.name, randomHex());
    } else if (!input.asNew && input.linkMarketId !== undefined) {
      // 未关联角色指定关联已有市场角色：必须在当前已验签索引里
      const marketList = await readMarketRoles();
      const linked = marketList.find((item) => item.id === input.linkMarketId);
      if (!linked) {
        return {
          ok: false,
          step: 'check',
          code: 'linkNotFound',
          error: translate('roles.publishLinkNotFound', { id: input.linkMarketId }),
        };
      }
      update = true;
      marketId = linked.id;
      previous = linked.version;
    } else {
      update = false;
      previous = undefined;
      marketId = generateRoleMarketId(role.name, randomHex());
    }

    const versionError = rolePublishVersionError(input.version, previous);
    if (versionError) {
      return {
        ok: false,
        step: 'check',
        error:
          versionError === 'invalid'
            ? translate('roles.publishVersionInvalid')
            : translate('roles.publishVersionNotNewer', { version: previous ?? '' }),
      };
    }
    const publishGate = await gate();
    const built = await buildRolePublication(
      role,
      await sources(),
      {
        id: marketId,
        version: input.version,
        changelog: input.changelog,
        author: PENDING_AUTHOR,
      },
      publishGate
    );
    const title = pullRequestTitle(built.manifest, update);
    const body = rolePullRequestBody(built.manifest);
    // PR 标题和正文同样公开，也过闸门
    const issues = [...built.issues, ...gateIssues(`${title}\n${body}`, 'PR', publishGate)];
    if (issues.length > 0) {
      return { ok: false, step: 'check', error: translate('roles.publishIssues'), issues };
    }
    // 作者确认过的内容和将要推送的必须一致（比如期间技能生成了缓存或日志）
    if (built.digest !== input.digest) {
      return {
        ok: false,
        step: 'check',
        code: 'contentChanged',
        error: translate('roles.publishContentChanged'),
      };
    }
    const result = await submitRolePullRequest(
      {
        exec: deps.exec,
        tmpRoot: deps.tmpRoot(),
        randomHex,
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
      },
      {
        repository: deps.repository,
        marketId,
        version: input.version,
        title,
        body,
        write: async (repoDir, login) => {
          const manifest: RoleManifest = { ...built.manifest, author: login };
          // 作者名换成登录名后再按契约校验一次
          if (!validateRoleManifest(manifest).ok)
            throw new RolePublishWriteError('manifestInvalid');
          const roleDir = join(repoDir, 'roles', marketId);
          // 新版本：先删掉原有的技能文件再写
          await rm(join(roleDir, ROLE_SKILLS_DIR), { recursive: true, force: true });
          await mkdir(roleDir, { recursive: true });
          await writeFile(join(roleDir, ROLE_MANIFEST_FILE), manifestText(manifest));
          for (const file of built.files) {
            // 检查之后文件可能被换成链接：复制前再确认一次是普通文件
            if (!(await lstat(file.abs)).isFile()) throw new RolePublishWriteError('notAFile');
            const target = join(roleDir, ...file.path.split('/'));
            await mkdir(dirname(target), { recursive: true });
            await copyFile(file.abs, target);
          }
        },
      }
    );
    if (!result.ok) {
      return {
        ok: false,
        step: result.step,
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
      };
    }

    const market = { id: marketId, version: input.version };
    try {
      // 重新读一次，免得覆盖发布期间的本机修改
      const current = await deps.roles.get(input.roleId);
      if (!current) throw new Error('role-missing');
      const saved = await deps.roles.save({ ...current, market });
      if (!saved.ok) throw new Error(saved.error);
      deps.onRoleSaved();
    } catch (error) {
      return {
        ok: true,
        url: result.url,
        market,
        warning: translate('roles.publishSaveFailed', {
          error: error instanceof Error ? error.message : errorCode(error),
        }),
      };
    }
    return { ok: true, url: result.url, market };
  }

  return {
    check,
    publish(input) {
      const run = tail.then(() => doPublish(input));
      tail = run.catch(() => undefined);
      return run;
    },
  };
}
