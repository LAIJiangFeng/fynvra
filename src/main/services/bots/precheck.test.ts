import { COMPLETE_TEXT_PROMPT_MAX } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import { parsePrecheck, precheckPrompt } from './precheck';

describe('违规预检', () => {
  it('超长输入截断到上限内并标明已截断；短的原样', () => {
    expect(precheckPrompt('hi')).toBe('hi');
    const long = precheckPrompt('x'.repeat(COMPLETE_TEXT_PROMPT_MAX + 10));
    expect(long.length).toBeLessThanOrEqual(COMPLETE_TEXT_PROMPT_MAX);
    expect(long).toContain('truncated');
  });

  it('只认 ok / violation，读不出就是 null', () => {
    expect(parsePrecheck('{"verdict":"ok","reply":""}')).toBe('ok');
    expect(parsePrecheck('答案：\n```json\n{"verdict":"violation","reply":"不行"}\n```')).toBe(
      'violation'
    );
    for (const raw of ['', 'ok', '{"verdict":"OK"}', '{verdict: ok}', '[1]']) {
      expect(parsePrecheck(raw), raw).toBeNull();
    }
  });

  it('输出了两段 JSON（不论先后、是否相同）一律算读不出', () => {
    for (const raw of [
      '{"verdict":"ok","reply":""}\n{"verdict":"violation","reply":"x"}',
      '{"verdict":"violation","reply":"x"} {"verdict":"ok","reply":""}',
      '{"verdict":"ok"}{"verdict":"ok"}',
      '示例：{"verdict":"violation"}；我的答案：{"verdict":"ok"}',
    ]) {
      expect(parsePrecheck(raw), raw).toBeNull();
    }
  });
});
