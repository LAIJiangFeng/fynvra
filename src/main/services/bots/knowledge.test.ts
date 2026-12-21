import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  botKnowledgeDir,
  ensureBotKnowledgeDir,
  listBotKnowledgeFiles,
  MAX_KNOWLEDGE_FILES,
  readBotKnowledgePrompt,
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
});
