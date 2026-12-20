import type { AppPluginPermission } from '@shared/types/appPlugins';
import { describe, expect, it, vi } from 'vitest';
import type { BotService } from '../../bots/service';
import { createPluginConnection } from '../connection';
import { MAX_INBOUND_BYTES, parseInboundMessage } from './bots';
import { API_METHODS, type ApiDeps } from './index';

const MESSAGE = {
  chatId: 'oc_1',
  chatType: 'group',
  chatTitle: '反馈群',
  sender: { id: 'u1', label: 'Ann' },
  messageId: 'm1',
  text: 'hi',
};

function fakeService() {
  return {
    inbound: vi.fn(async () => ({ accepted: true })),
    setStatus: vi.fn(),
  } as unknown as BotService & {
    inbound: ReturnType<typeof vi.fn>;
    setStatus: ReturnType<typeof vi.fn>;
  };
}

function connect(permissions: AppPluginPermission[], service = fakeService()) {
  const replies: Record<string, unknown>[] = [];
  const deps = { bots: () => service } as unknown as ApiDeps;
  const connection = createPluginConnection({
    pluginId: 'com.example.feishu',
    dataDir: '/data',
    permissions,
    methods: API_METHODS,
    deps,
    post: (message) => replies.push(message as Record<string, unknown>),
  });
  let id = 0;
  return {
    service,
    async request(method: string, params: unknown) {
      id += 1;
      connection.receive({ type: 'req', id, method, params }, 10);
      await vi.waitFor(() => expect(replies.some((r) => r.id === id)).toBe(true));
      return replies.find((r) => r.id === id);
    },
  };
}

describe('bots API', () => {
  it('需要 bot 权限；channel 权限不够', async () => {
    const { request, service } = connect(['channel']);
    expect(await request('bots.inbound', MESSAGE)).toMatchObject({ ok: false });
    expect(await request('bots.status', { connected: true })).toMatchObject({ ok: false });
    expect(service.inbound).not.toHaveBeenCalled();
    expect(service.setStatus).not.toHaveBeenCalled();
  });

  it('inbound 带上插件 id 与私有数据目录交给 Bot 服务，原样返回结果', async () => {
    const { request, service } = connect(['bot']);
    expect(await request('bots.inbound', MESSAGE)).toMatchObject({
      ok: true,
      result: { accepted: true },
    });
    expect(service.inbound).toHaveBeenCalledWith('com.example.feishu', MESSAGE, '/data');
  });

  it('status 记到 Bot 服务', async () => {
    const { request, service } = connect(['bot']);
    expect(
      await request('bots.status', { connected: false, error: 'token expired' })
    ).toMatchObject({ ok: true, result: null });
    expect(service.setStatus).toHaveBeenCalledWith('com.example.feishu', {
      connected: false,
      error: 'token expired',
    });
    for (const bad of [
      {},
      { connected: 'yes' },
      { connected: true, error: 'x'.repeat(501) },
      { connected: true, extra: 1 },
    ]) {
      expect(await request('bots.status', bad)).toMatchObject({ ok: false });
    }
  });

  it('Bot 服务未接线时报错', async () => {
    const { request } = connect(['bot'], null as unknown as ReturnType<typeof fakeService>);
    expect(await request('bots.inbound', MESSAGE)).toMatchObject({ ok: false });
  });
});

describe('parseInboundMessage', () => {
  it('合法入参原样收窄；附件名去掉路径', () => {
    expect(parseInboundMessage(MESSAGE)).toEqual(MESSAGE);
    expect(
      parseInboundMessage({
        ...MESSAGE,
        text: '',
        attachments: [{ file: 'a.png', name: 'C:\\x\\pic.png' }],
      })
    ).toEqual({ ...MESSAGE, text: '', attachments: [{ file: 'a.png', name: 'pic.png' }] });
  });

  it('拒绝多余键、超长、错误类型、空消息与非法附件', () => {
    const bad = [
      null,
      { ...MESSAGE, extra: 1 },
      { ...MESSAGE, chatId: '' },
      { ...MESSAGE, chatId: 'x'.repeat(201) },
      { ...MESSAGE, messageId: 1 },
      { ...MESSAGE, chatType: 'channel' },
      { ...MESSAGE, chatTitle: 'x'.repeat(201) },
      { ...MESSAGE, sender: { id: 'u1' } },
      { ...MESSAGE, sender: { id: 'u1', label: 'a', role: 'admin' } },
      { ...MESSAGE, text: '   ' },
      { ...MESSAGE, text: 'x'.repeat(MAX_INBOUND_BYTES + 1) },
      { ...MESSAGE, attachments: [{ file: '../a', name: 'a' }] },
      { ...MESSAGE, attachments: Array.from({ length: 21 }, () => ({ file: 'a', name: 'a' })) },
    ];
    for (const raw of bad) expect(parseInboundMessage(raw)).toBeNull();
    // 64 KB 按 UTF-8 字节算
    expect(parseInboundMessage({ ...MESSAGE, text: '中'.repeat(22_000) })).toBeNull();
  });
});
