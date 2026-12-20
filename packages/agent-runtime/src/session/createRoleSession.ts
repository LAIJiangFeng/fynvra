import fs from 'node:fs';
import path from 'node:path';
import {
  type Api,
  getSupportedThinkingLevels,
  type Model,
  type ModelThinkingLevel,
} from '@earendil-works/pi-ai';
import {
  type AgentSession,
  type BashSpawnHook,
  createAgentSession,
  createBashToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  DefaultResourceLoader,
  defineTool,
  type ExtensionError,
  type InlineExtension,
  type ModelRuntime,
  type SessionManager,
  SettingsManager,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import {
  isStandardThinkingLevel,
  pickRestrictedEnv,
  type Role,
  type SessionProfile,
  type ThinkingLevel,
  thinkingLevelName,
} from '@fynvra/core';
import { type ApprovalPolicyHooks, createApprovalGate } from '../approval/gate';
import { isGroupSensitivePath } from '../approval/groupPolicy';
import { filterSensitiveResults } from '../approval/profilePolicy';
import { type ExecFn, nodeExec } from '../exec';
import type { BrowserHost, ConfigHost, MemoryHost, OrchestrationHost, WorkerHost } from '../host';
import { appendSystemPromptExtension, beforeRunExtension } from '../pi/extensions';
import { bindSessionExtensions, emitSessionShutdown } from '../pi/lifecycle';
import { createRoleMcpExtensions, type McpServerConfig } from '../pi/mcp';
import { GROUP_SAFETY_PROMPT } from '../prompts/groupSafetyPrompt';
import { memoryPrompt } from '../prompts/memoryPrompt';
import {
  buildRolePromptAppend,
  DIRECT_PLAN_MODE_PROMPT,
  PLAN_MODE_PROMPT,
} from '../prompts/orchestratorPrompt';
import { profileLanguagePrompt } from '../prompts/profileLanguagePrompt';
import { RESTRICTED_COORDINATOR_PROMPT } from '../prompts/restrictedPrompt';
import { TRIAGE_PROMPT } from '../prompts/triagePrompt';
import { createBrowserInspectTool } from '../tools/browserTool';
import { createConfigTool } from '../tools/configTool';
import { createGitTool, GIT_NON_INTERACTIVE_ENV } from '../tools/gitTool';
import { createMemoryTools } from '../tools/memoryTools';
import {
  createOrchestrationTools,
  type RoleOption,
  type WorkflowOption,
} from '../tools/orchestrationTools';
import { createReadonlyTools } from '../tools/readonlyTools';
import { createTriageReportTool, type TriageHost } from '../tools/triageReportTool';
import { createWebFetchTool } from '../tools/web/webFetchTool';
import {
  createWorkerTools,
  type WorkerToolset,
  type WorkerToolsOptions,
} from '../tools/workerTools';
import { createWriteDocTool } from '../tools/writeDocTool';
import { createWritePlanTool } from '../tools/writePlanTool';

/** Main 按 role.model 解析出的模型 */
export interface ResolvedModel {
  /** pi 的模型 / 凭据运行时；同一 worker 进程内的会话可共享 */
  runtime: ModelRuntime;
  model: Model<Api>;
  /** 实际选择的档位，绝不把 pi 内部承载档当成用户选择。 */
  thinking?: ThinkingLevel;
  /** 经端点与协议筛选的服务声明。未声明时以 SDK 的标准档位为准。 */
  thinkingLevels?: readonly ThinkingLevel[];
}

export function checkThinkingLevel(
  levels: readonly ThinkingLevel[],
  thinking: ThinkingLevel
): void {
  if (levels.includes(thinking) || (!levels.length && thinking === 'off')) return;
  throw new Error(
    `model does not support thinking ${thinkingLevelName(thinking)}; supported: ${levels.map(thinkingLevelName).join(', ') || 'off'}`
  );
}

/** pi 1.9 会把未知档位改成第一档。仅在本次会话或请求的模型副本上借用 max，映射回服务原文。 */
export function piModelSelection(
  { model, thinkingLevels }: ResolvedModel,
  thinking: ThinkingLevel | undefined
): { model: Model<Api>; thinking: ModelThinkingLevel | undefined } {
  if (!thinking) return { model, thinking };
  checkThinkingLevel(thinkingLevels ?? getSupportedThinkingLevels(model), thinking);
  if (isStandardThinkingLevel(thinking)) return { model, thinking };
  if (model.api !== 'openai-responses' && model.api !== 'openai-completions') {
    throw new Error(`unsupported effort for ${model.api}`);
  }
  return {
    model: {
      ...model,
      thinkingLevelMap: { ...model.thinkingLevelMap, max: thinkingLevelName(thinking) },
    },
    thinking: 'max',
  };
}

/** 角色引用的资源，已由 Main 从 skillIds / mcpServerIds 解析 */
export interface RoleResourcePaths {
  /** skill 目录或 SKILL.md 路径；会话只加载这些 skill */
  skills: string[];
  mcpServers: McpServerConfig[];
  /**
   * 插件：pi 包目录或单个扩展文件的绝对路径，交给 DefaultResourceLoader 的 additionalExtensionPaths；
   * 包里的 extensions / skills / prompts 按 pi 包规则加载（noExtensions / noSkills 不影响这些路径）
   */
  extensions?: string[];
  instructionFile?: { name: string; content: string };
}

export interface CreateRoleSessionOptions {
  role: Role;
  /** 会话工作目录：orchestrator 为工作区仓库，worker 为它的 worktree */
  cwd: string;
  /** 只读根（如会话的聊天附件副本目录）：可读（档位会话也可），改文件的工具一律拦下（见审批门） */
  readonlyRoots?: readonly string[];
  model: ResolvedModel;
  sessionManager: SessionManager;
  /** `tools: 'orchestrator'` 必须提供；其他策略传 null */
  host: OrchestrationHost | null;
  resourcePaths: RoleResourcePaths;
  /** pi 的 agentDir（Fynvra 用 `userData/agent`）：全局 AGENTS.md、mcp-auth.json、mcp.log 所在 */
  agentDir: string;
  /** 提供时本会话是 worker：加 ask_coordinator / report_done 与 worker 契约 */
  workerHost?: WorkerHost | null;
  workerTools?: WorkerToolsOptions;
  /** 提供时加 fynvra_config（任何工具策略都加）：经宿主改 Fynvra 的技能 / MCP / 工作流 / 插件 / 角色技能 */
  configHost?: ConfigHost | null;
  /**
   * 项目记忆：提供时任何工具策略都加 project_memory_search / project_memory_feedback，
   * `write` 为 true 且不是派发会话时再加写入和工作历史工具；`index` 是 Main 生成好的索引行，
   * 包成 `<project_memory>` 段追加在角色段之后。档位会话忽略它
   */
  memory?: { host: MemoryHost; index: string; write: boolean } | null;
  /** dispatch_task 可选的角色（orchestrator 用） */
  roles?: readonly RoleOption[];
  /** dispatch_task 可选的工作流（orchestrator 用）；非空时工具参数与提示词说明它们 */
  workflows?: readonly WorkflowOption[];
  /**
   * 工作区没有 git（编排原地进行，没有 worktree）：orchestrator 追加非 git 模式说明，
   * worker 换成不提交的契约（见 buildRolePromptAppend）
   */
  inPlace?: boolean;
  /**
   * 计划模式的实时开关，宿主持有、随时可变；缺省视为永远关闭。关闭后提示词从下一次 run 起、拦截从下一次工具调用起恢复原样。
   * - `role.tools === 'orchestrator'`：每次 run 开始时读取，为 true 就在角色追加段之后追加 `PLAN_MODE_PROMPT`；
   *   每次 dispatch_task 调用时也读取，为 true 时拒绝派发、不调用 host；write_doc 每次调用时读取，只有为 true 才写。
   * - 其他工具策略的非 worker 会话（没有 `workerHost`）：write_plan 常驻（与开关当前是否打开无关）；
   *   每次 run 开始时读取，为 true 就追加 `DIRECT_PLAN_MODE_PROMPT`；审批门每次工具调用时读取，为 true 时
   *   write / edit / apply_patch 只在目标全是 Markdown 文档时照原档位处理、其余直接拦截，非只读命令与 MCP 不论档位都要人确认（见 createApprovalGate 的 `planMode`）。
   * - 其他工具策略的 worker 会话忽略它。
   */
  planMode?: () => boolean;
  /** 默认 `SettingsManager.inMemory`：不读用户的 ~/.pi 与项目 .pi 设置 */
  settingsManager?: SettingsManager;
  /**
   * Host-provided inline extensions (currently the vendored Magic Context
   * plugin). Loaded after the built-in role/approval/MCP extensions. Only
   * Fynvra code may pass entries here; never discover them from settings or
   * the filesystem.
   */
  extensions?: readonly InlineExtension[];
  /** Transform only command subprocess environments, after pi injects session metadata. */
  commandEnv?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  /** web_fetch 选项：allowLoopback 允许访问本机回环地址（默认关闭，规则见 createWebFetchTool） */
  webFetch?: { allowLoopback?: boolean };
  /** git_readonly 的命令执行器，默认 child_process.execFile */
  exec?: ExecFn;
  /** 扩展（MCP 等）在事件处理中抛出的错误 */
  onExtensionError?: (error: ExtensionError) => void;
  /**
   * 审批通道：按 role.approvalMode 拦截的工具调用经它请求人工审批。
   * 不提供时需要审批的调用一律拒绝（fail-closed）；不需要审批的照常执行。
   */
  approval?: ApprovalPolicyHooks;
  /**
   * 会话档位（§5、§7.14）：两档都不加载 MCP、插件、skills 与指令文件，不注册 fynvra_config，审批门按档位直接放行或拒绝。
   * triage 只有 read / grep / find / ls 与 triage_report（需要 `triageHost`），系统提示词固定为 TRIAGE_PROMPT。
   * `group`（小助理群会话及其 worker）不同：照常加载角色的 MCP、插件、skills 与指令文件，只去掉 fynvra_config、
   * 项目记忆与内置浏览器，在角色段之后追加 GROUP_SAFETY_PROMPT，审批门先跑执行兜底再按审批档位处理
   */
  profile?: SessionProfile;
  /** group 档位禁止读写的绝对路径（Main 算好：userData、agentDir、家目录下的凭据）；其他档位忽略 */
  groupSensitivePaths?: readonly string[];
  /** 档位会话的输出语言名（如 `Simplified Chinese`，来自界面语言）；只对带 profile 的会话生效 */
  profileLanguage?: string;
  /** triage_report 背后的宿主；只有 triage 档位用 */
  triageHost?: TriageHost | null;
  /** 内置开发预览浏览器宿主（§7.16）；档位会话忽略 */
  browserHost?: BrowserHost | null;
}

/**
 * restricted 会话不注册的工具：git_readonly / git 不受受限命令规则约束（`git diff --no-index`、`git show HEAD:.env`
 * 能读到仓库外或敏感文件，git 工具无受限路径白名单）；web_fetch / browser_inspect 联网；write_plan / write_doc 写到 cwd 之外的 `.fynvra/plans`
 */
const RESTRICTED_EXCLUDED_TOOLS = new Set([
  'git',
  'git_readonly',
  'web_fetch',
  'browser_inspect',
  'write_plan',
  'write_doc',
]);

/** 没有审批通道：需要审批的调用全部拒绝，拒绝文本说明原因 */
const NO_APPROVAL_CHANNEL: ApprovalPolicyHooks = {
  request: async () => {
    throw new Error('this session has no approval channel');
  },
};

export interface RoleSession {
  session: AgentSession;
  /** skill / 扩展 / MCP 配置问题（缺失路径、非法服务器名等），供 Main 展示 */
  warnings: string[];
  /** 发 session_shutdown（关闭 MCP 连接）后 dispose 会话；可重复调用 */
  dispose(): Promise<void>;
}

/**
 * 按角色创建 pi `AgentSession`（ARCHITECTURE §5）：
 * - 工具策略：`orchestrator` → 只读工具 + 编排工具 + write_plan + write_doc；`readonly` → 只读工具；`all` → pi 默认工具。
 *   各策略都加 web_fetch；传入 `workerHost` 时再加 worker 工具；不是 worker 又提供了 `planMode` 时，`readonly` / `all` 也加 write_plan。
 * - skills → DefaultResourceLoader；MCP → createMcpExtension + bindExtensions；
 *   role.systemPrompt 与契约段 → before_agent_start 追加；模型与思考档位来自 `model`。
 * - `planMode`：开着时 orchestrator 策略每次 run 再追加 `PLAN_MODE_PROMPT`、dispatch_task 拒绝派发、write_doc 可写；
 *   其他策略的非 worker 会话追加 `DIRECT_PLAN_MODE_PROMPT`，审批门只放行写 Markdown 文档的文件工具、非只读命令与 MCP 要人确认。
 * - role.approvalMode → 审批门（tool_call 拦截），经 `approval` 请求人工审批。
 */
export async function createRoleSession(input: CreateRoleSessionOptions): Promise<RoleSession> {
  // 档位会话不带用户的个人配置：即使宿主传了也在这里丢掉
  // group 保留角色资源，只去掉配置、记忆（可能带私人对话）与浏览器
  const options: CreateRoleSessionOptions =
    input.profile === 'group'
      ? { ...input, configHost: null, memory: null, browserHost: null }
      : input.profile
        ? {
            ...input,
            resourcePaths: { skills: [], mcpServers: [] },
            configHost: null,
            memory: null,
            browserHost: null,
          }
        : input;
  const { role, cwd, agentDir } = options;
  const group = options.profile === 'group';
  const triage = options.profile === 'triage';
  const workerToolset =
    options.workerHost && !triage
      ? createWorkerTools(options.workerHost, options.workerTools)
      : undefined;
  const orchestrator = role.tools === 'orchestrator';
  // 计划模式：orchestrator 策略照旧（拒绝派发 + PLAN_MODE_PROMPT）；其他策略只对非 worker 会话生效
  // （write_plan + DIRECT_PLAN_MODE_PROMPT + 审批门拦截），worker 会话忽略开关
  const planMode = !triage && (orchestrator || !workerToolset) ? options.planMode : undefined;
  const directPlanMode = orchestrator ? undefined : planMode;
  // worker 会话不论宿主怎么传都不可写（Main 侧还会再拦一次）
  const memoryWrite = options.memory?.write === true && !workerToolset;
  const memoryAppend = options.memory
    ? memoryPrompt({ index: options.memory.index, write: memoryWrite })
    : undefined;
  const settingsManager = options.settingsManager ?? createDefaultSettings();
  const selected = selectTools(
    options,
    workerToolset,
    settingsManager,
    directPlanMode !== undefined,
    memoryWrite
  );
  const { noTools } = selected;
  const customTools = options.profile
    ? withSensitiveFilter(
        cwd,
        options.profile === 'restricted'
          ? selected.customTools.filter((tool) => !RESTRICTED_EXCLUDED_TOOLS.has(tool.name))
          : selected.customTools,
        noTools !== undefined,
        group ? isGroupSensitivePath : undefined
      )
    : selected.customTools;

  const mcp = createRoleMcpExtensions(options.resourcePaths.mcpServers);
  const roleAppend = triage
    ? TRIAGE_PROMPT
    : buildRolePromptAppend(role, {
        worker: workerToolset !== undefined,
        inPlace: options.inPlace === true,
        ...(options.workflows && options.workflows.length > 0
          ? { workflows: options.workflows }
          : {}),
        ...(options.resourcePaths.instructionFile
          ? { instructionFile: options.resourcePaths.instructionFile }
          : {}),
      });
  const promptAppend = [
    roleAppend,
    options.profile === 'restricted' && orchestrator ? RESTRICTED_COORDINATOR_PROMPT : '',
    group ? GROUP_SAFETY_PROMPT : '',
    options.profile && !group && options.profileLanguage
      ? profileLanguagePrompt(options.profileLanguage)
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const gate = createApprovalGate({
    mode: role.approvalMode,
    ...(options.approval ?? NO_APPROVAL_CHANNEL),
    // orchestrator 不传：它没有改文件的工具，run_checks 等编排工具不受计划模式影响
    ...(directPlanMode ? { planMode: directPlanMode } : {}),
    // 插件扩展注册的工具按 plugin 类别审批；loader 在下方创建，check 只在会话运行后发生
    pluginTools: () => pluginTools(),
    ...(options.profile ? { profile: () => options.profile } : {}),
    ...(options.profile || options.readonlyRoots?.length ? { cwd } : {}),
    ...(options.readonlyRoots?.length ? { readonlyRoots: options.readonlyRoots } : {}),
    ...(group
      ? {
          group: {
            sensitivePaths: options.groupSensitivePaths ?? [],
            readableRoots: [...options.resourcePaths.skills, ...(options.readonlyRoots ?? [])],
          },
        }
      : {}),
  });
  const extensionFactories: InlineExtension[] = [
    // 第一个注册：拦截在其他扩展的 tool_call 处理之前
    gate.extension,
    ...mcp.extensions,
    ...(promptAppend ? [appendSystemPromptExtension('fynvra-role-prompt', promptAppend)] : []),
    // 稳定前缀：在角色段之后、计划模式段之前，会话中途不刷新
    ...(memoryAppend ? [appendSystemPromptExtension('fynvra-project-memory', memoryAppend)] : []),
    // 每次 run 重新读开关：开着才追加，关掉后从下一次 run 起不再出现（pi 每次 run 都给新的 options 副本）
    ...(planMode
      ? [
          appendSystemPromptExtension('fynvra-plan-mode', () =>
            planMode() ? (orchestrator ? PLAN_MODE_PROMPT : DIRECT_PLAN_MODE_PROMPT) : undefined
          ),
        ]
      : []),
    ...(workerToolset ? [beforeRunExtension('fynvra-worker-round', workerToolset.startRound)] : []),
    ...(options.extensions ?? []),
  ];

  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    // 资源只来自角色：不发现磁盘上的扩展 / skill / 提示词模板 / 主题，也不用 SYSTEM.md / APPEND_SYSTEM.md。
    // 项目的 AGENTS.md 等上下文文件照常加载。档位会话只留真实路径在 cwd 之内的，
    // 上级目录与 agentDir 的个人 AGENTS.md 可能被群成员套出来，链接到 cwd 外的同理。
    ...(options.profile
      ? {
          agentsFilesOverride: (base: {
            agentsFiles: Array<{ path: string; content: string }>;
          }) => ({
            agentsFiles: base.agentsFiles.filter((file) => isRealPathInside(cwd, file.path)),
          }),
        }
      : {}),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    additionalSkillPaths: options.resourcePaths.skills,
    additionalExtensionPaths: options.resourcePaths.extensions ?? [],
    extensionFactories,
    systemPromptOverride: () => undefined,
    appendSystemPromptOverride: () => [],
  });
  await resourceLoader.reload();
  const pluginTools = createPluginToolNames(resourceLoader, options.resourcePaths.extensions ?? []);

  const preferred = role.model?.thinking;
  const levels = options.model.thinkingLevels ?? getSupportedThinkingLevels(options.model.model);
  const { model, thinking } = piModelSelection(
    options.model,
    options.model.thinking ?? (preferred && levels.includes(preferred) ? preferred : undefined)
  );
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime: options.model.runtime,
    model,
    ...(thinking ? { thinkingLevel: thinking } : {}),
    resourceLoader,
    sessionManager: options.sessionManager,
    settingsManager,
    ...(noTools ? { noTools } : {}),
    customTools,
  });

  let disposing: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    if (!disposing) {
      disposing = emitSessionShutdown(session).finally(() => session.dispose());
    }
    return disposing;
  };
  try {
    await bindSessionExtensions(session, options.onExtensionError);
  } catch (error) {
    await dispose();
    throw error;
  }

  return {
    session,
    warnings: [...mcp.warnings, ...loaderWarnings(resourceLoader)],
    dispose,
  };
}

