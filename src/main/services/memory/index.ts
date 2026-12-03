import type { IpcResult } from '@shared/types/ipc';
import type {
  MemoryCreateInput,
  MemoryListView,
  MemoryUpdateInput,
  MemoryView,
} from '@shared/types/memory';
import { memoryPreferencesOf, type Preferences } from '@shared/types/settings';
import { translate } from '../../i18n';
import { type GitRunner, runGit } from '../gitRepository';
import { redactSecrets } from '../secrets';
import { type MemoryDb, type MemoryDbOpenResult, openMemoryDb } from './db';
import { type MemoryWitness, sweepCandidates } from './evidence';
import { buildIndexText } from './indexText';
import { compactProject, type MemoryCompletion, type MemoryModel } from './maintenance';
import { resolveProjectKey, workspacesSharing } from './projectKey';
import { createMemoryStore, type MemoryStore, MemoryStoreError, toView } from './store';
import {
  createMemoryToolHost,
  type MemoryCaller,
  type MemoryProjectHandle,
  type MemoryToolContext,
  type MemoryToolResult,
} from './toolHost';

// Main 的项目记忆服务入口：会话工具、管理 IPC 和定期维护。

export type { MemoryDb } from './db';
export { buildIndexText } from './indexText';
export { jaccard, rankDocs, tokenize } from './search';
export {
  contentHash,
  MEMORY_PROJECT_LIMIT,
  type MemoryPatch,
  type MemoryRow,
  type MemoryStore,
  MemoryStoreError,
  type NewMemory,
  toView,
} from './store';
export type { MemoryCaller, MemoryProjectHandle, MemoryToolResult } from './toolHost';

/** 过期扫描间隔 */
export const MEMORY_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface MemoryServiceDeps {
  history?: MemoryToolContext['history'];
  /** `<userData>/memory/memory.db` */
  dbPath: string;
  now?: () => number;
  runGit?: GitRunner;
  /** 当前设置（按 memoryPreferencesOf 读取 memory 段） */
  preferences: () => Pick<Preferences, 'memory'>;
  /** 工作区 id → 路径与 vcs；不存在返回 undefined */
  workspace: (
    workspaceId: string
  ) =>
    | { path: string; vcs: 'git' | 'none' }
    | undefined
    | Promise<{ path: string; vcs: 'git' | 'none' } | undefined>;
  /** 会话最近的用户消息（pi jsonl 投影），用于 quote 核对 */
  recentUserMessages: (sessionId: string) => Promise<MemoryWitness[]>;
  taskWitness?: (caller: MemoryCaller, taskId: string) => Promise<MemoryWitness | undefined>;
  sessionModel?: (sessionId: string, workspaceId: string) => MemoryModel | undefined;
  completeText?: MemoryCompletion;
  /** 已知密钥值（生产用 collectAppSecrets）；读取失败时拒绝写入 */
  knownSecrets: () => Promise<string[]>;
  /** 任一写入之后通知受影响的工作区（T6 接到 memory:changed） */
  onChanged?: (workspaceIds: string[]) => void;
}

const STORE_ERROR_KEYS = {
  'not-found': 'memory.notFound',
  duplicate: 'memory.duplicate',
  limit: 'memory.limit',
} as const;

/** 已知密钥读不到：工具路径直接把 message 交给 agent，所以要有可读的说明 */
class SecretsUnavailableError extends Error {
  constructor() {
    super('cannot read known secrets, project memory writes are paused');
  }
}

export type MemoryService = ReturnType<typeof createMemoryService>;

