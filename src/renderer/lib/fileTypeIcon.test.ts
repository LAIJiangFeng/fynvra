import { describe, expect, it } from 'vitest';
import { classifyFileTypeIcon } from './fileTypeIcon';

describe('classifyFileTypeIcon', () => {
  it('区分 TypeScript、JSX/TSX、测试文件与 JS 文件', () => {
    expect(classifyFileTypeIcon('connection.ts')).toBe('ts');
    expect(classifyFileTypeIcon('FilesView.tsx')).toBe('tsx');
    expect(classifyFileTypeIcon('hostMcp.test.ts')).toBe('test');
    expect(classifyFileTypeIcon('button.spec.tsx')).toBe('test');
    expect(classifyFileTypeIcon('index.mjs')).toBe('js');
  });

  it('识别 Markdown、JSON、各类配置与环境文件', () => {
    expect(classifyFileTypeIcon('docs/ARCHITECTURE.md')).toBe('markdown');
    expect(classifyFileTypeIcon('package.json')).toBe('json');
    expect(classifyFileTypeIcon('tsconfig.web.json')).toBe('config');
    expect(classifyFileTypeIcon('vite.config.ts')).toBe('config');
    expect(classifyFileTypeIcon('.env.local')).toBe('config');
    expect(classifyFileTypeIcon('Dockerfile')).toBe('config');
    expect(classifyFileTypeIcon('config.yaml')).toBe('config');
  });

  it('识别样式、标记、图片、脚本、表格与未知文件', () => {
    expect(classifyFileTypeIcon('index.css')).toBe('style');
    expect(classifyFileTypeIcon('app.html')).toBe('markup');
    expect(classifyFileTypeIcon('antigravity.svg')).toBe('image');
    expect(classifyFileTypeIcon('deploy.sh')).toBe('shell');
    expect(classifyFileTypeIcon('main.py')).toBe('python');
    expect(classifyFileTypeIcon('data.xlsx')).toBe('sheet');
    expect(classifyFileTypeIcon('LICENSE')).toBe('default');
  });
});
