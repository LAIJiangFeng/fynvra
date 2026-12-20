#!/usr/bin/env node
// PR 检查：本 PR 改动到的每个角色，新 role.json 和基线 role.json 的 author 都必须是 PR 作者。
// 用法：PR_AUTHOR=<登录名> node scripts/check-author.mjs --base <基线 ref> [--root <注册表目录>]
// 没有 PR_AUTHOR（本地运行）时跳过并提示。
import { parseArgs } from 'node:util';
import { authorErrors, changedRoleIds, readBaseRole, readHeadRole } from './lib/author.mjs';
import { fail, REGISTRY_ROOT } from './lib/roles.mjs';

const { values } = parseArgs({ options: { root: { type: 'string' }, base: { type: 'string' } } });
const root = values.root ?? REGISTRY_ROOT;
const prAuthor = process.env.PR_AUTHOR?.trim();
if (!prAuthor) {
  console.log('没有 PR_AUTHOR（本地运行），跳过作者校验。');
  process.exit(0);
}
if (!values.base) fail('缺少 --base <基线 ref>');
const ids = changedRoleIds(root, values.base);
const errs = authorErrors({
  prAuthor,
  ids,
  readHead: (id) => readHeadRole(root, id),
  readBase: (id) => readBaseRole(root, values.base, id),
});
if (errs.length) fail(`作者校验未通过（${errs.length} 项）：\n  ${errs.join('\n  ')}`);
console.log(`作者校验通过：${ids.length} 个改动的角色，PR 作者 ${prAuthor}。`);
