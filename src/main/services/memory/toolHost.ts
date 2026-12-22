import type { SessionProfile } from '@fynvra/core';
import {
  checkAdmissibleExcerpt,
  checkAdmissibleFact,
  checkVerifiedExcerpt,
  compatibleFacts,
  directiveBody,
  factParts,
  GLOBAL_KEY,
  globalPreference,
  groundedFact,
  type MemoryWitness,
  verifyDirective,
} from './evidence';
import { jaccard, rankDocs } from './search';
import {
  contentHash,
  lastTouched,
  type MemoryRow,
  type MemoryStore,
  MemoryStoreError,
  parseFiles,
} from './store';
import {
  parseFeedbackInput,
  parseSearchInput,
  parseWriteInput,
  type SearchInput,
  type WriteInput,
} from './toolInput';

// project_memory_* 工具的宿主（ARCHITECTURE §7.15「工具与宿主」「权限矩阵」）：权限只在这里判断一次，永不抛错。

export interface MemoryCaller {
  sessionId: string;
  workspaceId: string;
  /** 派发的 worker（含工作流节点）有 */
  dispatchId?: string;
  /** 档位会话（group，或已停用的旧 triage / restricted） */
  profile?: SessionProfile;
  /** 会话或任务标题快照，作出处 */
  title?: string;
}

export type MemoryToolResult = { ok: true; result?: unknown } | { ok: false; error: string };

export type MemoryProjectHandle = { store: MemoryStore; projectKey: string };

export interface MemoryToolContext {
  history?(caller: MemoryCaller, input: unknown, signal?: AbortSignal): Promise<MemoryToolResult>;
  /** 总开关 */
  enabled(): boolean;
  /** 打开会话工作区对应的项目（写入前刷新已知密钥）；库不可用或工作区不存在时返回错误文本 */
  open(workspaceId: string): Promise<MemoryProjectHandle | { error: string }>;
  /** 本会话最近的用户消息（pi jsonl 投影） */
  recentUserMessages(sessionId: string): Promise<MemoryWitness[]>;
  taskWitness?(caller: MemoryCaller, taskId: string): Promise<MemoryWitness | undefined>;
  now(): number;
  /** 有写入后通知 */
  changed(projectKey: string, workspaceId: string): void;
}

const brief = (row: MemoryRow) => ({
  id: row.id,
  category: row.category,
  content: row.content,
  ...(row.pinned ? { pinned: true } : {}),
  ...(row.flagged_at ? { reportedOutdated: row.flag_note ?? true } : {}),
});

const detail = (row: MemoryRow) => ({
  ...brief(row),
  status: row.status,
  pinned: row.pinned === 1,
  files: parseFiles(row.files),
  source: {
    kind: row.source_kind,
    ...(row.source_title ? { title: row.source_title } : {}),
    ...(row.source_session_id ? { sessionId: row.source_session_id } : {}),
    ...(row.source_task_id ? { taskId: row.source_task_id } : {}),
    ...(row.evidence ? { evidence: row.evidence } : {}),
  },
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString(),
  ...(row.last_used_at ? { lastUsedAt: new Date(row.last_used_at).toISOString() } : {}),
  useCount: row.use_count,
  ...(row.disabled_reason ? { disabledReason: row.disabled_reason } : {}),
});

const notFound = (id: number) => `memory #${id} not found in this project`;

/** 构造证据出处定位标识 */
const witnessLocator = (caller: MemoryCaller, witness: MemoryWitness): string =>
  witness.sourceTaskId
    ? `task:${witness.sourceTaskId}/${witness.id}`
    : `message:${witness.sourceSessionId ?? caller.sessionId}:${witness.id}`;

