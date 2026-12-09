import type { AgyModelEntry } from '@shared/agy/types';

export interface AgyWorkerConfig {
  binaryPath?: string;
  models: AgyModelEntry[];
}

let workerConfig: AgyWorkerConfig = { models: [] };

export function getAgyWorkerConfig(): AgyWorkerConfig {
  return workerConfig;
}

export function setAgyWorkerConfig(next: AgyWorkerConfig): void {
  workerConfig = {
    ...(next.binaryPath ? { binaryPath: next.binaryPath } : {}),
    models: [...next.models],
  };
}
