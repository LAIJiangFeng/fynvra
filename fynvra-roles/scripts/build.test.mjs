import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import fs, { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, indexSizeProblem, packageLimitProblem } from './lib/build.mjs';
import { validateIndex } from './lib/contract.mjs';
import { makeRegistry, ROLE_ID, tmp, validRole } from './lib/fixture.mjs';
import { sha256 } from './lib/sign.mjs';
import { verifyDist } from './lib/verify.mjs';
import { createZip, readZip } from './lib/zip.mjs';

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const C1 = '1'.repeat(40);
const C2 = '2'.repeat(40);
const readIndex = (dir) => JSON.parse(readFileSync(join(dir, 'roles-index.json'), 'utf8'));

test('同样内容两次构建的包字节相同，包内只有 role.json 和 skills/', () => {
  const { root } = makeRegistry();
  const a = build({ root, out: tmp(), commit: C1 }).index;
  const b = build({ root, out: tmp(), commit: C1, now: new Date(Date.now() + 5000) }).index;
  const pa = a.roles[0].versions[0].package;
  assert.equal(pa.sha256, b.roles[0].versions[0].package.sha256);
  assert.equal(pa.path, `packages/${ROLE_ID}/1.0.0.zip`);
  assert.equal(a.roles[0].versions[0].readme.path, `readme/${ROLE_ID}/1.0.0.md`);
  assert.equal(a.sequence, 1);

  const out = tmp();
  build({ root, out, commit: C1 });
  const entries = readZip(readFileSync(join(out, pa.path))).map((e) => e.path);
  assert.deepEqual(entries, ['role.json', 'skills/demo/SKILL.md']);
});

test('确定性：文件时间、role.json 排版和 commit 不同，包字节仍相同', () => {
  const { root, roleDir } = makeRegistry();
  const a = build({ root, out: tmp(), commit: C1 }).index.roles[0].versions[0].package;

  // 改文件时间，并把 role.json 改成 4 空格缩进 + CRLF
  const t = new Date('2001-02-03T04:05:06Z');
  utimesSync(join(roleDir, 'skills', 'demo', 'SKILL.md'), t, t);
  writeFileSync(
    join(roleDir, 'role.json'),
    JSON.stringify(validRole(), null, 4).replace(/\n/g, '\r\n')
  );
  const out = tmp();
  const b = build({ root, out, commit: C2 }).index.roles[0].versions[0].package;
  assert.equal(b.sha256, a.sha256);
  assert.equal(b.size, a.size);

  // 包里的 role.json 就是完整的 role.json 内容
  const entry = readZip(readFileSync(join(out, b.path))).find((e) => e.path === 'role.json');
  assert.deepEqual(JSON.parse(entry.data.toString('utf8')), validRole());
});

test('不传 commit 时取 git rev-parse HEAD（构建仓库里的示例角色）', () => {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: SCRIPTS }).toString().trim();
  const { index } = build({ out: tmp() });
  assert.ok(index.roles.length > 0);
  for (const r of index.roles) {
    for (const v of r.versions) assert.equal(v.commit, head);
  }
});

test('sequence 递增、历史版本保留、已删除角色保留、revoked 写进索引', () => {
  const { root, writeRole } = makeRegistry();
  const d1 = tmp();
  build({ root, out: d1, commit: C1 });

  const r2 = validRole();
  r2.version = '1.1.0';
  r2.changelog = '第二版';
  writeRole(r2);
  writeFileSync(
    join(root, 'revoked.json'),
    JSON.stringify([{ id: ROLE_ID, versions: ['1.0.0'], reason: '有缺陷' }])
  );
  const d2 = tmp();
  const idx2 = build({ root, out: d2, prev: d1, commit: C2 }).index;
  assert.equal(idx2.sequence, 2);
  const vs = idx2.roles[0].versions;
  assert.deepEqual(
    vs.map((v) => [v.version, v.commit]),
    [
      ['1.1.0', C2],
      ['1.0.0', C1],
    ]
  );
  // 旧版本的包与 publishedAt 原样保留
  const old = readIndex(d1).roles[0].versions[0];
  assert.deepEqual(vs[1], old);
  assert.equal(sha256(readFileSync(join(d2, old.package.path))), old.package.sha256);
  assert.deepEqual(idx2.revoked, [{ id: ROLE_ID, versions: ['1.0.0'], reason: '有缺陷' }]);

  // 角色从 roles/ 删除后，上一版的条目和文件照样保留
  const empty = tmp();
  writeFileSync(join(empty, 'revoked.json'), '[]');
  const d3 = tmp();
  const idx3 = build({ root: empty, out: d3, prev: d2, commit: C2 }).index;
  assert.equal(idx3.sequence, 3);
  assert.deepEqual(idx3.roles, idx2.roles);
  assert.deepEqual(idx3.revoked, []);
});

