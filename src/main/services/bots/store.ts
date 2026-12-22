// Bot 数据（ARCHITECTURE §7.17）：`userData/bots.json`。原子写、写入串行；
// 文件损坏时改名留底，按空数据继续，不直接覆盖。坏的单条在 parseBotsData 里丢弃。
import { readFile, rename } from 'node:fs/promises';
import {
  type BotConfig,
  type BotsData,
  botConfigFromRole,
  defaultBotConfig,
  emptyBotsData,
  type LegacyBotMigration,
  parseBotsData,
  type Role,
} from '@fynvra/core';
import { writeJsonAtomic } from '../providers/jsonRegistry';

export interface BotStore {
  /** `bots.json` 绝对路径（缺省仅见于测试桩） */
  readonly filePath?: string;
  /** 启动时读盘（只读一次）；之前 data() 按空数据返回 */
  load(): Promise<void>;
  /** 当前数据的快照（调用方不要改它） */
  data(): Readonly<BotsData>;
  /** 串行改写：change 拿到副本，返回新数据；写盘成功后才生效 */
  mutate(change: (current: BotsData) => BotsData): Promise<BotsData>;
  /** 取出读盘期间产生的提示日志（如有），供上层写入 logger */
  drainLogs?(): string[];
}

export function createBotStore(deps: {
  filePath: string;
  /** 按 id 读取角色表，用于迁移旧版仅保存 `roleId` 的 Bot。 */
  roles?: { get(id: string): Role | undefined | Promise<Role | undefined> };
  now?: () => number;
}): BotStore {
  const { filePath, roles, now = Date.now } = deps;
  let current: BotsData = emptyBotsData();
  let loaded: Promise<void> | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const pendingLogs: string[] = [];

  async function read(): Promise<void> {
    let text: string;
    try {
      text = await readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return;
    }
    const legacyEntries: LegacyBotMigration[] = [];
    let parsed: BotsData | null = null;
    try {
      parsed = parseBotsData(JSON.parse(text), {
        onLog: (message) => pendingLogs.push(message),
        onLegacyBot: (entry) => legacyEntries.push(entry),
      });
    } catch {
      parsed = null;
    }
    if (!parsed) {
      await rename(filePath, `${filePath}.corrupt-${now()}`).catch(() => undefined);
      console.warn('[bots] bots.json corrupt, moved aside');
      return;
    }
    if (legacyEntries.length > 0) {
      for (const entry of legacyEntries) {
        const bot = parsed.bots.find((item) => item.id === entry.botId);
        if (!bot) continue;
        let role: Role | undefined;
        let readFailed = false;
        try {
          role = await roles?.get(entry.roleId);
        } catch (error) {
          readFailed = true;
          const reason = error instanceof Error ? error.message : String(error);
          pendingLogs.push(
            `迁移旧 Bot「${bot.name}」(${bot.id}) 读取角色「${entry.roleId}」失败，已用空白配置初始化：${reason}`
          );
        }
        let config: BotConfig;
        if (role) {
          config = botConfigFromRole(role);
        } else {
          config = defaultBotConfig();
          if (!readFailed) {
            pendingLogs.push(
              `旧 Bot「${bot.name}」(${bot.id}) 引用的角色「${entry.roleId}」已不存在，已用空白配置初始化`
            );
          }
        }
        if (entry.model) {
          config = { ...config, model: entry.model };
        }
        bot.config = config;
      }
      try {
        await writeJsonAtomic(filePath, parsed);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        pendingLogs.push(`旧 Bot 数据迁移写盘失败，下次启动将重新迁移：${reason}`);
        console.warn('[bots] legacy migration persist failed:', error);
      }
    }
    current = parsed;
  }

  const load = () => {
    loaded ??= read();
    return loaded;
  };

  return {
    filePath,
    load,
    data: () => current,
    drainLogs: () => pendingLogs.splice(0),
    mutate(change) {
      const run = queue.then(async () => {
        await load();
        const next = change(structuredClone(current));
        await writeJsonAtomic(filePath, next);
        current = next;
        return next;
      });
      queue = run.catch(() => undefined);
      return run;
    },
  };
}
