import { describe, expect, it } from 'vitest';
import { detectMcpBrand, mcpConciseSubtitle } from './mcpBrand';

describe('detectMcpBrand', () => {
  it('识别常见 MCP 品牌并优先匹配名称', () => {
    expect(detectMcpBrand({ name: 'Context7', args: ['@upstash/context7-mcp'] })).toBe('context7');
    expect(detectMcpBrand({ name: 'Figma', url: 'https://mcp.figma.com/mcp' })).toBe('figma');
    expect(detectMcpBrand({ name: 'github' })).toBe('github');
    expect(detectMcpBrand({ name: 'gitlab-corp' })).toBe('gitlab');
    expect(detectMcpBrand({ name: '飞书开放平台', args: ['lark-mcp'] })).toBe('feishu');
    expect(detectMcpBrand({ name: 'Supabase' })).toBe('supabase');
    expect(
      detectMcpBrand({
        name: 'Notion',
        args: ['github:makenotion/notion-mcp-server'],
      })
    ).toBe('notion');
  });

  it('未命中品牌时返回 default 扳手图标', () => {
    expect(detectMcpBrand({ name: 'Pencil' })).toBe('default');
    expect(detectMcpBrand({ name: 'Chrome devtools', args: ['chrome-devtools-mcp'] })).toBe(
      'default'
    );
    expect(detectMcpBrand({ name: 'Tavily' })).toBe('default');
  });
});

describe('mcpConciseSubtitle', () => {
  it('从 npx / node / 二进制 / URL 中提取单行简短摘要并保留密钥打码', () => {
    expect(
      mcpConciseSubtitle({
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp@latest', '--api-key', 'sk-secret-123456'],
      })
    ).toBe('@upstash/context7-mcp');

    expect(
      mcpConciseSubtitle({
        transport: 'stdio',
        command: 'node',
        args: ['C:\\tools\\my-mcp\\index.js'],
      })
    ).toBe('my-mcp/index.js');

    expect(
      mcpConciseSubtitle({
        transport: 'stdio',
        command: '/usr/local/bin/pencil-mcp',
        args: ['--stdio'],
      })
    ).toBe('pencil-mcp');

    expect(
      mcpConciseSubtitle({
        transport: 'http',
        url: 'https://mcp.figma.com/mcp?token=abc',
      })
    ).toBe('mcp.figma.com/mcp');
  });
});
