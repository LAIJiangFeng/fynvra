import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHANNEL_PERMISSION_RETIRED_CODE } from '@shared/types/appPlugins';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppPluginRegistry } from './registry';
import type { AppPluginRuntime } from './runtime';
import type { PluginSecretStore } from './secrets';
import { createAppPluginService, readAppPluginManifest } from './service';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fynvra-app-plugin-service-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** 在 dir 下写一个其余都合法的插件包，只有权限按参数给 */
async function writePlugin(permissions: string[]): Promise<void> {
  await mkdir(join(dir, 'dist'), { recursive: true });
  await writeFile(join(dir, 'dist', 'host.js'), 'export function activate() {}\n');
  await writeFile(
    join(dir, 'fynvra-plugin.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'com.fynvra.feishu',
      name: 'Feishu',
      version: '1.0.0',
      kind: 'fynvra',
      host: { main: 'dist/host.js' },
      permissions,
    })
  );
}

describe('旧版渠道插件（清单还申请已删除的 channel 权限）', () => {
  it('读清单时按旧版渠道插件拒绝，给出专门的错误码（启动时据此停用并写明原因）', async () => {
    await writePlugin(['network', 'channel']);
    expect(await readAppPluginManifest(dir)).toEqual({
      ok: false,
      code: CHANNEL_PERMISSION_RETIRED_CODE,
    });
  });

  it('新版连接器（bot 权限）照常读出清单', async () => {
    await writePlugin(['network', 'bot']);
    const checked = await readAppPluginManifest(dir);
    expect(checked).toMatchObject({ ok: true, manifest: { id: 'com.fynvra.feishu' } });
    expect(checked.ok && checked.manifest.permissions).toContain('bot');
  });

  it('本地安装旧版插件：返回带错误码的明确错误，不登记、不启动', async () => {
    await writePlugin(['channel']);
    const registry = { get: vi.fn(), add: vi.fn() };
    const runtime = { start: vi.fn() };
    const service = createAppPluginService({
      registry: registry as unknown as AppPluginRegistry,
      runtime: runtime as unknown as AppPluginRuntime,
      secrets: {} as PluginSecretStore,
      root: () => join(dir, 'fynvra-plugins'),
      dataRoot: join(dir, 'fynvra-plugin-data'),
      onChanged: vi.fn(),
    });
    expect(await service.addLocal(dir)).toMatchObject({
      ok: false,
      code: 'invalid',
      error: expect.stringContaining(CHANNEL_PERMISSION_RETIRED_CODE),
    });
    expect(registry.add).not.toHaveBeenCalled();
    expect(runtime.start).not.toHaveBeenCalled();
  });
});