/** `writePlan`：给 readonly / all 策略加 write_plan（计划模式下的非 worker 会话）；orchestrator 策略总有它 */
function selectTools(
  options: CreateRoleSessionOptions,
  workerToolset: WorkerToolset | undefined,
  settings: SettingsManager,
  writePlan: boolean,
  memoryWrite: boolean
): { customTools: ToolDefinition[]; noTools?: 'builtin' } {
  const { role, cwd } = options;
  // 受限会话：所有命令子进程先经过宿主的 commandEnv（如有），再只留白名单变量，去掉密钥
  const commandEnv =
    options.profile === 'restricted'
      ? (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
          pickRestrictedEnv(options.commandEnv ? options.commandEnv(env) : env)
      : options.commandEnv;
  const customExec = options.exec;
  const exec =
    customExec ??
    (commandEnv
      ? (((cmd, args, dir, config) =>
          nodeExec(cmd, args, dir, {
            ...config,
            env: commandEnv(process.env),
          })) satisfies ExecFn)
      : undefined);
  // 为主工作区 git 工具合并代理/命令环境变量及非交互变量，防止无 TTY 时卡死
  const gitEnv = (base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
    ...(commandEnv ? commandEnv(base) : base),
    ...GIT_NON_INTERACTIVE_ENV,
  });
  const gitExec: ExecFn = (cmd, args, dir, config) =>
    (customExec ?? nodeExec)(cmd, args, dir, {
      ...config,
      env: gitEnv(config?.env ?? process.env),
    });
  const workerTools = [
    ...(workerToolset?.tools ?? []),
    ...(options.configHost ? [createConfigTool(options.configHost)] : []),
    ...(options.memory ? createMemoryTools(options.memory.host, { write: memoryWrite }) : []),
    ...(options.browserHost ? [createBrowserInspectTool(options.browserHost)] : []),
  ];
  // 描述不说「唯一能写的文件」：all 策略还有 pi 的 write / edit（名字不冲突）
  const planTools = writePlan ? [createWritePlanTool(cwd, { onlyWritableFile: false })] : [];
  // 所有工具策略都有 web_fetch；代理与命令一致，取会话加载时的 commandEnv 快照
  const webFetch = createWebFetchTool({
    proxyEnv: () => (options.commandEnv ? options.commandEnv(process.env) : process.env),
    ...(options.webFetch?.allowLoopback === true ? { allowLoopback: true } : {}),
  });
  // triage 优先于角色的工具策略：只读文件（不含 git_readonly）与 triage_report
  if (options.profile === 'triage') {
    if (!options.triageHost) throw new Error('a triage session needs a TriageHost');
    return {
      noTools: 'builtin',
      customTools: [
        ...createReadonlyTools(cwd).filter((tool) => tool.name !== 'git_readonly'),
        createTriageReportTool(options.triageHost),
      ],
    };
  }
  switch (role.tools) {
    case 'orchestrator': {
      if (!options.host) {
        throw new Error(
          `role "${role.id}" uses the orchestrator tool policy and needs an OrchestrationHost`
        );
      }
      // noTools: 'builtin' 关掉 pi 的 read/bash/edit/write，只读工具与主工作区 git 工具以 customTools 重新注册
      return {
        noTools: 'builtin',
        customTools: [
          ...createReadonlyTools(cwd, exec ? { exec } : {}),
          createGitTool(cwd, gitExec),
          ...createOrchestrationTools(options.host, {
            ...(options.roles ? { roles: options.roles } : {}),
            ...(options.workflows ? { workflows: options.workflows } : {}),
            ...(options.planMode ? { planMode: options.planMode } : {}),
            ...(options.profile === 'restricted' ? { restricted: true } : {}),
          }),
          createWritePlanTool(cwd),
          createWriteDocTool(cwd, { planMode: options.planMode ?? (() => false) }),
          webFetch,
          ...workerTools,
        ],
      };
    }
    case 'readonly':
      return {
        noTools: 'builtin',
        customTools: [
          ...createReadonlyTools(cwd, exec ? { exec } : {}),
          ...planTools,
          webFetch,
          ...workerTools,
        ],
      };
    case 'all': {
      if (!commandEnv) return { customTools: [...planTools, webFetch, ...workerTools] };
      const spawnHook: BashSpawnHook = (ctx) => ({ ...ctx, env: commandEnv(ctx.env) });
      // Override implementations, not selection: defaultActive=false preserves pi's defaultTools.
      return {
        customTools: [
          defineTool({
            ...createBashToolDefinition(cwd, {
              shellPath: settings.getShellPath(),
              commandPrefix: settings.getShellCommandPrefix(),
              spawnHook,
            }),
            defaultActive: false,
          }),
          defineTool({
            ...createPowerShellToolDefinition(cwd, { spawnHook }),
            defaultActive: false,
          }),
          ...planTools,
          webFetch,
          ...workerTools,
        ],
      };
    }
    default:
      throw new Error(`role "${role.id}" has an unknown tool policy: ${String(role.tools)}`);
  }
}

