import type { Bot } from '@fynvra/core';
import type { BotChatRefInput, BotCreateInput, BotsView, BotUpdateInput } from '@shared/types/bots';
import type { SessionSummary } from '@shared/types/chat';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';

export type BotsListResult = IpcResult<{ view: BotsView }>;
export type BotResult = IpcResult<{ bot: Bot }>;
export type BotSessionResult = IpcResult<{ session: SessionSummary }>;

export interface BotsApi {
  /** Bot（小助理在前）、小助理的群与候选、各连接器的连接状态 */
  list(): Promise<BotsListResult>;
  /** workspaceId 为 null 时创建独立 Bot */
  create(input: BotCreateInput): Promise<BotResult>;
  /** workspaceId 为 null 时切回独立模式（内置小助理不允许），avatar 为 null 时恢复默认；内置小助理也可改 */
  update(input: BotUpdateInput): Promise<BotResult>;
  /** 删自建 Bot（会话保留）；内置小助理拒绝 */
  remove(id: string): Promise<IpcResult>;
  allowCandidate(ref: BotChatRefInput): Promise<IpcResult>;
  ignoreCandidate(ref: BotChatRefInput): Promise<IpcResult>;
  setChatActive(input: BotChatRefInput & { active: boolean }): Promise<IpcResult>;
  removeChat(ref: BotChatRefInput): Promise<IpcResult>;
  /** 打开 Bot 的最近一次桌面会话，没有（或角色 / 工作区变了）就新建 */
  openSession(id: string): Promise<BotSessionResult>;
  newSession(id: string): Promise<BotSessionResult>;
  /** 确认 Bot 存在并打开其资料文件夹 */
  openKnowledge(id: string): Promise<IpcResult>;
  onChanged(callback: () => void): () => void;
}

type Invoker = { invoke<T>(channel: string, ...args: unknown[]): Promise<T> };
type Subscribe = (channel: string, listener: (...args: unknown[]) => void) => () => void;

/** 由 preload/index.ts 注入 ipcRenderer；本文件不 import electron（原因见 domains/providers.ts）。 */
export function createBotsApi(ipc: Invoker, subscribe: Subscribe): BotsApi {
  return {
    list: () => ipc.invoke(IPC_CHANNELS.BOTS_LIST),
    create: (input) => ipc.invoke(IPC_CHANNELS.BOTS_CREATE, input),
    update: (input) => ipc.invoke(IPC_CHANNELS.BOTS_UPDATE, input),
    remove: (id) => ipc.invoke(IPC_CHANNELS.BOTS_REMOVE, { id }),
    allowCandidate: (ref) => ipc.invoke(IPC_CHANNELS.BOTS_ALLOW_CANDIDATE, ref),
    ignoreCandidate: (ref) => ipc.invoke(IPC_CHANNELS.BOTS_IGNORE_CANDIDATE, ref),
    setChatActive: (input) => ipc.invoke(IPC_CHANNELS.BOTS_SET_CHAT_ACTIVE, input),
    removeChat: (ref) => ipc.invoke(IPC_CHANNELS.BOTS_REMOVE_CHAT, ref),
    openSession: (id) => ipc.invoke(IPC_CHANNELS.BOTS_OPEN_SESSION, { id }),
    newSession: (id) => ipc.invoke(IPC_CHANNELS.BOTS_NEW_SESSION, { id }),
    openKnowledge: (id) => ipc.invoke(IPC_CHANNELS.BOTS_OPEN_KNOWLEDGE, { id }),
    onChanged: (callback) => subscribe(IPC_CHANNELS.BOTS_CHANGED, () => callback()),
  };
}
