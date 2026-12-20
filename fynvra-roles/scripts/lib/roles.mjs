// 读取并校验 roles/*/（role.json、技能目录、README）和 revoked.json
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  caseConflicts,
  entryNameProblem,
  isRoleId,
  MAX_README_SIZE,
  MAX_SKILL_SIZE,
  pathKeys,
  validateRevoked,
  validateRole,
} from './contract.mjs';

// 注册表根目录（scripts/ 的上一级）
export const REGISTRY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const sortedNames = (dir) => readdirSync(dir).sort();

function parseJson(file, label, errors) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    errors.push(`${label}: JSON 解析失败：${e.message}`);
    return undefined;
  }
}

// 遍历技能目录：不允许符号链接，统计大小，返回 [{ path, abs, size }]
function walkSkill(dir, rel, label, errs, out) {
  for (const name of sortedNames(dir)) {
    const abs = join(dir, name);
    const r = `${rel}/${name}`;
    const bad = entryNameProblem(name);
    if (bad) {
      errs.push(`${label}/${JSON.stringify(r)}: ${bad}`);
      continue;
    }
    // Windows 的目录联接（junction）也会被 lstat 识别为符号链接
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) errs.push(`${label}/${r}: 不允许符号链接`);
    else if (st.isDirectory()) walkSkill(abs, r, label, errs, out);
    else if (st.isFile()) out.push({ path: r, abs, size: st.size });
    else errs.push(`${label}/${r}: 不支持的文件类型`);
  }
}

// 校验技能目录与 role.skills 一一对应，返回打包用的文件列表（路径相对角色目录）
function loadSkills(roleDir, label, skills, errs) {
  const files = [];
  const skillsDir = join(roleDir, 'skills');
  const present = [];
  if (existsSync(skillsDir)) {
    if (lstatSync(skillsDir).isSymbolicLink()) {
      errs.push(`${label}/skills: 不允许符号链接`);
      return files;
    }
    for (const name of sortedNames(skillsDir)) {
      const st = lstatSync(join(skillsDir, name));
      if (st.isSymbolicLink()) errs.push(`${label}/skills/${name}: 不允许符号链接`);
      else if (!st.isDirectory()) errs.push(`${label}/skills/${name}: skills/ 下只能放技能目录`);
      else present.push(name);
    }
  }
  const keys = skills.map(pathKeys);
  const dupCase = skills.find((s, i) =>
    skills.some((o, j) => j < i && o !== s && keys[j].some((k) => keys[i].includes(k)))
  );
  if (dupCase) errs.push(`${label}/role.json: role.skills 中有只差大小写的技能 ${dupCase}`);
  for (const s of skills) {
    if (!present.includes(s)) errs.push(`${label}/skills/${s}: role.skills 引用了不存在的技能目录`);
  }
  for (const name of present) {
    const w = `${label}/skills/${name}`;
    if (!skills.includes(name)) {
      errs.push(`${w}: 技能目录没有列在 role.skills 中`);
      continue;
    }
    const before = errs.length;
    const list = [];
    walkSkill(join(skillsDir, name), `skills/${name}`, label, errs, list);
    if (!list.some((f) => f.path === `skills/${name}/SKILL.md`)) errs.push(`${w}: 缺少 SKILL.md`);
    const total = list.reduce((n, f) => n + f.size, 0);
    if (total > MAX_SKILL_SIZE) errs.push(`${w}: 总大小 ${total} 字节，超过 5 MB`);
    if (errs.length === before) files.push(...list);
  }
  return files;
}

// 返回 { roles: [{ dir, abs, role, files, readme }], errors: [string] }
// files 是技能文件列表；readme 是 README.md 的绝对路径（没有则为 null）
export function loadRoles(root = REGISTRY_ROOT) {
  const errors = [];
  const roles = [];
  const rolesDir = join(root, 'roles');
  if (!existsSync(rolesDir)) return { roles, errors };
  for (const dir of sortedNames(rolesDir)) {
    const label = `roles/${dir}`;
    const abs = join(rolesDir, dir);
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      errors.push(`${label}: roles/ 下只能放角色目录`);
      continue;
    }
    if (!isRoleId(dir)) errors.push(`${label}: 目录名不是合法的市场 id`);
    const errs = [];
    for (const name of sortedNames(abs)) {
      if (!['role.json', 'README.md', 'skills'].includes(name)) {
        errs.push(`${label}/${name}: 角色目录只允许 role.json、README.md 和 skills/`);
      } else if (lstatSync(join(abs, name)).isSymbolicLink()) {
        errs.push(`${label}/${name}: 不允许符号链接`);
      }
    }
    const roleFile = join(abs, 'role.json');
    if (!existsSync(roleFile)) {
      errors.push(...errs, `${label}: 缺少 role.json`);
      continue;
    }
    const role = parseJson(roleFile, `${label}/role.json`, errs);
    if (role !== undefined) errs.push(...validateRole(role, dir));
    const skills = Array.isArray(role?.role?.skills)
      ? role.role.skills.filter((s) => typeof s === 'string')
      : [];
    const files = loadSkills(abs, label, skills, errs);
    for (const c of caseConflicts(['role.json', ...files.map((f) => f.path)])) {
      errs.push(`${label}: 包内路径只差大小写：${c}`);
    }
    const readmeFile = join(abs, 'README.md');
    const readme = existsSync(readmeFile) ? readmeFile : null;
    const readmeSize = readme ? lstatSync(readme).size : 0;
    if (readme && readmeSize > MAX_README_SIZE) errs.push(`${label}/README.md: 超过 256 KB`);
    // 客户端会丢弃 readme.size 为 0 的版本，空 README 直接拒绝
    if (readme && readmeSize === 0) errs.push(`${label}/README.md: 不能是空文件，不需要说明请删掉`);
    if (errs.length) errors.push(...errs);
    else roles.push({ dir, abs, role, files, readme });
  }
  return { roles, errors };
}

export function loadRevoked(root = REGISTRY_ROOT) {
  const errors = [];
  const file = join(root, 'revoked.json');
  if (!existsSync(file)) return { revoked: [], errors: ['缺少 revoked.json'] };
  const revoked = parseJson(file, 'revoked.json', errors);
  if (revoked !== undefined) errors.push(...validateRevoked(revoked));
  return { revoked: revoked ?? [], errors };
}

export function fail(msg) {
  console.error(`错误：${msg}`);
  process.exit(1);
}
