import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectoryInspection, GitRunResult } from './gitRepository';
import { createSettingsFile, type SettingsFile } from './settingsFile';
import { createWorkspaceService, toDisplayPath } from './workspaces';

let dir: string;
let settings: SettingsFile;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fynvra-workspaces-'));
  settings = createSettingsFile({ filePath: join(dir, 'settings.json') });
});

afterEach(() => {
  settings.flush();
  rmSync(dir, { recursive: true, force: true });
});

const repo = (root: string, name = 'fynvra'): DirectoryInspection => ({
  ok: true,
  vcs: 'git',
  root,
  name,
  defaultBranch: 'main',
});

const plainDir = (root: string, name = 'notes'): DirectoryInspection => ({
  ok: true,
  vcs: 'none',
  root,
  name,
});

const service = (
  inspection:
    | DirectoryInspection
    | ((dir: string, options: { plain: boolean }) => DirectoryInspection),
  platform: NodeJS.Platform = 'linux'
) => {
  let next = 0;
  return createWorkspaceService({
    settings,
    inspect: async (dir, options) =>
      typeof inspection === 'function' ? inspection(dir, options) : inspection,
    newId: () => `ws-${++next}`,
    home: '/home/dev',
    platform,
  });
};

describe('createWorkspaceService', () => {
  it('挂入仓库后写入 settings，Renderer 视图只有 id 与展示路径', async () => {
    const workspaces = service(repo('/home/dev/code/fynvra'));
    const result = await workspaces.addDirectory('/home/dev/code/fynvra');
    expect(result).toEqual({
      ok: true,
      created: true,
      workspace: {
        id: 'ws-1',
        name: 'fynvra',
        displayPath: '~/code/fynvra',
        vcs: 'git',
        defaultBranch: 'main',
      },
    });
    expect(workspaces.list()).toEqual([result.ok && result.workspace]);
    expect(workspaces.list()[0]).not.toHaveProperty('repoPath');
    expect(settings.read().workspaces).toEqual([
      {
        id: 'ws-1',
        name: 'fynvra',
        repoPath: '/home/dev/code/fynvra',
        vcs: 'git',
        defaultBranch: 'main',
      },
    ]);
    expect(workspaces.get('ws-1')?.repoPath).toBe('/home/dev/code/fynvra');
  });

  it('同一仓库重复挂入时返回已有记录，不产生重复条目', async () => {
    const workspaces = service(repo('/repos/fynvra'));
    await workspaces.addDirectory('/repos/fynvra');
    const again = await workspaces.addDirectory('/repos/fynvra');
    expect(again).toMatchObject({ ok: true, created: false, workspace: { id: 'ws-1' } });
    expect(settings.read().workspaces).toHaveLength(1);
  });

  it('Windows 下按大小写不敏感判重', async () => {
    const first = service(repo('C:\\Repos\\Fynvra'), 'win32');
    await first.addDirectory('C:\\Repos\\Fynvra');
    const again = await service(repo('c:\\repos\\fynvra'), 'win32').addDirectory(
      'c:\\repos\\fynvra'
    );
    expect(again).toMatchObject({ ok: true, created: false });
    expect(settings.read().workspaces).toHaveLength(1);
  });

  describe('refreshVcs', () => {
    const onChanged = vi.fn();
    const mount = async (current: { value: DirectoryInspection }) => {
      let clock = 0;
      onChanged.mockClear();
      const workspaces = createWorkspaceService({
        onChanged,
        settings,
        inspect: async () => current.value,
        newId: () => 'ws-1',
        platform: 'linux',
        now: () => (clock += 10_000),
      });
      await workspaces.addDirectory('/home/dev/notes');
      return workspaces;
    };

    it('inspect 期间别处写入的 autoCommit 不被旧记录冲掉', async () => {
      let release: (value: DirectoryInspection) => void = () => {};
      let inspected = 0;
      const workspaces = createWorkspaceService({
        settings,
        inspect: async () =>
          ++inspected === 1
            ? plainDir('/home/dev/notes')
            : new Promise<DirectoryInspection>((resolve) => (release = resolve)),
        newId: () => 'ws-1',
        platform: 'linux',
      });
      await workspaces.addDirectory('/home/dev/notes');
      const refreshing = workspaces.refreshVcs('ws-1', { force: true });
      settings.update((current) => ({
        ...current,
        workspaces: current.workspaces.map((item) => ({ ...item, autoCommit: true })),
      }));
      release(repo('/home/dev/notes', 'notes'));
      await refreshing;
      expect(workspaces.get('ws-1')).toMatchObject({
        vcs: 'git',
        defaultBranch: 'main',
        autoCommit: true,
      });
    });

    it('目录 git init 成为仓库根目录后 none → git，并记下默认分支', async () => {
      const current = { value: plainDir('/home/dev/notes') };
      const workspaces = await mount(current);
      current.value = repo('/home/dev/notes', 'notes');
      await workspaces.refreshVcs();
      expect(settings.read().workspaces[0]).toEqual({
        id: 'ws-1',
        name: 'notes',
        repoPath: '/home/dev/notes',
        vcs: 'git',
        defaultBranch: 'main',
      });
      expect(onChanged).toHaveBeenCalledTimes(1);
    });

    it('在外层仓库里的普通目录（not-repo-root）保持 none', async () => {
      const current = { value: plainDir('/home/dev/notes') };
      const workspaces = await mount(current);
      current.value = { ok: false, code: 'not-repo-root', repoRoot: '/home/dev', error: 'x' };
      await workspaces.refreshVcs();
      expect(settings.read().workspaces[0]?.vcs).toBe('none');
    });

    it('git → none 只在目录已不是仓库时；出错不动', async () => {
      const current = { value: repo('/home/dev/notes', 'notes') };
      const workspaces = await mount(current);
      current.value = { ok: false, code: 'failed', error: 'gone' };
      await workspaces.refreshVcs();
      expect(settings.read().workspaces[0]?.vcs).toBe('git');
      current.value = plainDir('/home/dev/notes');
      await workspaces.refreshVcs();
      expect(settings.read().workspaces[0]).toEqual({
        id: 'ws-1',
        name: 'notes',
        repoPath: '/home/dev/notes',
        vcs: 'none',
      });
    });

    it('没变化时不写 settings', async () => {
      const current = { value: plainDir('/home/dev/notes') };
      const workspaces = await mount(current);
      const update = vi.spyOn(settings, 'update');
      await workspaces.refreshVcs();
      expect(update).not.toHaveBeenCalled();
      expect(onChanged).not.toHaveBeenCalled();
    });

    it('onlyPlain 只检测根目录已有 .git 的普通目录，其余不起 git', async () => {
      const notes = join(dir, 'notes');
      mkdirSync(notes);
      let next = 0;
      let clock = 0;
      const inspect = vi.fn(async (root: string) =>
        root === notes ? plainDir(notes) : repo(root)
      );
      const workspaces = createWorkspaceService({
        settings,
        inspect,
        newId: () => `ws-${++next}`,
        platform: 'linux',
        now: () => (clock += 10_000),
      });
      await workspaces.addDirectory(notes);
      await workspaces.addDirectory(join(dir, 'repo'));
      inspect.mockClear();
      await workspaces.refreshVcs(undefined, { onlyPlain: true });
      expect(inspect).not.toHaveBeenCalled();

      mkdirSync(join(notes, '.git'));
      inspect.mockResolvedValueOnce(repo(notes, 'notes'));
      await workspaces.refreshVcs(undefined, { onlyPlain: true });
      expect(inspect).toHaveBeenCalledTimes(1);
      expect(inspect).toHaveBeenCalledWith(notes, { plain: false });
      expect(workspaces.get('ws-1')?.vcs).toBe('git');
    });

    it('5 秒内不重复检测', async () => {
      const inspect = vi.fn(async () => plainDir('/home/dev/notes'));
      const workspaces = createWorkspaceService({
        settings,
        inspect,
        newId: () => 'ws-1',
        platform: 'linux',
        now: () => 1_000,
      });
      await workspaces.addDirectory('/home/dev/notes');
      await workspaces.refreshVcs();
      await workspaces.refreshVcs();
      expect(inspect).toHaveBeenCalledTimes(2);
    });
  });

  it('普通目录按 vcs: none 挂入，没有默认分支', async () => {
    const result = await service(plainDir('/home/dev/notes')).addDirectory('/home/dev/notes');
    expect(result).toEqual({
      ok: true,
      created: true,
      workspace: { id: 'ws-1', name: 'notes', displayPath: '~/notes', vcs: 'none' },
    });
    expect(settings.read().workspaces).toEqual([
      { id: 'ws-1', name: 'notes', repoPath: '/home/dev/notes', vcs: 'none' },
    ]);
  });

  it('plain 原样交给 inspect（用户选了「仍然挂入该子目录」）', async () => {
    const inspect = vi.fn((dir: string, options: { plain: boolean }) =>
      options.plain ? plainDir(dir, 'src') : repo('/repos/fynvra')
    );
    const workspaces = service(inspect);
    const result = await workspaces.addDirectory('/repos/fynvra/src', { plain: true });
    expect(inspect).toHaveBeenCalledWith('/repos/fynvra/src', { plain: true });
    expect(result).toMatchObject({ ok: true, workspace: { vcs: 'none', name: 'src' } });
    await workspaces.addDirectory('/repos/fynvra');
    expect(inspect).toHaveBeenLastCalledWith('/repos/fynvra', { plain: false });
  });

  it.each<[string, DirectoryInspection]>([
    [
      '仓库子目录',
      {
        ok: false,
        code: 'not-repo-root',
        repoRoot: '/repos/fynvra',
        error: '所选目录位于 git 仓库 /repos/fynvra 内',
      },
    ],
    ['目录不存在', { ok: false, code: 'failed', error: '目录不存在或无法访问：/tmp/gone' }],
  ])('%s：原样返回，不改动 settings', async (_label, rejected) => {
    expect(await service(rejected).addDirectory('/tmp/x')).toEqual(rejected);
    expect(settings.read().workspaces).toEqual([]);
  });

  it('按 id 移除；未知 id 返回 false', async () => {
    const workspaces = service(repo('/repos/fynvra'));
    await workspaces.addDirectory('/repos/fynvra');
    expect(workspaces.remove('ws-404')).toBe(false);
    expect(workspaces.remove('ws-1')).toBe(true);
    expect(workspaces.list()).toEqual([]);
  });

  it('ensureForBot 为独立 Bot 建私有目录与 hidden 普通工作区，按 botId 复用且 summary 不带 botId', async () => {
    const botsDir = join(dir, 'bots');
    const onChanged = vi.fn();
    let next = 0;
    const workspaces = createWorkspaceService({
      settings,
      botsDir,
      newId: () => `ws-${++next}`,
      onChanged,
      platform: 'linux',
    });
    const first = await workspaces.ensureForBot('bot-1', '代码审查');
    expect(first).toEqual({
      id: 'ws-1',
      name: '代码审查',
      repoPath: join(botsDir, 'bot-1'),
      vcs: 'none',
      hidden: true,
      botId: 'bot-1',
    });
    expect(existsSync(first.repoPath)).toBe(true);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(workspaces.list()).toEqual([
      {
        id: 'ws-1',
        name: '代码审查',
        displayPath: first.repoPath,
        vcs: 'none',
        hidden: true,
      },
    ]);
    expect(workspaces.list()[0]).not.toHaveProperty('botId');

    // 同一个 Bot 再次调用复用同一个工作区，不重复创建也不重复广播
    const reused = await workspaces.ensureForBot('bot-1', '改名');
    expect(reused.id).toBe('ws-1');
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(workspaces.findByBotId('bot-1')?.id).toBe('ws-1');
    expect(workspaces.defaultBotPath('bot-1')).toBe(join(botsDir, 'bot-1'));

    // 默认目录被删除后，ensureForBot 仍会重建默认目录
    rmSync(first.repoPath, { recursive: true, force: true });
    expect(existsSync(first.repoPath)).toBe(false);
    await workspaces.ensureForBot('bot-1', '代码审查');
    expect(existsSync(first.repoPath)).toBe(true);

    // relocateForBot：改私有工作区路径且 id 不变并广播；自定义路径不存在时 ensureForBot 不自动创建
    const customDir = join(dir, 'custom-bot-dir');
    mkdirSync(customDir, { recursive: true });
    const relocated = workspaces.relocateForBot('bot-1', customDir);
    expect(relocated).toMatchObject({
      id: 'ws-1',
      repoPath: customDir,
      hidden: true,
      botId: 'bot-1',
    });
    expect(onChanged).toHaveBeenCalledTimes(2);
    // 重复传相同路径不触发广播
    workspaces.relocateForBot('bot-1', customDir);
    expect(onChanged).toHaveBeenCalledTimes(2);
    // 删掉自定义目录后，ensureForBot 不静默 mkdir
    rmSync(customDir, { recursive: true, force: true });
    const afterMissing = await workspaces.ensureForBot('bot-1', '代码审查');
    expect(afterMissing.id).toBe('ws-1');
    expect(afterMissing.repoPath).toBe(customDir);
    expect(existsSync(customDir)).toBe(false);
    // 未知 botId 调 relocateForBot 返回 undefined
    expect(workspaces.relocateForBot('bot-unknown', customDir)).toBeUndefined();
  });
});