test('同一版本号内容不同时构建失败，内容相同时复用原包', () => {
  const { root, roleDir } = makeRegistry();
  const d1 = tmp();
  const idx1 = build({ root, out: d1, commit: C1 }).index;
  const idx2 = build({ root, out: tmp(), prev: d1, commit: C2 }).index;
  assert.deepEqual(idx2.roles[0].versions, idx1.roles[0].versions);

  writeFileSync(join(roleDir, 'skills', 'demo', 'SKILL.md'), '# 改过了\n');
  assert.throws(() => build({ root, out: tmp(), prev: d1, commit: C2 }), /内容不同/);
});

test('签名往返：gen-key、构建签名后 verify 通过，改一个字节后失败', () => {
  const keys = tmp();
  execFileSync(process.execPath, [join(SCRIPTS, 'gen-key.mjs'), '--out', keys]);
  const priv = readFileSync(join(keys, 'fynvra-role-index-signing-key.pem'), 'utf8');
  const pubFile = join(keys, 'role-index-public.pem');
  assert.match(priv, /BEGIN PRIVATE KEY/);
  assert.match(readFileSync(pubFile, 'utf8'), /BEGIN PUBLIC KEY/);

  const { root } = makeRegistry();
  const out = tmp();
  // 走 CLI，覆盖「环境变量里有私钥时签名」
  const run = spawnSync(
    process.execPath,
    [join(SCRIPTS, 'build.mjs'), '--root', root, '--out', out, '--commit', C1],
    { env: { ...process.env, FYNVRA_ROLE_INDEX_SIGNING_KEY: priv }, encoding: 'utf8' }
  );
  assert.equal(run.status, 0, run.stderr);
  const sig = readFileSync(join(out, 'roles-index.json.sig'), 'utf8');
  assert.equal(Buffer.from(sig.trim(), 'base64').length, 64);

  const verify = (dist) =>
    spawnSync(
      process.execPath,
      [join(SCRIPTS, 'verify.mjs'), '--dist', dist, '--public-key', pubFile],
      { encoding: 'utf8' }
    );
  assert.equal(verify(out).status, 0, verify(out).stderr);

  // 改索引一个字节：验签失败
  const idxFile = join(out, 'roles-index.json');
  const bytes = readFileSync(idxFile);
  const bad = Buffer.from(bytes);
  bad[bad.length - 2] ^= 1;
  writeFileSync(idxFile, bad);
  assert.notEqual(verify(out).status, 0);
  writeFileSync(idxFile, bytes);

  // 改包一个字节：sha256 核对失败
  const pkg = join(out, readIndex(out).roles[0].versions[0].package.path);
  const zip = readFileSync(pkg);
  zip[0] ^= 1;
  writeFileSync(pkg, zip);
  const pub = readFileSync(pubFile, 'utf8');
  assert.ok(verifyDist(out, pub).errors.some((e) => /sha256/.test(e)));
});

