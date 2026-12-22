import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { groupSensitivePaths } from '../agentHost/agentHost';
import { type BotFolderFs, botWorkDir, validateBotFolder } from './folder';

const dirs: string[] = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'fynvra-bot-folder-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Bot 工作文件夹校验（folder）', () => {
  it('botWorkDir：校验 botId 并返回默认私有路径', () => {
    expect(botWorkDir('/data/bots', 'b1')).toBe(join('/data/bots', 'b1'));
    expect(() => botWorkDir('/data/bots', '../evil')).toThrow(/invalid bot id/);
  });

  it('validateBotFolder：拒绝驱动器根、/、家目录、userData、~/.ssh 与非目录，允许普通项目子目录', async () => {
    const root = makeTempDir();
    const fakeHome = join(root, 'home');
    const sshDir = join(fakeHome, '.ssh');
    const userData = join(root, 'userData');
    const agentDir = join(userData, 'agent');
    const workDir = join(root, 'work', 'bot-space');
    const fileInsteadOfDir = join(root, 'work', 'note.md');

    mkdirSync(sshDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(fileInsteadOfDir, 'hi');

    const sensitivePaths = groupSensitivePaths(agentDir, { home: fakeHome, env: {} });
    const fakeRootFs: BotFolderFs = {
      realpath: async (p) => p,
      stat: async () => ({ isDirectory: () => true }),
    };

    expect(
      await validateBotFolder('C:\\', { sensitivePaths, fs: fakeRootFs, platform: 'win32' })
    ).toMatchObject({ ok: false, error: expect.stringContaining('工作文件夹') });
    expect(
      await validateBotFolder('/', { sensitivePaths, fs: fakeRootFs, platform: 'linux' })
    ).toMatchObject({ ok: false, error: expect.stringContaining('工作文件夹') });

    expect(await validateBotFolder(fakeHome, { sensitivePaths })).toMatchObject({
      ok: false,
      error: expect.stringContaining('家目录'),
    });
    expect(await validateBotFolder(userData, { sensitivePaths })).toMatchObject({
      ok: false,
      error: expect.stringContaining('Fynvra 数据目录'),
    });
    expect(await validateBotFolder(agentDir, { sensitivePaths })).toMatchObject({
      ok: false,
      error: expect.stringContaining('Fynvra 数据目录'),
    });
    expect(await validateBotFolder(sshDir, { sensitivePaths })).toMatchObject({
      ok: false,
      error: expect.stringContaining('凭据目录'),
    });

    expect(await validateBotFolder(join(root, 'missing'), { sensitivePaths })).toMatchObject({
      ok: false,
    });
    expect(await validateBotFolder(fileInsteadOfDir, { sensitivePaths })).toMatchObject({
      ok: false,
    });

    expect(await validateBotFolder(workDir, { sensitivePaths })).toEqual({
      ok: true,
      path: realpathSync(workDir),
    });
  });
});
