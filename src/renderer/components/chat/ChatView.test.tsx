import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionsState } from '@/stores/sessions/createSessionsStore';
import { translatorOf } from '../../i18n';
import { ChatWarning, TtsNotice } from './ChatView';

const data = vi.hoisted(() => ({
  state: {} as SessionsState,
  ttsError: null as string | null,
  clearTtsError: vi.fn(),
  buttonProps: [] as Array<Record<string, unknown>>,
}));
vi.mock('@/i18n/I18nProvider', () => ({ useT: () => translatorOf('zh-CN') }));
// ChatView 的其它子组件会在模块加载时碰 window；这里只测 ChatWarning 与 TtsNotice。
vi.mock('./ApprovalBar', () => ({}));
vi.mock('./Composer', () => ({}));
vi.mock('./NewSessionButton', () => ({}));
vi.mock('./SessionBadges', () => ({}));
vi.mock('./Timeline', () => ({}));
vi.mock('@/stores/settings', () => ({}));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (select: (state: SessionsState) => unknown) => select(data.state),
}));
vi.mock('@/stores/tts', () => {
  const useTtsStore = Object.assign(
    (select: (state: { error: string | null; clearError: () => void }) => unknown) =>
      select({ error: data.ttsError, clearError: data.clearTtsError }),
    {
      getState: () => ({ error: data.ttsError, clearError: data.clearTtsError }),
    }
  );
  return { useTtsStore };
});
vi.mock('@/components/ui/button', async () => {
  const actual =
    await vi.importActual<typeof import('@/components/ui/button')>('@/components/ui/button');
  return {
    ...actual,
    Button: (props: ComponentProps<typeof actual.Button>) => {
      data.buttonProps.push(props as Record<string, unknown>);
      return actual.Button(props);
    },
  };
});

function render(recoveryRequired: boolean) {
  data.state = {
    runtimeBySession: { s: { warning: 'magic-context', warningSeq: 3, recoveryRequired } },
    dismissWarning: vi.fn(),
  } as unknown as SessionsState;
  return renderToStaticMarkup(<ChatWarning sessionId="s" />);
}

beforeEach(() => {
  data.ttsError = null;
  data.clearTtsError = vi.fn();
  data.buttonProps = [];
});

describe('ChatWarning', () => {
  it('Magic Context 普通回退静默，不显示提示', () => {
    expect(render(false)).toBe('');
  });

  it('恢复锁仍在时显示锁定说明', () => {
    expect(render(true)).toContain(translatorOf('zh-CN')('chat.magicContextFallback'));
  });
});

describe('TtsNotice', () => {
  it('无语音播报错误时不渲染提示条', () => {
    expect(renderToStaticMarkup(<TtsNotice />)).toBe('');
  });

  it('存在语音播报错误时渲染可关闭横幅，点击关闭会调用 clearError', () => {
    data.ttsError = 'Fish Audio API Key 无效或已失效（HTTP 401）';
    const html = renderToStaticMarkup(<TtsNotice />);
    expect(html).toContain('role="alert"');
    expect(html).toContain('Fish Audio API Key 无效或已失效（HTTP 401）');
    expect(html).toContain(`aria-label="${translatorOf('zh-CN')('sessions.dismissNotice')}"`);

    const onClick = data.buttonProps[0]?.onClick as (() => void) | undefined;
    expect(onClick).toBeTypeOf('function');
    onClick?.();
    expect(data.clearTtsError).toHaveBeenCalledTimes(1);
  });
});
