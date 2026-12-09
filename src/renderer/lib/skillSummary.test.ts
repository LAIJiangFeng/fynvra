import { describe, expect, it } from 'vitest';
import { summarizeSkillDescription } from './skillSummary';

describe('summarizeSkillDescription', () => {
  it('提取中文句号或分号前的简短说明并去掉末尾标点', () => {
    expect(
      summarizeSkillDescription(
        '飞书审批：查询和处理审批待办/已办/实例。当用户要处理审批任务时使用。'
      )
    ).toBe('飞书审批：查询和处理审批待办/已办/实例');

    expect(
      summarizeSkillDescription(
        '飞书多维表格（Base）操作：建表、字段、记录；遇到 Base 链接时使用。'
      )
    ).toBe('飞书多维表格（Base）操作：建表、字段、记录');
  });

  it('去除行内反引号并按首个英文句界截断（跳过 e.g. 等缩写）', () => {
    expect(
      summarizeSkillDescription(
        'Drives GUI via `orca computer` (e.g. `clicks` and typing). Only use when headless fails.'
      )
    ).toBe('Drives GUI via orca computer (e.g. clicks and typing)');
  });

  it('单句、换行折叠、空串与 undefined 正常处理', () => {
    expect(summarizeSkillDescription('飞书考勤打卡：查询自己的考勤打卡记录。\n')).toBe(
      '飞书考勤打卡：查询自己的考勤打卡记录'
    );
    expect(summarizeSkillDescription('Plain short summary without punctuation')).toBe(
      'Plain short summary without punctuation'
    );
    expect(summarizeSkillDescription('   \n  ')).toBe('');
    expect(summarizeSkillDescription(undefined)).toBe('');
  });
});
