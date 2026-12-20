import { describe, expect, it } from 'vitest';
import { buildPullRequestBody, pushGateError } from './pullRequest';

describe('buildPullRequestBody 的「验证」段', () => {
  const base = { taskId: 't1', summary: 'Fix.', files: ['src/a.ts'] };
  const verify = (body: string) => body.split('## 验证\n\n')[1];

  it('列出通过的命令，没有时写「见 CI」', () => {
    expect(verify(buildPullRequestBody({ ...base, checks: ['pnpm lint'] }))).toBe(
      '- `pnpm lint`\n'
    );
    expect(verify(buildPullRequestBody({ ...base, checks: [] }))).toBe('见 CI\n');
  });
});

describe('pushGateError', () => {
  const base = { known: [], local: { paths: [], userName: 'admin' } };

  it('只查主机名与路径，不查单独的用户名单词', () => {
    expect(pushGateError({ ...base, text: 'role = admin' })).toBeNull();
    expect(
      pushGateError({
        ...base,
        text: 'built on build-host-1',
        local: { paths: [], hostName: 'build-host-1' },
      })
    ).toContain('host-name');
  });

  it('保护路径不在推送闸门里拦', () => {
    expect(pushGateError({ ...base, text: 'package.json' })).toBeNull();
  });
});
