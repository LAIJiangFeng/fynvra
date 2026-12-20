import { IPC_CHANNELS } from '@shared/types/ipc';
import { describe, expect, it, vi } from 'vitest';
import { createRolesApi } from './roles';

describe('角色领域的 preload API：发布到市场', () => {
  it('发布检查与发布各走自己的通道，入参原样只传简单字段', async () => {
    const invoke = vi.fn(async (..._args: unknown[]) => ({ ok: true }));
    const api = createRolesApi(
      { invoke: invoke as never },
      vi.fn(() => () => undefined)
    );

    await api.marketPublishCheck({ roleId: 'dev' });
    expect(invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.ROLES_MARKET_PUBLISH_CHECK, {
      roleId: 'dev',
    });
    const input = {
      roleId: 'dev',
      version: '1.0.1',
      changelog: '修了提示词',
      asNew: false,
      digest: 'a'.repeat(64),
    };
    await api.marketPublish(input);
    expect(invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.ROLES_MARKET_PUBLISH, input);
    expect(IPC_CHANNELS.ROLES_MARKET_PUBLISH_CHECK).toBe('roles:market-publish-check');
    expect(IPC_CHANNELS.ROLES_MARKET_PUBLISH).toBe('roles:market-publish');
  });
});
