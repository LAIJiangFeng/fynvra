import { describe, expect, it } from 'vitest';
import {
  agyHostTools,
  FYNVRA_TOOL_CALL,
  FYNVRA_TOOL_SEARCH,
  hostMcpToolBytes,
  isExposedToAgy,
  isOwnHostMcpCard,
  parseLazyToolCall,
  searchLazyTools,
} from './hostTools';

describe('agy hostTools', () => {
  it('excludes built-in coding tools and prioritizes core Fynvra tools eagerly', () => {
    const tools = [
      { name: 'read', description: 'Read file' },
      { name: 'edit', description: 'Edit file' },
      { name: 'bash', description: 'Run shell' },
      { name: 'web_fetch', description: 'Fetch web' },
      { name: 'dispatch_task', description: 'Dispatch worker task' },
      { name: 'git', description: 'Run git command' },
      { name: 'report_done', description: 'Report task done' },
      { name: 'browser_inspect', description: 'Inspect built-in browser' },
      { name: 'mcp__github__search', description: 'Search GitHub repositories' },
    ];

    expect(isExposedToAgy('read')).toBe(false);
    expect(isExposedToAgy('bash')).toBe(false);
    expect(isExposedToAgy('git_readonly')).toBe(false);
    expect(isExposedToAgy('git')).toBe(true);
    expect(isExposedToAgy('dispatch_task')).toBe(true);
    expect(isExposedToAgy('browser_inspect')).toBe(true);

    const set = agyHostTools(tools);
    const eagerNames = set.eager.map((t) => t.name);
    const lazyNames = set.lazy.map((t) => t.name);

    expect(eagerNames).toContain('dispatch_task');
    expect(eagerNames).toContain('git');
    expect(eagerNames).toContain('report_done');
    expect(eagerNames).toContain('browser_inspect');
    expect(eagerNames).toContain(FYNVRA_TOOL_SEARCH);
    expect(eagerNames).toContain(FYNVRA_TOOL_CALL);
    expect(eagerNames).not.toContain('read');
    expect(lazyNames).toEqual(['mcp__github__search']);
  });

  it('spills overflowing core tools into lazy when budget is tight', () => {
    const bigDesc = 'x'.repeat(2000);
    const set = agyHostTools(
      [
        { name: 'dispatch_task', description: bigDesc },
        { name: 'list_workers', description: bigDesc },
        { name: 'report_done', description: bigDesc },
      ],
      hostMcpToolBytes({
        name: 'dispatch_task',
        description: bigDesc,
        inputSchema: { type: 'object', properties: {} },
      }) + 1600
    );
    expect(set.eager.map((t) => t.name)).toContain('report_done');
    expect(set.lazy.map((t) => t.name)).toContain('list_workers');
  });

  it('searches lazy tools, parses lazy calls, and detects own MCP cards', () => {
    const { lazy } = agyHostTools([
      { name: 'mcp__github__search', description: 'Search GitHub repositories' },
    ]);
    expect(searchLazyTools(lazy, 'github')).toContain('mcp__github__search');
    expect(parseLazyToolCall({ name: 'mcp__github__search', arguments: '{"q":"bug"}' })).toEqual({
      name: 'mcp__github__search',
      arguments: { q: 'bug' },
    });
    expect(isOwnHostMcpCard({ name: 'mcp_fynvra_dispatch_task' })).toBe(true);
    expect(
      isOwnHostMcpCard({
        name: 'call_mcp_tool',
        title: 'MCP Tool dispatch_task',
        rawInput: { ServerName: 'fynvra', ToolName: 'dispatch_task' },
      })
    ).toBe(true);
    expect(isOwnHostMcpCard({ name: 'edit_file' })).toBe(false);
  });

  it('群会话暴露全部内置文件与命令工具，并置顶在直挂列表最前面不被预算挤进懒加载', () => {
    const builtinNames = [
      'read',
      'write',
      'edit',
      'apply_patch',
      'bash',
      'powershell',
      'grep',
      'find',
      'ls',
      'git_readonly',
      'web_fetch',
    ];
    for (const name of builtinNames) {
      expect(isExposedToAgy(name)).toBe(false);
      expect(isExposedToAgy(name, { group: true })).toBe(true);
    }
    expect(isExposedToAgy(FYNVRA_TOOL_SEARCH, { group: true })).toBe(false);
    expect(isExposedToAgy(FYNVRA_TOOL_CALL, { group: true })).toBe(false);

    const bigDesc = 'x'.repeat(2000);
    const tools = [
      { name: 'dispatch_task', description: bigDesc },
      { name: 'git', description: bigDesc },
      { name: 'read', description: 'Read file' },
      { name: 'write', description: 'Write file' },
      { name: 'edit', description: 'Edit file' },
      { name: 'bash', description: 'Run bash' },
      { name: 'grep', description: 'Grep text' },
      { name: 'find', description: 'Find files' },
      { name: 'ls', description: 'List directory' },
      { name: 'git_readonly', description: 'Readonly git' },
      { name: 'web_fetch', description: 'Fetch web' },
      { name: 'mcp__github__search', description: 'Search GitHub' },
    ];

    // 即使预算极紧，群会话里的文件/命令/网页工具仍全部排在直挂列表最前面，不会掉进 lazy
    const tightGroup = agyHostTools(tools, 1200, { group: true });
    const eagerNames = tightGroup.eager.map((t) => t.name);
    const lazyNames = tightGroup.lazy.map((t) => t.name);

    expect(eagerNames.slice(0, 9)).toEqual([
      'read',
      'write',
      'edit',
      'bash',
      'grep',
      'find',
      'ls',
      'git_readonly',
      'web_fetch',
    ]);
    expect(lazyNames).toContain('dispatch_task');
    expect(lazyNames).toContain('git');
    expect(lazyNames).toContain('mcp__github__search');
    for (const name of [
      'read',
      'write',
      'edit',
      'bash',
      'grep',
      'find',
      'ls',
      'git_readonly',
      'web_fetch',
    ]) {
      expect(lazyNames).not.toContain(name);
    }

    // 非群会话保持原行为不变
    const normalSet = agyHostTools(tools);
    expect(normalSet.eager.map((t) => t.name)).not.toContain('read');
    expect(normalSet.eager.map((t) => t.name)).not.toContain('bash');
  });
});