describe('toDisplayPath', () => {
  it('非 Windows 下把 home 前缀缩写为 ~', () => {
    expect(toDisplayPath('/home/dev', '/home/dev', 'linux')).toBe('~');
    expect(toDisplayPath('/home/dev/a', '/home/dev', 'darwin')).toBe('~/a');
    expect(toDisplayPath('/home/developer/a', '/home/dev', 'linux')).toBe('/home/developer/a');
  });

  it('Windows 下保留原路径', () => {
    expect(toDisplayPath('C:\\Users\\dev\\a', 'C:\\Users\\dev', 'win32')).toBe('C:\\Users\\dev\\a');
  });
});

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const mkdirIn = (name: string): string => {
  const path = join(realpathSync.native(dir), name);
  mkdirSync(path);
  return path;
};

describe.skipIf(!hasGit)('.git 监视器（真实 fs + git）', () => {
  let previousCeiling: string | undefined;
  beforeEach(() => {
    previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = realpathSync.native(dir);
  });
  afterEach(() => {
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
  });

  it('普通目录里 git init 后自动变为 git，广播一次，并关闭监视器', async () => {
    const folder = mkdirIn('plain');
    const onChanged = vi.fn();
    const workspaces = createWorkspaceService({ settings, onChanged, watchGitInit: true });
    try {
      const added = await workspaces.addDirectory(folder);
      expect(added).toMatchObject({ ok: true, workspace: { vcs: 'none' } });
      // 挂入时的检测已占用 5 秒节流窗口；监视器必须绕过它
      await workspaces.refreshVcs();
      const id = added.ok ? added.workspace.id : '';
      expect(workspaces.watchedIds()).toEqual([id]);

      execFileSync('git', ['init', '-q'], { cwd: folder });
      await vi.waitFor(() => expect(workspaces.get(id)?.vcs).toBe('git'), { timeout: 5_000 });
      expect(onChanged).toHaveBeenCalledTimes(1);
      expect(workspaces.watchedIds()).toEqual([]);
    } finally {
      workspaces.dispose();
    }
  });

  it('移除工作区或 dispose 时关闭监视器', async () => {
    const a = mkdirIn('a');
    const b = mkdirIn('b');
    const workspaces = createWorkspaceService({ settings, watchGitInit: true });
    const first = await workspaces.addDirectory(a);
    await workspaces.addDirectory(b);
    expect(workspaces.watchedIds()).toHaveLength(2);
    workspaces.remove(first.ok ? first.workspace.id : '');
    expect(workspaces.watchedIds()).toHaveLength(1);
    workspaces.dispose();
    expect(workspaces.watchedIds()).toEqual([]);
  });
});

