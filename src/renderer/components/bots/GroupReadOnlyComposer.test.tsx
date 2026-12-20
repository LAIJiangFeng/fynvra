import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { translatorOf } from '../../i18n';
import { GroupReadOnlyComposer } from './GroupReadOnlyComposer';

type ButtonProps = { children?: ReactNode; disabled?: boolean; onClick?: () => void };

const data = vi.hoisted(() => ({ buttons: [] as ButtonProps[] }));
vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
// 静态渲染点不了按钮：记下按钮的参数，用例直接调它的 onClick
vi.mock('@/components/ui/button', async () => {
  const { createElement } = await import('react');
  return {
    Button: (props: ButtonProps) => {
      data.buttons.push(props);
      return createElement('button', { type: 'button', disabled: props.disabled }, props.children);
    },
  };
});

const t = translatorOf('zh-CN');

function render(busy: boolean, stopping = false, onStop: () => void = () => {}, message?: string) {
  data.buttons = [];
  return renderToStaticMarkup(
    <GroupReadOnlyComposer busy={busy} stopping={stopping} onStop={onStop} message={message} />
  );
}

describe('群会话只读输入区', () => {
  it('空闲时只有禁用的输入框和说明，没有「停止」', () => {
    const html = render(false);
    expect(html).toContain(t('bots.groupReadOnly'));
    expect(html).toContain('disabled');
    expect(html).not.toContain(t('chat.stop'));
    expect(data.buttons).toHaveLength(0);
  });

  it('会话忙时保留「停止」，说明文字仍在', () => {
    const html = render(true);
    expect(html).toContain(t('chat.stop'));
    expect(html).toContain(t('bots.groupReadOnly'));
  });

  it('点「停止」调用 onStop（Composer 里接的是 abort）', () => {
    const onStop = vi.fn();
    render(true, false, onStop);
    expect(data.buttons).toHaveLength(1);
    expect(data.buttons[0]?.disabled).toBe(false);
    data.buttons[0]?.onClick?.();
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('旧的分诊 / 值班会话：显示传入的停用说明而不是群会话的，空闲时同样没有任何按钮', () => {
    const html = render(false, false, () => {}, t('chat.legacyProfileReadOnly'));
    expect(html).toContain(t('chat.legacyProfileReadOnly'));
    expect(html).not.toContain(t('bots.groupReadOnly'));
    expect(html).toContain('disabled');
    expect(data.buttons).toHaveLength(0);
  });

  it('正在停止时按钮置灰并显示「正在停止」', () => {
    const html = render(true, true);
    expect(html).toContain(t('chat.stopping'));
    expect(data.buttons[0]?.disabled).toBe(true);
  });
});
