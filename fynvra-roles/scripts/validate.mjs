#!/usr/bin/env node
// 按契约 v1 校验 roles/*/ 与 revoked.json，出错时逐条列出「文件: 原因」并以非 0 退出。
// 用法：node scripts/validate.mjs [--root <注册表目录>]
import { parseArgs } from 'node:util';
import { fail, loadRevoked, loadRoles, REGISTRY_ROOT } from './lib/roles.mjs';

const { values } = parseArgs({ options: { root: { type: 'string' } } });
const root = values.root ?? REGISTRY_ROOT;
const { roles, errors } = loadRoles(root);
const { revoked, errors: revErrors } = loadRevoked(root);
const all = [...errors, ...revErrors];
if (all.length) fail(`校验未通过（${all.length} 项）：\n  ${all.join('\n  ')}`);
console.log(`校验通过：${roles.length} 个角色，${revoked.length} 条撤回记录。`);