test('verify：公钥不匹配、readme 被篡改时失败', () => {
  const gen = () =>
    generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
  const k1 = gen();
  const k2 = gen();
  const { root } = makeRegistry();
  const out = tmp();
  const { index, signed } = build({ root, out, commit: C1, keyPem: k1.privateKey });
  assert.equal(signed, true);
  assert.deepEqual(verifyDist(out, k1.publicKey).errors, []);
  assert.match(verifyDist(out, k2.publicKey).errors.join('\n'), /签名无效/);

  const readme = index.roles[0].versions[0].readme.path;
  writeFileSync(join(out, readme), '# 被改过\n');
  const errs = verifyDist(out, k1.publicKey).errors;
  assert.ok(
    errs.some((e) => e.includes(readme)),
    errs.join('\n')
  );
});

test('没有私钥时只构建不签名', () => {
  const { root } = makeRegistry();
  const out = tmp();
  const env = { ...process.env };
  delete env.FYNVRA_ROLE_INDEX_SIGNING_KEY;
  const run = spawnSync(
    process.execPath,
    [join(SCRIPTS, 'build.mjs'), '--root', root, '--out', out, '--commit', C1],
    { env, encoding: 'utf8' }
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /未签名/);
  assert.throws(() => readFileSync(join(out, 'roles-index.json.sig')));
});

test('已发布版本按条目内容比较：压缩级别不同但内容相同时复用原包', () => {
  const { root } = makeRegistry();
  const d1 = tmp();
  build({ root, out: d1, commit: C1 });

  // 把上一版的包换成同样条目、但用另一种压缩级别打出来的字节，并同步索引
  const idxFile = join(d1, 'roles-index.json');
  const idx = readIndex(d1);
  const ref = idx.roles[0].versions[0].package;
  const pkgFile = join(d1, ref.path);
  const entries = readZip(readFileSync(pkgFile)).map(({ path, data }) => ({ path, data }));
  const other = createZip(entries, 1);
  assert.notEqual(sha256(other), ref.sha256);
  writeFileSync(pkgFile, other);
  ref.sha256 = sha256(other);
  ref.size = other.length;
  writeFileSync(idxFile, JSON.stringify(idx));

  const d2 = tmp();
  // 换一个构建时间，确保 publishedAt 不变是因为复用了旧条目，而不是两次构建恰好在同一毫秒
  const now = new Date(Date.now() + 60_000);
  const v = build({ root, out: d2, prev: d1, commit: C2, now }).index.roles[0].versions[0];
  assert.deepEqual(v, idx.roles[0].versions[0]);
  assert.ok(readFileSync(join(d2, ref.path)).equals(other));
});

test('同一版本号删掉技能文件（条目变少）时构建失败', () => {
  const { root, roleDir } = makeRegistry();
  const extra = join(roleDir, 'skills', 'demo', 'extra.md');
  writeFileSync(extra, '# 附加说明\n');
  const d1 = tmp();
  build({ root, out: d1, commit: C1 });

  // 剩下的条目和旧包里的完全相同，只是少了一个文件，也算内容不同
  rmSync(extra);
  assert.throws(() => build({ root, out: tmp(), prev: d1, commit: C2 }), /内容不同/);
});

test('索引里 size 为 0 的文件不符合契约', () => {
  const { root } = makeRegistry();
  const out = tmp();
  const { index } = build({ root, out, commit: C1 });
  index.roles[0].versions[0].readme.size = 0;
  assert.ok(validateIndex(index).some((e) => /readme\.size/.test(e)));
});

test('索引里 name、author 只有空白时不符合契约', () => {
  const { root } = makeRegistry();
  const { index } = build({ root, out: tmp(), commit: C1 });
  index.roles[0].name = '   ';
  index.roles[0].author = '\t';
  const errs = validateIndex(index).join('\n');
  assert.match(errs, /roles\[0\]\.name: 不能只有空白/);
  assert.match(errs, /roles\[0\]\.author: 不能只有空白/);
});

