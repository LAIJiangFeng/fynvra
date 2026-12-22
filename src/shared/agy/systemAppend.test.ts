import { GROUP_SAFETY_PROMPT } from '@fynvra/agent-runtime';
import { describe, expect, it } from 'vitest';
import { AGY_SECTIONS_MAX_BYTES, fynvraSystemAppend } from './systemAppend';

const encoder = new TextEncoder();
const bytesOf = (text: string) => encoder.encode(text).length;

describe('fynvraSystemAppend', () => {
  it('群会话在开头写入工作目录与 mcp_fynvra_* 工具说明，且超长角色提示词时仍完整保留工具说明与群安全说明', () => {
    const hugeRolePrompt = Array.from(
      { length: 700 },
      (_, index) => `Rule ${index}: always keep workspace clean and modular.`
    ).join('\n');
    const piPrompt = [
      '<system>',
      'You are running inside pi.',
      '<addendum>',
      `${hugeRolePrompt}\n\n${GROUP_SAFETY_PROMPT.trim()}`,
      '</addendum>',
      '<project_context>',
      'Project AGENTS guidance line.',
      '</project_context>',
      '</system>',
    ].join('\n');

    const result = fynvraSystemAppend(
      piPrompt,
      [
        {
          name: 'feishu-doc',
          description: 'Read Feishu docs',
          filePath: 'D:/skills/feishu-doc/SKILL.md',
        },
      ],
      {
        group: {
          cwd: 'D:/bots/group-workspace',
          exposedTools: ['read', 'write', 'edit', 'bash', 'fynvra_tool_search', 'fynvra_tool_call'],
          safetyPrompt: GROUP_SAFETY_PROMPT,
        },
      }
    );

    expect(result.startsWith('# Group chat tools and workspace')).toBe(true);
    expect(result).toContain('D:/bots/group-workspace');
    expect(result).toContain('Built-in file, terminal/shell, browser, web, and subagent tools');
    expect(result).toContain('`mcp_fynvra_read`');
    expect(result).toContain('`mcp_fynvra_write`');
    expect(result).toContain('`mcp_fynvra_edit`');
    expect(result).toContain('`mcp_fynvra_bash`');
    expect(result).toContain('`mcp_fynvra_fynvra_tool_search`');
    expect(result).toContain('`mcp_fynvra_fynvra_tool_call`');
    expect(result).toContain('SKILL.md');
    expect(result).toContain('[Fynvra instructions truncated]');

    // GROUP_SAFETY_PROMPT 必须完整且不重复出现
    const safetyTrimmed = GROUP_SAFETY_PROMPT.trim();
    expect(result).toContain(safetyTrimmed);
    expect(result.split(safetyTrimmed)).toHaveLength(2);

    // 剥离 <skills> 后的基础段仍受 AGY_SECTIONS_MAX_BYTES 限制
    const basePart = result.split('\n\n<skills>')[0] ?? '';
    expect(bytesOf(basePart)).toBeLessThanOrEqual(AGY_SECTIONS_MAX_BYTES);

    // skills 块同样提示使用 mcp_fynvra_read 读取 SKILL.md
    expect(result).toContain('read its SKILL.md with `mcp_fynvra_read`');
    expect(result).toContain('D:/skills/feishu-doc/SKILL.md');
  });

  it('非群会话保持原有截断与输出格式不变', () => {
    const prompt = [
      '<addendum>',
      'Normal role prompt.',
      '</addendum>',
      '<project_context>',
      'Repo AGENTS.md',
      '</project_context>',
    ].join('\n');
    const out = fynvraSystemAppend(prompt, [
      { name: 's1', description: 'desc', filePath: 'D:/s1/SKILL.md' },
    ]);
    expect(out).not.toContain('Group chat tools and workspace');
    expect(out).toContain('Normal role prompt.');
    expect(out).toContain('Repo AGENTS.md');
    expect(out).toContain('with your file-read tool');
  });
});
