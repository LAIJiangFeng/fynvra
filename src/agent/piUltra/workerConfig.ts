/** Worker 进程级的 Pi Ultra CLI 配置状态 */
export interface PiUltraWorkerConfig {
  binaryPath?: string;
}

let currentConfig: PiUltraWorkerConfig = {};

/** 更新当前 Agent Worker 持有的自定义 `pi` 可执行文件路径 */
export function setPiUltraWorkerConfig(config: PiUltraWorkerConfig): void {
  currentConfig = config.binaryPath ? { binaryPath: config.binaryPath } : {};
}

/** 读取当前 Agent Worker 的 Pi Ultra 配置 */
export function getPiUltraWorkerConfig(): PiUltraWorkerConfig {
  return currentConfig;
}