export function createMemoryService(deps: MemoryServiceDeps) {
  const now = deps.now ?? Date.now;
  const git = deps.runGit ?? runGit;
  const prefs = () => memoryPreferencesOf(deps.preferences());

  let opening: Promise<MemoryDbOpenResult> | undefined;
  /** 进程内项目标识缓存，键为 workspaceId + path + vcs：免得每次调用都跑 git */
  const projectKeys = new Map<string, string>();
  let store: MemoryStore | undefined;
  /** null = 最近一次读取失败，此时任何写入都拒绝 */
  let known: readonly string[] | null = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let sweeping = false;
  const activity = new Map<string, { sessionId: string; at: number }>();

  async function database(): Promise<MemoryDb | undefined> {
    opening ??= openMemoryDb(deps.dbPath, now);
    const pending = opening;
    const result = await pending;
    if (!result.ok) {
      // 失败不缓存：偶发的文件锁不该让记忆整个运行期都不可用，下次调用重试
      if (opening === pending) opening = undefined;
      console.warn(`[memory] 打开记忆库失败：${result.error}`);
      return undefined;
    }
    store ??= createMemoryStore(result.db, {
      now,
      redact: (text) => {
        if (known === null) throw new SecretsUnavailableError();
        return redactSecrets(text, known);
      },
    });
    return result.db;
  }

  /** 打开工作区对应的项目，并刷新已知密钥 */
  async function openProject(
    workspaceId: string
  ): Promise<MemoryProjectHandle | { error: string }> {
    const db = await database();
    if (!db || !store) return { error: translate('memory.unavailable') };
    const workspace = await deps.workspace(workspaceId);
    if (!workspace) return { error: translate('memory.workspace') };
    known = await deps.knownSecrets().catch(() => null);
    const cacheKey = JSON.stringify([workspaceId, workspace.path, workspace.vcs]);
    let projectKey = projectKeys.get(cacheKey);
    if (!projectKey) {
      projectKey = await resolveProjectKey(
        db,
        { id: workspaceId, ...workspace },
        { runGit: git, now }
      );
      // git 失败时退回的 dir 键不缓存，下次重试
      if (projectKey.startsWith('git:') || workspace.vcs === 'none') {
        projectKeys.set(cacheKey, projectKey);
      }
    }
    return { store, projectKey };
  }

  function notify(projectKey: string, workspaceId?: string): void {
    if (!store) return;
    const ids = new Set(workspacesSharing(store.db, projectKey));
    if (workspaceId) ids.add(workspaceId);
    if (ids.size > 0) deps.onChanged?.([...ids]);
  }

  function errorText(error: unknown): string {
    if (error instanceof MemoryStoreError) return translate(STORE_ERROR_KEYS[error.code]);
    if (error instanceof SecretsUnavailableError) return translate('memory.secrets');
    return error instanceof Error ? error.message : String(error);
  }

  /** IPC 共用：打开项目、执行、出错转成可读文本 */
  async function ipc<T extends object>(
    workspaceId: string,
    fn: (project: MemoryProjectHandle) => T,
    write = true
  ): Promise<IpcResult<T>> {
    try {
      const project = await openProject(workspaceId);
      if ('error' in project) return { ok: false, error: project.error };
      const value = fn(project);
      if (write) notify(project.projectKey, workspaceId);
      return { ok: true, ...value };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  }

  const toolHost = createMemoryToolHost({
    history: deps.history,
    enabled: () => prefs().enabled,
    open: openProject,
    recentUserMessages: deps.recentUserMessages,
    taskWitness: deps.taskWitness,
    now,
    changed: notify,
  });

  async function sweep(): Promise<void> {
    if (sweeping) return;
    sweeping = true;
    try {
      const preferences = prefs();
      if (!preferences.enabled || !(await database()) || !store) return;
      for (const projectKey of store.sweep(preferences.expireDays)) notify(projectKey);
      sweepCandidates(store, now());
      const { completeText, sessionModel } = deps;
      if (!completeText || !sessionModel) return;
      const seen = new Set<string>();
      for (const [workspaceId, target] of [...activity].reverse()) {
        if (now() - target.at > MEMORY_SWEEP_INTERVAL_MS) {
          if (activity.get(workspaceId) === target) activity.delete(workspaceId);
          continue;
        }
        const project = await openProject(workspaceId);
        if (
          activity.get(workspaceId) !== target ||
          'error' in project ||
          seen.has(project.projectKey)
        )
          continue;
        seen.add(project.projectKey);
        if (!prefs().enabled || known === null) return;
        const outcome = await compactProject(
          project.store,
          project.projectKey,
          now(),
          () => sessionModel(target.sessionId, workspaceId),
          async (input) => {
            const result = await completeText(input);
            known = await deps.knownSecrets().catch(() => null);
            return result;
          },
          () => prefs().enabled && known !== null
        );
        if (outcome === 'changed') notify(project.projectKey);
        if (outcome) break;
      }
    } catch {
      console.warn('[memory] 项目记忆维护失败，未提交的归并已跳过');
    } finally {
      sweeping = false;
    }
  }

  return {
    /** 只记录 Main 成功派送的普通用户输入所属会话，不保存正文。 */
    noteUserActivity(sessionId: string, workspaceId: string): void {
      activity.delete(workspaceId);
      activity.set(workspaceId, { sessionId, at: now() });
      if (activity.size > 64) {
        const oldest = activity.keys().next().value;
        if (oldest !== undefined) activity.delete(oldest);
      }
    },
    // ---- agentHost（T4）----

    /** 会话要注入的记忆；档位会话、总开关关闭、库不可用时 undefined；worker 没有 active 记忆时也 undefined */
    async specFor(caller: MemoryCaller): Promise<{ index: string; write: boolean } | undefined> {
      if (caller.profile || !prefs().enabled) return undefined;
      try {
        const project = await openProject(caller.workspaceId);
        if ('error' in project) return undefined;
        const active = project.store.byStatus(project.projectKey, 'active');
        const worker = caller.dispatchId !== undefined;
        if (worker && active.length === 0) return undefined;
        return { index: buildIndexText(active), write: !worker };
      } catch (error) {
        console.warn(`[memory] 生成记忆索引失败：${errorText(error)}`);
        return undefined;
      }
    },

    /** host-invoke kind 'memory' 的处理；永不抛错 */
    handle: (
      caller: MemoryCaller,
      method: string,
      input: unknown,
      signal?: AbortSignal
    ): Promise<MemoryToolResult> => toolHost.handle(caller, method, input, signal),

    // ---- IPC（T6）----

    list: (workspaceId: string): Promise<IpcResult<MemoryListView>> =>
      ipc(
        workspaceId,
        ({ store, projectKey }) => ({
          memories: store.all(projectKey).map(toView),
          sharedWithWorkspaceIds: workspacesSharing(store.db, projectKey, workspaceId),
        }),
        false
      ),

    /** 界面新增：记为 user、pinned */
    create: (input: MemoryCreateInput): Promise<IpcResult<{ memory: MemoryView }>> =>
      ipc(input.workspaceId, ({ store, projectKey }) => ({
        memory: toView(
          store.insert(projectKey, {
            category: input.category,
            content: input.content,
            sourceKind: 'user',
            pinned: true,
            sourceWorkspaceId: input.workspaceId,
          })
        ),
      })),

    /** 界面编辑：改内容时重算哈希（冲突报错）；编辑算一次使用 */
    update: (input: MemoryUpdateInput): Promise<IpcResult<{ memory: MemoryView }>> =>
      ipc(input.workspaceId, ({ store, projectKey }) =>
        store.transaction(() => {
          const { id, content, category, pinned, status } = input;
          store.update(projectKey, id, { content, category, pinned, sourceKind: 'user' });
          if (status !== undefined) store.setStatus(projectKey, id, status);
          store.markUsed(projectKey, [id]);
          const row = store.get(projectKey, id);
          if (!row) throw new MemoryStoreError('not-found');
          return { memory: toView(row) };
        })
      ),

    remove: (input: { workspaceId: string; id: number }): Promise<IpcResult> =>
      ipc(input.workspaceId, ({ store, projectKey }) => {
        if (!store.remove(projectKey, input.id)) throw new MemoryStoreError('not-found');
        return {};
      }),

    /** 清空工作区所属项目（共用的工作区一并清空） */
    clear: (workspaceId: string): Promise<IpcResult<{ removed: number }>> =>
      ipc(workspaceId, ({ store, projectKey }) => ({ removed: store.clear(projectKey) })),

    // ---- 定时清理 ----

    /** 启动时扫一次过期，之后每 6 小时一次（定时器 unref） */
    start(): void {
      if (timer) return;
      void sweep();
      timer = setInterval(() => void sweep(), MEMORY_SWEEP_INTERVAL_MS);
      timer.unref?.();
    },

    stop(): void {
      if (timer) clearInterval(timer);
      timer = undefined;
    },

    database,
    openProject,
    /** 立即运行一轮定期维护，用于验证持久节流。 */
    sweep,
  };
}
