// 构建 dist：角色包、readme、roles-index.json，有私钥时顺带签名。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  COMMIT_RE,
  MAX_INDEX_BYTES,
  MAX_PACKAGE_SIZE,
  MAX_UNZIPPED_BYTES,
  MAX_ZIP_ENTRIES,
  validateIndex,
} from './contract.mjs';
import { loadRevoked, loadRoles, REGISTRY_ROOT } from './roles.mjs';
import { compareVersions } from './semver.mjs';
import { sha256, signBytes } from './sign.mjs';
import { createZip, readZip } from './zip.mjs';

// role.json 统一重新序列化，保证与换行风格等无关、同样内容得到同样字节
function roleEntries(r) {
  return [
    { path: 'role.json', data: Buffer.from(`${JSON.stringify(r.role, null, 2)}\n`, 'utf8') },
    ...r.files.map((f) => ({ path: f.path, data: readFileSync(f.abs) })),
  ];
}

// 按条目（路径 + 字节）比较旧包和当前内容，不依赖 deflate 输出是否稳定
function sameEntries(zipBuf, entries) {
  const old = readZip(zipBuf).filter((e) => !e.isDir);
  if (old.length !== entries.length) return false;
  const map = new Map(old.map((e) => [e.path, e.data]));
  return entries.every((e) => map.get(e.path)?.equals(e.data));
}

// 客户端解压时的条目数与解压总量上限；超出返回原因，否则返回 null
export function packageLimitProblem(entries) {
  if (entries.length > MAX_ZIP_ENTRIES) {
    return `角色包有 ${entries.length} 个文件，超过客户端上限 ${MAX_ZIP_ENTRIES}`;
  }
  const total = entries.reduce((n, e) => n + e.data.length, 0);
  if (total > MAX_UNZIPPED_BYTES) return `角色包解压后 ${total} 字节，超过客户端上限 200 MB`;
  return null;
}

// 客户端下载 roles-index.json 的上限
export function indexSizeProblem(bytes) {
  return bytes.length > MAX_INDEX_BYTES
    ? `roles-index.json 共 ${bytes.length} 字节，超过客户端上限 2 MB`
    : null;
}

function writeFile(out, rel, buf) {
  const file = join(out, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, buf);
  return { path: rel, sha256: sha256(buf), size: buf.length };
}

// 从上一版 dist 原样拷贝文件，并核对哈希，防止上一版本身被篡改或损坏
function carry(prev, out, ref, problems, where) {
  const src = join(prev, ref.path);
  if (!existsSync(src)) return problems.push(`${where}: 上一版 dist 缺少 ${ref.path}`);
  const buf = readFileSync(src);
  if (sha256(buf) !== ref.sha256 || buf.length !== ref.size) {
    return problems.push(`${where}: 上一版 dist 中 ${ref.path} 的哈希或大小与索引不符`);
  }
  if (resolve(src) !== resolve(out, ref.path)) writeFile(out, ref.path, buf);
}

/**
 * @param {{ root?: string, out: string, prev?: string, commit?: string, keyPem?: string, now?: Date }} opts
 * @returns {{ index: object, signed: boolean }}，失败时抛出 Error（message 逐行列出原因）
 */
export function build({ root = REGISTRY_ROOT, out, prev, commit, keyPem, now = new Date() }) {
  const { roles, errors } = loadRoles(root);
  const { revoked, errors: revErrors } = loadRevoked(root);
  if (errors.length || revErrors.length) {
    throw new Error(`校验失败：\n  ${[...errors, ...revErrors].join('\n  ')}`);
  }

  const sha = commit ?? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim();
  if (!COMMIT_RE.test(sha)) throw new Error(`commit 不是 40 位 hex：${sha}`);

  let prevIndex = null;
  const prevFile = prev ? join(prev, 'roles-index.json') : null;
  if (prevFile && existsSync(prevFile)) {
    prevIndex = JSON.parse(readFileSync(prevFile, 'utf8'));
    const errs = validateIndex(prevIndex, compareVersions);
    if (errs.length)
      throw new Error(`上一版 roles-index.json 不符合契约：\n  ${errs.join('\n  ')}`);
  }

  const generatedAt = now.toISOString();
  const problems = [];
  const byId = new Map();
  for (const p of prevIndex?.roles ?? []) {
    // 上一版已有的版本原样保留（包括已从 roles/ 删除的角色）
    for (const v of p.versions) {
      const where = `${p.id}@${v.version}`;
      carry(prev, out, v.package, problems, where);
      if (v.readme) carry(prev, out, v.readme, problems, where);
    }
    byId.set(p.id, { ...p, versions: [...p.versions] });
  }

  for (const r of roles) {
    const { id, version } = r.role;
    const where = `${id}@${version}`;
    const entries = roleEntries(r);
    const limit = packageLimitProblem(entries);
    if (limit) {
      problems.push(`${where}: ${limit}`);
      continue;
    }
    const zip = createZip(entries);
    if (zip.length > MAX_PACKAGE_SIZE) {
      problems.push(`${where}: 角色包超过 50 MB`);
      continue;
    }
    const entry = byId.get(id) ?? { id, versions: [] };
    const old = entry.versions.find((v) => v.version === version);
    if (old) {
      // 旧包已由 carry 核对哈希并拷到 out；缺失时 carry 已记录问题
      const oldFile = join(out, old.package.path);
      if (existsSync(oldFile) && !sameEntries(readFileSync(oldFile), entries)) {
        problems.push(`${where}: 版本号已发布但内容不同，请提升版本号`);
      }
    } else {
      const ver = {
        version,
        commit: sha,
        changelog: r.role.changelog ?? '',
        publishedAt: generatedAt,
        package: writeFile(out, `packages/${id}/${version}.zip`, zip),
      };
      if (r.readme)
        ver.readme = writeFile(out, `readme/${id}/${version}.md`, readFileSync(r.readme));
      entry.versions.push(ver);
    }
    // 角色级信息取 roles/ 里的当前内容
    byId.set(id, {
      id,
      name: r.role.name,
      description: r.role.description ?? '',
      author: r.role.author,
      versions: entry.versions,
    });
  }
  if (problems.length) throw new Error(`构建失败：\n  ${problems.join('\n  ')}`);

  const index = {
    schemaVersion: 1,
    sequence: (prevIndex?.sequence ?? 0) + 1,
    generatedAt,
    roles: [...byId.values()]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((p) => ({
        ...p,
        versions: p.versions.sort((a, b) => compareVersions(b.version, a.version)),
      })),
    revoked,
  };
  const errs = validateIndex(index, compareVersions);
  if (errs.length) throw new Error(`生成的索引不符合契约：\n  ${errs.join('\n  ')}`);

  const bytes = Buffer.from(`${JSON.stringify(index, null, 2)}\n`, 'utf8');
  const tooBig = indexSizeProblem(bytes);
  if (tooBig) throw new Error(tooBig);
  writeFile(out, 'roles-index.json', bytes);
  const signed = Boolean(keyPem?.trim());
  if (signed) writeFile(out, 'roles-index.json.sig', `${signBytes(bytes, keyPem)}\n`);
  return { index, signed };
}
