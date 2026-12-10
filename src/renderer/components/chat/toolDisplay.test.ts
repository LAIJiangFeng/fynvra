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

describe('toolDisplay ask_question 工具卡片', () => {
  it('返回中英文提问标签，并从 questions 数组中提取问题文本作为单行摘要', () => {
    expect(
      describeTool(
        'ask_question',
        {
          questions: [
            { question: '第一题\n怎么选？', header: '方案' },
            { question: '需要保留兼容吗？' },
          ],
        },
        zh
      )
    ).toEqual({
      label: '提问',
      family: 'builtin',
      summary: '第一题 怎么选？ 需要保留兼容吗？',
    });

    expect(
      describeTool(
        'ask_question',
        {
          questions: [{ question: 'Which option?' }, { question: 'Keep compatibility?' }],
        },
        en
      )
    ).toEqual({
      label: 'Ask question',
      family: 'builtin',
      summary: 'Which option? Keep compatibility?',
    });
  });

  it('兼容单个 question 字符串参数，并忽略不含 question 字符串字段的数组元素', () => {
    expect(describeTool('ask_question', { question: '确认执行吗？' }, zh)).toEqual({
      label: '提问',
      family: 'builtin',
      summary: '确认执行吗？',
    });
    expect(
      describeTool(
        'ask_question',
        { questions: [{ header: '无问题字段' }, { question: '实际问题' }] },
        en
      )
    ).toEqual({
      label: 'Ask question',
      family: 'builtin',
      summary: '实际问题',
    });
  });
});
