import { describe, expect, it } from 'vitest';
import { DEFAULT_TTS_MODEL, extractSpeechText, parseTtsUpdateInput, TTS_MODELS } from './tts';

describe('parseTtsUpdateInput', () => {
  it('接受合法字段与空对象', () => {
    expect(parseTtsUpdateInput({})).toEqual({});
    expect(
      parseTtsUpdateInput({
        enabled: true,
        model: DEFAULT_TTS_MODEL,
        referenceId: 'voice_123-abc',
        apiKey: '  fish_secret_key_01  ',
      })
    ).toEqual({
      enabled: true,
      model: 's3-pro-free',
      referenceId: 'voice_123-abc',
      apiKey: 'fish_secret_key_01',
    });
  });

  it('校验模型白名单并支持清除 apiKey 与 referenceId', () => {
    for (const model of TTS_MODELS) {
      expect(parseTtsUpdateInput({ model })).toEqual({ model });
    }
    expect(parseTtsUpdateInput({ model: 'unknown-model' })).toBeNull();
    expect(parseTtsUpdateInput({ apiKey: null, referenceId: '' })).toEqual({
      apiKey: null,
      referenceId: null,
    });
    expect(parseTtsUpdateInput({ apiKey: '', referenceId: null })).toEqual({
      apiKey: null,
      referenceId: null,
    });
    expect(parseTtsUpdateInput({ apiKey: undefined })).toEqual({});
  });

  it('拒绝非对象、多余键、控制字符与越界字段', () => {
    expect(parseTtsUpdateInput(null)).toBeNull();
    expect(parseTtsUpdateInput(undefined)).toBeNull();
    expect(parseTtsUpdateInput([])).toBeNull();
    expect(parseTtsUpdateInput('string')).toBeNull();
    expect(parseTtsUpdateInput({ enabled: 'true' })).toBeNull();
    expect(parseTtsUpdateInput({ enabled: true, extra: 1 })).toBeNull();
    expect(parseTtsUpdateInput({ apiKey: '   ' })).toBeNull();
    expect(parseTtsUpdateInput({ apiKey: 'a'.repeat(257) })).toBeNull();
    expect(parseTtsUpdateInput({ apiKey: 'bad\nkey' })).toBeNull();
    expect(parseTtsUpdateInput({ apiKey: 'bad\x00key' })).toBeNull();
    expect(parseTtsUpdateInput({ referenceId: 'invalid id' })).toBeNull();
    expect(parseTtsUpdateInput({ referenceId: 'a'.repeat(129) })).toBeNull();
  });
});

describe('extractSpeechText', () => {
  it('移除围栏代码块、HTML 与表格分隔行', () => {
    const md = [
      '# 修复完成',
      '',
      '<!-- hidden comment -->',
      '<div>已检查</div>',
      '```ts',
      'const secret = "ignored";',
      'console.log(secret);',
      '```',
      '',
      '~~~bash',
      'echo "ignored too"',
      '~~~',
      '',
      '| 模块 | 状态 |',
      '| :--- | ---: |',
      '| 语音 | 正常 |',
    ].join('\n');

    expect(extractSpeechText(md)).toBe('修复完成 已检查 | 模块 | 状态 | | 语音 | 正常 |');
  });

  it('提取链接和图片文字、剥离裸 URL 与 Markdown 标记并保留行内代码词', () => {
    const md = [
      '> **重要提示**：请查看 [构建文档](https://example.com/docs_(v1)) 与 ![状态图](https://cdn.test/a.png)',
      '- *第一项*：调用 `extractSpeechText` 和 __snake_case__ 方法',
      '1. 参考 https://api.fish.audio/v1/tts 与 file:///D:/project/app.ts',
    ].join('\n');

    expect(extractSpeechText(md)).toBe(
      '重要提示：请查看 构建文档 与 状态图 第一项：调用 extractSpeechText 和 snake_case 方法 参考 与'
    );
  });

  it('仅含代码或空文本时返回空串，并按 Unicode 字符截断', () => {
    expect(extractSpeechText('```js\nconst a = 1;\n```')).toBe('');
    expect(extractSpeechText('   \n\t  ')).toBe('');
    expect(extractSpeechText('😀'.repeat(6), 4)).toBe('😀'.repeat(4));
    expect(extractSpeechText('你好世界', 2)).toBe('你好');
  });
});
