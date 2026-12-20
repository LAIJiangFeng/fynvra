import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { authorErrors, changedRoleIds } from './lib/author.mjs';
import { makeRegistry, ROLE_ID, tmp, validRole } from './lib/fixture.mjs';

const SCRIPT = fileURLToPath(new URL('./check-author.mjs', import.meta.url));
const CHECK_YML = fileURLToPath(new URL('../.github/workflows/check.yml', import.meta.url));

// check.yml 里名为 name 的那一步 run: | 块的脚本（去掉缩进）
function stepScript(name) {
  const yml = readFileSync(CHECK_YML, 'utf8').replace(/\r\n/g, '\n');
  const step = yml.split(/^ {6}- /m).find((s) => s.startsWith(`name: ${name}\n`));
  const block = step?.split(/^ {8}run: \|\n/m)[1];
  assert.ok(block, `check.yml 里没有「${name}」这一步的 run 脚本`);
  const lines = block.split('\n');
  const end = lines.findIndex((l) => l.trim() !== '' && !l.startsWith(' '.repeat(10)));
  return (end < 0 ? lines : lines.slice(0, end)).map((l) => l.slice(10)).join('\n');
}

// 运行 check.yml 用的 bash；Windows 上取 Git 自带的 Git Bash（PATH 里的 bash 可能是 WSL），找不到返回 null
function findBash() {
  if (process.platform !== 'win32') return 'bash';
  try {
    // git --exec-path 形如 <Git 安装目录>/mingw64/libexec/git-core
    const dir = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
    const bash = resolve(dir, '..', '..', '..', 'bin', 'bash.exe');
    return existsSync(bash) ? bash : null;
  } catch {
    return null;
  }
}

// 在注册表临时目录里建 git 仓库：提交基线（main）后切到 pr 分支；没有 git 时返回 null
function initRepo(root) {
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
      { cwd: root, stdio: 'pipe' }
    );
  try {
    git('init', '-q', '-b', 'main');
  } catch {
    return null;
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'pr');
  return git;
}

// 以 PR 作者 prAuthor、基线 main 运行 check-author.mjs
const runCheck = (root, prAuthor) =>
  spawnSync(process.execPath, [SCRIPT, '--root', root, '--base', 'main'], {
    env: { ...process.env, PR_AUTHOR: prAuthor },
    encoding: 'utf8',
  });

