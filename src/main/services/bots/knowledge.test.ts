import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { groupSensitivePaths } from '../agentHost/agentHost';
import {
  botKnowledgeDir,
  botWorkDir,
  ensureBotKnowledgeDir,
  type KnowledgeFs,
  listBotKnowledgeFiles,
  MAX_KNOWLEDGE_FILES,
  readBotKnowledgePrompt,
  resolveBotKnowledgeDir,
  validateBotKnowledgeDir,
  validateBotWorkDir,
} from './knowledge';

const dirs: string[] = [];

function makeBotsDir() {
  const dir = mkdtempSync(join(tmpdir(), 'fynvra-bot-knowledge-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Bot 资料文件夹（knowledge）', () => {
  it('ensureBotKnowledgeDir：校验 botId 并懒创建目录', async () => {
    const botsDir = makeBotsDir();
    await expect(ensureBotKnowledgeDir(botsDir, '../evil')).rejects.toThrow(/invalid bot id/);
    const dir = await ensureBotKnowledgeDir(botsDir, 'bot-1');
    expect(dir).toBe(botKnowledgeDir(botsDir, 'bot-1'));
    expect(await listBotKnowledgeFiles(dir)).toEqual({ files: [], truncated: false });
    expect(await readBotKnowledgePrompt(dir)).toBeUndefined();
  });

  it('目录不存在或只有隐藏文件时，提示词返回 undefined', async () => {
    const botsDir = makeBotsDir();
    const missing = botKnowledgeDir(botsDir, 'assistant');
    expect(await readBotKnowledgePrompt(missing)).toBeUndefined();

    const dir = await ensureBotKnowledgeDir(botsDir, 'assistant');
    writeFileSync(join(dir, '.DS_Store'), 'x');
    mkdirSync(join(dir, '.git'), { recursive: true });
    writeFileSync(join(dir, '.git', 'config'), 'x');
    expect(await readBotKnowledgePrompt(dir)).toBeUndefined();
  });

  it('只列 3 层以内的非隐藏普通文件、跳过符号链接，并在非空时拼出带目录路径与清单的提示词', async () => {
    const botsDir = makeBotsDir();
    const dir = await ensureBotKnowledgeDir(botsDir, 'bot-2');
    writeFileSync(join(dir, 'template.md'), 't');
    writeFileSync(join(dir, '.hidden.md'), 'h');
    mkdirSync(join(dir, 'a', 'b', 'too-deep'), { recursive: true });
    writeFileSync(join(dir, 'a', 'level2.md'), '2');
    writeFileSync(join(dir, 'a', 'b', 'level3.md'), '3');
    writeFileSync(join(dir, 'a', 'b', 'too-deep', 'level4.md'), '4');

    const outside = join(botsDir, 'secret.txt');
    writeFileSync(outside, 'secret');
    let symlinkCreated = false;
    try {
      symlinkSync(outside, join(dir, 'link.txt'));
      symlinkCreated = true;
    } catch {
      // Windows 未开开发者模式可能无权建文件符号链接，跳过对应断言
    }

    const listing = await listBotKnowledgeFiles(dir);
    expect(listing).toEqual({
      files: ['template.md', 'a/level2.md', 'a/b/level3.md'],
      truncated: false,
    });
    if (symlinkCreated) expect(listing.files).not.toContain('link.txt');

    const prompt = await readBotKnowledgePrompt(dir);
    expect(prompt).toContain(`Folder: ${dir}`);
    expect(prompt).toContain('Read relevant files from this folder as needed before answering.');
    expect(prompt).toContain('- template.md\n- a/level2.md\n- a/b/level3.md');
    expect(prompt).not.toContain('level4.md');
    expect(prompt).not.toContain('.hidden.md');
  });

  it('文件数超过上限（50）时截断并标注总数提示', async () => {
    const botsDir = makeBotsDir();
    const dir = await ensureBotKnowledgeDir(botsDir, 'bot-cap');
    for (let i = 0; i < MAX_KNOWLEDGE_FILES + 5; i++) {
      writeFileSync(join(dir, `doc-${String(i).padStart(2, '0')}.md`), 'x');
    }
    const listing = await listBotKnowledgeFiles(dir);
    expect(listing.files).toHaveLength(MAX_KNOWLEDGE_FILES);
    expect(listing.truncated).toBe(true);
    const prompt = await readBotKnowledgePrompt(dir);
    expect(prompt).toContain(`showing first ${MAX_KNOWLEDGE_FILES} files`);
  });

  it('resolveBotKnowledgeDir：设了自定义目录优先返回它，否则回退默认目录', () => {
    const botsDir = join('/data', 'bots');
    expect(resolveBotKnowledgeDir(botsDir, { id: 'b1' })).toEqual({
      path: botKnowledgeDir(botsDir, 'b1'),
      custom: false,
    });
    expect(resolveBotKnowledgeDir(botsDir, { id: 'b1', knowledgeDir: '/projects/docs' })).toEqual({
      path: '/projects/docs',
      custom: true,
    });
  });

  it('validateBotKnowledgeDir：拒绝驱动器根、/、家目录、userData 与 ~/.ssh，允许普通项目子目录', async () => {
    const root = makeBotsDir();
    const fakeHome = join(root, 'home');
    const sshDir = join(fakeHome, '.ssh');
    const userData = join(root, 'userData');
    const agentDir = join(userData, 'agent');
    const projectDocs = join(root, 'workspace', 'docs');
    const fileInsteadOfDir = join(root, 'workspace', 'readme.md');

    mkdirSync(sshDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(projectDocs, { recursive: true });
    writeFileSync(fileInsteadOfDir, 'hi');

    const sensitivePaths = groupSensitivePaths(agentDir, { home: fakeHome, env: {} });

    // 1. 驱动器根目录与 POSIX `/` 被拒（用假 fs 验证跨平台根判定）
    const fakeRootFs: KnowledgeFs = {
      realpath: async (p) => p,
      stat: async () => ({ isDirectory: () => true }),
    };
    expect(
      await validateBotKnowledgeDir('C:\\', {
        sensitivePaths,
        fs: fakeRootFs,
        platform: 'win32',
      })
    ).toMatchObject({ ok: false, error: expect.stringContaining('根目录') });
    expect(
      await validateBotKnowledgeDir('/', {
        sensitivePaths,
        fs: fakeRootFs,
        platform: 'linux',
      })
    ).toMatchObject({ ok: false, error: expect.stringContaining('根目录') });

    // 2. 家目录本身被拒（它是 ~/.ssh 的上级）
    expect(await validateBotKnowledgeDir(fakeHome, { sensitivePaths })).toMatchObject({
      ok: false,
      error: expect.stringContaining('家目录'),
    });

    // 3. userData 及其子目录、agentDir 被拒
    expect(await validateBotKnowledgeDir(userData, { sensitivePaths })).toMatchObject({
      ok: false,
      error: expect.stringContaining('Fynvra 数据目录'),
    });
    expect(await validateBotKnowledgeDir(agentDir, { sensitivePaths })).toMatchObject({
      ok: false,
      error: expect.stringContaining('Fynvra 数据目录'),
    });

    // 4. ~/.ssh 被拒
    expect(await validateBotKnowledgeDir(sshDir, { sensitivePaths })).toMatchObject({
      ok: false,
      error: expect.stringContaining('凭据目录'),
    });

    // 5. 不存在的路径与非目录文件被拒
    expect(await validateBotKnowledgeDir(join(root, 'missing'), { sensitivePaths })).toMatchObject({
      ok: false,
    });
    expect(await validateBotKnowledgeDir(fileInsteadOfDir, { sensitivePaths })).toMatchObject({
      ok: false,
    });

    // 6. 普通项目下的子目录通过，并返回 realpath
    const ok = await validateBotKnowledgeDir(projectDocs, { sensitivePaths });
    expect(ok).toEqual({ ok: true, path: realpathSync(projectDocs) });
  });

  it('validateBotWorkDir：按同一规则校验工作文件夹并返回可读错误', async () => {
    const root = makeBotsDir();
    const fakeHome = join(root, 'home');
    const sshDir = join(fakeHome, '.ssh');
    const userData = join(root, 'userData');
    const agentDir = join(userData, 'agent');
    const workDir = join(root, 'work', 'bot-space');
    mkdirSync(sshDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    const sensitivePaths = groupSensitivePaths(agentDir, { home: fakeHome, env: {} });
    const fakeRootFs: KnowledgeFs = {
      realpath: async (p) => p,
      stat: async () => ({ isDirectory: () => true }),
    };

    expect(botWorkDir('/data/bots', 'b1')).toBe(join('/data/bots', 'b1'));
    expect(
      await validateBotWorkDir('/', { sensitivePaths, fs: fakeRootFs, platform: 'linux' })
    ).toMatchObject({ ok: false, error: expect.stringContaining('工作文件夹') });
    expect(await validateBotWorkDir(fakeHome, { sensitivePaths })).toMatchObject({
      ok: false,
      error: expect.stringContaining('工作文件夹'),
    });
    expect(await validateBotWorkDir(userData, { sensitivePaths })).toMatchObject({
      ok: false,
      error: expect.stringContaining('工作文件夹'),
    });
    expect(await validateBotWorkDir(workDir, { sensitivePaths })).toEqual({
      ok: true,
      path: realpathSync(workDir),
    });
  });
});
