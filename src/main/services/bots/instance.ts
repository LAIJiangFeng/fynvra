// Main 内唯一的 Bot 服务与定时调度器：index.ts 创建并登记；插件 API、插件生命周期钩子与 bots IPC 经这里找到它们。
import type { BotScheduler } from './scheduler';
import type { BotService } from './service';

let service: BotService | undefined;
let scheduler: BotScheduler | undefined;

export function setBotService(next: BotService | undefined): void {
  service = next;
}

/** 还没接线时 undefined */
export function getBotService(): BotService | undefined {
  return service;
}

export function setBotScheduler(next: BotScheduler | undefined): void {
  scheduler = next;
}

/** 还没接线时 undefined */
export function getBotScheduler(): BotScheduler | undefined {
  return scheduler;
}
