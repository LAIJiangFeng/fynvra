#!/usr/bin/env node
// 生成索引签名用的 Ed25519 密钥对：PKCS8 私钥（0600，已存在则拒绝覆盖，绝不打印）和 SPKI 公钥。
// 用法：node scripts/gen-key.mjs [--out <目录>]，默认 ~/.fynvra-signing/
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fail } from './lib/roles.mjs';

const { values } = parseArgs({ options: { out: { type: 'string' } } });
const dir = resolve(values.out ?? join(homedir(), '.fynvra-signing'));
const privFile = join(dir, 'fynvra-role-index-signing-key.pem');
const pubFile = join(dir, 'role-index-public.pem');

const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

mkdirSync(dir, { recursive: true, mode: 0o700 });
try {
  writeFileSync(privFile, privateKey, { flag: 'wx', mode: 0o600 });
  writeFileSync(pubFile, publicKey, { flag: 'wx' });
} catch (e) {
  if (e.code === 'EEXIST') fail(`${dir} 里已有密钥文件，拒绝覆盖。请换一个 --out 目录`);
  throw e;
}

console.log(`私钥已写入：${privFile}（不要提交到任何仓库）`);
console.log(`公钥已写入：${pubFile}\n`);
console.log(publicKey);
console.log('下一步：');
console.log('  1. 把私钥存为仓库 secret FYNVRA_ROLE_INDEX_SIGNING_KEY：');
console.log(`     gh secret set FYNVRA_ROLE_INDEX_SIGNING_KEY < ${privFile}`);
console.log(
  '  2. 把公钥保存为本仓库的 keys/role-index-public.pem 并提交，publish 工作流用它验证 dist。'
);
console.log('  3. 把公钥内置进 Fynvra 客户端的角色市场配置。');
