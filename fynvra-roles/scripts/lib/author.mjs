// PR 作者校验：PR 改动到的角色，新的 role.json 与基线上的 role.json 的 author 都必须是 PR 作者（不分大小写）。
// 防止冒用他人名义发布，也防止给别人的角色发新版本。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const same = (author, login) =>
  typeof author === 'string' && author.toLowerCase() === login.toLowerCase();

// readHead / readBase(id) 返回解析后的 role.json，不存在时返回 null；返回错误信息数组
export function authorErrors({ prAuthor, ids, readHead, readBase }) {
  const errs = [];
  for (const id of ids) {
    const head = readHead(id);
    if (head && !same(head.author, prAuthor)) {
      errs.push(
        `roles/${id}/role.json: author ${JSON.stringify(head.author)} 与 PR 作者 ${prAuthor} 不一致`
      );
    }
    const base = readBase(id);
    if (base && !same(base.author, prAuthor)) {
      errs.push(
        `roles/${id}: 基线上这个角色的作者是 ${JSON.stringify(base.author)}，PR 作者 ${prAuthor} 不能修改它（请作为新角色发布）`
      );
    }
  }
  return errs;
}

const git = (root, args) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// 本 PR 改动到的角色 id（相对 root 的 roles/<id>/）
// 关掉改名检测：否则把别人的角色挪成新 id 时只列出新路径，被挪走的原角色逃过基线作者检查
export function changedRoleIds(root, base) {
  // 关掉 quotePath：否则非 ASCII 路径会被加引号转义，取不出 id
  const out = git(root, [
    '-c',
    'core.quotePath=false',
    'diff',
    '--name-only',
    '--no-renames',
    '--relative',
    `${base}...HEAD`,
    '--',
    'roles/',
  ]);
  const ids = out
    .split('\n')
    .map((p) => p.split('/')[1])
    .filter(Boolean);
  return [...new Set(ids)].sort();
}

// 读工作区里的 role.json；不存在（角色被删）时返回 null
export function readHeadRole(root, id) {
  const file = join(root, 'roles', id, 'role.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

// 读基线上的 role.json；基线没有这个角色时返回 null
export function readBaseRole(root, base, id) {
  const spec = `${base}:./roles/${id}/role.json`;
  try {
    git(root, ['cat-file', '-e', spec]);
  } catch {
    return null;
  }
  return JSON.parse(git(root, ['show', spec]));
}
