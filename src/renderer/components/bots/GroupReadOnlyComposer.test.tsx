import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';
import { GroupReadOnlyComposer } from './GroupReadOnlyComposer';

vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));

const t = translatorOf('zh-CN');

function render(busy: boolean, stopping = false) {
  return renderToStaticMarkup(
    <GroupReadOnlyComposer busy={busy} stopping={stopping} onStop={() => {}} />
  );
}

describe('群会话只读输入区', () => {
  it('空闲时只有禁用的输入框和说明，没有「停止」', () => {
    const html = render(false);
    expect(html).toContain(t('bots.groupReadOnly'));
    expect(html).toContain('disabled');
    expect(html).not.toContain(t('chat.stop'));
  });

  it('会话忙时保留「停止」，说明文字仍在', () => {
    const html = render(true);
    expect(html).toContain(t('chat.stop'));
    expect(html).toContain(t('bots.groupReadOnly'));
  });

  it('正在停止时按钮置灰并显示「正在停止」', () => {
    const html = render(true, true);
    expect(html).toContain(t('chat.stopping'));
  });
});