describe('initGit', () => {
  /** 假 git：rev-parse 失败（不是仓库），其余成功且输出为空（身份未设置） */
  const fakeRun = (overrides: Record<string, GitRunResult> = {}) => {
    const calls: string[] = [];
    const run = async (args: string[], _cwd: string): Promise<GitRunResult> => {
      calls.push(args.join(' '));
      return (
        overrides[args[0] ?? ''] ??
        (args[0] === 'rev-parse' ? { ok: false, error: 'not a repo' } : { ok: true, stdout: '' })
      );
    };
    return { calls, run };
  };

  /** 普通目录工作区；`initialized` 后 inspect 返回 git 仓库 */
  const setup = async (run: ReturnType<typeof fakeRun>['run']) => {
    const folder = realpathSync.native(dir);
    let initialized = false;
    const onChanged = vi.fn();
    const workspaces = createWorkspaceService({
      settings,
      inspect: async () => (initialized ? repo(folder, 'notes') : plainDir(folder)),
      newId: () => 'ws-1',
      run,
      gitUserName: () => 'alice',
      onChanged,
    });
    await workspaces.addDirectory(folder);
    return { workspaces, onChanged, markInitialized: () => (initialized = true) };
  };

  it('成功后记录带 autoCommit: true，并刷新为 git 工作区', async () => {
    const git = fakeRun();
    const { workspaces, onChanged, markInitialized } = await setup(async (args, cwd) => {
      if (args[0] === 'commit') markInitialized();
      return git.run(args, cwd);
    });
    expect(await workspaces.initGit('ws-1')).toEqual({ ok: true, alreadyRepo: false });
    expect(workspaces.get('ws-1')).toMatchObject({
      vcs: 'git',
      defaultBranch: 'main',
      autoCommit: true,
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(git.calls).toContain('init');
  });

  it('已经是仓库根目录：只刷新，不打标记', async () => {
    const git = fakeRun({ 'rev-parse': { ok: true, stdout: realpathSync.native(dir) } });
    const { workspaces, markInitialized } = await setup(git.run);
    markInitialized();
    expect(await workspaces.initGit('ws-1')).toEqual({ ok: true, alreadyRepo: true });
    expect(git.calls).not.toContain('init');
    expect(workspaces.get('ws-1')).toMatchObject({ vcs: 'git' });
    expect(workspaces.get('ws-1')?.autoCommit).toBeUndefined();
  });

  it('git 不可用：返回 git-missing，不打标记', async () => {
    const git = fakeRun({ '--version': { ok: false, error: 'ENOENT', missingGit: true } });
    const { workspaces } = await setup(git.run);
    expect(await workspaces.initGit('ws-1')).toMatchObject({ ok: false, code: 'git-missing' });
    expect(workspaces.get('ws-1')).toMatchObject({ vcs: 'none' });
    expect(workspaces.get('ws-1')?.autoCommit).toBeUndefined();
  });

  it('未知工作区或已是 git 工作区：报错，不调用 git', async () => {
    const git = fakeRun();
    const workspaces = createWorkspaceService({
      settings,
      inspect: async () => repo('/repos/x'),
      newId: () => 'ws-git',
      run: git.run,
    });
    await workspaces.addDirectory('/repos/x');
    expect(await workspaces.initGit('nope')).toMatchObject({ ok: false });
    expect(await workspaces.initGit('ws-git')).toMatchObject({ ok: false });
    expect(git.calls).toEqual([]);
  });
});
