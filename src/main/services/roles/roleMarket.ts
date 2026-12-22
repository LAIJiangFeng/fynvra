// 角色市场（ARCHITECTURE「角色市场」）：拉取并验签 roles-index.json、防回滚、缓存；准备安装与安装 / 更新。
// 角色包里的任何东西都不执行；原样安装：提示词、工具策略、审批档位不改。日志只记错误码，不带路径。
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isThinkingLevel, type Role, type RoleStore } from '@fynvra/core';
import type { ModelProvider, SkillEntry } from '@shared/types/llm';
import type { PluginEntry } from '@shared/types/plugins';
import {
  compareRoleVersion,
  formatRoleManifestIssues,
  latestRoleVersion,
  parseRoleIndex,
  ROLE_MANIFEST_FILE,
  ROLE_SKILLS_DIR,
  type RoleInstallPreview,
  type RoleInstallStep,
  type RoleManifest,
  type RoleMarketIndex,
  type RoleMarketInstallInput,
  type RoleMarketMcpServer,
  type RoleMarketRole,
  type RoleMarketRoleView,
  type RoleMarketStateView,
  type RoleMarketVersion,
  roleRevocationOf,
  validateRoleManifest,
  validateRolePackage,
} from '@shared/types/roleMarket';
import { translate } from '../../i18n';
import { samePath } from '../gitRepository';
import type { ImportedMcpServer } from '../mcp/import/readers/common';
import { type McpRegistry, mcpDedupeKey } from '../mcp/mcpRegistry';
import {
  errorCode,
  extractZip,
  type MarketCache,
  MarketError,
  parseCache,
  sha256Hex,
  verifyIndexSignature,
  type ZipEntry,
} from '../plugins/market';
import type { MarketHttpGet } from '../plugins/marketHttp';
import {
  isStrictlyInside,
  removeCopyDir,
  renameWithRetry,
  swapCopyDir,
} from '../plugins/pluginCopies';
import { writeJsonAtomic } from '../providers/jsonRegistry';
import { readSkillManifest } from '../skills/skillManifest';
import type { SkillRegistry } from '../skills/skillRegistry';

const INDEX_FILE = 'roles-index.json';
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_SIGNATURE_BYTES = 4 * 1024;
/** 同插件市场的刷新节流 */
const REFRESH_THROTTLE_MS = 5 * 60 * 1000;
const MAX_README_CACHE = 50;

export type PluginInstallOutcome = { ok: true; plugin: PluginEntry } | { ok: false; error: string };

export type RoleMarketReadmeOutcome = { ok: true; text: string } | { ok: false; error: string };
export type RoleMarketPrepareOutcome =
  | { ok: true; preview: RoleInstallPreview }
  | { ok: false; error: string };
export type RoleMarketInstallOutcome =
  | { ok: true; role: Role }
  | { ok: false; error: string; step?: RoleInstallStep };

export interface RoleMarketDeps {
  http: MarketHttpGet;
  publicKeys: readonly string[];
  /** 发布基址（以 `/` 结尾）；为空时视为未开放 */
  baseUrl: string;
  /** `userData/role-market.json` */
  cachePath: string;
  roles: Pick<RoleStore, 'list' | 'save'>;
  /** 市场技能的存放根目录：`<root>/<市场 id>/<技能目录>` */
  skillRoot: () => string;
  skills: Pick<SkillRegistry, 'list' | 'add'>;
  mcp: Pick<McpRegistry, 'list' | 'addMany'>;
  plugins: {
    list(): Promise<PluginEntry[]>;
    /** 从插件市场安装 PI 插件的最新可用版本 */
    installMarket(pluginId: string): Promise<PluginInstallOutcome>;
    /** `npm:` / git https 来源走现有的添加流程 */
    installRemote(source: string): Promise<PluginInstallOutcome>;
  };
  /** 模型服务，按设置里的顺序 */
  providers: () => Promise<ModelProvider[]>;
  /** 登记变化后广播 */
  onChanged: (what: 'skills' | 'mcp' | 'roles') => void;
  now?: () => number;
  platform?: NodeJS.Platform;
}

