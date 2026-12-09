import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgyModelEntry } from '@shared/agy/types';
import type { Preferences } from '@shared/types/settings';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgyService } from './agyProbe';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('createAgyService', () => {
  it('never probes on passive status and caches models only on refresh', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fynvra-agy-probe-test-'));
    tempDirs.push(dir);
    const cacheFilePath = join(dir, 'agy-models-cache.json');
    let prefs: Preferences = { theme: 'system', sidePanelOpen: true, agyEnabled: true };

    const models: AgyModelEntry[] = [
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        thinkingLevels: ['low', 'high'],
        defaultThinking: 'low',
      },
    ];
    const probe = vi.fn(async () => ({
      binary: { path: 'C:/bin/agy.exe', source: 'path' as const },
      auth: { status: 'signed-in' as const, version: '1.5.26', tier: 'Google AI Ultra', models },
    }));

    const svc = createAgyService({
      getPreferences: () => prefs,
      updateCustomBinaryPath(next) {
        prefs = next
          ? { ...prefs, agyBinaryPath: next }
          : {
              theme: prefs.theme,
              sidePanelOpen: prefs.sidePanelOpen,
              agyEnabled: prefs.agyEnabled,
            };
      },
      cacheFilePath,
      resolveBinary: (custom) =>
        custom ? { path: custom, source: 'custom' } : { path: 'C:/bin/agy.exe', source: 'path' },
      probe,
    });

    const initial = await svc.status();
    expect(probe).not.toHaveBeenCalled();
    expect(initial.auth.status).toBe('unknown');
    expect(initial.cachedModels).toEqual([]);

    const refreshed = await svc.status({ refresh: true });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(refreshed.auth.status).toBe('signed-in');
    expect(refreshed.cachedModels).toEqual(models);
    expect(JSON.parse(readFileSync(cacheFilePath, 'utf8')).models).toEqual(models);

    // A fresh service instance restores cachedModels from disk passively without spawning probe.
    const probe2 = vi.fn();
    const svc2 = createAgyService({
      getPreferences: () => prefs,
      updateCustomBinaryPath() {},
      cacheFilePath,
      resolveBinary: () => ({ path: 'C:/bin/agy.exe', source: 'path' }),
      probe: probe2,
    });
    const passive = await svc2.status({ refresh: false });
    expect(probe2).not.toHaveBeenCalled();
    expect(passive.cachedModels).toEqual(models);
    expect(svc2.offeredModels()).toEqual(models);

    const updated = await svc.setCustomBinaryPath('D:/custom/agy.exe');
    expect(prefs.agyBinaryPath).toBe('D:/custom/agy.exe');
    expect(probe).toHaveBeenCalledTimes(2);
    expect(updated.auth.status).toBe('signed-in');
  });
});
