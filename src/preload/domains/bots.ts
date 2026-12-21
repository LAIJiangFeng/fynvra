import type { Bot, BotSchedule } from '@fynvra/core';
import type {
  BotAllowCandidateInput,
  BotChatBotInput,
  BotChatRefInput,
  BotCreateInput,
  BotScheduleSaveInput,
  BotsView,
  BotUpdateInput,
  ChooseBotKnowledgeDirResult,
  ChooseBotWorkDirResult,
} from '@shared/types/bots';
import type { SessionSummary } from '@shared/types/chat';
import { IPC_CHANNELS, type IpcResult } from '@shared/types/ipc';

export type BotsListResult = IpcResult<{ view: BotsView }>;
export type BotResult = IpcResult<{ bot: Bot }>;
export type BotSessionResult = IpcResult<{ session: SessionSummary }>;
export type BotSchedulesResult = IpcResult<{ schedules: BotSchedule[] }>;
export type BotScheduleResult = IpcResult<{ schedule: BotSchedule }>;

export interface BotsApi {
  /** 全部 Bot、默认群聊 Bot id、群与候选、各连接器的连接状态 */
  list(): Promise<BotsListResult>;
  /** workspaceId 为 null 时创建独立 Bot */
  create(input: BotCreateInput): Promise<BotResult>;
  /** workspaceId 为 null 时切回独立模式，avatar 为 null 时恢复默认 */
  update(input: BotUpdateInput): Promise<BotResult>;
  /** 删除 Bot（会话保留；若为默认 Bot 一并清除默认设置） */
  remove(id: string): Promise<IpcResult>;
  /** 设置或清除全局默认群聊 Bot */
  setDefault(id: string | null): Promise<IpcResult>;
  allowCandidate(input: BotAllowCandidateInput): Promise<IpcResult>;
  ignoreCandidate(ref: BotChatRefInput): Promise<IpcResult>;
  setChatBot(input: BotChatBotInput): Promise<IpcResult>;
  removeChat(ref: BotChatRefInput): Promise<IpcResult>;
  /** 打开 Bot 的最近一次桌面会话，没有（或角色 / 工作区变了）就新建 */
  openSession(id: string): Promise<BotSessionResult>;
  newSession(id: string): Promise<BotSessionResult>;
  /** 弹出目录选择框并校验后更换 Bot 的工作文件夹 */
  chooseWorkDir(id: string): Promise<ChooseBotWorkDirResult>;
  /** 将 Bot 的工作文件夹恢复为默认私有目录 */
  resetWorkDir(id: string): Promise<IpcResult>;
  /** 确认 Bot 存在并打开其当前生效的资料文件夹 */
  openKnowledge(id: string): Promise<IpcResult>;
  /** 弹出目录选择框并校验后设置 Bot 的自定义资料文件夹 */
  chooseKnowledgeDir(id: string): Promise<ChooseBotKnowledgeDirResult>;
  /** 清除 Bot 的自定义资料文件夹，恢复默认位置 */
  resetKnowledgeDir(id: string): Promise<IpcResult>;
  /** 列出指定 Bot 或全部定时任务 */
  listSchedules(botId?: string): Promise<BotSchedulesResult>;
  /** 新建或修改定时任务（运行字段由 Main 维护） */
  saveSchedule(input: BotScheduleSaveInput): Promise<BotScheduleResult>;
  /** 删除定时任务 */
  removeSchedule(id: string): Promise<IpcResult>;
  /** 立即运行一次定时任务 */
  runScheduleNow(id: string): Promise<IpcResult>;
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
    setDefault: (id) => ipc.invoke(IPC_CHANNELS.BOTS_SET_DEFAULT, { id }),
    allowCandidate: (input) => ipc.invoke(IPC_CHANNELS.BOTS_ALLOW_CANDIDATE, input),
    ignoreCandidate: (ref) => ipc.invoke(IPC_CHANNELS.BOTS_IGNORE_CANDIDATE, ref),
    setChatBot: (input) => ipc.invoke(IPC_CHANNELS.BOTS_SET_CHAT_BOT, input),
    removeChat: (ref) => ipc.invoke(IPC_CHANNELS.BOTS_REMOVE_CHAT, ref),
    openSession: (id) => ipc.invoke(IPC_CHANNELS.BOTS_OPEN_SESSION, { id }),
    newSession: (id) => ipc.invoke(IPC_CHANNELS.BOTS_NEW_SESSION, { id }),
    chooseWorkDir: (id) => ipc.invoke(IPC_CHANNELS.BOTS_CHOOSE_WORK_DIR, { id }),
    resetWorkDir: (id) => ipc.invoke(IPC_CHANNELS.BOTS_RESET_WORK_DIR, { id }),
    openKnowledge: (id) => ipc.invoke(IPC_CHANNELS.BOTS_OPEN_KNOWLEDGE, { id }),
    chooseKnowledgeDir: (id) => ipc.invoke(IPC_CHANNELS.BOTS_CHOOSE_KNOWLEDGE_DIR, { id }),
    resetKnowledgeDir: (id) => ipc.invoke(IPC_CHANNELS.BOTS_RESET_KNOWLEDGE_DIR, { id }),
    listSchedules: (botId) =>
      ipc.invoke(IPC_CHANNELS.BOTS_SCHEDULES_LIST, botId !== undefined ? { botId } : {}),
    saveSchedule: (input) => ipc.invoke(IPC_CHANNELS.BOTS_SCHEDULE_SAVE, input),
    removeSchedule: (id) => ipc.invoke(IPC_CHANNELS.BOTS_SCHEDULE_REMOVE, { id }),
    runScheduleNow: (id) => ipc.invoke(IPC_CHANNELS.BOTS_SCHEDULE_RUN_NOW, { id }),
    onChanged: (callback) => subscribe(IPC_CHANNELS.BOTS_CHANGED, () => callback()),
  };
}