export interface RoleMarket {
  /** 缓存里的状态，不发网络请求 */
  state(): Promise<RoleMarketStateView>;
  refresh(options?: { force?: boolean }): Promise<RoleMarketStateView>;
  readme(input: { marketId: string; version: string }): Promise<RoleMarketReadmeOutcome>;
  /** 下载、校验并返回给界面展示的视图；不写任何配置 */
  prepare(input: { marketId: string; version: string }): Promise<RoleMarketPrepareOutcome>;
  /** 安装或更新：技能 → MCP → 插件 → 保存角色；任一步失败就停，已装好的不回滚 */
  install(input: RoleMarketInstallInput): Promise<RoleMarketInstallOutcome>;
}

/** 校验通过的角色包：manifest 和解压后的条目 */
interface Staged {
  key: string;
  manifest: RoleManifest;
  entries: ZipEntry[];
}

type Failure = { ok: false; error: string; step?: RoleInstallStep };

/** 包不合规：界面只给通用提示，逐条原因（英文）只进日志 */
function invalidPackage(issues: Parameters<typeof formatRoleManifestIssues>[0]): Failure {
  console.warn(`[roles] market package invalid: ${formatRoleManifestIssues(issues)}`);
  return { ok: false, step: 'verify', error: translate('roles.marketInvalidManifest') };
}

/**
 * `git:https://…[#ref]` 交给现有添加流程：去掉 `git:`，并把 `#ref` 改成 `@ref`。
 * pi 的 parseGitUrl 对所有主机都先按路径里的第一个 `@` 拆出 ref（托管主机再拼成 `#ref` 交给
 * hosted-git-info）；而非托管主机只认 `@ref`，`#ref` 会被忽略、装成默认分支。
 * shortcut: 仓库路径本身含 `@` 时 pi 会拆错 ref，如有此类仓库再在契约里禁止路径含 `@`。
 */
export function remoteSource(source: string): string {
  if (!source.startsWith('git:')) return source;
  const url = source.slice(4);
  const hash = url.indexOf('#');
  if (hash < 0) return url;
  const ref = url.slice(hash + 1);
  return ref ? `${url.slice(0, hash)}@${ref}` : url.slice(0, hash);
}

/**
 * {@link remoteSource} 的反向（发布用）：本机登记的 git 来源（`git:<host>/<path>[@ref]` 或 `https://…[@ref]`）→
 * 契约的 `git:https://…[#ref]`。ref 按路径里第一个 `@` 拆（同 pi 的 parseGitUrl），与 remoteSource 能往返；
 * 不是 https 的返回 null。
 */
export function contractGitSource(source: string): string | null {
  const url = source.startsWith('https://')
    ? source
    : source.startsWith('git:') && !source.includes('://')
      ? `https://${source.slice(4)}`
      : null;
  if (url === null) return null;
  const path = url.indexOf('/', 'https://'.length);
  if (path < 0) return null;
  const at = url.indexOf('@', path);
  if (at < 0) return `git:${url}`;
  const ref = url.slice(at + 1);
  return `git:${url.slice(0, at)}${ref ? `#${ref}` : ''}`;
}

/** 本机已装的同来源插件：market 按插件市场 id，npm / git 按登记的来源 */
function findPlugin(entries: readonly PluginEntry[], source: string): PluginEntry | undefined {
  if (source.startsWith('market:')) {
    const id = source.slice(7);
    return entries.find((entry) => entry.market?.id === id);
  }
  const remote = remoteSource(source);
  return entries.find((entry) => entry.source === source || entry.source === remote);
}

function mcpKey(server: RoleMarketMcpServer): string {
  return mcpDedupeKey(
    server.transport === 'stdio'
      ? { command: server.command, args: server.args }
      : { url: server.url }
  );
}