/**
 * 档位会话的 grep / find / ls 过滤掉指向敏感文件的结果。pi 默认工具（all 策略）没有自定义版本时，
 * 用同名的 defaultActive: false 定义覆盖实现（不改变默认是否启用）。
 */
function withSensitiveFilter(
  cwd: string,
  tools: ToolDefinition[],
  builtinDisabled: boolean,
  sensitive?: (path: string) => boolean
): ToolDefinition[] {
  const present = new Set(tools.map((tool) => tool.name));
  const overrides = builtinDisabled
    ? []
    : [createGrepToolDefinition(cwd), createFindToolDefinition(cwd), createLsToolDefinition(cwd)]
        .filter((tool) => !present.has(tool.name))
        .map((tool) => defineTool({ ...(tool as ToolDefinition), defaultActive: false }));
  return [...tools, ...overrides].map((tool) =>
    ['grep', 'find', 'ls'].includes(tool.name)
      ? {
          ...tool,
          execute: async (...args: Parameters<ToolDefinition['execute']>) =>
            filterSensitiveResults(tool.name, await tool.execute(...args), sensitive),
        }
      : tool
  );
}

/** file 的真实路径是否在 dir 的真实路径之内；realpath 失败视为不在（fail-closed） */
function isRealPathInside(dir: string, file: string): boolean {
  try {
    // 原生 realpath 会还原大小写与 8.3 短名，path.relative 再处理盘符不同的情况
    const relative = path.relative(fs.realpathSync.native(dir), fs.realpathSync.native(file));
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}

/** 内存设置：与用户本机的 pi CLI 配置隔离；默认关闭 pi 遥测分析（enableAnalytics 默认为 false） */
function createDefaultSettings(): SettingsManager {
  return SettingsManager.inMemory();
}

/** 规范化路径用于比较：resolve、统一分隔符；Windows 上不区分大小写 */
function normalizePluginPath(value: string): string {
  const resolved = path.resolve(value).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 插件工具名单：只统计来源路径等于某个插件路径（单文件插件）或位于插件根目录之下（包插件）的扩展；
 * Fynvra 内联扩展（`<inline:…>`：审批门、MCP、Magic Context 等）不计入。每次调用读 loader 当前的扩展，
 * 每次都重算（路径同时与 resolve 形式和真实路径比较）。没有插件时恒为空集。
 */
function createPluginToolNames(
  loader: DefaultResourceLoader,
  pluginPaths: readonly string[]
): () => ReadonlySet<string> {
  const empty: ReadonlySet<string> = new Set();
  if (pluginPaths.length === 0) return () => empty;
  // 每个插件路径同时取 resolve 形式与真实路径（符号链接 / junction）；真实路径只在这里算一次，失败忽略
  const roots = new Set<string>();
  for (const pluginPath of pluginPaths) {
    roots.add(normalizePluginPath(pluginPath));
    try {
      roots.add(normalizePluginPath(fs.realpathSync.native(pluginPath)));
    } catch {
      // 路径不存在或不可读：只用 resolve 形式
    }
  }
  const rootList = [...roots];
  const fromPlugin = (extensionPath: string): boolean => {
    if (!extensionPath || extensionPath.startsWith('<')) return false;
    const normalized = normalizePluginPath(extensionPath);
    return rootList.some((root) => normalized === root || normalized.startsWith(`${root}/`));
  };
  // 不缓存：扩展与工具很少，每次重算才能覆盖运行中注销再注册的同数量工具
  let lastGood: ReadonlySet<string> = empty;
  // 不能抛异常：审批门把 getter 抛错当作「是插件工具」处理，会让所有未归类工具都要审批
  return () => {
    let extensions: ReturnType<DefaultResourceLoader['getExtensions']>['extensions'];
    try {
      extensions = loader.getExtensions().extensions;
    } catch {
      return lastGood;
    }
    const names = new Set<string>();
    for (const extension of extensions) {
      if (!fromPlugin(extension.path) && !fromPlugin(extension.resolvedPath)) continue;
      for (const name of extension.tools.keys()) names.add(name);
    }
    lastGood = names;
    return names;
  };
}

function loaderWarnings(loader: DefaultResourceLoader): string[] {
  const skills = loader
    .getSkills()
    .diagnostics.map(
      (diagnostic) =>
        `skill: ${diagnostic.message}${diagnostic.path ? ` (${diagnostic.path})` : ''}`
    );
  const extensions = loader
    .getExtensions()
    .errors.map((error) => `extension ${error.path}: ${error.error}`);
  return [...skills, ...extensions];
}
