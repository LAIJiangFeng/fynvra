// Main 内唯一的 Bot 服务：index.ts 创建并登记；插件 API、插件生命周期钩子与 bots IPC 经这里找到它。
import type { BotService } from './service';

let service: BotService | undefined;

export function setBotService(next: BotService | undefined): void {
  service = next;
}

/** 还没接线时 undefined */
export function getBotService(): BotService | undefined {
  return service;
}
