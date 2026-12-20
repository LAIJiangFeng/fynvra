// 「发布到市场」（ARCHITECTURE「角色市场 · 发布」）：用本机角色及其引用的技能、MCP、插件生成将要发布的 role.json
// 和文件列表，按契约 v1 做可发布检查；通过后经 rolePublishGit 向注册表仓库开 PR，成功后把 market 写回本机角色。
// 原样发布：提示词、工具策略、审批档位不改不降。发布内容里不出现 env / header 的值、本机路径、providerId、本机角色 id。
import { randomBytes } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { ExecFn } from '@fynvra/core';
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
import { contractGitSource } from './roleMarket';
import { isRoleRegistryRepository, submitRolePullRequest } from './rolePublishGit';

/** 检查阶段 role.json 里还不知道的作者（gh 登录名），先用占位 */
const PENDING_AUTHOR = 'author';

/** 市场 id：`<名称 slug>-<6 位 hex>`，名称规整后为空（如纯中文）时用 `role`，总长 ≤ 64 */
export function generateRoleMarketId(name: string, hex: string): string {
  return `${toSlug(name, 'role').slice(0, 57).replace(/-+$/, '')}-${hex}`;
}

/** 插件 → 契约来源：市场插件 `market:<id>`，npm 原样，git 转成 `git:https://…[#ref]`；本地插件不能发布 */
export function contractPluginSource(
  entry: Pick<PluginEntry, 'kind' | 'source' | 'market'>
): { ok: true; source: string } | { ok: false; code: 'pluginLocal' | 'pluginSource' } {
  if (entry.kind === 'local') return { ok: false, code: 'pluginLocal' };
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
  if (!isHttps(url)) issues.push({ code: 'mcpNotHttps', ref, detail: url });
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
  meta: { id: string; version: string; changelog: string; author: string }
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
        detail: entry.kind === 'local' ? undefined : entry.source,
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

  const manifestSize = Buffer.byteLength(manifestText(manifest));
  return {
    issues,
    manifest,
    files,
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
  exec: ExecFn;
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

  async function check(roleId: string) {
    const role = await deps.roles.get(roleId);
    if (!role) return { ok: false as const, error: translate('roles.notFound') };
    const built = await buildRolePublication(role, await sources(), {
      id: role.market?.id ?? generateRoleMarketId(role.name, '000000'),
      version: nextRoleVersion(role.market?.version),
      changelog: '',
      author: PENDING_AUTHOR,
    });
    const result: RolePublishCheck = {
      repositoryConfigured: configured(),
      name: role.name,
      ...(role.market ? { market: { ...role.market } } : {}),
      issues: built.issues,
      ...(built.issues.length === 0 ? { preview: built.preview } : {}),
    };
    return { ok: true as const, check: result };
  }

  async function doPublish(input: RolePublishInput): Promise<RolePublishOutcome> {
    if (!configured())
      return { ok: false, step: 'check', error: translate('roles.publishNotConfigured') };
    const role = await deps.roles.get(input.roleId);
    if (!role) return { ok: false, step: 'check', error: translate('roles.notFound') };
    const update = !input.asNew && role.market !== undefined;
    const previous = update ? role.market?.version : undefined;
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
    const marketId =
      update && role.market ? role.market.id : generateRoleMarketId(role.name, randomHex());
    const built = await buildRolePublication(role, await sources(), {
      id: marketId,
      version: input.version,
      changelog: input.changelog,
      author: PENDING_AUTHOR,
    });
    if (built.issues.length > 0) {
      return {
        ok: false,
        step: 'check',
        error: translate('roles.publishIssues'),
        issues: built.issues,
      };
    }
    const result = await submitRolePullRequest(
      { exec: deps.exec, tmpRoot: deps.tmpRoot(), ...(deps.sleep ? { sleep: deps.sleep } : {}) },
      {
        repository: deps.repository,
        marketId,
        version: input.version,
        title: pullRequestTitle(built.manifest, update),
        body: rolePullRequestBody(built.manifest),
        write: async (repoDir, login) => {
          const manifest: RoleManifest = { ...built.manifest, author: login };
          // 作者名换成登录名后再按契约校验一次
          if (!validateRoleManifest(manifest).ok) throw new Error('manifest-invalid');
          const roleDir = join(repoDir, 'roles', marketId);
          // 新版本：先删掉原有的技能文件再写
          await rm(join(roleDir, ROLE_SKILLS_DIR), { recursive: true, force: true });
          await mkdir(roleDir, { recursive: true });
          await writeFile(join(roleDir, ROLE_MANIFEST_FILE), manifestText(manifest));
          for (const file of built.files) {
            // 检查之后文件可能被换成链接：复制前再确认一次是普通文件
            if (!(await lstat(file.abs)).isFile()) throw new Error('not-a-file');
            const target = join(roleDir, ...file.path.split('/'));
            await mkdir(dirname(target), { recursive: true });
            await copyFile(file.abs, target);
          }
        },
      }
    );
    if (!result.ok) return { ok: false, step: result.step, error: result.error };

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