function storeError(error: unknown, id?: number): string {
  if (!(error instanceof MemoryStoreError)) {
    return `project memory failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  switch (error.code) {
    case 'limit':
      return 'project memory is full (500 entries); update or delete old entries first';
    case 'duplicate':
      return 'another memory entry already has the same content';
    default:
      return notFound(id ?? 0);
  }
}

/** 校验自动写入（add / update）的证据与正文：从新到旧遍历可信用户消息或核验已结算任务报告 */
function verifyAutoEvidence(
  content: string,
  checkFiles: string[],
  newFiles: string[],
  evidence: string | undefined,
  requireEvidence: boolean,
  store: MemoryStore,
  taskId: string | undefined,
  taskWitness: MemoryWitness | undefined,
  userMessages: readonly MemoryWitness[]
): { ok: true; witness: MemoryWitness } | { ok: false; error: string } {
  if (requireEvidence && !evidence) {
    return {
      ok: false,
      error: 'automatic update requires evidence from a recent user message or settled task report',
    };
  }
  if (taskId) {
    if (!taskWitness) {
      return { ok: false, error: 'no settled successful task report found for this taskId' };
    }
    const factCheck = checkAdmissibleFact(content, checkFiles, store);
    if (!factCheck.ok) return factCheck;
    const excerptCheck = checkVerifiedExcerpt(taskWitness, content, evidence, 'task');
    if (!excerptCheck.ok) return { ok: false, error: excerptCheck.error };
    const admissibleCheck = checkAdmissibleExcerpt(excerptCheck.excerpt, store);
    if (!admissibleCheck.ok) return admissibleCheck;
    if (newFiles.some((file) => !excerptCheck.excerpt.replace(/\\/gu, '/').includes(file))) {
      return { ok: false, error: 'each path in files must appear in evidence' };
    }
    return { ok: true, witness: taskWitness };
  }

  if (userMessages.length === 0) {
    return {
      ok: false,
      error:
        'no verified recent user message found; pass evidence verbatim from a recent user message',
    };
  }

  const factCheck = checkAdmissibleFact(content, checkFiles, store);
  if (!factCheck.ok) return factCheck;

  let matchedWitness: MemoryWitness | undefined;
  let matchedExcerpt: string | undefined;
  let specificFailure: string | undefined;
  let fallbackFailure: string | undefined;

  // 从新到旧遍历最近的可信用户消息，取第一条通过 verifiedExcerpt 的消息作为证据来源
  for (let index = userMessages.length - 1; index >= 0; index -= 1) {
    const candidate = userMessages[index];
    const check = checkVerifiedExcerpt(candidate, content, evidence, 'user');
    if (check.ok) {
      matchedWitness = candidate;
      matchedExcerpt = check.excerpt;
      break;
    }
    if (check.matchedText) {
      specificFailure ??= check.error;
    } else {
      fallbackFailure ??= check.error;
    }
  }

  if (!matchedWitness || !matchedExcerpt) {
    return {
      ok: false,
      error:
        specificFailure ??
        fallbackFailure ??
        'evidence is not a verbatim excerpt from a recent user message',
    };
  }

  const admissibleCheck = checkAdmissibleExcerpt(matchedExcerpt, store);
  if (!admissibleCheck.ok) return admissibleCheck;
  if (newFiles.some((file) => !matchedExcerpt.replace(/\\/gu, '/').includes(file))) {
    return { ok: false, error: 'each path in files must appear in evidence' };
  }
  return { ok: true, witness: matchedWitness };
}

export function createMemoryToolHost(ctx: MemoryToolContext) {
  async function write(
    caller: MemoryCaller,
    project: MemoryProjectHandle,
    input: WriteInput,
    signal?: AbortSignal
  ): Promise<MemoryToolResult> {
    const { store } = project;
    const global = input.scope === 'global';
    const projectKey = global ? GLOBAL_KEY : project.projectKey;
    const content = input.content;
    const files = input.files ?? [];
    const reject = (error: string): MemoryToolResult => ({ ok: false, error });
    const taskWitness = input.taskId
      ? await ctx.taskWitness?.(caller, input.taskId).catch(() => undefined)
      : undefined;
    const userMessages = input.taskId
      ? []
      : await ctx.recentUserMessages(caller.sessionId).catch(() => []);
    const latestUserWitness = userMessages.at(-1);
    if (signal?.aborted || !ctx.enabled()) return reject('project memory write cancelled');
    // 即使只是删除，也在密钥不可读时拒绝工具写入。
    store.redact('');
    if (files.some((file) => store.redact(file) !== file)) return reject('sensitive file path');

    const explicitDirective =
      input.quote !== undefined &&
      !!latestUserWitness &&
      verifyDirective(latestUserWitness.text, input.quote, input.action, global);

    // delete 与 global 必须匹配最新可信用户指令；add / update 仅在命中有「记住」指令时按用户固定处理，否则降级为自动写入
    if (input.quote !== undefined && (input.action === 'delete' || global || explicitDirective)) {
      const { quote, action } = input;
      if (!explicitDirective) {
        return reject(
          global
            ? 'global memory requires an explicit cross-project remember or forget request in quote'
            : 'quote must match the current user’s explicit forget request'
        );
      }
      const existing = input.id === undefined ? undefined : store.get(projectKey, input.id);
      const body = directiveBody(quote, action, global);
      const targetText = body.replace(/^#\d+\s*/u, '');
      const requestedPreference = globalPreference(targetText);
      const named =
        existing &&
        (new RegExp(`(?:^|[\\s，,])#${existing.id}(?!\\d)`, 'u').test(body) ||
          (action === 'delete' &&
            (targetText === existing.content ||
              (!!requestedPreference &&
                requestedPreference === globalPreference(existing.content)))));
      if (action === 'delete') {
        if (!existing) return reject(notFound(input.id as number));
        if (!named) {
          return reject('the forget request must name the exact entry or its id');
        }
        store.remove(projectKey, existing.id);
        return { ok: true, result: { status: 'deleted', id: existing.id } };
      }
      const preference = content ? globalPreference(content) : undefined;
      if (
        !content ||
        !(requestedPreference
          ? requestedPreference === preference
          : groundedFact(content, targetText))
      ) {
        return reject('the note must be grounded in the user’s remember request');
      }
      if (
        global &&
        (input.category !== 'rule' ||
          files.length ||
          !preference ||
          preference !== requestedPreference ||
          store.redact(content) !== content)
      ) {
        return reject(
          'global memory accepts only explicitly shared language, units or response-format preferences'
        );
      }
      const category = input.category ?? existing?.category;
      if (!category) return reject(notFound(input.id as number));
      const evidence = global ? undefined : quote;
      const source = { sourceKind: 'user', pinned: true, evidence } as const;
      const duplicate = store.findByHash(projectKey, contentHash(store.redact(content)));
      const samePreference = global
        ? store
            .all(projectKey)
            .find(
              (row) => globalPreference(row.content)?.split(':')[0] === preference?.split(':')[0]
            )
        : undefined;
      const target = samePreference ?? (action === 'update' ? existing : duplicate);
      if (
        action === 'update' &&
        (!existing || !named || (global && samePreference?.id !== existing.id))
      )
        return reject(
          'the update request must name the existing entry and preserve its preference kind'
        );
      const row = store.transaction(() => {
        const next = target
          ? store.update(projectKey, target.id, {
              content,
              category,
              files: input.files,
              ...source,
            })
          : store.insert(projectKey, {
              content,
              category,
              files,
              ...source,
              ...(global
                ? {}
                : { sourceSessionId: caller.sessionId, sourceWorkspaceId: caller.workspaceId }),
            });
        return store.setStatus(projectKey, next.id, 'active');
      });
      return { ok: true, result: { status: target ? 'updated' : 'added', memory: detail(row) } };
    }

    const category = input.category;
    if (global) {
      return reject(
        'global memory requires an explicit cross-project remember or forget request in quote'
      );
    }
    if (input.action !== 'add' && input.action !== 'update') {
      return reject('deleting a memory entry requires an explicit user forget request in quote');
    }

    // add / update 带了非「记住」指令的 quote 时，把 quote 当作 evidence（已有 evidence 时优先用 evidence）
    const autoEvidence = input.evidence ?? input.quote;

    // 自动更新仅限本项目内未固定的自动条目（pinned === 0 && source_kind === 'agent'），且须提供当前会话或任务证据
    if (input.action === 'update') {
      const existing = input.id === undefined ? undefined : store.get(projectKey, input.id);
      if (!existing) return reject(notFound(input.id ?? 0));
      if (existing.pinned !== 0 || existing.source_kind !== 'agent') {
        return reject(
          'pinned or user-confirmed entries require an explicit user remember quote to update'
        );
      }
      const nextContent = content ?? existing.content;
      const nextFiles = input.files ?? parseFiles(existing.files);
      const verified = verifyAutoEvidence(
        nextContent,
        nextFiles,
        files,
        autoEvidence,
        true,
        store,
        input.taskId,
        taskWitness,
        userMessages
      );
      if (!verified.ok) return reject(verified.error);
      const { witness } = verified;
      const updated = store.transaction(() => {
        const next = store.update(projectKey, existing.id, {
          ...(content !== undefined ? { content } : {}),
          ...(category !== undefined ? { category } : {}),
          ...(input.files !== undefined ? { files: input.files } : {}),
          sourceKind: 'agent',
          sourceSessionId: witness.sourceSessionId ?? caller.sessionId,
          sourceTaskId: witness.sourceTaskId,
          sourceWorkspaceId: caller.workspaceId,
          evidence: witnessLocator(caller, witness),
          clearFlag: true,
        });
        return store.setStatus(projectKey, next.id, 'active');
      });
      return { ok: true, result: { status: 'updated', memory: detail(updated) } };
    }

    if (!content || !category) return reject('add needs category and content');
    const verified = verifyAutoEvidence(
      content,
      files,
      files,
      autoEvidence,
      false,
      store,
      input.taskId,
      taskWitness,
      userMessages
    );
    if (!verified.ok) return reject(verified.error);
    const { witness } = verified;
    return store.transaction(() => {
      const hash = contentHash(content);
      const existing = store.findByHash(projectKey, hash);
      if (existing?.status === 'active')
        return { ok: true, result: { status: 'exists', memory: brief(existing) } };
      const topic = factParts(content)?.topic;
      if (
        existing ||
        (topic !== undefined &&
          store
            .all(projectKey)
            .some(
              (row) =>
                (row.pinned === 1 || row.source_kind === 'user') &&
                factParts(row.content)?.topic === topic
            ))
      )
        return reject(
          'an existing user-confirmed or inactive entry must not be replaced automatically'
        );
      const equivalent = store
        .byStatus(projectKey, 'active')
        .find(
          (row) =>
            row.category === category &&
            compatibleFacts(row.content, content) &&
            jaccard(row.content, content) >= 0.75
        );
      if (equivalent) return { ok: true, result: { status: 'exists', memory: brief(equivalent) } };
      const evidenceLocator = witnessLocator(caller, witness);
      // 同类别同主题的未固定自动条目直接原地更新，不新增重复条目
      if (topic !== undefined) {
        const sameTopic = store
          .byStatus(projectKey, 'active')
          .find(
            (row) =>
              row.pinned === 0 &&
              row.source_kind === 'agent' &&
              row.category === category &&
              factParts(row.content)?.topic === topic
          );
        if (sameTopic) {
          const updated = store.update(projectKey, sameTopic.id, {
            content,
            files,
            evidence: evidenceLocator,
            sourceKind: 'agent',
            sourceSessionId: witness.sourceSessionId ?? caller.sessionId,
            sourceTaskId: witness.sourceTaskId,
            sourceWorkspaceId: caller.workspaceId,
            clearFlag: true,
          });
          return { ok: true, result: { status: 'updated', memory: detail(updated) } };
        }
      }
      // 经当前会话或已结算任务核验通过后，一次直接写入正式记忆库
      const row = store.insert(projectKey, {
        category,
        content,
        files,
        evidence: evidenceLocator,
        sourceKind: 'agent',
        sourceSessionId: witness.sourceSessionId ?? caller.sessionId,
        sourceTaskId: witness.sourceTaskId,
        sourceWorkspaceId: caller.workspaceId,
      });
      store.db
        .prepare('DELETE FROM memory_candidates WHERE project_key = ? AND fact_key = ?')
        .run(projectKey, hash);
      return { ok: true, result: { status: 'added', memory: detail(row) } };
    });
  }

  function search(
    project: MemoryProjectHandle,
    { ids, query, category, limit, scope }: SearchInput
  ): MemoryToolResult {
    const { store } = project;
    const projectKey = scope === 'global' ? GLOBAL_KEY : project.projectKey;
    if (ids) {
      // 先记使用再读，返回的是记过之后的状态
      store.markUsed(projectKey, ids);
      const rows = ids.map((id) => store.get(projectKey, id)).filter((row) => row !== undefined);
      const found = new Set(rows.map((row) => row.id));
      const missing = ids.filter((id) => !found.has(id));
      return {
        ok: true,
        result: { memories: rows.map(detail), ...(missing.length ? { notFound: missing } : {}) },
      };
    }
    const active = store
      .byStatus(projectKey, 'active')
      .filter((row) => !category || row.category === category);
    let hits: MemoryRow[];
    if (query) {
      const byId = new Map(active.map((row) => [row.id, row]));
      const ranked = rankDocs(
        active.map((row) => ({
          id: row.id,
          content: row.content,
          category: row.category,
          files: parseFiles(row.files),
        })),
        query
      );
      hits = ranked.flatMap(({ id }) => byId.get(id) ?? []);
    } else {
      hits = [...active].sort((a, b) => lastTouched(b) - lastTouched(a));
    }
    return {
      ok: true,
      result: {
        total: hits.length,
        memories: hits.slice(0, limit).map((row) => ({
          ...brief(row),
          ...(row.files !== '[]' ? { files: parseFiles(row.files) } : {}),
        })),
      },
    };
  }

  async function handle(
    caller: MemoryCaller,
    method: string,
    input: unknown,
    signal?: AbortSignal
  ): Promise<MemoryToolResult> {
    try {
      if (signal?.aborted) return { ok: false, error: 'aborted' };
      if (caller.profile)
        return { ok: false, error: 'project memory is not available in this session' };
      if (!ctx.enabled()) return { ok: false, error: 'project memory is turned off in settings' };
      if (method === 'history') {
        if (caller.dispatchId !== undefined || !ctx.history)
          return { ok: false, error: 'Project history is not available in this session.' };
        const result = await ctx.history(caller, input, signal);
        return ctx.enabled() && !signal?.aborted
          ? result
          : { ok: false, error: 'Project history query cancelled.' };
      }
      if (method !== 'write' && method !== 'search' && method !== 'feedback') {
        return { ok: false, error: `unknown project memory method: ${method}` };
      }
      const worker = caller.dispatchId !== undefined;
      if (method === 'write' && worker) {
        return { ok: false, error: 'workers cannot write project memory' };
      }
      // 先校验入参再打开库，坏参数不碰数据库
      const writeInput = method === 'write' ? parseWriteInput(input) : undefined;
      if (writeInput && !writeInput.ok) return writeInput;
      const feedbackInput = method === 'feedback' ? parseFeedbackInput(input) : undefined;
      if (feedbackInput && !feedbackInput.ok) return feedbackInput;

      const searchInput = method === 'search' ? parseSearchInput(input) : undefined;
      if (searchInput && !searchInput.ok) return searchInput;
      if (worker && searchInput?.ok && searchInput.value.scope) {
        return { ok: false, error: 'workers cannot read global user preferences' };
      }
      const project = await ctx.open(caller.workspaceId);
      if ('error' in project) return { ok: false, error: project.error };
      const changed = () => ctx.changed(project.projectKey, caller.workspaceId);

      if (writeInput?.ok) {
        try {
          const result = await write(caller, project, writeInput.value, signal);
          if (
            result.ok &&
            ['added', 'updated', 'deleted'].includes(
              (result.result as { status?: string } | undefined)?.status ?? ''
            )
          )
            changed();
          return result;
        } catch (error) {
          return { ok: false, error: storeError(error, writeInput.value.id) };
        }
      }
      if (feedbackInput?.ok) {
        const { id, verdict, note } = feedbackInput.value;
        const { store, projectKey } = project;
        const row = store.get(projectKey, id);
        if (!row) return { ok: false, error: notFound(id) };
        const flagOnly = worker || row.pinned === 1 || row.source_kind === 'user';
        if (verdict === 'useful') {
          store.markUsed(projectKey, [id]);
        } else if (flagOnly) {
          store.flag(projectKey, id, note, caller.sessionId);
        } else {
          store.setStatus(projectKey, id, 'disabled', note ?? 'reported outdated');
        }
        changed();
        const status =
          verdict === 'useful' ? 'recorded' : flagOnly ? 'flagged for review' : 'disabled';
        return { ok: true, result: { status, id } };
      }
      if (!searchInput?.ok) return { ok: false, error: 'invalid search input' };
      const result = search(project, searchInput.value);
      if (result.ok && searchInput.value.ids && !searchInput.value.scope) changed();
      return result;
    } catch (error) {
      return { ok: false, error: storeError(error) };
    }
  }

  return { handle };
}