export function createRoleMarket(deps: RoleMarketDeps): RoleMarket {
  const {
    http,
    publicKeys,
    baseUrl,
    cachePath,
    now = Date.now,
    platform = process.platform,
  } = deps;
  // 基址为空时 http 的白名单形同虚设，公钥和基址都配好才算开放
  const configured = publicKeys.length > 0 && baseUrl !== '';
  let index: RoleMarketIndex | null = null;
  let maxSequence = 0;
  let fetchedAt: number | undefined;
  let lastError: string | undefined;
  let loading: Promise<void> | null = null;
  let refreshing: Promise<void> | null = null;
  const readmes = new Map<string, string>();
  // 最近一次准备好的包：安装时不必重新下载
  let lastStaged: Staged | null = null;
  // 安装串行：同一时刻只跑一个
  let installTail: Promise<unknown> = Promise.resolve();

  const ensureLoaded = () => {
    loading ??= loadCache();
    return loading;
  };

  function parseVerified(bytes: Uint8Array, signature: string): RoleMarketIndex | null {
    if (!verifyIndexSignature(bytes, signature, publicKeys)) return null;
    try {
      return parseRoleIndex(JSON.parse(Buffer.from(bytes).toString('utf8')));
    } catch {
      return null;
    }
  }

  async function loadCache(): Promise<void> {
    if (!configured) return;
    let text: string;
    try {
      text = await readFile(cachePath, 'utf8');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        console.warn(`[roles] market cache read failed: ${errorCode(error)}`);
      }
      return;
    }
    const cache = parseCache(text);
    if (!cache) {
      await rename(cachePath, `${cachePath}.corrupt-${now()}`).catch(() => undefined);
      console.warn('[roles] market cache corrupt, moved aside');
      return;
    }
    maxSequence = cache.maxSequence;
    // 缓存里的索引要重新验签；验不过的不用，但 maxSequence 保留以防回滚
    const parsed = parseVerified(Buffer.from(cache.indexText, 'utf8'), cache.signature);
    if (parsed && parsed.sequence >= maxSequence) {
      index = parsed;
      fetchedAt = cache.fetchedAt;
    }
  }

  async function doRefresh(): Promise<void> {
    try {
      const bytes = await http(`${baseUrl}${INDEX_FILE}`, { maxBytes: MAX_INDEX_BYTES });
      const sigBytes = await http(`${baseUrl}${INDEX_FILE}.sig`, { maxBytes: MAX_SIGNATURE_BYTES });
      let indexText: string;
      try {
        // fatal + 保留 BOM：存成文本再转回字节时与原始字节一致，缓存才能重新验签
        indexText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        throw new MarketError('index-not-utf8');
      }
      const signature = Buffer.from(sigBytes).toString('latin1');
      if (!verifyIndexSignature(bytes, signature, publicKeys))
        throw new MarketError('bad-signature');
      let parsed: RoleMarketIndex | null;
      try {
        parsed = parseRoleIndex(JSON.parse(indexText));
      } catch {
        parsed = null;
      }
      if (!parsed) throw new MarketError('invalid-index');
      if (parsed.sequence < maxSequence) throw new MarketError('rollback');
      const at = now();
      const cache: MarketCache = {
        version: 1,
        maxSequence: parsed.sequence,
        fetchedAt: at,
        indexText,
        signature,
      };
      await writeJsonAtomic(cachePath, cache);
      index = parsed;
      maxSequence = parsed.sequence;
      fetchedAt = at;
      lastError = undefined;
    } catch (error) {
      const code = errorCode(error);
      console.warn(`[roles] market refresh failed: ${code}`);
      lastError = translate('roles.marketRefreshFailed', { error: code });
    }
  }

  function installedOf(roles: readonly Role[], marketId: string): Role | undefined {
    return roles.find((role) => role.market?.id === marketId);
  }

  function toView(current: RoleMarketIndex, role: RoleMarketRole, roles: readonly Role[]) {
    const latest = latestRoleVersion(current, role);
    const installed = installedOf(roles, role.id);
    const installedVersion = installed?.market?.version;
    const reason =
      installedVersion === undefined ? null : roleRevocationOf(current, role.id, installedVersion);
    const view: RoleMarketRoleView = {
      id: role.id,
      name: role.name,
      description: role.description,
      author: role.author,
      ...(latest
        ? {
            latest: {
              version: latest.version,
              changelog: latest.changelog,
              publishedAt: latest.publishedAt,
              size: latest.package.size,
              hasReadme: latest.readme !== undefined,
            },
          }
        : {}),
      ...(installed && installedVersion !== undefined
        ? { installed: { roleId: installed.id, version: installedVersion } }
        : {}),
      updateAvailable:
        installedVersion !== undefined &&
        latest !== undefined &&
        compareRoleVersion(latest.version, installedVersion) > 0,
      ...(reason !== null ? { revoked: { reason } } : {}),
    };
    return view;
  }

  async function view(): Promise<RoleMarketStateView> {
    await ensureLoaded();
    if (!configured) return { configured: false, roles: [] };
    let roles: Role[] = [];
    if (index) {
      try {
        roles = await deps.roles.list();
      } catch (error) {
        console.warn(`[roles] market view: role list failed: ${errorCode(error)}`);
      }
    }
    const current = index;
    return {
      configured: true,
      ...(fetchedAt !== undefined ? { fetchedAt } : {}),
      ...(lastError ? { error: lastError } : {}),
      ...(current ? { sequence: current.sequence } : {}),
      roles: current ? current.roles.map((role) => toView(current, role, roles)) : [],
    };
  }

  async function refresh(options?: { force?: boolean }): Promise<RoleMarketStateView> {
    await ensureLoaded();
    if (!configured) return view();
    const fresh = fetchedAt !== undefined && now() - fetchedAt < REFRESH_THROTTLE_MS;
    if (options?.force || !fresh) {
      // 并发刷新共用一次请求
      refreshing ??= doRefresh().finally(() => {
        refreshing = null;
      });
      await refreshing;
    }
    return view();
  }

  type Found =
    | { ok: true; index: RoleMarketIndex; role: RoleMarketRole; version: RoleMarketVersion }
    | Failure;

  async function findVersion(input: { marketId: string; version: string }): Promise<Found> {
    await ensureLoaded();
    if (!configured) return { ok: false, error: translate('roles.marketNotConfigured') };
    if (!index) return { ok: false, error: translate('roles.marketUnavailable') };
    const role = index.roles.find((item) => item.id === input.marketId);
    const version = role?.versions.find((item) => item.version === input.version);
    if (!role || !version) return { ok: false, error: translate('roles.marketNotFound') };
    return { ok: true, index, role, version };
  }

  async function readme(input: {
    marketId: string;
    version: string;
  }): Promise<RoleMarketReadmeOutcome> {
    const found = await findVersion(input);
    if (!found.ok) return found;
    const file = found.version.readme;
    if (!file) return { ok: false, error: translate('roles.marketNoReadme') };
    const key = `${input.marketId}@${input.version}:${file.sha256}`;
    const cached = readmes.get(key);
    if (cached !== undefined) return { ok: true, text: cached };
    let bytes: Uint8Array;
    try {
      bytes = await http(`${baseUrl}${file.path}`, { maxBytes: file.size });
    } catch (error) {
      return {
        ok: false,
        error: translate('roles.marketDownloadFailed', { error: errorCode(error) }),
      };
    }
    if (bytes.length !== file.size || sha256Hex(bytes) !== file.sha256) {
      return { ok: false, error: translate('roles.marketVerifyFailed', { error: 'readme' }) };
    }
    const text = new TextDecoder('utf-8').decode(bytes);
    if (readmes.size >= MAX_README_CACHE) readmes.clear();
    readmes.set(key, text);
    return { ok: true, text };
  }

  /** 下载、校验 sha256 与大小、安全解压，再按契约检查 role.json 与 skills */
  async function stage(
    role: RoleMarketRole,
    version: RoleMarketVersion
  ): Promise<{ ok: true; staged: Staged } | Failure> {
    const key = `${role.id}@${version.version}:${version.package.sha256}`;
    if (lastStaged?.key === key) return { ok: true, staged: lastStaged };
    // 换了别的包：先释放上一次暂存的解压数据
    lastStaged = null;
    let bytes: Uint8Array;
    try {
      bytes = await http(`${baseUrl}${version.package.path}`, { maxBytes: version.package.size });
    } catch (error) {
      return {
        ok: false,
        step: 'download',
        error: translate('roles.marketDownloadFailed', { error: errorCode(error) }),
      };
    }
    const verifyFailed = (code: string): Failure => ({
      ok: false,
      step: 'verify',
      error: translate('roles.marketVerifyFailed', { error: code }),
    });
    if (bytes.length !== version.package.size) return verifyFailed('size-mismatch');
    if (sha256Hex(bytes) !== version.package.sha256) return verifyFailed('sha256-mismatch');
    let entries: ZipEntry[];
    try {
      entries = extractZip(bytes, platform);
    } catch (error) {
      return verifyFailed(errorCode(error));
    }
    const file = entries.find(
      (entry) =>
        entry.data && entry.segments.length === 1 && entry.segments[0] === ROLE_MANIFEST_FILE
    );
    if (!file?.data) return verifyFailed('manifest-missing');
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.data));
    } catch {
      return verifyFailed('manifest-invalid-json');
    }
    const checked = validateRoleManifest(raw);
    if (!checked.ok) return invalidPackage(checked.issues);
    const { manifest } = checked;
    if (manifest.id !== role.id || manifest.version !== version.version) {
      return verifyFailed('manifest-mismatch');
    }
    const issues = validateRolePackage(
      manifest.role.skills,
      entries.map((entry) => ({ segments: entry.segments, size: entry.data?.length ?? null }))
    );
    if (issues.length > 0) return invalidPackage(issues);
    lastStaged = { key, manifest, entries };
    return { ok: true, staged: lastStaged };
  }

  /** 本机有同一 modelId 的模型就用它；多个服务都有时取设置里的第一个已启用的 */
  async function matchModel(manifest: RoleManifest): Promise<Role['model']> {
    const wanted = manifest.role.model;
    if (!wanted) return undefined;
    const provider = (await deps.providers()).find(
      (item) => item.enabled && item.models.some((model) => model.id === wanted.modelId)
    );
    if (!provider) return undefined;
    return {
      providerId: provider.id,
      modelId: wanted.modelId,
      // 本机不认识的 effort 档位不带，跟随模型默认
      ...(wanted.thinking !== undefined && isThinkingLevel(wanted.thinking)
        ? { thinking: wanted.thinking }
        : {}),
    };
  }

  /** 新装：id 不能被占用；更新：id 必须等于已装角色的 id，且版本更新 */
  async function checkTarget(
    marketId: string,
    version: string,
    roleId: string
  ): Promise<{ ok: true; installed?: Role } | Failure> {
    const roles = await deps.roles.list();
    const installed = installedOf(roles, marketId);
    if (installed) {
      if (installed.id !== roleId) {
        return {
          ok: false,
          error: translate('roles.marketUpdateIdMismatch', { id: installed.id }),
        };
      }
      const from = installed.market?.version ?? '';
      if (compareRoleVersion(version, from) <= 0) {
        return { ok: false, error: translate('roles.marketNotNewer', { version: from }) };
      }
      return { ok: true, installed };
    }
    if (roles.some((role) => role.id === roleId)) {
      return { ok: false, error: translate('roles.marketIdTaken', { id: roleId }) };
    }
    return { ok: true };
  }

  async function prepare(input: {
    marketId: string;
    version: string;
  }): Promise<RoleMarketPrepareOutcome> {
    const found = await findVersion(input);
    if (!found.ok) return found;
    const reason = roleRevocationOf(found.index, input.marketId, input.version);
    if (reason !== null) return { ok: false, error: translate('roles.marketRevoked', { reason }) };
    const staged = await stage(found.role, found.version);
    if (!staged.ok) return { ok: false, error: staged.error };
    const { manifest, entries } = staged.staged;
    const [servers, plugins, model, roles] = await Promise.all([
      deps.mcp.list(),
      deps.plugins.list(),
      matchModel(manifest),
      deps.roles.list(),
    ]);
    const keys = new Set(servers.map(mcpDedupeKey));
    const installed = installedOf(roles, input.marketId);
    const skillSize = (dir: string) =>
      entries.reduce(
        (sum, entry) =>
          entry.segments[0] === ROLE_SKILLS_DIR && entry.segments[1] === dir
            ? sum + (entry.data?.length ?? 0)
            : sum,
        0
      );
    const wanted = manifest.role.model;
    return {
      ok: true,
      preview: {
        marketId: manifest.id,
        version: manifest.version,
        name: manifest.name,
        description: manifest.description,
        author: manifest.author,
        changelog: manifest.changelog,
        systemPrompt: manifest.role.systemPrompt ?? '',
        tools: manifest.role.tools,
        approvalMode: manifest.role.approvalMode,
        ...(wanted
          ? {
              model: {
                modelId: wanted.modelId,
                ...(wanted.thinking !== undefined ? { thinking: wanted.thinking } : {}),
                matched: model !== undefined,
              },
            }
          : {}),
        skills: manifest.role.skills.map((name) => ({ name, size: skillSize(name) })),
        mcpServers: manifest.role.mcpServers.map((server) => ({
          ...server,
          ...(server.transport === 'stdio'
            ? { args: [...server.args], envKeys: [...server.envKeys] }
            : { headerKeys: [...server.headerKeys] }),
          reuse: keys.has(mcpKey(server)),
        })),
        plugins: manifest.role.plugins.map(({ source }) => ({
          source,
          reuse: findPlugin(plugins, source) !== undefined,
        })),
        ...(installed?.market
          ? { update: { roleId: installed.id, fromVersion: installed.market.version } }
          : {}),
      },
    };
  }

  /** 把一个技能目录写到 `<root>/<市场 id>/<目录>`：先写临时目录，已存在（更新）时整体替换 */
  async function writeSkill(marketDir: string, dir: string, entries: readonly ZipEntry[]) {
    const target = join(marketDir, dir);
    const tmp = join(marketDir, `.tmp-${randomUUID()}`);
    await mkdir(tmp, { recursive: true });
    try {
      for (const entry of entries) {
        if (entry.segments[0] !== ROLE_SKILLS_DIR || entry.segments[1] !== dir) continue;
        const rest = entry.segments.slice(2);
        if (rest.length === 0) continue;
        const path = join(tmp, ...rest);
        // 再保险：目标必须严格在临时目录内
        if (!isStrictlyInside(tmp, path)) throw new MarketError('bad-entry-name');
        if (entry.data === null) {
          await mkdir(path, { recursive: true });
        } else {
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, entry.data);
        }
      }
    } catch (error) {
      await removeCopyDir(marketDir, tmp).catch(() => undefined);
      throw error;
    }
    const exists = await readFile(join(target, 'SKILL.md')).then(
      () => true,
      () => false
    );
    if (!exists) {
      await mkdir(dirname(target), { recursive: true });
      // 目标目录可能残留（没有 SKILL.md 的空目录），先清掉
      await removeCopyDir(marketDir, target).catch(() => undefined);
      try {
        await renameWithRetry(tmp, target);
      } catch (error) {
        await removeCopyDir(marketDir, tmp).catch(() => undefined);
        throw error;
      }
      return target;
    }
    const swapped = await swapCopyDir(marketDir, target, tmp);
    if (!swapped.ok) throw new Error(swapped.error);
    return target;
  }

  /**
   * 写入并登记技能。已登记同目录的直接复用（更新）；名称与用户已有技能冲突时登记为「名称 (市场 id)」，
   * 绝不覆盖或改动用户自己的技能。
   */
  async function installSkills(staged: Staged): Promise<{ ok: true; ids: string[] } | Failure> {
    const { manifest, entries } = staged;
    const marketDir = join(deps.skillRoot(), manifest.id);
    const ids: string[] = [];
    let changed = false;
    for (const dir of manifest.role.skills) {
      const fail = (error: string): Failure => ({
        ok: false,
        step: 'skills',
        error: translate('roles.marketSkillFailed', { name: dir, error }),
      });
      let target: string;
      try {
        await mkdir(marketDir, { recursive: true });
        target = await writeSkill(marketDir, dir, entries);
      } catch (error) {
        return fail(errorCode(error));
      }
      const read = await readSkillManifest(target);
      if (!read.ok) return fail(read.error);
      const registered = await deps.skills.list();
      const same = registered.find((entry) => samePath(entry.path, target, platform));
      if (same) {
        ids.push(same.id);
        continue;
      }
      const taken = (name: string) =>
        registered.some((entry: SkillEntry) => entry.name.toLowerCase() === name.toLowerCase());
      const base = read.manifest.name.trim() || dir;
      // 与已有技能或本角色先装的技能同名时依次试「名称 (市场id)」「名称 (市场id 2)」…（同 mcpRegistry 的 uniqueName）
      let name = base;
      for (let n = 1; taken(name); n += 1) {
        name = `${base} (${manifest.id}${n === 1 ? '' : ` ${n}`})`;
      }
      const { added, skipped } = await deps.skills.add([
        {
          name,
          path: target,
          ...(read.manifest.description ? { description: read.manifest.description } : {}),
        },
      ]);
      const entry = added[0];
      if (!entry) return fail(skipped[0] ?? translate('roles.marketSkillConflict'));
      ids.push(entry.id);
      changed = true;
    }
    if (changed) deps.onChanged('skills');
    return { ok: true, ids };
  }

  /** 新建 MCP（只写使用者确认时填的值）；mcpDedupeKey 相同的已有服务器直接复用 */
  async function installMcp(
    manifest: RoleManifest,
    secrets: RoleMarketInstallInput['secrets']
  ): Promise<{ ok: true; ids: string[] } | Failure> {
    const existing = await deps.mcp.list();
    const owners = new Map(existing.map((server) => [mcpDedupeKey(server), server.id]));
    const ids: string[] = [];
    const toAdd: ImportedMcpServer[] = [];
    const addKeys = new Set<string>();
    for (const server of manifest.role.mcpServers) {
      const key = mcpKey(server);
      const owner = owners.get(key);
      if (owner !== undefined) {
        ids.push(owner);
        continue;
      }
      // 同一角色里两条规整后相同的命令：只建一个
      if (addKeys.has(key)) continue;
      addKeys.add(key);
      const given = Object.hasOwn(secrets, server.name) ? secrets[server.name] : undefined;
      const declared = server.transport === 'stdio' ? server.envKeys : server.headerKeys;
      // 只写声明过的键，空值不写入
      const values = Object.fromEntries(
        declared.flatMap((key) => {
          const value = given && Object.hasOwn(given, key) ? given[key] : undefined;
          return value ? [[key, value]] : [];
        })
      );
      toAdd.push(
        server.transport === 'stdio'
          ? {
              name: server.name,
              transport: 'stdio',
              command: server.command,
              args: [...server.args],
              env: values,
            }
          : { name: server.name, transport: server.transport, url: server.url, headers: values }
      );
    }
    if (toAdd.length > 0) {
      let outcomes: Awaited<ReturnType<McpRegistry['addMany']>>;
      try {
        outcomes = await deps.mcp.addMany(toAdd);
      } catch (error) {
        return {
          ok: false,
          step: 'mcp',
          error: translate('roles.marketMcpFailed', { name: '', error: errorCode(error) }),
        };
      }
      // 已经建好的保留，不回滚
      if (outcomes.some((outcome) => outcome.ok)) deps.onChanged('mcp');
      for (const [i, outcome] of outcomes.entries()) {
        if (!outcome.ok) {
          return {
            ok: false,
            step: 'mcp',
            error: translate('roles.marketMcpFailed', {
              name: toAdd[i]?.name ?? '',
              error: outcome.error,
            }),
          };
        }
        ids.push(outcome.server.id);
      }
    }
    return { ok: true, ids: [...new Set(ids)] };
  }

  /** 插件：来源相同的已装插件直接复用；market: 走插件市场安装，npm: / git: 走现有添加流程 */
  async function installPlugins(
    manifest: RoleManifest
  ): Promise<{ ok: true; ids: string[] } | Failure> {
    const ids: string[] = [];
    for (const { source } of manifest.role.plugins) {
      const existing = findPlugin(await deps.plugins.list(), source);
      if (existing) {
        ids.push(existing.id);
        continue;
      }
      let result: PluginInstallOutcome;
      try {
        result = source.startsWith('market:')
          ? await deps.plugins.installMarket(source.slice(7))
          : await deps.plugins.installRemote(remoteSource(source));
      } catch (error) {
        result = { ok: false, error: errorCode(error) };
      }
      if (!result.ok) {
        return {
          ok: false,
          step: 'plugins',
          error: translate('roles.marketPluginFailed', { source, error: result.error }),
        };
      }
      ids.push(result.plugin.id);
    }
    return { ok: true, ids: [...new Set(ids)] };
  }

  async function doInstall(input: RoleMarketInstallInput): Promise<RoleMarketInstallOutcome> {
    const found = await findVersion(input);
    if (!found.ok) return found;
    const reason = roleRevocationOf(found.index, input.marketId, input.version);
    if (reason !== null) return { ok: false, error: translate('roles.marketRevoked', { reason }) };
    // 先查本机 id，免得装了一半才发现
    const target = await checkTarget(input.marketId, input.version, input.roleId);
    if (!target.ok) return target;
    const staged = await stage(found.role, found.version);
    if (!staged.ok) return staged;
    const { manifest } = staged.staged;

    const skills = await installSkills(staged.staged);
    if (!skills.ok) return skills;
    const mcp = await installMcp(manifest, input.secrets);
    if (!mcp.ok) return mcp;
    const plugins = await installPlugins(manifest);
    if (!plugins.ok) return plugins;

    const roleFail = (error: string): Failure => ({
      ok: false,
      step: 'role',
      error: translate('roles.saveFailed', { error }),
    });
    // 插件安装期间角色可能被改过：保存前再查一次
    const recheck = await checkTarget(input.marketId, input.version, input.roleId);
    if (!recheck.ok) return { ...recheck, step: 'role' };
    const model = await matchModel(manifest);
    const role: Role = {
      id: input.roleId,
      name: manifest.name,
      ...(manifest.description ? { description: manifest.description } : {}),
      ...(manifest.role.systemPrompt !== undefined
        ? { systemPrompt: manifest.role.systemPrompt }
        : {}),
      ...(model ? { model } : {}),
      skillIds: skills.ids,
      mcpServerIds: mcp.ids,
      pluginIds: plugins.ids,
      tools: manifest.role.tools,
      approvalMode: manifest.role.approvalMode,
      market: { id: manifest.id, version: manifest.version },
    };
    let saved: Awaited<ReturnType<RoleStore['save']>>;
    try {
      saved = await deps.roles.save(role);
    } catch (error) {
      return roleFail(errorCode(error));
    }
    if (!saved.ok) return roleFail(saved.error);
    deps.onChanged('roles');
    return { ok: true, role: saved.role };
  }

  return {
    state: view,
    refresh,
    readme,
    prepare,
    install(input) {
      // 安装结束（成功或失败）都释放暂存的包
      const run = installTail.then(() =>
        doInstall(input).finally(() => {
          lastStaged = null;
        })
      );
      // 前一个失败不能卡住队列
      installTail = run.catch(() => undefined);
      return run;
    },
  };
}