test('scan 用 JSON 展示 MCP 参数', () => {
  const { root } = makeRegistry();
  const env = { ...process.env };
  delete env.GITHUB_STEP_SUMMARY;
  const run = spawnSync(process.execPath, [join(SCRIPTS, 'scan.mjs'), '--root', root], {
    env,
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stdout.includes('`npx` `["-y","x@1"]`'), run.stdout);
});

test('CI 与本地构建配置', () => {
  const wf = (name) => readFileSync(join(SCRIPTS, '..', '.github', 'workflows', name), 'utf8');
  // publish 不传 --commit，由 build 取实际检出的 HEAD
  assert.doesNotMatch(wf('publish.yml'), /--commit/);
  // check 在 dist 分支存在时传 --prev，且不引用 secret、权限只读
  const check = wf('check.yml');
  assert.match(check, /--prev/);
  assert.match(check, /contents: read/);
  assert.doesNotMatch(check, /secrets\./);
  // 本地试构建不再输出到 .build
  const pkg = JSON.parse(readFileSync(join(SCRIPTS, '..', 'package.json'), 'utf8'));
  assert.doesNotMatch(pkg.scripts.build, /\.build/);
  assert.doesNotMatch(readFileSync(join(SCRIPTS, '..', 'README.md'), 'utf8'), /--out \.build/);
});

test('客户端上限：条目数、解压总量、索引大小', () => {
  const small = { data: { length: 1 } };
  assert.equal(packageLimitProblem(Array(20_000).fill(small)), null);
  assert.match(packageLimitProblem(Array(20_001).fill(small)), /20000/);
  assert.equal(packageLimitProblem([{ data: { length: 200 * 1024 * 1024 } }]), null);
  assert.match(packageLimitProblem([{ data: { length: 200 * 1024 * 1024 + 1 } }]), /200 MB/);
  assert.equal(indexSizeProblem({ length: 2 * 1024 * 1024 }), null);
  assert.match(indexSizeProblem({ length: 2 * 1024 * 1024 + 1 }), /2 MB/);
});

test('build 检查解压总量上限：包内文件合计超过 200 MB 时失败', () => {
  const { root, roleDir } = makeRegistry();
  const big = join(roleDir, 'skills', 'demo', 'big.bin');
  writeFileSync(big, 'x');
  // 不真造 200 MB：让 build 读这个文件时拿到长度超限的假内容（校验阶段 lstat 看到的仍是 1 字节）；
  // build.mjs 用具名导入 readFileSync，改完 fs 对象要 syncBuiltinESMExports 才生效
  const orig = fs.readFileSync;
  fs.readFileSync = (file, ...rest) =>
    file === big ? { length: 200 * 1024 * 1024 + 1 } : orig(file, ...rest);
  syncBuiltinESMExports();
  try {
    assert.throws(() => build({ root, out: tmp(), commit: C1 }), /超过客户端上限 200 MB/);
  } finally {
    fs.readFileSync = orig;
    syncBuiltinESMExports();
  }
});

test('build 检查索引大小上限：生成的 roles-index.json 超过 2 MB 时失败', () => {
  const { root } = makeRegistry();
  // 上一版 dist：已下架角色有 400 个历史版本，每版 changelog 2000 个汉字（约 6 KB），合计超过 2 MB
  const prev = tmp();
  const pkg = Buffer.from('zip');
  const ref = {
    path: 'packages/old-role-abc123/shared.zip',
    sha256: sha256(pkg),
    size: pkg.length,
  };
  // 各版本共用一个包文件，只为把索引撑大
  mkdirSync(join(prev, 'packages', 'old-role-abc123'), { recursive: true });
  writeFileSync(join(prev, ref.path), pkg);
  const versions = Array.from({ length: 400 }, (_, i) => ({
    version: `1.0.${400 - i}`,
    commit: C1,
    changelog: '长'.repeat(2000),
    publishedAt: '2026-01-01T00:00:00.000Z',
    package: ref,
  }));
  const old = { id: 'old-role-abc123', name: '旧角色', description: '', author: 'a', versions };
  writeFileSync(
    join(prev, 'roles-index.json'),
    JSON.stringify({
      schemaVersion: 1,
      sequence: 1,
      generatedAt: '2026-01-01T00:00:00.000Z',
      roles: [old],
      revoked: [],
    })
  );
  assert.throws(
    () => build({ root, out: tmp(), prev, commit: C2 }),
    /roles-index\.json 共 \d+ 字节，超过客户端上限 2 MB/
  );
});
