import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { authorErrors } from './lib/author.mjs';
import { makeRegistry, ROLE_ID, validRole } from './lib/fixture.mjs';

const SCRIPT = fileURLToPath(new URL('./check-author.mjs', import.meta.url));

// 从对象表里读角色，没有返回 null
const reader = (map) => (id) => map[id] ?? null;

test('author 与 PR 作者一致（不分大小写）时通过', () => {
  const errs = authorErrors({
    prAuthor: 'Tester',
    ids: ['a-abc123', 'b-abc123'],
    readHead: reader({ 'a-abc123': { author: 'tester' }, 'b-abc123': { author: 'TESTER' } }),
    readBase: reader({ 'b-abc123': { author: 'tester' } }),
  });
  assert.deepEqual(errs, []);
});

test('新 role.json 的 author 与 PR 作者不一致时报错', () => {
  const errs = authorErrors({
    prAuthor: 'tester',
    ids: ['a-abc123'],
    readHead: reader({ 'a-abc123': { author: 'someone-else' } }),
    readBase: reader({}),
  });
  assert.equal(errs.length, 1);
  assert.match(errs[0], /与 PR 作者 tester 不一致/);
});

test('基线上已有角色的作者不是 PR 作者时报错（即使新 role.json 改成了 PR 作者）', () => {
  const errs = authorErrors({
    prAuthor: 'tester',
    ids: ['a-abc123', 'gone-abc123'],
    readHead: reader({ 'a-abc123': { author: 'tester' } }),
    // gone-abc123 在本 PR 里被删掉：基线作者同样要核对
    readBase: reader({ 'a-abc123': { author: 'owner' }, 'gone-abc123': { author: 'owner' } }),
  });
  assert.equal(errs.length, 2);
  assert.ok(errs.every((e) => /基线上这个角色的作者是 "owner"/.test(e)));
});

test('没有 PR_AUTHOR（本地运行）时跳过并提示', () => {
  const env = { ...process.env };
  delete env.PR_AUTHOR;
  const r = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /跳过作者校验/);
});

test('在 git 仓库里按基线比对改动的角色', (t) => {
  const { root, writeRole } = makeRegistry();
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: root,
      stdio: 'pipe',
    });
  try {
    git('init', '-q', '-b', 'main');
  } catch {
    t.skip('没有可用的 git');
    return;
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'pr');
  writeRole({ ...validRole(), version: '1.0.1' });
  git('commit', '-q', '-am', 'bump');
  const run = (prAuthor) =>
    spawnSync(process.execPath, [SCRIPT, '--root', root, '--base', 'main'], {
      env: { ...process.env, PR_AUTHOR: prAuthor },
      encoding: 'utf8',
    });
  // 基线作者 tester 自己发新版本：通过
  const ok = run('TESTER');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /1 个改动的角色/);
  // 别人给 tester 的角色发新版本，还把 author 改成自己：基线作者不符，拦下
  writeRole({ ...validRole(), version: '1.0.1', author: 'intruder' });
  git('commit', '-q', '-am', 'hijack');
  const bad = run('intruder');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /基线上这个角色的作者是 "tester"/);
  assert.ok(bad.stderr.includes(`roles/${ROLE_ID}`));
});
