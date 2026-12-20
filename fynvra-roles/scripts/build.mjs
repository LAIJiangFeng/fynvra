#!/usr/bin/env node
// 构建 dist：角色包、readme、roles-index.json；环境变量里有私钥时写 roles-index.json.sig。
// 用法：node scripts/build.mjs --out <输出目录> [--prev <上一版 dist 目录>] [--commit <sha>] [--root <注册表目录>]
// 私钥（PKCS8 PEM）从环境变量 FYNVRA_ROLE_INDEX_SIGNING_KEY 读取；没有时只构建、不签名。
import { parseArgs } from 'node:util';
import { build } from './lib/build.mjs';
import { fail } from './lib/roles.mjs';
import { SIGNING_KEY_ENV } from './lib/sign.mjs';

const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    prev: { type: 'string' },
    commit: { type: 'string' },
    root: { type: 'string' },
  },
});
if (!values.out) {
  fail('用法：node scripts/build.mjs --out <dir> [--prev <dist>] [--commit <sha>] [--root <dir>]');
}

try {
  const { index, signed } = build({ ...values, keyPem: process.env[SIGNING_KEY_ENV] });
  const versions = index.roles.reduce((n, r) => n + r.versions.length, 0);
  console.log(
    `构建完成：sequence ${index.sequence}，${index.roles.length} 个角色，${versions} 个版本，` +
      `${index.revoked.length} 条撤回记录，${signed ? '已签名' : '未签名（没有私钥）'}。`
  );
} catch (e) {
  fail(e.message);
}
