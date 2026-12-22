import { randomUUID } from 'node:crypto';
import { defaultBotConfig } from '@fynvra/core';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, raw?: unknown) => Promise<unknown>>(),
  http: vi.fn(),
  botsView: vi.fn(async () => ({ bots: [] as unknown[] })),
  botsUpdate: vi.fn(async () => ({ ok: true })),
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => '/tmp/fynvra-test-plugins-ipc/userData',
    getVersion: () => '1.0.0',
  },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, raw?: unknown) => Promise<unknown>) =>
      mocks.handlers.set(channel, handler),
  },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  shell: {},
}));

vi.mock('../services/plugins/marketHttp', () => ({
  createMarketHttpGet: () => mocks.http,
  MarketHttpError: class extends Error {},
}));

// 显式注入空公钥列表，覆盖「未开放」分支
vi.mock('../services/plugins/marketConfig', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/plugins/marketConfig')>()),
  MARKET_PUBLIC_KEYS: [],
}));

vi.mock('../windows/createAppWindow', () => ({ sendToAllWindows: vi.fn() }));
vi.mock('../services/bots/instance', () => ({
  getBotService: () => ({
    view: mocks.botsView,
    update: mocks.botsUpdate,
  }),
}));
vi.mock('./roles', () => ({
  getRoleStore: () => ({ list: async () => [], save: async () => ({ ok: true }) }),
}));

const call = (channel: string, raw?: unknown) => {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`no handler for ${channel}`);
  return handler({}, raw);
};

let getPluginRegistry!: typeof import('./plugins').getPluginRegistry;

beforeAll(async () => {
  const mod = await import('./plugins');
  getPluginRegistry = mod.getPluginRegistry;
  mod.registerPluginHandlers();
});

describe('plugins:readme', () => {
  it('入参收窄：只接受 { id }；未知 id 返回 not-found', async () => {
    for (const raw of [undefined, 'demo', { id: '../x' }, { id: 'demo', path: '/etc' }]) {
      expect(await call(IPC_CHANNELS.PLUGINS_README, raw)).toMatchObject({
        ok: false,
        code: 'invalid',
      });
    }
    expect(await call(IPC_CHANNELS.PLUGINS_README, { id: 'missing-plugin' })).toMatchObject({
      ok: false,
      code: 'not-found',
    });
  });
});

describe('plugins:readme-image', () => {
  it('入参收窄；没读过的 README 里的地址拒绝', async () => {
    for (const raw of [
      undefined,
      { src: 'a.png' },
      { source: { kind: 'pi', id: 'demo' }, src: 'a.png', extra: 1 },
      { source: { kind: 'pi', id: 'demo' }, src: 'x'.repeat(2049) },
    ]) {
      expect(await call(IPC_CHANNELS.PLUGINS_README_IMAGE, raw)).toEqual({
        ok: false,
        code: 'invalid',
      });
    }
    expect(
      await call(IPC_CHANNELS.PLUGINS_README_IMAGE, {
        source: { kind: 'market', pluginId: 'fynvra.demo', version: '1.0.0' },
        src: 'https://img.test/a.png',
      })
    ).toEqual({ ok: false, code: 'not-in-readme' });
  });
});

describe('plugins 市场 IPC', () => {
  it('公钥为空时状态为 configured: false，且不发请求', async () => {
    expect(await call(IPC_CHANNELS.PLUGINS_MARKET_STATE)).toEqual({
      ok: true,
      state: { configured: false, plugins: [] },
    });
    expect(await call(IPC_CHANNELS.PLUGINS_MARKET_REFRESH, { force: true })).toEqual({
      ok: true,
      state: { configured: false, plugins: [] },
    });
    expect(mocks.http).not.toHaveBeenCalled();
  });

  it('拒绝多余的键和非法类型', async () => {
    const invalid = expect.objectContaining({ ok: false });
    expect(await call(IPC_CHANNELS.PLUGINS_MARKET_STATE, { x: 1 })).toEqual(invalid);
    expect(await call(IPC_CHANNELS.PLUGINS_MARKET_REFRESH, { force: 'yes' })).toEqual(invalid);
    expect(await call(IPC_CHANNELS.PLUGINS_MARKET_REFRESH, { force: true, url: 'x' })).toEqual(
      invalid
    );
    expect(
      await call(IPC_CHANNELS.PLUGINS_MARKET_INSTALL, {
        pluginId: 'fynvra.demo',
        version: '1.0.0',
        url: 'https://evil.test/x.zip',
      })
    ).toEqual(expect.objectContaining({ ok: false, code: 'invalid' }));
    expect(
      await call(IPC_CHANNELS.PLUGINS_MARKET_INSTALL, { pluginId: 'fynvra.demo', version: 1 })
    ).toEqual(expect.objectContaining({ ok: false, code: 'invalid' }));
    expect(
      await call(IPC_CHANNELS.PLUGINS_MARKET_UPDATE, { id: 'demo', version: '1.0.0' })
    ).toEqual(expect.objectContaining({ ok: false, code: 'invalid' }));
    expect(await call(IPC_CHANNELS.PLUGINS_MARKET_UPDATE, { id: '../x' })).toEqual(
      expect.objectContaining({ ok: false, code: 'invalid' })
    );
    expect(
      await call(IPC_CHANNELS.PLUGINS_MARKET_README, { pluginId: 'fynvra.demo', path: 'x' })
    ).toEqual(invalid);
    expect(mocks.http).not.toHaveBeenCalled();
  });

  it('与安装 / 删除共用排队；未配置时安装返回可读错误', async () => {
    // 启动时的待清理目录清理可能还在队列里，安装排在它后面执行
    expect(
      await call(IPC_CHANNELS.PLUGINS_MARKET_INSTALL, { pluginId: 'fynvra.demo', version: '1.0.0' })
    ).toEqual(expect.objectContaining({ ok: false, code: 'invalid' }));
  });
});

describe('plugins:remove', () => {
  it('删除插件时从关联 Bot 的 config.pluginIds 中去掉；个别 Bot 更新失败只记 warning 不阻塞删除', async () => {
    const source = `/tmp/fynvra-test-remove-plugin-${randomUUID()}`;
    const added = await getPluginRegistry().add({
      name: 'Remove Target',
      source,
      kind: 'local',
      path: source,
      mode: 'link',
    });
    if (!added.ok) throw new Error(added.error);
    const pluginId = added.plugin.id;

    mocks.botsView.mockResolvedValueOnce({
      bots: [
        {
          id: 'bot-a',
          name: 'A',
          config: { ...defaultBotConfig(), pluginIds: [pluginId, 'keep-me'] },
        },
        {
          id: 'bot-fail',
          name: 'Fail',
          config: { ...defaultBotConfig(), pluginIds: [pluginId] },
        },
        {
          id: 'bot-clean',
          name: 'Clean',
          config: { ...defaultBotConfig(), pluginIds: ['other'] },
        },
      ],
    });
    mocks.botsUpdate
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false } as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const result = await call(IPC_CHANNELS.PLUGINS_REMOVE, pluginId);
      expect(result).toEqual({ ok: true });
      expect(mocks.botsUpdate).toHaveBeenCalledTimes(2);
      expect(mocks.botsUpdate).toHaveBeenNthCalledWith(1, {
        id: 'bot-a',
        config: { ...defaultBotConfig(), pluginIds: ['keep-me'] },
      });
      expect(mocks.botsUpdate).toHaveBeenNthCalledWith(2, {
        id: 'bot-fail',
        config: { ...defaultBotConfig(), pluginIds: [] },
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('bot-fail'));
    } finally {
      warn.mockRestore();
    }
  });
});
