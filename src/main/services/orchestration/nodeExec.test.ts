import { describe, expect, it } from 'vitest';
import { nodeExec } from './nodeExec';

describe('nodeExec', () => {
  it('参数数组原样传给子进程，不经 shell 展开、拆分或转义（发布到市场的 gh / git 都走它）', async () => {
    const args = [
      '$(whoami)',
      'a & echo injected',
      '"quoted" \'single\'',
      '`id`; ls | cat',
      '%PATH%',
      '多行\n第二行',
    ];
    const result = await nodeExec(
      process.execPath,
      ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...args],
      process.cwd()
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(args);
  });
});
