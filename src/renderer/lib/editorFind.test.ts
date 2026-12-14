import { describe, expect, it } from 'vitest';
import {
  buildReplacementText,
  findTextMatches,
  pickNearestMatchIndex,
  type TextMatch,
} from './editorFind';

describe('findTextMatches', () => {
  it('空查询或空文本返回空结果', () => {
    expect(findTextMatches('hello', '')).toEqual({ matches: [] });
    expect(findTextMatches('', 'hello')).toEqual({ matches: [] });
    expect(findTextMatches('hello', 'hello', undefined, 0)).toEqual({ matches: [] });
  });

  it('默认不区分大小写，开启 caseSensitive 后精确区分', () => {
    const text = 'Foo foo FOO';
    expect(findTextMatches(text, 'foo')).toEqual({
      matches: [
        { from: 0, to: 3 },
        { from: 4, to: 7 },
        { from: 8, to: 11 },
      ],
    });
    expect(findTextMatches(text, 'foo', { caseSensitive: true })).toEqual({
      matches: [{ from: 4, to: 7 }],
    });
  });

  it('普通模式下特殊正则字符按字面量匹配', () => {
    const text = 'a.b a+b (foo)[0]';
    expect(findTextMatches(text, 'a.b')).toEqual({ matches: [{ from: 0, to: 3 }] });
    expect(findTextMatches(text, '(foo)[0]')).toEqual({ matches: [{ from: 8, to: 16 }] });
  });

  it('全词匹配正确处理英文、下划线标识符、中文与标点边界', () => {
    const code = 'foo foo_bar _foo fooBar (foo) foo-1';
    expect(findTextMatches(code, 'foo', { wholeWord: true })).toEqual({
      matches: [
        { from: 0, to: 3 },
        { from: 25, to: 28 },
        { from: 30, to: 33 },
      ],
    });

    const chinese = '文件内容 文件 打开文件 “文件” 𠮷文件';
    expect(findTextMatches(chinese, '文件', { wholeWord: true })).toEqual({
      matches: [
        { from: 5, to: 7 },
        { from: 14, to: 16 },
      ],
    });

    // 符号自身不属于单词字符，两侧有单词字符也可匹配
    expect(findTextMatches('a+=b', '+=', { wholeWord: true })).toEqual({
      matches: [{ from: 1, to: 3 }],
    });
  });

  it('支持正则表达式匹配及与大小写、全词选项组合', () => {
    const text = 'item1 Item20 item_3';
    expect(findTextMatches(text, 'item\\d+', { regexp: true })).toEqual({
      matches: [
        { from: 0, to: 5 },
        { from: 6, to: 12 },
      ],
    });
    expect(findTextMatches(text, 'item\\d+', { regexp: true, caseSensitive: true })).toEqual({
      matches: [{ from: 0, to: 5 }],
    });
    expect(
      findTextMatches('foo12 foo12_bar', 'foo\\d+', { regexp: true, wholeWord: true })
    ).toEqual({
      matches: [{ from: 0, to: 5 }],
    });
  });

  it('多行正则正确识别 ^ 与 $', () => {
    const text = 'alpha\nbeta\nalpha';
    expect(findTextMatches(text, '^alpha$', { regexp: true })).toEqual({
      matches: [
        { from: 0, to: 5 },
        { from: 11, to: 16 },
      ],
    });
  });

  it('非法正则不抛异常且返回 invalidRegexp: true', () => {
    expect(findTextMatches('abc', '[unclosed', { regexp: true })).toEqual({
      matches: [],
      invalidRegexp: true,
    });
    expect(findTextMatches('', '(abc', { regexp: true })).toEqual({
      matches: [],
      invalidRegexp: true,
    });
  });

  it('零宽正则（^、$、a*、含代理对文本）不会死循环且不收集空长匹配', () => {
    expect(findTextMatches('abc\ndef', '^', { regexp: true })).toEqual({ matches: [] });
    expect(findTextMatches('abc\ndef', '$', { regexp: true })).toEqual({ matches: [] });
    expect(findTextMatches('bbb', 'a*', { regexp: true })).toEqual({ matches: [] });
    expect(findTextMatches('aaab😀a', 'a*', { regexp: true })).toEqual({
      matches: [
        { from: 0, to: 3 },
        { from: 6, to: 7 },
      ],
    });
  });

  it('尊重 maxMatches 上限', () => {
    expect(findTextMatches('a a a a a', 'a', undefined, 3)).toEqual({
      matches: [
        { from: 0, to: 1 },
        { from: 2, to: 3 },
        { from: 4, to: 5 },
      ],
    });
  });
});

describe('buildReplacementText', () => {
  it('普通模式下按字面量原样返回，不误转义 $1 / $& / $$', () => {
    expect(buildReplacementText('foo', 'foo', '$1-$&-$$')).toBe('$1-$&-$$');
    expect(buildReplacementText('foo', '(foo)', '$1', { regexp: false })).toBe('$1');
  });

  it('正则模式下支持捕获组、$& 与 $$ 替换', () => {
    expect(buildReplacementText('user-42', '(\\w+)-(\\d+)', '$2:$1:$&-$$', { regexp: true })).toBe(
      '42:user:user-42-$'
    );
    expect(
      buildReplacementText('Hello', '(hello)', '[$1]', { regexp: true, caseSensitive: false })
    ).toBe('[Hello]');
  });

  it('正则模式下遇到非法正则时安全回退', () => {
    expect(buildReplacementText('abc', '[', 'xyz', { regexp: true })).toBe('xyz');
  });
});

describe('pickNearestMatchIndex', () => {
  const matches: TextMatch[] = [
    { from: 5, to: 8 },
    { from: 15, to: 18 },
    { from: 30, to: 33 },
  ];

  it('无匹配时返回 -1', () => {
    expect(pickNearestMatchIndex([], 0)).toBe(-1);
    expect(pickNearestMatchIndex([], 20)).toBe(-1);
  });

  it('优先取 from >= cursorOffset 的第一项', () => {
    expect(pickNearestMatchIndex(matches, 0)).toBe(0);
    expect(pickNearestMatchIndex(matches, 5)).toBe(0);
    expect(pickNearestMatchIndex(matches, 6)).toBe(1);
    expect(pickNearestMatchIndex(matches, 15)).toBe(1);
    expect(pickNearestMatchIndex(matches, 20)).toBe(2);
  });

  it('光标超出最后一个匹配起点时回绕到 0', () => {
    expect(pickNearestMatchIndex(matches, 31)).toBe(0);
    expect(pickNearestMatchIndex(matches, 100)).toBe(0);
  });
});