// 和真实注册表一样按 2 空格缩进写 role.json（git 按内容相似度识别改名）
const writeJson = (file, obj) => writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`);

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

test('PR 新增角色：author 是 PR 作者（不分大小写）时通过，不是时拦下（git 仓库端到端）', (t) => {
  const { root } = makeRegistry();
  const git = initRepo(root);
  if (!git) return t.skip('没有可用的 git');
  // 基线上没有这个角色：只核对新 role.json 的 author
  const id = 'new-role-def456';
  const dir = join(root, 'roles', id);
  mkdirSync(join(dir, 'skills', 'demo'), { recursive: true });
  writeFileSync(join(dir, 'skills', 'demo', 'SKILL.md'), '# demo\n');
  writeJson(join(dir, 'role.json'), { ...validRole(), id, author: 'Newbie' });
  git('add', '-A');
  git('commit', '-q', '-m', 'add');
  const ok = runCheck(root, 'newbie');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /1 个改动的角色/);
  const bad = runCheck(root, 'someone');
  assert.notEqual(bad.status, 0);
  assert.ok(
    bad.stderr.includes(`roles/${id}/role.json: author "Newbie" 与 PR 作者 someone 不一致`),
    bad.stderr
  );
});

test('PR 把别人的角色挪成自己的新角色（git 识别为改名）时，按基线作者拦下', (t) => {
  const victim = { ...validRole(), id: 'victim-abc123', author: 'owner' };
  const { root, roleDir } = makeRegistry(victim);
  writeJson(join(roleDir, 'role.json'), victim);
  const git = initRepo(root);
  if (!git) return t.skip('没有可用的 git');
  // 仓库级打开改名和复制检测：不依赖本机全局配置（全局关掉改名时用例会失去意义），也覆盖 diff.renames=copies
  git('config', 'diff.renames', 'copies');
  // 整个目录挪到新 id，只改 id 和 author：git diff 默认把它识别成改名，旧路径不出现在 --name-only 里
  const id = 'mine-def456';
  renameSync(roleDir, join(root, 'roles', id));
  writeJson(join(root, 'roles', id, 'role.json'), { ...victim, id, author: 'intruder' });
  git('add', '-A');
  git('commit', '-q', '-m', 'move');
  const r = runCheck(root, 'intruder');
  assert.notEqual(r.status, 0, `别人的角色 victim-abc123 被删掉却通过了：\n${r.stdout}`);
  assert.ok(r.stderr.includes('roles/victim-abc123: 基线上这个角色的作者是 "owner"'), r.stderr);
});

test('check.yml 把 PR 作者和基线分支传给 check-author.mjs', () => {
  const yml = readFileSync(new URL('../.github/workflows/check.yml', import.meta.url), 'utf8');
  assert.match(yml, /^on: pull_request$/m);
  // 按步骤切开，env 和 run 必须在同一步里
  const steps = yml.split(/^ {6}- /m);
  const step = steps.find((s) => s.includes('scripts/check-author.mjs'));
  assert.ok(step, 'check.yml 没有运行 check-author.mjs');
  assert.match(step, /^ {10}PR_AUTHOR: \$\{\{ github\.event\.pull_request\.user\.login \}\}$/m);
  assert.match(step, /^ {10}BASE_REF: \$\{\{ github\.base_ref \}\}$/m);
  assert.match(step, /node scripts\/check-author\.mjs --base "origin\/\$BASE_REF"/);
  // 浅克隆没有 origin/<基线>，git diff 基线...HEAD 会失败
  const checkout = steps.find((s) => s.includes('actions/checkout'));
  assert.match(checkout ?? '', /fetch-depth: 0/);
});

test('PR 只在技能目录里新增中文文件名：changedRoleIds 取对 id，审核报告不误报 roles/ 以外的改动', (t) => {
  const { root, roleDir } = makeRegistry();
  // 审核报告步骤在注册表根目录运行 scripts/scan.mjs
  cpSync(dirname(SCRIPT), join(root, 'scripts'), { recursive: true });
  const git = initRepo(root);
  if (!git) return t.skip('没有可用的 git');
  // 仓库级打开 quotePath（git 默认值），不受本机全局配置影响：不关掉时中文路径输出成 "roles/…\344…"
  git('config', 'core.quotePath', 'true');
  // 审核报告比较的是 origin/<基线>...HEAD
  git('update-ref', 'refs/remotes/origin/main', 'main');
  writeFileSync(join(roleDir, 'skills', 'demo', '中文说明.md'), '说明\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'add');
  assert.deepEqual(changedRoleIds(root, 'origin/main'), [ROLE_ID]);

  const bash = findBash();
  if (!bash) return t.skip('没有可用的 bash（Windows 上需要 Git Bash）');
  // 按 GitHub Actions 的方式（bash --noprofile --norc -eo pipefail <脚本>）运行审核报告，返回 Summary 内容
  const report = () => {
    const dir = tmp();
    const script = join(dir, 'report.sh');
    const summary = join(dir, 'summary.md');
    writeFileSync(script, stepScript('审核报告'));
    writeFileSync(summary, '');
    const r = spawnSync(bash, ['--noprofile', '--norc', '-eo', 'pipefail', script], {
      cwd: root,
      env: { ...process.env, BASE_REF: 'main', GITHUB_STEP_SUMMARY: summary },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    return readFileSync(summary, 'utf8');
  };
  const only = report();
  assert.ok(only.includes(ROLE_ID), `审核报告没有列出改动的角色：\n${only}`);
  assert.ok(
    !only.includes('roles/ 以外的改动'),
    `只改了 roles/ 却报告了 roles/ 以外的改动：\n${only}`
  );
  // 对照：再改一个 roles/ 以外的中文文件名，这一节要出现，路径原样列出
  writeFileSync(join(root, '说明.md'), '说明\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'other');
  const other = report();
  assert.ok(other.includes('## ⚠️ roles/ 以外的改动'), other);
  assert.ok(other.split('\n').includes('说明.md'), other);
});
