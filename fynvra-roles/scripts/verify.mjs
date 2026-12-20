#!/usr/bin/env node
// 校验 dist：用 SPKI 公钥验签，再核对索引契约与每个文件的 sha256 和大小。
// 用法：node scripts/verify.mjs --dist <dist 目录> --public-key <公钥 pem 文件>
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fail } from './lib/roles.mjs';
import { verifyDist } from './lib/verify.mjs';

const { values } = parseArgs({
  options: { dist: { type: 'string' }, 'public-key': { type: 'string' } },
});
if (!values.dist || !values['public-key']) {
  fail('用法：node scripts/verify.mjs --dist <dir> --public-key <pem>');
}

const { errors, index, files } = verifyDist(
  values.dist,
  readFileSync(values['public-key'], 'utf8')
);
if (errors.length) fail(`dist 校验失败：\n  ${errors.join('\n  ')}`);
console.log(
  `验签通过：sequence ${index.sequence}，${index.roles.length} 个角色，核对了 ${files} 个文件。`
);
