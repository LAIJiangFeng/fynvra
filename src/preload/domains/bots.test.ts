import { IPC_CHANNELS } from '@shared/types/ipc';
import { describe, expect, it, vi } from 'vitest';
import { createBotsApi } from './bots';

describe('bots 领域的 preload API', () => {
  it('modelInfo 映射到 bots:model-info 并只传 id', async () => {
    const invoke = vi.fn(async (..._args: unknown[]) => ({
      ok: true,
      model: {
        providerId: 'openai',
        modelId: 'gpt-5.5',
      },
      source: 'default',
    }));
    const subscribe = vi.fn(() => () => undefined);
    const api = createBotsApi({ invoke: invoke as never }, subscribe);

    await api.modelInfo('bot-1');
    expect(invoke).toHaveBeenLastCalledWith(IPC_CHANNELS.BOTS_MODEL_INFO, { id: 'bot-1' });
  });
});
