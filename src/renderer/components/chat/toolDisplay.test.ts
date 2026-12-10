import { describe, expect, it } from 'vitest';
import { translatorOf } from '../../i18n';
import { describeTool } from './toolDisplay';

const zh = translatorOf('zh-CN');
const en = translatorOf('en');

describe('toolDisplay git 工具卡片', () => {
  it('为内置 git 工具返回中英文 Git 标签与参数摘要', () => {
    expect(describeTool('git', { args: ['commit', '-m', 'fix: bug'] }, zh)).toEqual({
      label: 'Git',
      family: 'builtin',
      summary: 'commit -m fix: bug',
    });
    expect(describeTool('git', { args: 'status --short' }, en)).toEqual({
      label: 'Git',
      family: 'builtin',
      summary: 'status --short',
    });
  });
});
