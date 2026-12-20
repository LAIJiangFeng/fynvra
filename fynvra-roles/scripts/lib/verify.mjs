// 校验 dist：验签、按契约校验 roles-index.json、逐个核对包与 readme 的 sha256 和大小。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateIndex } from './contract.mjs';
import { compareVersions } from './semver.mjs';
import { sha256, verifyBytes } from './sign.mjs';

// 返回 { errors: [string], index, files }
export function verifyDist(dist, publicPem) {
  const idxFile = join(dist, 'roles-index.json');
  const sigFile = join(dist, 'roles-index.json.sig');
  if (!existsSync(idxFile) || !existsSync(sigFile)) {
    return { errors: ['dist 中缺少 roles-index.json 或 roles-index.json.sig'], files: 0 };
  }
  const bytes = readFileSync(idxFile);
  if (!verifyBytes(bytes, readFileSync(sigFile, 'utf8'), publicPem)) {
    return { errors: ['签名无效：roles-index.json 与 roles-index.json.sig 不匹配'], files: 0 };
  }
  let index;
  try {
    index = JSON.parse(bytes.toString('utf8'));
  } catch (e) {
    return { errors: [`roles-index.json 解析失败：${e.message}`], files: 0 };
  }
  const errors = validateIndex(index, compareVersions);
  let files = 0;
  const check = (where, ref, expected) => {
    files++;
    if (ref.path !== expected) errors.push(`${where}: 路径应为 ${expected}`);
    const file = join(dist, ref.path);
    if (!existsSync(file)) return errors.push(`${where}: 缺少文件 ${ref.path}`);
    const buf = readFileSync(file);
    if (buf.length !== ref.size)
      errors.push(`${where}: ${ref.path} 大小 ${buf.length}，索引记录 ${ref.size}`);
    if (sha256(buf) !== ref.sha256) errors.push(`${where}: ${ref.path} sha256 不符`);
  };
  if (!errors.length) {
    for (const r of index.roles) {
      for (const v of r.versions) {
        const where = `${r.id}@${v.version}`;
        check(where, v.package, `packages/${r.id}/${v.version}.zip`);
        if (v.readme) check(where, v.readme, `readme/${r.id}/${v.version}.md`);
      }
    }
  }
  return { errors, index, files };
}
