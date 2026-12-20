import { describe, expect, it } from 'vitest';
import {
  parseAppPluginIdInput,
  parseAppPluginManifest,
  parseAppPluginToggleInput,
  parseHostInbound,
  parseHostOutbound,
  requestsRetiredChannelPermission,
} from './appPlugins';

const manifest = (patch: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  id: 'com.fynvra.telegram',
  name: 'Telegram',
  version: '1.0.0',
  kind: 'fynvra',
  host: { main: 'dist/host.js' },
  permissions: ['network', 'shell', 'bot'],
  ...patch,
});

describe('parseAppPluginManifest', () => {
  it('解析合法清单，权限按 fynvra 词表过滤', () => {
    expect(parseAppPluginManifest(manifest())).toEqual({
      id: 'com.fynvra.telegram',
      name: 'Telegram',
      version: '1.0.0',
      kind: 'fynvra',
      host: { main: 'dist/host.js' },
      permissions: ['network', 'bot'],
    });
  });

  it('fynvra 词表含 bot（连接器 API），已删的 channel 被丢弃', () => {
    expect(
      parseAppPluginManifest(manifest({ permissions: ['bot', 'channel'] }))?.permissions
    ).toEqual(['bot']);
  });

  it('清单声明已删的 channel 权限时可识别（旧版渠道插件拒绝加载）', () => {
    expect(requestsRetiredChannelPermission(manifest({ permissions: ['bot', 'channel'] }))).toBe(
      true
    );
    expect(requestsRetiredChannelPermission(manifest())).toBe(false);
  });

  it('kind 不对、host.main 缺失 / 越界 / 反斜杠 / 非 js 时为 null', () => {
    for (const patch of [
      { kind: undefined },
      { kind: 'pi' },
      { host: undefined },
      { host: { main: '../x.js' } },
      { host: { main: '/abs/x.js' } },
      { host: { main: 'dist\\x.js' } },
      { host: { main: 'dist/x.ts' } },
      { id: 'Bad Id' },
    ]) {
      expect(parseAppPluginManifest(manifest(patch))).toBeNull();
    }
    expect(parseAppPluginManifest(manifest({ host: { main: 'a/b.mjs' } }))?.host.main).toBe(
      'a/b.mjs'
    );
  });

  it('description trim 后 1–300 字才保留，否则丢弃但不影响整份清单', () => {
    expect(
      parseAppPluginManifest(manifest({ description: '  桥接 Telegram  ' }))?.description
    ).toBe('桥接 Telegram');
    for (const description of ['   ', 'x'.repeat(301), 42, null]) {
      const parsed = parseAppPluginManifest(manifest({ description }));
      expect(parsed).not.toBeNull();
      expect(parsed).not.toHaveProperty('description');
    }
    expect(
      parseAppPluginManifest(manifest({ description: 'x'.repeat(300) }))?.description
    ).toHaveLength(300);
  });
});

describe('RPC 消息与 IPC 入参', () => {
  it('收窄 RPC 消息', () => {
    expect(parseHostOutbound({ type: 'req', id: 1, method: 'log', params: {} })).toMatchObject({
      type: 'req',
    });
    expect(parseHostOutbound({ type: 'req', id: 0, method: 'log' })).toBeNull();
    expect(parseHostOutbound({ type: 'eval' })).toBeNull();
    expect(parseHostInbound({ type: 'call', id: 2, name: 'ui.action', args: 1 })).toMatchObject({
      type: 'call',
    });
    expect(
      parseHostInbound({ type: 'init', pluginId: 'x', entryPath: '/a', dataDir: '/b' })
    ).toBeNull();
  });

  it('IPC 入参拒绝多余键', () => {
    expect(parseAppPluginIdInput({ id: 'fynvra.demo' })).toEqual({ id: 'fynvra.demo' });
    expect(parseAppPluginIdInput({ id: 'fynvra.demo', x: 1 })).toBeNull();
    expect(parseAppPluginToggleInput({ id: 'fynvra.demo', enabled: true })).toEqual({
      id: 'fynvra.demo',
      enabled: true,
    });
    expect(parseAppPluginToggleInput({ id: 'fynvra.demo', enabled: 1 })).toBeNull();
  });
});
