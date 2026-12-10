import { describe, expect, it } from 'vitest';
import { buildAgyPrompt } from './promptBuilder';

describe('buildAgyPrompt', () => {
  it('orchestrator 提示词区分代码修改与主工作区 git 操作，放行 mcp_fynvra_git 与原生 git', () => {
    const blocks = buildAgyPrompt({
      messages: [{ role: 'user', content: '请提交当前改动' }],
      interactionMode: 'default',
      includeInstructions: true,
      includeRuntimeInfo: false,
      modelLabel: 'Gemini 4',
      roleTools: 'orchestrator',
      isWorker: false,
      fynvraTools: ['dispatch_task', 'merge_worktree', 'git'],
    });
    const text = blocks[0]?.type === 'text' ? blocks[0].text : '';
    // 仍然严禁直接改写代码文件、执行非 Git 的构建/开发命令与原生子代理
    expect(text).toContain('Do NOT edit workspace code files directly');
    expect(text).toContain('run non-git build/dev shell commands');
    expect(text).toContain('invoke_subagent');
    expect(text).toContain('`mcp_fynvra_dispatch_task`');
    // 明确允许在主工作区使用 mcp_fynvra_git 或原生 git 命令
    expect(text).toContain('`mcp_fynvra_git` or native `git` shell commands');
    expect(text).toContain('`git commit`');
    expect(text).toContain('`mcp_fynvra_merge_worktree`');
    expect(text).toContain('never force-push');
  });

  it('readonly 角色提示词依然禁止所有文件编辑与 shell 命令', () => {
    const blocks = buildAgyPrompt({
      messages: [{ role: 'user', content: '检查状态' }],
      interactionMode: 'default',
      includeInstructions: true,
      includeRuntimeInfo: false,
      modelLabel: 'Gemini 4',
      roleTools: 'readonly',
      isWorker: false,
      fynvraTools: [],
    });
    const text = blocks[0]?.type === 'text' ? blocks[0].text : '';
    expect(text).toContain('role tool policy is read-only');
    expect(text).toContain('do NOT edit files or run shell commands');
  });
});
