# Fynvra 架构

> 本文是所有 agent 实现时的共同契约。改动契约必须先改本文。
> 架构以 Fynvra 的产品需求为边界，保持模块精简、职责清晰。

## 1. 技术栈

| 项 | 选择 |
|---|---|
| 桌面壳 | Electron 45 + electron-vite 6（main / preload / renderer 三段构建） |
| 语言 | TypeScript（strict），ESM（`"type": "module"`） |
| UI | React 19 + Tailwind 4（`@tailwindcss/vite`）+ `@base-ui/react` 封装成 shadcn 风格组件放 `src/renderer/components/ui/` + lucide-react |
| 状态 | Zustand 5（按字段订阅；会话正文用纯 reducer 归并） |
| Agent 运行时 | `@earendil-works/pi-coding-agent` 1.10.0 SDK（`createAgentSession`、`SessionManager`、`DefaultResourceLoader`、`InlineExtension`、`createMcpExtension`） |
| 工具链 | pnpm 10 workspace、Biome 2（2 空格、单引号、分号、宽 100）、Vitest 4、tsc `--noEmit` |
| 持久化 | `userData/settings.json`（元数据）、`userData/roles/*.json`、`userData/agent/sessions/*.jsonl`（pi 会话，权威源）、`userData/orchestration/<workspaceId>.json`（每个工作区一个编排快照） |

## 2. 目录布局

```
fynvra/
  package.json  pnpm-workspace.yaml  electron.vite.config.ts  biome.json  vitest.config.ts
  tsconfig.json  tsconfig.node.json  tsconfig.web.json  electron-builder.yml
  src/
    main/        Electron 主进程：index.ts、ipc/<domain>.ts、services/、windows/
    preload/     index.ts（contextBridge 暴露 typed API）、types.ts
    renderer/    React：index.html、App.tsx、components/、stores/、hooks/、lib/、styles/
    shared/      纯类型与纯函数（无 Node/Electron import），含 types/ipc.ts
    agent/       Agent worker 入口（utilityProcess），封装 pi SDK
  packages/
    core/            纯 TS 领域库（无 Electron）：角色、编排状态机、git worktree、消息收件箱
    agent-runtime/   纯 Node 库：pi SDK 封装、fynvra 工具（orchestration 工具、worker 工具）、事件归一化
  docs/            PRODUCT.md、ARCHITECTURE.md
  .workflow/       本地开发任务与验收记录（已忽略，不纳入版本控制）
```

包名：根 `fynvra`，`@fynvra/core`，`@fynvra/agent-runtime`。renderer 通过 Vite alias `@` → `src/renderer`，`@shared` → `src/shared`，`@fynvra/core` → `packages/core/src/index.ts`（源码直接打包）。

两个 `packages/*` 包各自有 `package.json`（`"type": "module"`、`main: src/index.ts`、`types: src/index.ts`），`tsconfig.json` 继承根配置，测试文件与源码同目录（`*.test.ts`）。根 `vitest.config.ts` 的 include 要覆盖 `src/**` 与 `packages/*/src/**`。

### 2.1 独立静态网站

- 行为差异：官网与文档从手写双语 HTML 迁移为 Astro + Starlight 静态站点；首页为 `/zh/`、`/en/`，Markdown/MDX 文档为 `/{locale}/docs/{article}/`。首页设计与演示保留，文档使用 Starlight 导航、上一页/下一页及 Pagefind 搜索。
- 所属层及文件：`website/` 是独立网站工程，自带 `package.json`、`pnpm-workspace.yaml`、锁文件与 Astro 配置；`src/pages/` 管页面及兼容入口，`src/content/docs/{zh,en}/docs/` 管文档，`src/components/`、`src/layouts/`、`src/styles/` 与 `public/assets/` 管呈现与演示，`src/lib/` 管兼容路由。安装、开发与构建均在 `website/` 内执行，不依赖或修改根 Electron workspace。
- 路由兼容：`/`（含原 `/index.html`）提供语言入口，显式语言路径优先；原 `/docs.html#文章或小节` 在浏览器端映射至相同语言的新文章/小节，未知锚点回概览，无 JavaScript 时仍可进入中英概览。旧兼容页不作为搜索引擎规范页面。
- 部署为站点根路径下的静态 `website/dist/`；正式域名仅由有效 `SITE_URL` 提供，不虚构域名。规范链接、绝对语言替代链接与 sitemap 仅在配置真实站点地址时生成。
- 明确不做：不变更桌面功能、IPC、运行时、根依赖/锁文件或打包流程，不引入网站后端，也不让网站依赖 Electron。

## 3. 进程模型

```
Renderer(React) ⇄ preload(typed API) ⇄ Main(ipc/*, services/*) ⇄ Agent Worker(utilityProcess, src/agent)
                                                                     └─ pi AgentSession × N（每个会话一个）
```

- 工具审批（本次行为变更）：恢复 Main 与 Worker 的真实人工审批执行链和三档权限语义；只有用户答复才能放行需审批的操作，通知不是执行授权。参数校验、角色工具白名单、路径边界、编排权限、Stop / abort 与真正的 `ask_coordinator` 提问保持独立执行。
- 必改层：agent-runtime 审批门与会话接线、core / shared 类型与 unknown parser、supervisor 与 Main agentHost 请求生命周期、Main notifications 与双语文案、Renderer 会话内审批和权限档位。只移除 App 顶部跨会话的全局审批横幅及其详情弹窗（ApprovalAttention），保留会话内确认和 OS 桌面审批通知。不改 Magic Context 压缩策略（恢复行为见 §7.8）、Fast、模型配置、任务审查合并或灰字建议算法，保留 freshAttempt 取消与互等保护、压缩错误延迟结算修复。
- Main 是权威：settings、roles、workspaces、orchestration 状态、worktree 注册表、项目记忆库（§7.15）都在 Main 持久化。
- 一个 Agent Worker 进程托管多个 pi 会话。Main ⇄ Worker 走 `parentPort` 消息，协议是 tagged union `AgentCommand` / `AgentWorkerEvent`，每条事件带 `identity: { sessionId, generation }` 和递增 `seq`。
- Renderer 只持有投影；pi jsonl 是会话正文权威源。
- macOS / Linux 启动时 Main 先用交互式登录 shell 读一次 PATH 合并进 `process.env.PATH`（`services/shellEnv.ts`，失败只记警告），再启动 Agent Worker，worker 的 bash 与 run_checks 由此继承。

## 4. 领域模型（`packages/core`，`@fynvra/core`）

```ts
// 角色
export type ApprovalMode = 'supervised' | 'auto-edits' | 'full';
export type ToolPolicy = 'all' | 'readonly' | 'orchestrator';
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
export interface Role {
  id: string;                 // slug；内置：'orchestrator' | 'worker' | 'assistant'（小助理，§7.17）
  name: string;
  description?: string;
  builtin?: boolean;
  systemPrompt?: string;      // 在 before_agent_start 中追加到 pi 系统提示词后
  model?: { providerId: string; modelId: string; thinking?: ThinkingLevel };
  skillIds: string[];
  mcpServerIds: string[];
  pluginIds?: string[];       // 挂载的插件 id（§7.12），缺省 []，去重保序（规则同 skillIds）；旧角色文件兼容
  tools: ToolPolicy;
  approvalMode: ApprovalMode;
  market?: { id: string; version: string }; // 从角色市场安装时的市场 id 与版本（§7.12「角色市场」）；parseRole 校验格式；导出与复制时去掉，编辑保存时保留
}

// 工作区 & 会话
// vcs：git 仓库根目录为 'git'；不是 git 仓库（或没装 git）的目录、按普通目录挂入的仓库子目录为 'none'（没有默认分支）。
// 没有 vcs 的旧记录按 'git' 读。
export type WorkspaceVcs = 'git' | 'none';
export interface Workspace { id: string; name: string; repoPath: string; vcs: WorkspaceVcs; defaultBranch?: string; autoCommit?: boolean; hidden?: true; botId?: string; }
export interface SessionRef {
  id: string; workspaceId: string; roleId: string; cwd: string;
  worktreeId?: string; parentSessionId?: string;
  profile?: SessionProfile;   // 会话档位（§5、§7.14）：只由 Main 写入并随 SpawnSessionSpec 下发，IPC 不接受；缺省为普通会话，旧记录兼容
  bot?: SessionBotRef;        // 所属 Bot（§7.17）：只由 Main 写入，IPC 不接受；带 chat 的是群会话（桌面端也可对话，回复只留在桌面）；读不懂时整条丢弃
}
export type SessionProfile = 'triage' | 'restricted' | 'group'; // group：Bot 群会话及其 worker（§7.17 护栏）；triage / restricted 已停用，只标识旧会话（只读）
export interface SessionBotRef { id: string; chat?: { pluginId: string; chatId: string } }

// Bot（§7.17）：名称 + 独立配置 + 工作区，与角色完全解耦；groups 表示允许在群聊里使用
export type BotAvatarPresetId = 'assistant' | 'conductor' | 'builder' | 'reviewer' | 'tester' | 'guardian';
export type BotAvatar =
  | { kind: 'preset'; id: BotAvatarPresetId; color: string }
  | { kind: 'image'; dataUrl: string; color: string };
export type BotConfig = Pick<Role, 'systemPrompt' | 'model' | 'skillIds' | 'instructionFileId' | 'mcpServerIds' | 'pluginIds' | 'tools' | 'approvalMode'>;
export interface Bot { id: string; name: string; config: BotConfig; workspaceId?: string; avatar?: BotAvatar; groups?: true } // name 1–40
export type BotChatType = 'group' | 'p2p';
export interface BotChat { pluginId: string; chatId: string; type: BotChatType; title: string; botIds: string[] }
export interface BotCandidate { pluginId: string; chatId: string; type: BotChatType; title: string; lastSeenAt: number }
export type BotScheduleWhen =
  | { kind: 'daily'; time: string; weekdays?: number[] }
  | { kind: 'interval'; minutes: number };
export interface BotScheduleDeliver { desktop: boolean; chats: { pluginId: string; chatId: string }[] }
export type BotScheduleStatus = 'ok' | 'failed' | 'skipped';
export interface BotSchedule {
  id: string; botId: string; name: string; prompt: string; when: BotScheduleWhen;
  deliver: BotScheduleDeliver; enabled: boolean; lastRunAt?: number; lastStatus?: BotScheduleStatus; lastSessionId?: string;
}

// 编排：Run 是命名空间 + 收件箱；Task 是工作；Dispatch 是一次权威尝试
export type TaskStatus = 'todo' | 'in-progress' | 'in-review' | 'completed' | 'failed' | 'abandoned';
export interface Run { id: string; workspaceId: string; coordinatorSessionId: string; objective: string; createdAt: number; }
export interface Task {
  id: string; runId: string; title: string; spec: string; roleId: string; status: TaskStatus; dependsOn: string[];
  mergedDiff?: { baseCommit: string; headCommit: string }; // 合并时固定 worker 的差异范围，清理 worktree / 分支后仍可查看
  workflow?: TaskWorkflow;    // 工作流任务（§7.13）：派发时的定义快照与推进状态；roleId 始终等于当前步骤的角色
  pullRequest?: { url: string; branch: string; base: string; headCommit: string }; // 只由 open_pull_request（§6「PR 交付」）写入；旧快照缺省
}
export interface TaskWorkflow {
  id: string; name: string; steps: WorkflowStep[]; maxRounds: number; // steps 是派发时的图快照（拓扑序，带 needs）；旧快照缺 needs 时读入按列表顺序补成线性链
  // 以下是串行引擎的推进状态；W2 并行引擎改为按节点持久化状态与待启动意图（§7.13）
  step: number;               // 当前步骤下标
  rounds: number;             // 已回退次数
  history: { step: number; dispatchId: string; outcome: 'succeeded' | 'failed'; summary: string; at: number }[]; // 最近 30 条，摘要截断 2000 字
  pending?: { step: number; feedback?: string }; // 推进意图，先写后启动，崩溃恢复用
}
export interface Dispatch {
  id: string; taskId: string; workerSessionId: string; worktreeId: string; branch: string;
  mode?: 'in-place';          // 工作区 vcs 为 none：worker 直接在工作区目录里干活，worktreeId / branch 为空串；缺省是 worktree 模式
  nodeId?: string;            // 工作流节点 id：引擎为节点起的尝试才有（汇总 dispatch 没有）；旧快照缺省
  // 未结算的尝试：普通任务同时最多一个；工作流任务按节点计，每个节点最多一个（双方都带 nodeId 且不同才可并存）。
  // store 的 activeDispatch(taskId) 取其一，activeDispatches(taskId) 按插入顺序给出全部
  startedAt: number; settledAt?: number; outcome?: 'succeeded' | 'failed';
  summary?: string; filesModified?: string[];
}
export interface Worktree { id: string; workspaceId: string; path: string; branch: string; baseRef: string; baseCommit: string; }

// 工作流（§7.13）：角色节点组成的有向无环图（沿用 step 命名，界面称「节点」）
export interface WorkflowPosition { x: number; y: number } // 有限数，±100000
export interface WorkflowStep {
  id: string;                 // 工作流内唯一 slug
  name: string;               // 显示名，如「开发」，≤ 60
  roleId: string;             // 执行角色，不能是 tools: 'orchestrator' 的角色
  instructions: string;       // 本节点说明，追加进任务书，≤ 4000
  needs: string[];            // 上游节点 id，全部通过后才开始；[] = 起点。归一化输出总是带上
  position?: WorkflowPosition; // 画布坐标；缺省时界面自动排版
  onFail?: string;            // 报告 failed 时退回的节点 id，只能是自身或祖先；缺省 = 整个任务失败
}
export interface Workflow {
  id: string; name: string; description?: string; // name ≤ 60，description ≤ 500
  steps: WorkflowStep[];      // 1–20 个节点，按稳定拓扑序存放
  maxRounds: number;          // 回退上限，0–10，默认 3
}

// 收件箱消息（worker → coordinator，coordinator → worker）
export type MessageType = 'worker_done' | 'question' | 'reply' | 'escalation' | 'heartbeat' | 'instruction';
export interface Message {
  id: string; runId: string; dispatchId?: string; from: string; to: string;
  type: MessageType; subject?: string; body: string; replyTo?: string;
  createdAt: number; ackedAt?: number;
}
```

`packages/core` 提供：
- `bots/`：Bot 常量（`ASSISTANT_BOT_ID`、默认头像配置、名称 / 外部 id 上限）、配置工具（`defaultBotConfig`、`botConfigFromRole`、`botAsRole`、`parseBotConfig`）与 `parseBotsData(unknown, { onLog?, onLegacyBot? })`（`bots.json` 收窄与旧记录迁移回调，规则见 §7.17）。
- `roles/`：内置角色定义（`orchestrator`、`worker`、`assistant`）、`parseRole(unknown)` 校验收窄、`RoleStore` 接口 + 基于注入 fs 的 JSON 文件实现。
  - 内置角色是默认模板，不是只读配置。名称、描述、提示词、模型、工具策略、审批档位、Skills 和 MCP 均可通过现有 `roles:save` 保存到 `userData/roles/<id>.json`，提示词不进 `settings.json`。
  - 内置 id 固定、不可删除；`builtin` 身份按 id 判定，不信任文件或 IPC 的标记。`list/get` 优先读取完整覆盖配置，缺失或无效时使用默认模板并报告无效文件；内置角色始终排在前面且不重复。
  - 覆盖是完整角色快照，不把缺省字段重新与模板合并：用户可以清空参考提示词、技能、MCP 和模型。界面的「恢复默认」只还原草稿，保存后生效。
  - 新启动的会话读取保存后的角色；已经启动的会话不热替换资源、不强制重启。工具权限和编排/worker 协议仍由运行时执行，不因修改参考提示词而移除。
- `orchestration/`：`OrchestrationStore`（内存实现 + 可注入的 JSON 持久化）、状态迁移纯函数（task / dispatch 合法迁移表，非法迁移返回错误而不是抛异常）、`Inbox`（FIFO、ack、按类型过滤、`waitFor(predicate, timeoutMs)` Promise）。
- `git/`：`GitWorktreeManager`（注入 `exec(cmd, args, cwd)`）：`create({ repoPath, workspaceId, slug, baseRef, worktreesRoot })` → 分支 `fynvra/<slug>`（冲突加后缀），路径 `<worktreesRoot>/<workspaceId>/<slug>`；`status`（dirty / ahead / behind）；`diff(worktree, baseCommit?, headRef?)`（headRef 默认 HEAD）；`remove`；`prune`；`merge({ repoPath, branch })` 走 `--no-ff`，返回 `{ ok, conflicts?: string[] }`，冲突时自动 `merge --abort`；`deleteBranch`。
- 工作流：`Workflow` / `WorkflowStep` 类型与 `parseWorkflow(unknown)` 收窄校验（规则见 §7.13）；`workflows/graph.ts` 的纯函数图工具：`workflowTopologicalOrder`、`findWorkflowCycle`、`workflowParents` / `workflowChildren`、`workflowAncestors` / `workflowDescendants`、`workflowRoots` / `workflowSinks`、`workflowLevels`、`summarizeWorkflow`。
- `briefs/`：任务书模板渲染（Target / Change / Constraints / Ownership / Acceptance 五段 + `report_done` 契约段）。

## 5. Agent 运行时（`packages/agent-runtime`，`@fynvra/agent-runtime`）

- `createRoleSession(opts: CreateRoleSessionOptions): Promise<RoleSession>` → 根据角色创建 pi `AgentSession`：

  ```ts
  interface CreateRoleSessionOptions {
    role: Role;
    cwd: string;                        // orchestrator 为工作区仓库，worker 为它的 worktree
    model: ResolvedModel;
    sessionManager: SessionManager;
    host: OrchestrationHost | null;     // tools: 'orchestrator' 必须提供，其他策略传 null
    resourcePaths: { skills: string[]; mcpServers: McpServerConfig[]; extensions?: string[] }; // extensions：角色挂载的启用插件路径（§7.12）
    agentDir: string;                   // 必填：pi 的 agentDir，Fynvra 用 userData/agent（与用户的 ~/.pi 隔离）
    workerHost?: WorkerHost | null;     // 提供即为 worker 会话
    workerTools?: WorkerToolsOptions;   // ask_coordinator 的等待上限 askTimeoutMs（默认 10 分钟）
    configHost?: ConfigHost | null;     // 提供时（任何策略）加 fynvra_config
    roles?: readonly RoleOption[];      // spawn 时的角色清单：只用于 dispatch_task 的 role 描述与显示名归一（role 不是枚举，清单外的值交 Main 实时解析）
    inPlace?: boolean;                  // 工作区没有 git（§6）：orchestrator 追加非 git 模式说明，worker 换用不提交的契约
    planMode?: () => boolean;           // 计划模式（§7.10）：每次读取实时值，缺省视为关闭；worker 会话不生效，非 orchestrator 策略提供了就常驻 write_plan；orchestrator 策略的 write_doc 只在开启时可用
    settingsManager?: SettingsManager;  // 默认内存设置（不读 ~/.pi 与项目 .pi），enableInstallTelemetry: false
    exec?: ExecFn;                      // git_readonly 与 git 的命令执行器，默认 child_process.execFile
    onExtensionError?: (error: ExtensionError) => void;
    extensions?: readonly InlineExtension[]; // Fynvra 受控的附加扩展（当前为 Magic Context）；不由设置或文件发现产生
    approval?: ApprovalPolicyHooks;     // 按 role.approvalMode 拦截 tool_call 的人工审批通道；不提供时需审批的调用一律拒绝
    profile?: 'group';                  // 只有 group（§7.17）；来自会话记录，缺省为普通会话；旧档位会话不启动
    groupSensitivePaths?: string[];     // 只有 group：Main 算好的敏感根（§7.17 护栏）
    memory?: { host: MemoryHost; index: string; write: boolean }; // 项目记忆（§7.15）；档位会话忽略
    browserHost?: BrowserHost | null;   // 内置开发预览浏览器宿主（§7.16）；档位会话忽略
  }
  // 插件：resourcePaths.extensions 传给 DefaultResourceLoader 的 additionalExtensionPaths，仍保持 noExtensions: true
  // （不发现磁盘上其他扩展）；扩展加载错误并入 RoleSession.warnings
  interface RoleSession {
    session: AgentSession;
    warnings: string[];                 // skill 路径缺失、MCP 服务器名非法等配置问题，供 Main 展示
    dispose(): Promise<void>;           // 先发 session_shutdown（关闭 MCP 连接）再释放；可重复调用
  }
  // Main 按会话记录（缺省按 role.model）解析；thinking 缺省取 role.model?.thinking，
  // worker 再按模型的可选档位落定（pickThinkingLevel：不在集合里就回落到模型的默认档位）
  interface ResolvedModel { runtime: ModelRuntime; model: Model<Api>; thinking?: ThinkingLevel }
  // pi 的 McpServerConfig 不带名字；未声明 exposure 时默认 'direct'（pi 默认的 'codemode' 需要额外扩展）
  type McpServerConfig = PiMcpServerConfig & { name: string };
  ```

  - `tools: 'orchestrator'` → `noTools: 'builtin'`，只注入只读工具（read / grep / find / ls + `git_readonly`）+ 主工作区 `git` 工具（子进程附带非交互环境变量 `GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`、`GIT_EDITOR=:`，只读查询免审批，写操作归入 `command` 审批）+ 编排工具 + `write_plan` + `write_doc`（`write_doc` 只在计划模式开启时可用，审批门归为 `file-write`，§7.10）；
  - `tools: 'readonly'` → 同样 `noTools: 'builtin'`，只注入只读工具（read / grep / find / ls + `git_readonly`）；`'all'` → pi 默认工具。
  - orchestrator / readonly / all 三种策略与 worker 会话都再注册内置 `web_fetch`（包括 all 策略没有 `commandEnv` 的分支），契约见下文。
  - 非 worker 会话提供了 `planMode` 时，`readonly` / `all` 策略再常驻 `write_plan`；计划模式开启时追加提示词并收紧审批门：只放行目标全是 Markdown 文档的写改（§7.10）。
  - 传入 `workerHost` 时（不论哪种策略）再加 worker 工具，并追加 worker 契约提示词。
  - skills → `DefaultResourceLoader` 的 skill 路径；MCP → `createMcpExtension()`；`systemPrompt` → `before_agent_start` 追加扩展。
  - 空闲 stdio MCP 自动停止（`packages/agent-runtime/src/pi/mcpIdle.ts`）：包装 `StdioTransport.prototype.start`，只发过 `initialize` / `server/discover` / `tools/list` / `ping` / `subscriptions/listen` 的服务器在最后一个请求完成后 **30 秒**停掉进程，调过其他请求的 **30 分钟**后停（停掉会丢失进程内状态）；工具保持可见，下次调用由 pi 自动重连新进程；HTTP MCP 不受影响。根 `package.json` 的 `dependencies` 必须声明与 pi 同版本的 `@earendil-works/pi-mcp`（由 `electron.vite.config.ts` 外置），否则它会被打进 worker 产物成为另一份类副本，导致原型包装失效。
  - 会话档位 `profile`：只剩 `group`（Bot 群会话及其 worker，§7.17）。照常加载角色的 MCP、插件、skills 与指令文件，只去掉 `fynvra_config`、项目记忆与内置浏览器，在角色段之后追加 `GROUP_SAFETY_PROMPT`；审批门先跑执行兜底（`approval/groupPolicy.ts`，路径必须在 cwd 之内、敏感路径拒绝，判定用 `profilePolicy.ts` 的 `confinedPath` / `insideReadonlyRoot`），放行后照常走计划模式、保护底线与审批档位；grep / find / ls 的结果用 `filterSensitiveResults` 去掉敏感文件；只读仓库检出内（真实路径在 cwd 之内）的 `AGENTS.md` 等上下文文件。
    - 旧的 `triage`（分诊）与 `restricted`（受限值班）档位已删除：`SessionProfile` 仍保留这两个值，只用来标识 `sessions.json` 里的旧会话。旧会话可以打开、查看历史、归档、删除；Main 的 `buildSpec` 与 prompt / steer 一律拒绝（「旧的分诊 / 值班会话已停用，只能查看」），不再启动；spawn spec 只接受 `group`，审批门遇到旧档位也直接拒绝（fail-closed）。分诊 / 受限提示词、`triage_report`、受限命令与环境变量白名单（`restrictedCommand.ts` / `restrictedEnv.ts`）、保护路径名单（`isProtectedPath`）都已删除。
  - `web_fetch { url, start_index?, max_chars? }`：读取用户给定的公开网页文本，在 agent 进程内执行，不经 Main。
    - 参数：`url` 仅 http/https、≤ 2048 字符、不含用户名或密码；`start_index` 整数 ≥ 0（默认 0，分页继续读）；`max_chars` 默认 20000、上限 50000。
    - 地址拦截：WHATWG `URL` 解析（规范化 IPv4 的各种写法）；拒绝 `localhost`、`*.localhost` 和不含点的单标签主机名（IP 字面量除外）；`node:net` 的 `BlockList` 拦截 IPv4 `0.0.0.0/8`、`10/8`、`100.64/10`、`127/8`、`169.254/16`（含云元数据）、`172.16/12`、`192.0.0/24`、`192.168/16`、`224/4`、`240/4`，IPv6 `::`、`::1`、`fc00::/7`、`fe80::/10`、`ff00::/8`，`::ffff:0:0/96`、`64:ff9b::/96`、`2002::/16` 取出内嵌 IPv4 后按同一规则判定。**不拦截 `198.18.0.0/15`**：Clash / Surge 的 fake-ip 默认用这个网段，拦截后 TUN 模式下所有网站都会失败。
    - 直连（环境里没有适用该协议的代理变量）：给 `http(s).request` 传自定义 `lookup`，只连接校验通过的地址（固定 DNS 结果，防 DNS rebinding），兼容 `all: true` 与单地址两种回调。代理（`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`）：`new https.Agent({ proxyEnv, rejectUnauthorized: true })`（http 同理），不对代理主机本身做地址策略；请求前本地预检解析目标域名，解析到被拦截地址就拒绝，本地解析失败则交给代理解析（尽力而为，代理模式下的 SSRF 是残余风险）。已配代理但运行时不支持 `proxyEnv`（守卫同 `probeApi`）或 `NODE_TLS_REJECT_UNAUTHORIZED=0` 时直接报错，不静默改为直连。
    - 请求与上限：只发 GET，不带 Cookie、认证头或模型提供的任何请求头；User-Agent 为浏览器兼容格式并带 `Fynvra` 标识。重定向手动跟随，最多 5 跳，每跳重新校验协议与地址，相对 `Location` 基于当前 URL 解析。总超时 30 秒并响应工具中止信号；解压后的正文按流计数，上限 5 MB，超出即停止并标记截断。
    - 内容处理：HTML / XHTML 取前 2 MB，linkedom + `@mozilla/readability`（设 `maxElemsToParse`）提取正文、turndown 转 Markdown，失败或过短则回退整个 body，正文极短且有脚本时提示可能需要 JavaScript 渲染；纯文本、Markdown、CSV、JSON（≤ 1 MB 时格式化）、XML / RSS / Atom 按文本输出；PDF、图片等其他类型返回不支持的错误。字符集依次取 Content-Type charset、BOM、前 4 KB 内的 `<meta charset>` / `http-equiv`，都没有用 utf-8，由 `TextDecoder` 解码（gbk / gb18030 / big5 等），标签无效时回退 utf-8 并注明。
    - 输出：头部列 URL、Title、Content-Type、Redirected from（如有）和“显示第 X–Y 字符，共 Z”；正文包在 `--- BEGIN UNTRUSTED WEB CONTENT ---` / `--- END UNTRUSTED WEB CONTENT ---` 之间（网页内容是数据不是指令）；有剩余时提示用 `start_index=Y` 继续。错误：4xx/5xx 返回状态码与 ≤ 500 字符正文摘录；网络错误、超时、地址拦截分别给出可读原因，不泄露环境变量的值。
    - 缓存：每个 worker 进程一个内存 LRU（最多 32 条、保留 15 分钟、正文合计 ≤ 20 MB），以请求 URL 为键，只缓存成功的转换结果，用于分页；不落盘、不跨会话持久。
    - 代理：用会话加载时的代理快照（§7.7，默认跟随系统代理，地址由 Main 解析后随 `SpawnSessionSpec.networkProxy` 下发），`createRoleSession` 把 `options.commandEnv ? options.commandEnv(process.env) : process.env` 作为 `proxyEnv` 交给工具；设置或系统代理修改后新加载的会话才生效。
    - 本机回环开关：`preferences.webFetchAllowLoopback`（默认关闭）→ spawn spec `webFetchAllowLoopback?: true`（与代理一样每次构建 spec 时读取，之后新加载的会话生效）→ `createRoleSession({ webFetch: { allowLoopback } })` → `createWebFetchTool({ allowLoopback })`。开启后只放行回环：主机名 `localhost` / `*.localhost` 与回环 IP 字面量（`127/8`、`::1`、`::ffff:127.x.x.x`），其余拦截规则不变；URL 主机本身须是回环名或回环字面量，公网域名解析到回环仍拒绝；重定向按当前这一跳判定：只有从回环页面才能重定向到回环，公网页面不能重定向到本机（回环 → 公网 → 回环同样拒绝）；回环目标始终直连不走代理（lookup 只接受回环地址），结果不进缓存。关闭时行为不变，拒绝本机地址的错误文本提示可在「设置 → 通用」开启。
    - 不做：联网搜索 `web_search`（未实现）、浏览器自动化 / JavaScript 渲染 / 截图 / 页面交互、复用 Cookie 或登录态、读取 PDF / Word、用辅助模型总结网页、按角色开关 / 域名白名单 / 记住域名审批、按目标 URL 逐个解析 PAC、SOCKS 代理。
  - 审批门（`createApprovalGate`）：类别为命令 `command`（bash / powershell / run_checks / 非只读的 `git`）、文件写改 `file-write` / `file-edit`（write / edit / apply_patch）、`mcp`（MCP 工具）、`network`（`web_fetch` / `browser_inspect`，详情显示完整 URL 或当前预览状态）、`plugin`（插件注册的工具，详情显示工具名和参数预览）。`plugin` 由审批门选项 `pluginTools?: () => ReadonlySet<string>`（实时读取）判定，只用于 `approvalKindOf` 判不出类别的工具；被插件覆盖的内置工具名仍按原类别（如 bash 仍是 command）。`ApprovalKind` 在 runtime 与 shared 两边同形。档位：`supervised` 审批 command、file-write、file-edit、mcp、network、plugin；`auto-edits` 审批 command、mcp、network、plugin；`full` 放行普通操作。计划模式（§7.10）下 plugin 与 mcp 一样不论档位都要人确认，network 照档位处理。保护底线（`rm -rf`、`Remove-Item -Recurse`、`del /s`、`git push`、`git reset --hard`、包管理器 `publish`）在 `supervised` / `auto-edits` 下都要人确认，`allowSession` 不豁免；`full` 下由审批门选项 `confirmProtected?: () => boolean`（实时读取，缺省或读取失败视为 true）决定，为 false 时直接放行。宿主链路：`preferences.confirmDangerousActions`（默认关闭）→ spawn spec `confirmDangerousActions?: true`，设置变更时 Main 向 worker 里的所有会话发 `set-confirm-dangerous-actions`，已打开的会话从下一次工具调用起生效；计划模式的确认不受它影响；10 分钟未答复、回合中止、通道缺失或断连按 deny，拒绝以可读文本作为工具结果返回模型。`allow` 放行一次；`allowSession` 按 kind + 工具名缓存，从 full 切回更严档位清空缓存；切档位不自动答复已有请求。
  - worker 先发 `approval-request`（kind / title / detail / expiresAt）给 Main 登记，再发 `approval_request` 会话事件；请求等待 `allow` / `allowSession` / `deny`。Main 校验 session / request id、generation、有效期与一次响应，维持 `waiting-approval` 并推送 `sessions:approval-request`；Stop、超时、结算、销毁时撤下请求，迟到 / 重复 / 旧 generation 答复不能执行工具。OS 桌面审批通知继续遵循 `askAndApproval` 偏好并按 request id 去重，不等待启动静默期或合并窗口，聚焦当前会话也提醒一次；点击只定位会话。
  - Renderer 保留会话内审批卡和三档权限选择，只移除 App 顶部跨会话全局审批横幅及其详情弹窗（ApprovalAttention）。`tool_notice` 仅保留历史解析兼容，新执行路径不以通知替代审批。持久化 `waiting-approval` 沿用重启后归 idle 的恢复规则（原 worker 已不存在），不重放未执行的旧工具；实时等待状态保持真实审批状态。源码修改不会热更新已安装应用或原进程里的待答复调用。
- 编排工具（仅 orchestrator 角色，pi `ToolDefinition`，参数 schema 完整类型，归一化先于校验）：
  `dispatch_task { title, spec, role?, workflow?, depends_on?, model?, thinking?, fast? }`（`workflow` 与 `role` 互斥，见 §7.13；`role` 是普通字符串而非枚举，`workflow` 参数始终存在，即使 spawn 时没有工作流；spawn 时的清单只用于描述和名称归一，清单外的值原样交给 Main，按当前注册表实时解析：角色依次按 id → 不区分大小写的 id → 不区分大小写的名称匹配，找不到时错误列出可用的非编排角色 `id (名称)`，编排角色仍拒绝；工作流同理）、`list_workers`、`wait_for_workers { timeout_ms, until: 'any' | 'all' }`、`read_worker_output { dispatch_id, cursor? }`、`send_to_worker { dispatch_id, body }`、`review_diff { dispatch_id }`、`run_checks { dispatch_id, command }`、`merge_worktree { dispatch_id }`、`open_pull_request { dispatch_id, title, summary, base?, draft? }`（§6「PR 交付」）、`reject_work { dispatch_id, feedback }`、`cleanup_worktree { dispatch_id | task_id, abandon? }`（`task_id` 只用于放弃还没有 dispatch 的工作流任务，见 §7.13）、`assign_workflow_node { task_id | dispatch_id, node_id, parts }`（§7.13）。
  工具不直接操作 git / 进程，而是调用注入的 `OrchestrationHost` 接口（由 Main 实现）。`OrchestrationHost` 的方法名与上述工具一一对应（`open_pull_request` → `openPullRequest`）。
  `write_plan { title, content, file? }`（§7.10）也注册给 orchestrator 策略的会话（`readonly` / `all` 策略的非 worker 会话提供了 `planMode` 时同样常驻），但不属于这组映射：它在 agent 进程内直接写 `<cwd>/.fynvra/plans/`，不经 `OrchestrationHost` / Main，不进 `ORCHESTRATION_TOOL_METHODS`，也不进审批门的分类。`write_doc { path, content }`（§7.10）只注册给 orchestrator 策略的会话，同样在 agent 进程内直接写文件、不经 `OrchestrationHost` / Main、不进 `ORCHESTRATION_TOOL_METHODS`；只在计划模式开启时可用，且与 `write_plan` 不同，审批门把它归为 `file-write`，按角色的审批档位处理。计划模式开启时（`createOrchestrationTools` 的 `planMode`）`dispatch_task` 返回错误、不调用 host，错误文本提示用 `write_doc` 写用户要的文档，其他编排工具不变。
  `model` / `thinking` / `fast` 仅按用户明确要求设置，可同时指定；公开 Fast 参数为可选 boolean `fast`，归一化兼容 `fast_mode` / `fastMode`，拒绝字符串 / 数字 / null 强转。
  内部 `DispatchTaskInput` → `Task.fastMode?: boolean`（快照可选字段，旧记录兼容）→ Main launcher 保留 true / false / 缺省：true 请求开启，false 关闭继承，缺省保持角色 / 主会话 / 默认模型的原行为。排队与恢复启动沿用 Task，打回重试沿用保存的会话模型。
  agentHost 在显式 / 角色 / 主会话 / 默认模型落定后复用 `supportsFastMode` 过滤覆盖值，会话记录及 spawn spec 只带协议允许的 Fast；不支持时同模型正常启动，不改 provider、thinking 或审批。工具结果只展示 `fast requested`（true 为 `auto-if-supported`），不把 Task 请求冒充生效状态。
- `fynvra_config { action, ... }`（`tools/configTool.ts`）：所有会话（orchestrator 与 worker，任何策略）都有，让 agent 应用户在对话里的要求配置 Fynvra。action：`list`、`skill_install`（本地目录原地登记，同「设置」；git / GitHub URL 浅克隆到 `userData/skills/`；`path` 解析符号链接后须在来源内，清单由 `readSkillManifest` 校验；可同时加到若干角色）、`role_set_skills`、`role_upsert`（经 `parseRole` 校验；已有角色只覆盖传入的字段，`null` 清空可选字段；拒绝内置角色；传入的技能 / MCP / 插件 id 必须存在）、`role_remove`（只删自定义角色）、`mcp_upsert` / `mcp_remove`、`workflow_upsert` / `workflow_remove`、`plugin_install` / `plugin_enable` / `plugin_disable`。工具经 `host-invoke`（`kind: 'config'`，`method: 'configure'`）交给 Main 的 `createConfigHost`（`src/main/services/configHost/`），它用「设置」IPC handler 的同一批服务实例与校验（`parseMcpUpsert`、`parseWorkflow`、`parseRole`、`installPlugin` / `setPluginEnabled`）并发同样的 `*:changed` 广播，没有第二条持久化路径。审批：`list` 只读，其余 action 归为 `command`（按会话档位），审批条标题「Change Fynvra settings」、详情是一句话描述（只带名字与 env / header 键名）。密钥：结果里 MCP 只给 `toMcpServerView`；`redactToolArgs`（shared）在 supervisor 发出 `tool_start` / `approval_request` 前、以及历史投影时把参数里的 env / headers 值换成掩码。
- 项目记忆工具 `project_memory_write` / `project_memory_search` / `project_memory_feedback`、按需历史工具 `project_memory_history` 与 `<project_memory>` 注入：由 `createRoleSession` 的 `memory` 选项装配，经 `host-invoke`（`kind: 'memory'`）交给 Main，契约见 §7.15。
- 内置浏览器工具 `browser_inspect { url?, reload?, screenshot?, include_text?, include_console?, wait_ms? }`：由 `createRoleSession` 的 `browserHost` 选项装配给所有非档位会话（`orchestrator` / `readonly` / `all` 策略，不含 group 档位会话），经 `host-invoke`（`kind: 'browser'`，`method: 'inspect'`）交给 Main 的 `BrowserService`，归入 `network` 审批类别；在 `agy` Host MCP 中列入 `CORE_TOOL_PRIORITY` 直挂；契约见 §7.16。
- worker 工具：`ask_coordinator { question }`（阻塞直到 reply 或超时，返回答复文本）、`report_done { outcome: 'succeeded' | 'failed', summary, files_modified? }`。本地 guard 每个真实 agent run 只允许成功报告一次，Main 每个 Dispatch 只结算一次，重复/并发报告及已被新尝试取代的旧报告均拒绝。`reject_work` 在写入任何新尝试 / 任务 / 指令之前同步检查 worker 是否阻塞于 `ask_coordinator`；若有待答问题，立即报错，要求先 `send_to_worker` 回答、待旧 run 结束后再打回，不能伪造答复或自动停止 worker。检查到新 attempt 插入之间不让出执行。`reject_work` 显式传 Main launcher 的 `{ freshAttempt: true, signal }`，反馈等待旧 run 真正 idle 后才作为新 prompt 发出；取消信号贯穿串行排队、idle 等待与投递，排队 / idle 等待可立即取消并移除 waiter / listener，等待前及 spawn 后发送前再次核验，取消后不得迟到投递。投递前取消 / 失败清理 instruction 与 pendingDispatches，仅回滚自己仍 current 且 in-progress 的新尝试，不覆盖并发结算 / 清理；实际投递后取消不撤销已开始的尝试。普通 `send_to_worker` 指令仍及时投递并返回，不等待 idle，以便协调者能回答 worker 随后提出的问题；pi 的 streaming `followUp` 会在旧 run 内消费，不保证重跑 `before_agent_start`，不能用它开启重试。WorkerHost 在 run 首次工具调用时绑定到固定 attempt（避开初始 Dispatch 尚未落库的窗口），直到下一次真实新 run 才重新绑定，旧调用不能结算新 attempt。
- Fast（会话级优先服务）：`SessionModelRef.fastMode` 随会话记录与 last-used 持久化，与 thinking 独立。piSession 在会话自己的
  `agent.onPayload` 上组合 `service_tier: 'priority'`（仅 `openai-responses` / `openai-completions`；保留扩展的 payload 变换），
  不改共享的 provider / model，因此并发会话互不影响；关闭或切到其他协议时不发送该字段。服务商可能拒绝或忽略该参数，标记只表示请求模式，
  不代表已确认实际服务档位；模型元数据没有更细的 Fast capability，沿用上述协议守卫，不硬编码型号名单。
  不增加自动降级重发逻辑，不吞掉服务商拒绝、凭据、网络或模型不存在等错误。
- 事件归一化：pi session 事件 → `FynvraSessionEvent`（`text_delta`、`thinking_delta`、`tool_start` / `tool_end`、`message_end`、`agent_settled`、`approval_request`、`usage`、`error`；宿主还可经同一 `emit()` 注入非阻塞 `warning`，`tool_notice` 仅保留历史解析兼容），每条带 `seq`。SDK `agent_end` / `compaction_end` 中可恢复的错误先暂存，直到真正 `agent_settled` 才发布尚未恢复的最终错误；中间恢复成功不把 Main / Renderer 锁在错误态，显式 aborted 不误判为同轮模型失败。
- 斜杠命令：`/name args` 若是已注册的 pi 扩展命令（如 MCP 的 `/mcp`），由 `src/agent/slashCommands.ts` 在 contextRecovery `submit()` 里直接运行 handler，不走 `session.prompt`。上下文只对这条命令覆盖 `hasUI: true` 与 `ui`（不绑全局 uiContext，Magic 等插件仍见 `hasUI: false`）：`notify` → `notice` 事件；`input` 发一条标题 notice 后挂起，直到自己的 signal 或 Stop 再返回 undefined（MCP 登录因此等 localhost 回调）；`select` / `confirm` / `editor` / `custom` 保持空结果并提示显式传参。命令一开始就消费输入（移出 pending 并 checkpoint，重载不重跑），并发 `command` 事件确认 Renderer 的乐观回显；handler 报错变 error notice。Stop 立即放弃等待 handler（其后台继续、后续输出丢弃）并让会话回到 idle。未注册的 `/foo`、`/skill:`、提示词模板照旧交给 `session.prompt`。`command` / `notice` 不在 pi jsonl 里，是临时投影：只进 transcript 与 Renderer 时间线（notice 为弱化行，URL 可点），history 重载后消失。命令结束（含 Stop 放弃）且 pi 无进行中的 agent run 时再发 `command_end { aborted }`，Renderer 据此回到 idle 并继续发送排队消息，但不设 `settledSeq`、不触发回复建议 / 桌面通知 / 协调者唤醒；Stop 成功后 Renderer 另重拉一次会话列表，从 Main 校正可能失步的状态。MCP OAuth 令牌由 pi 存在 `<agentDir>/mcp-auth.json`，其他会话在下一轮 `turn_start` 自行重连。

## 6. 主 agent 工作循环（产品核心）

1. 用户在 Orchestrator 会话输入需求。
2. 主 agent 调 `dispatch_task`（可多次、并行）→ Main：建 worktree（`fynvra/<slug>`）→ 新建 worker 会话（指定角色或 `worker`）→ 投递任务书（含 `report_done` 契约）。
3. 主 agent 结束回合，继续与用户对话（可再派发）；不阻塞等待。Main 的协调者唤醒器在收件箱出现
   `worker_done` / `question` / `escalation` 且主 agent 会话空闲时，把消息合成一条注入 prompt 唤醒它
   （与 `wait_for_workers` 的交付一样确认消息）；主 agent 忙碌时消息留在收件箱，回合结束后再投。
   `wait_for_workers` 仍可用，但只在需要显式阻塞等待时调用。期间 `question` 到达时用 `send_to_worker` 回答。
   会话守护（`src/main/services/agentHost/watchdog.ts`，`preferences.watchdog`，默认关闭）在唤醒器之后安装：经
   `observe` 只在开启期间记录 `error` 事件为候选（状态只在 Main 内存，不落盘，启动前 / 开启前的失败不复活）；
   无错的 `agent_settled{aborted:false}` 清候选与计数，用户 `prompt` / `abort` 活动清候选。`setTimeout` 链按当前间隔检查，
   满足范围（非派发 worker；`orchestrator` 时须是主 agent）、触发开关（`model`→onModelError，`host`→onCrash；
   `compaction` 与需要上下文恢复的只记日志）、上限与退避 `min(间隔×2^次数, 30min)` 后调
   `agentHost.resumeAfterInterruption`：只接受 `error`（守护自己因卡住中止的可为 `idle`），拒绝归档 / 运行 / 等审批 /
   需恢复的会话，await 后重查竞争、用户优先，发出后发 `resume` 活动；唤醒器收到 `resume` 解除暂停并清零投递失败。
   卡住检测按最后事件时间与 `tool_start` / `tool_end` 的在途工具判断，从检查时首次看到运行开始计时，调 `abort` 中止。
4. `worker_done` → 主 agent `review_diff` + `run_checks`（如 `pnpm typecheck && pnpm lint && pnpm test`）→ 判定：
   - 通过：`merge_worktree`（no-ff 合并到主 agent 所在分支）→ `cleanup_worktree` → 向用户汇报。
   - 不通过：`reject_work` 把意见发回 worker，回到 3。
5. 全部任务 settled 后向用户给出每个任务的结果、证据、未解决项。

**autoCommit 工作区的自动保存**：工作区记录带 `autoCommit: true`（Fynvra 一键初始化的仓库）时，编排在建 worktree 之前
（普通派发和工作流集成 worktree）与 `merge_worktree` 的前置检查全部通过、执行 merge 之前，把主检出目录里未提交的改动
`git add -A` 并 `git commit --no-verify`，提交信息为「Fynvra 自动保存：派发「<任务标题>」前」/「Fynvra 自动保存：合并「<任务标题>」前」。
只在主检出目录当前分支等于协调者分支、`git status --porcelain` 有输出时提交；原地模式不做。
任何失败（无提交身份、`index.lock` 占用等）只记日志，派发和合并照常继续。没有该标记的工作区行为不变。

**验收与清理**：worker 汇报 succeeded 只将任务置于 `in-review`；只有 `merge_worktree` 验收后才是 `completed`，
包括经审查的只读 / 空改动任务（Git 可以无新增合并提交）。验收与清理要求当前 dispatch，旧尝试不能操作新的重试。
`cleanup_worktree` 默认只清理已验收或已放弃任务；未完成时无副作用地返回错误，提示验收、打回或显式 `abandon: true` 取消。
显式取消先记录 `abandoned`（已有汇报保留，进行中尝试结算为 failed），即使删除失败也保持取消状态，资源记录保留供重试。
`completed` 在任何清理路径上都不变；清理前检查干净且无新增未合并提交，以非强制删除目录和分支保护验收后的改动。
只有放弃的任务才强制丢弃 worktree / 分支；清理不自动验收或合并。无 worktree 记录的重复清理不按旧分支名删资源。

**当前对话的改动**：`orchestration:changes` 只接受 `{ workspaceId, sessionId? }`，拒绝其它键和路径；无会话时读工作区主目录，主 / 调度会话也读登记主目录，worker 仅读与 session / dispatch / worktree 登记一致的目录。Main 验证真实 Git root、common-dir 与 worktree 登记归属，读取实际 branch / HEAD，绝不启动 agent、切分支、写 index 或创建 worktree；目录已清理时只报告该来源不可用，不回退到主目录或其它任务。
未提交包含 staged / unstaged / untracked（内容读取有界且拒绝越界链接）；无 HEAD、detached HEAD 可读。worker 仍在登记分支时以登记 baseCommit 为基准；其它情况优先与默认分支 origin ref、其次本地 ref 的 merge-base 比较，没有不同基准时显示 HEAD 的最近一次提交（根提交比较空树），无 HEAD 则为空。返回实际比较范围及范围内至多 500 条提交，读取错误不能伪装成空结果。
右栏改动跟随当前工作区 / 会话，不依赖 run 或任务数；进入、会话切换和手动刷新重新读取。中央 diff 的来源区分当前目录与历史 dispatch，已打开标签始终绑定原来源；请求按来源去重，刷新使旧响应失效。任务抽屉可明确进入历史审查，切换对话后恢复当前来源。文件浏览和任务执行语义不变。
写操作沿用 `orchestration:changes-action`：shared `types/orchestration.ts`、Main `ipc/orchestration.ts` / `services/sessionChanges.ts`、typed preload / Renderer API 同步限定 stage / discard，支持单文件或全部改动，拒绝其它动作及额外字段。Main 复用登记来源、真实 root / common-dir / 路径 / 符号链接边界，以独立 argv 执行暂存或丢弃；枚举已暂存、未暂存及未跟踪改动，返回 no-changes / applied 结果。写入结果与后续刷新分开，读取失败不冒充写入失败；只读查询仍不写 index。
Renderer `ChangesView.tsx` / `ChangesActionDialog.tsx` 与中英文字典提供统一应用内 Dialog 的丢弃确认，取消默认聚焦，操作中防重复、失败留窗；未提交区仅保留全部暂存（+）与全部丢弃（Undo）两个批量操作按钮，暂存明确提示尚未提交。丢弃确认显示来源 / 分支，并按单文件或全部范围说明会丢弃已暂存、未暂存及未跟踪改动；成功按原来源刷新未提交区、提交记录及已打开 diff，刷新错误保留操作结果。历史 dispatch 来源只读，不新增任意路径或命令接口。

**改动的生命周期**：历史任务 `review_diff` 与明确的任务审查入口共用 Main 查询，在工作区主仓库读取提交差异，不依赖 worker 目录仍是 Git worktree。
合并时将创建基准和 worker 提交 SHA 写入 Task 的可选 `mergedDiff`，随编排快照保存；正常清理、归档清理、重启后仍读这对提交，
不拿主仓库当前 HEAD 代替 worker 提交。旧快照没有此字段时，沿用尚存的 worktree 基准与 worker 分支；两者已清理且无历史范围时明确报不可用。
此修复必改 core 的 `types.ts`、`orchestration/store.ts`、`git/GitWorktreeManager.ts`，Main 的 `orchestration/{host,queries,service}.ts`，
Renderer 的 `ChangesView.tsx` 及对应测试；IPC 入参、返回形状不变，不另存完整补丁，不修改 worktree 删除策略或文件管理功能。

**PR 交付**（`open_pull_request { dispatch_id, title, summary, base?, draft? }`，只给主 agent）：`merge_worktree` 之外的另一种验收方式。
- 前置条件同 `merge_worktree`（当前 dispatch、任务 in-review）；只用于 git 工作区（in-place 模式返回错误）。`base` 缺省为工作区默认分支。
- 推送闸门（Main，任一不过就拒绝、不推送，错误写明原因）：
  - 密钥扫描：对所有任务都做，用 `src/main/services/secrets/` 扫描（§7.14）：`git diff --no-color --no-ext-diff --no-textconv --text --no-renames` 的正文、范围内所有提交信息及作者和提交者的名字、邮箱、PR 标题和正文；
  - 本机信息：上述内容里出现本机绝对路径前缀或主机名即拒绝；不查单独出现的用户名单词（误报太多），单词形式的用户名只在群回复里替换；
  - 不设改动规模上限。
- 执行（独立 argv、不经 shell、套用 §7.7 网络代理环境）：`git push -u origin <branch>`，再 `gh pr create --head <branch> --base <base> --title … --body-file …`（`draft` 时加 `--draft`；设 `GH_PROMPT_DISABLED=1`，保持非交互）；该分支已有 PR 时返回已有链接，保证幂等；没装 `gh` 或未登录时返回可读错误。
- PR 正文由 Main 按模板拼接：改动（`summary`）/ 文件列表 / 验证。「验证」段列出本 dispatch 通过的 `run_checks` 命令，没有时写「见 CI」。
- 成功后写 `Task.pullRequest { url, branch, base, headCommit }` 和 `mergedDiff`，任务从 in-review 变为 completed；失败不改任务状态。任务卡片显示 PR 链接。
- 清理：worktree 干净、且 HEAD 等于已推送的 `headCommit` 时可以删 worktree，本地分支保留（PR 未合并，不按「无未合并提交」规则删分支）。
- worker 契约不变：worker 不 push。
- 必改文件：core `types.ts` 与状态迁移；agent-runtime `host.ts`、`tools/orchestrationTools.ts`、`prompts/orchestratorPrompt.ts`；Main `agentHost/hostDispatch.ts`、`orchestration/{host,service,worktreeCleanup}.ts`；Renderer 任务卡片。不做：自动合并、更新已有 PR 的标题正文、force-push。

**没有 git 的工作区（`vcs: 'none'`）**：编排原地进行，Main 不调用任何 git。
- git 用不了时派发不卡住：git 工作区派发时用不了 worktree（读不到分支、git 读不了或没装、建 worktree 失败）→ 原地派发，不改 vcs 记录；`.git/HEAD` 已不在时还会重新检测，已不是仓库就记为 none，服务空闲后按新 vcs 重开。工作流任务此时报错，让主 agent 不带工作流重派；没有 worktree 的 worker 会话用原地契约。
- 挂入：任意目录都能挂；git 仓库的子目录先问用户（改挂仓库根目录 / 仍然按普通目录挂入该子目录 / 取消）。
- 一键初始化（侧栏菜单「初始化为 Git 仓库」，`workspaces:init-git { workspaceId }`，Main `gitInit.ts`）：没装 git 返回 `code: 'git-missing'`，菜单项显示为「安装 Git…」并打开 Git 设置页，git 变为可用后自动接着弹出该文件夹的初始化确认框，成功后关闭设置，离开设置即放弃；目录已是仓库根目录只重新检测 vcs、不打标记，在外层仓库里报错；否则 `git init` → 生效配置里缺 `user.name` / `user.email` 哪项就在仓库本地配置补哪项（系统用户名或 `Fynvra`、`fynvra@localhost`）→ `git add -A` + `git commit --no-verify --allow-empty` → 记录写 `autoCommit: true` 并 `refreshVcs(force)` 转为 git。失败不删 `.git`，可重试。`autoCommit` 表示 Fynvra 一键初始化的仓库：编排在派发前、合并前自动提交其中未提交的改动。
- `dispatch_task` 不建 worktree，worker 的 cwd 是工作区目录（并行的 worker 共用它，工具结果建议一次只派一个），
  Dispatch 记 `mode: 'in-place'`；`review_diff` 没有 diff，给出 worker 在 `report_done` 里汇报的改动文件；
  `run_checks` 在工作区目录里跑；`merge_worktree` 无需合并，把 in-review 的任务记为 completed；
  `cleanup_worktree` 只停 worker，状态规则与 Git 模式相同：未完成任务需显式 `abandon: true`，已完成任务保持 completed，改动留在目录里。
- 提示词：Main 在 spawn 时按工作区给 spawn spec 带 `inPlace: true`，orchestrator 在工具说明后追加非 git 模式一段，
  worker 换用任务书不要求就不提交的契约（用户要求 init / commit / push 时照任务书做，不 force-push、不跑丢弃改动的命令；agent-runtime 的 `IN_PLACE_ORCHESTRATOR_PROMPT` / `IN_PLACE_WORKER_CONTRACT_PROMPT`）。

**工作流任务**（`dispatch_task` 带 `workflow`，定义与推进见 §7.13）：
- 节点之间由 Main 在 `report_done` 结算后自动调度（并行、隔离与汇合合并见 §7.13），任务保持 `in-progress`。只有整张图全部通过（→ `in-review`）或失败（无可退回目标、超过回退上限、节点启动失败 → `failed`）时才向主 agent 发 `worker_done`；主 agent 照常对集成 worktree review_diff / run_checks / merge_worktree。
- 对工作流任务（in-review 或 failed）执行 `reject_work`：从起点节点开始整图重跑，反馈写进各起点节点的任务书，`rounds` 归零、历史保留；现有守卫（待答复提问检查、dispatch 校验等）不变。
- 崩溃恢复依赖持久化的节点状态与待启动意图：先写意图再启动节点；服务加载 / 对账时发现 in-progress、有未执行意图的任务，重新执行该推进，不能卡死在 in-progress。任务已被放弃 / 清理时不再推进。（W2 之前的串行引擎用 `Task.workflow.pending`。）

## 7. IPC 规则

- 新增 IPC 三件事必须同步：`src/shared/types/ipc.ts` 通道常量（`domain:action`）、`src/main/ipc/<domain>.ts` handler 并在 `ipc/index.ts` 注册、`src/preload/index.ts` 按领域暴露 typed API。
- 入参按 `unknown` 收窄；Renderer 只传 id 不传路径；返回 `{ ok, ... }` 不跨边界抛异常；不暴露通用 `invoke`。
- API key、MCP env 明文只在 Main。
- Main → Renderer 推送用 `sendToAllWindows`。

### 7.1 工作区文件浏览与编辑

- 侧栏工作区菜单支持「打开于」及复制路径 / 文件夹名称 / 当前 git 分支（detached HEAD 为短 sha），右键与省略号共用菜单。`workspaces:open-with-apps` 列出目标（可传 `{ refresh: true }` 刷新 VS Code 探测缓存）；`workspaces:open-in` 只接收 `{ workspaceId, appId }`；`workspaces:copy` 只接收 `{ workspaceId, what }`，Main 从注册表解析路径并启动应用或写剪贴板。
- `workspaces:pick-app` 由 Main 原生选择器签发自定义应用 id、路径与建议名称；`settings:update` 保存 / 移除 `preferences.openWithApps`（最多 20 项），新增或改路径须匹配本窗口已选择的应用，已存项可改名称。Renderer 通过重新选择修改路径，不传工作区路径或任意命令。Windows 仅接受自定义 `.exe`，VS Code 的 `code.cmd` 只用于定位真实 `Code.exe`；macOS `.app` 交给 `/usr/bin/open`；启动参数独立传递且禁用 shell。
- 此功能仅改 workspace IPC / Main 应用探测启动 helper、typed preload、settings 校验、侧栏菜单 / 自定义应用对话框 / Base UI 子菜单封装、中英文字典及测试；不改会话、文件编辑或终端能力。

- 右栏「文件」只展示目录树，与「任务 / 改动」并列；点击文件在中央工作区打开独立标签，与唯一不可关闭的「对话」标签并列，支持多开、切换和关闭。
- `files:list` 接收 `{ workspaceId, directoryId? }`，省略目录 id 时列出工作区根目录；`files:read` 接收 `{ workspaceId, fileId }`；`files:write` 接收 `{ workspaceId, fileId, version, text }`，版本是读取时的文件内容摘要。
- Main 根据工作区记录定位根目录，为列出的条目签发不透明 id；Renderer 只能回传这些 id，展示用相对路径不能作为访问参数。
- 每次读取重新校验真实路径位于登记的工作区内，拒绝跨工作区 id、失效条目及越界链接；符号链接只展示，不展开或预览。
- UTF-8 文本编辑最多 256 KiB，使用按需加载语言的 CodeMirror；256 KiB–10 MiB 的文本以只读方式打开，其中不超过 1 MiB 的 Markdown 仍可预览，更大的只显示源码；Markdown 默认只读预览，可切换源码编辑或双栏，预览复用 GFM 渲染组件；文件预览可呈现经 HTML 解析后白名单过滤的语义标签与对齐，不执行脚本或文档 CSS（聊天默认不解析 HTML）。相对图片按源文件目录在 Renderer 解析，通过所属工作区的 `files:list` 查找条目 id，再经 `files:read` 获取已校验的本地栅格图像；不传路径、不放宽 CSP，引用失败显示 alt。本地文档链接复用条目解析并在本工作区打开。PNG / JPEG / GIF / WebP 预览最多 2 MiB，其他二进制和超限文件显示说明。独立 `.svg` 文件在文件树中仍只按源码显示；工作区 `.html` / `.htm` 文件在文件树与聊天工作区链接中默认接入内置预览浏览器展示渲染效果（右键仍保留「查看源码」，源码编辑器顶部提供「在浏览器预览」入口）。Markdown 预览与聊天消息中的链接统一采用蓝色高亮与可点击下划线样式；Markdown 文件预览中的工作区 `.html` / `.htm` 链接点击时同样接入内置预览浏览器。
- PDF / DOCX / DOC 预览：按扩展名 + 魔数**同时**识别（`.pdf` 开头 `%PDF-`，`.docx` ZIP 头 `PK\x03\x04`，`.doc` OLE 头 `D0 CF 11 E0 A1 B1 1A E1`），不符时按原二进制处理；只对这三类把有界读取上限放宽到 32 MiB，超限显示“文件过大”。Main 返回 `{ kind: 'pdf'; data }`、`{ kind: 'docx'; data }`（`Uint8Array`，经结构化克隆传输，不转 base64）或 `{ kind: 'document-text'; format: 'doc'; text }`。PDF 在 Renderer 用 pdfjs-dist 渲染：动态 import 懒加载、`isEvalSupported: false`、中文所需 cMap 与标准字体打进渲染进程资源离线可用（不走 CDN），Worker 加载失败回退主线程模式。DOCX 在 Renderer 用 mammoth（懒加载）转 HTML，经 DOMPurify 白名单过滤（只留语义标签、表格与 data: 图片，去掉脚本、事件属性、样式表和外部资源；链接规则同 Markdown 预览）。DOC 在 Windows 上由 Main 调用本机 Word COM 转成 DOCX，再走同一条 mammoth + DOMPurify 渲染（`{ kind: 'docx'; convertedFrom: 'doc' }`）：只在 `files:read` 预览路径触发（保存前的冲突检查不启动 Word）；字节先复制到 `userData/cache/doc-preview/tmp/<随机>/`，Word 只打开这份副本，不在工作区产生锁文件或最近文件记录；PowerShell 用绝对路径，常量可读脚本写入同一临时目录的 `convert.ps1` 以 `-File` 执行（不用 `-EncodedCommand`），路径经环境变量传入，装有 Office PIA 导致参数绑定失败时改用 `InvokeMember` 晚绑定重试；打开前强制 `AutomationSecurity = 3` 禁用宏（失败即不打开），只读、不进最近文件、固定假密码使加密文档直接报错，不修改持久化的 `Options.*`；全局串行、同内容去重，90 秒超时结束 PowerShell 进程树及脚本报告的那个 WINWORD PID；结果按 sha256 缓存为 `<hash>.docx`（命中校验 PK 头与 32 MiB 上限，按 mtime 淘汰，至多 64 个 / 512 MiB）。非 Windows、无 Word（本次运行内记住）、转换失败或超时，回退为 Main 用 word-extractor 提取文字（`document-text` 带 `conversion: 'unavailable' | 'failed'`），只读显示并注明原因。文档里的外部链接或远程模板仍可能被 Word 访问。三种都不可保存：保存只接受 `text`，`document-text` 不是可编辑文本。不放宽 CSP、不开 `webPreferences.plugins`、不执行文档脚本；解析失败显示可读错误。只是应用内预览，不让 AI 工具读取 Word / PDF。
- 预览内 Ctrl / Cmd+F：Markdown、DOCX、DOC 预览在预览区右上角打开查找条（双栏模式下焦点不在 CodeMirror 时），不区分大小写、跨文本节点匹配，用 CSS Custom Highlight API（`CSS.highlights` + `::highlight()`）高亮，不修改 React 管理的 DOM、不插 `<mark>`；Esc 关闭并清除高亮。源码模式仍用 CodeMirror 自带搜索。PDF 页内查找不做。
- 中央标签栏内容溢出时，纵向滚轮换算为横向滚动（按着 Ctrl、横向分量占优或无溢出时不拦截），拖拽排序不变。
- 聊天 assistant 的 Markdown 链接按消息 `sessionId` 绑定 workspace / cwd；原始 href 只按 AST 节点弱关联供受控按钮解析，DOM 只放行显式 http(s)，原始 HTML 仍不执行。内置 Orchestrator 角色提示词引导以 `[文件名](相对路径)` 链接文件，Renderer 同时通过 `remarkChatFileLinks` 插件识别正文纯文本中的明确路径/文件名及行内反引号中的真实文件引用与完整 `http(s)` URL（排除命令行、代码表达式、框架名与扩展名指代，链接内部嵌套的反引号不再重复包裹按钮），统一以蓝色高亮链接呈现。仅显式点击时经 `files:list` / 已签发顶层 id 的 `files:resolve` 获取实际 root 并逐级按名称解析（纯单文件名不在当前目录时支持跳过构建/依赖目录的有界唯一定位，重名不盲猜），不用缩写的 displayPath 猜根目录；普通文件复用原工作区 tab / hydration / 草稿，Markdown 默认预览。支持相对 cwd、Windows / POSIX 绝对路径、file URL、中文与空格编码、`:line[:column]` 及 GitHub/IDE 风格 `#Lline[Ccol][-Lline[Ccol]]`；纯锚点、未知/危险协议、越界和普通网页 query/hash 明确报双语错误，不作为 DOM 导航。
- 聊天与文件树中的 `.html` / `.htm`（忽略大小写）统一走 `files:open-html`，只收 `{ workspaceId, entryId }`，Main 重新检查登记 root、realpath、文件类型与扩展名，拒绝符号链接/网络主机后交由工作区只读回环静态预览服务（`workspacePreviewServer`）签发能力令牌 URL 并在所属工作区内置浏览器中导航打开（同时同步激活 `'tab'` 模式下的浏览器标签；详见 7.16 节）。不暴露通用任意路径/URL IPC，也不向内置浏览器开放 `file://` 协议。唯一例外是 `files:open-outside`：入参严格为 `{ sessionId, reference, action: 'open' | 'reveal' }`（拒绝多余键，reference ≤ 4096），仅在点击解析为工作区（或 worktree root）之外的绝对路径时使用；Main 要求会话存在（不校验 reference 是否出现在消息正文），按 `src/shared/chatFilePath.ts` 同一规则重新解析，只接受本平台绝对路径（Windows 盘符 / POSIX `/`），相对路径、UNC 与设备路径（`\\server`、`//server`、`\\?\`、`\\.\`）在解析、`path.resolve`、符号链接目标与 `realpath` 后均拒绝，路径须存在。目录用 `shell.openPath` 打开；文件 `reveal` 用 `showItemInFolder`；文件 `open` 仅白名单扩展名（png/jpg/jpeg/gif/webp/bmp/ico/tif/tiff/avif、pdf、txt/md/markdown/log/json/yaml/yml/toml/ini、mp3/wav/ogg/flac/m4a/mp4/mov/webm/mkv/avi、docx/xlsx/pptx，按 realpath 判断；svg/xml 可能由浏览器执行脚本、csv/tsv 有公式注入风险，不在白名单）交给 `shell.openPath`，其余一律只在文件夹中显示并返回 `revealed`，绝不执行可执行或脚本类文件；日志不写路径。相对链接的 session cwd 不在文件服务 root 内时（含外部 worker worktree），明确提示不支持；没有可信 cleanup 映射时绝不回退主工作区同名文件，明确指向原 workspace 的绝对链接仍可打开。此变更仅涉及聊天链接组件/helper、files shared/Main/preload、字典与回归测试，不改变持久化、worktree 生命周期或 loading。
- Main 按文件串行保存，写前核对当前内容版本，冲突时保留磁盘与草稿；同目录临时文件写完后替换原文件。拒绝越界链接、二进制和超限写入；保留 UTF-8 BOM，编辑器沿用原文件的换行格式。
- 未保存草稿不被目录刷新覆盖；切换对话、文件、工作区或折叠右栏不丢草稿；关闭标签及退出窗口前确认，取消退出不停止 agent 服务。保存中的新输入不能被旧保存响应覆盖。
- 中央标签统一按工作区保存身份、类型、顺序和活动项；对话唯一不可关闭，文件 / diff / 终端可跨类型拖动混排，＋不参与排序。Main 在独立 `userData/workspace-ui/` 版本化文件中原子、串行保存，不写 `settings.json`。Renderer 完成 hydration 后才能写入，写入绑定窗口代际、租约与递增序号。
- 文件恢复仅由 Main 将已存相对路径重新绑定到原工作区条目 id，所有后续读写仍执行真实路径校验；草稿及原内容版本分别保存（单份 UTF-8 文本至多 256 KiB，超限拒绝并提示，不截断），外部修改仍触发版本冲突。保存 / 明确放弃同步推进快照，缺失文件保留可关闭提示与可复制草稿。diff 只存原 source / path 描述，正文按原会话或 dispatch 加载；聊天只存会话选择，正文仍以 pi jsonl 为权威。
- 正常退出在窗口销毁和 agent 停止前完成 Renderer flush / Main 落盘确认，允许保留草稿或明确放弃；取消或落盘失败不停止 agent。
- 目录树右键支持新建、重命名、副本、复制、显示位置及确认后移入回收站；操作仍由 Main 按条目 id 校验路径。新建在目标目录下显示行内输入，名称非空时失焦自动创建，空白名称失焦取消；也支持 Enter 确认、Escape 取消，不能因按键与失焦重复创建，失败保留名称并提示；显示位置等操作失败不可静默忽略。
- 本次文件操作修复仅涉及 Main `ipc/files.ts` 的事件/载荷签名、Renderer `FilesView.tsx` / `FileTreeContextMenu.tsx` 与文件 store 的新建目录加载，以及对应测试；沿用现有通道和 preload 类型，不引入文件管理依赖或永久删除能力。全链路回归运行 `pnpm build && node scripts/verify-files.cjs`，使用隔离 userData / 临时工作区，回收站只处理脚本生成的条目。

### 7.2 应用更新与发布

- Main 独占 `electron-updater`，Windows x64 和正式签名的 macOS x64 / arm64 安装版启动后及每 4 小时检查公开的 `LAIJiangFeng/fynvra` GitHub Releases，发现稳定新版本后自动下载。开发模式、Mac 手动安装版和未发布的平台明确显示原因，不请求更新源。
- `updates:state`、`updates:check`、`updates:install` 均无参，Renderer 不传版本、URL、路径或命令；`updates:changed` 只推送带递增序号的状态快照。更新源由打包配置固定，禁止降级和预发行版本。
- Renderer 的通用设置提供当前版本、检查按钮和进度；全局更新条在下载及下载完成时提醒。下载完成的状态不会被定时检查覆盖，失败可重试。
- 默认只后台下载，不强制重启、不在退出时偷偷安装。点击安装先确认，再走现有未保存文件确认、agent 关闭和编排落盘，最后调用安装器；取消退出回到待安装状态，不能提前停止服务。
- 发布工作流对 main push（包括 PR 合并）或 main 上的手动触发执行。检查通过后，以该提交和已有稳定版本标签计算下一版本，打包、校验安装文件与适用的更新元数据，全部上传到草稿 Release 后才公开。重跑不覆盖已公开的版本，不向 main 回写版本提交。
- 必改层：shared 更新快照与通道、Main 更新服务/退出接线、preload typed 出口、Renderer 更新状态/设置/提醒、electron-builder 与 GitHub Actions。不会修改 agent 协议、角色配置、文件编辑器，也不引入自建更新服务器或客户端 GitHub token。
- macOS 分别生成 x64 / arm64 的 DMG、ZIP；签名版还公布 ZIP blockmap 和汇总的 `latest-mac.yml`。两种模式都校验包的架构与文件完整性，正式签名模式额外校验 Apple 团队和公证票据；双架构文件和 Windows 产物全部校验通过后才公开同一 Release。
- macOS 原生更新器的安装错误可能延迟到窗口和 agent 关闭之后；此时必须提示错误并正常退出，不能留下无窗口进程。用户仅关闭 Mac 窗口不视为退出，不停止 agent 或安装更新。
- 无证书打包修正：main push（包含 PR 合并）或 main 手动触发都打包并发布下载文件。没有任何 Apple 凭证时生成 ad-hoc 签名的 Mac 手动安装包，不公证；凭证齐全时走 Developer ID 签名、公证，部分配置缺失时明确失败而不静默降级。
- Mac 包通过受 Main 读取的打包元数据区分手动安装与签名更新；手动版不请求更新源、不启用自动安装，界面说明须手动下载新版。手动版的公开产物不含 `latest-mac.yml` 或 ZIP blockmap，避免被签名版客户端误认作可自动安装更新；Windows 仍正常发布更新元数据。
- 此修正只涉及打包配置、发布脚本与工作流、Main 更新可用性判断、shared 原因枚举、现有更新提示文案和对应测试文档，不新增 IPC，不改变文件编辑、角色或 Agent 协议。

### 7.3 关闭窗口与运行时图标

- 用户关闭窗口（标题栏关闭按钮、系统关窗）由 Main 拦截，通过 `window:close-requested` 仅通知发起关窗的 Renderer，复用应用内 Dialog 显示「取消 / 最小化到托盘 / 退出」；不使用系统消息框。外观参照圆角卡片、灰色说明和右下角三按钮，跟随明暗主题；默认聚焦取消，Esc / 点击遮罩等同取消。
- Renderer 通过 `window:respond-close` 只回传 `cancel | tray | quit`，Main 收窄未知参数并绑定 IPC sender 的窗口；没有待处理关窗、窗口已销毁或正在退出时忽略迟到回答。操作失败保留弹窗并就地提示。最小化到托盘只隐藏窗口，不丢编辑草稿、不停止 agent；普通最小化按钮仍缩到任务栏。
- 托盘使用现有 Fynvra 图标，点击可恢复窗口，菜单提供显示窗口与退出；单实例唤醒和 macOS 激活也必须恢复隐藏窗口。真正退出仍先确认未保存文件，再等 agent 及编排收尾，并销毁托盘。
- 明确退出与更新安装绕过关窗选择，不重复弹出托盘选项；未保存确认取消后，后续用户关窗仍会询问。托盘创建失败时保持窗口可见并提示，不留下无法找回的隐藏窗口。
- 窗口、托盘及开发模式的 macOS Dock 复用 `resources/icon.png`，通过 electron-vite 资源导入包含在构建产物中；Windows 直接设置 Fynvra AppUserModelId，开发版与正式版分组隔离，不使用 Electron 默认身份。
- 应用内确认框改动限于 Main `windows/closeBehavior.ts` / `ipc/window.ts`、shared IPC / Main 字典、preload typed 出口、Renderer `CloseWindowDialog.tsx` / `App.tsx` 挂载点 / `ui/dialog.tsx` 遮罩样式参数 / 中英文字典和对应测试；不改图标、退出收尾或未保存确认机制，不新增持久化关闭偏好、图片生成或手机连接能力。`pnpm build && node scripts/verify-window.cjs` 使用临时数据点击真实 UI、记录明暗截图，验证托盘、窗口恢复、图标资源和退出收尾（仅未保存原生确认框由脚本代答）。

### 7.4 工作区内嵌终端

- 中央标签栏「＋ → 终端」创建真正的终端标签，与对话、文件并排；内容在应用内显示，不启动外部终端窗口。「＋ → 对话」复用新建会话流程。
- Main 用 node-pty 托管 PTY，Windows 默认启动 PowerShell（`-NoLogo -NoProfile`），其他平台启动登录 shell；cwd 从工作区 id 查注册表，创建终端的 IPC 不接收路径、shell 或环境变量。
- 通用设置的 `agentShell` / `terminalShell` 存 shell id 或自定义绝对路径；Main 检测可执行文件并通过 `settings:available-shells` 返回可选项与生效路径，`settings:pick-shell` 仅接收设置目标 id，由 Main 选择文件。终端选择失效时回到系统默认；显式选择 PowerShell 使用 `-NoLogo`（加载用户 profile），Git Bash 使用 `--login -i`，cmd / WSL / 非 PowerShell 自定义不附加参数。仅新终端生效。
- Windows 的 PowerShell 7 发现先检查 PATH 与常规 Program Files 安装；缺失时用系统 Windows PowerShell 无 profile、有超时地查询当前用户 `Microsoft.PowerShell` Appx 安装位置，再尝试 `%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe` 的无 profile 探测。执行别名可能可启动却无法通过 Node 文件校验，因此补探测返回安装目录中的真实 `pwsh.exe`，发现与后续选择仍使用同一文件校验；命令失败、坏输出或真实文件不可访问时保持未安装降级，不扫描全盘、不读取用户 profile / history、不改 PATH 或 shell 设置。
- Main 的终端专用 helper 按绝对可执行路径 basename 识别 PowerShell（含自定义路径、非 Windows 的 pwsh），在既有参数后追加 `-NoExit -EncodedCommand`，执行随 Main bundle 内嵌的固定脚本；保留默认 `-NoProfile` 与显式选择加载 profile 的语义，不切换 shell，不拼入 cwd / 用户输入，不向 PTY 假装键入启动命令。PSReadLine 支持时启用 `History` / `InlineView` 灰色历史预测；RightArrow 绑定原生 `ForwardChar`，由 PSReadLine 在编辑行尾接受预测、无预测或行中正常右移，不重复实现接受逻辑。LeftArrow 不注册 handler，保留原有行为；Tab、Ctrl+C、粘贴及外部程序输入沿用原生行为。
- 预测要求 PSReadLine 2.2+ 对应能力；默认 Windows PowerShell 5.1 常见的 2.0 模块不支持，启动时温和提示升级 PSReadLine 或在通用设置的终端 Shell 中选择带新版模块的 PowerShell 7，然后新开终端使用预测（旧终端不重启），普通终端与 Tab 仍可用。只配置本 app 新终端会话，不自动安装模块，不写 profile / ExecutionPolicy / 系统设置，不读取或另存用户历史；历史过滤与存储由 PSReadLine 管理。改动限于 Main 终端启动接线、终端 helper、相关测试和本节文档，不改 Renderer、IPC 契约或 agent shell 执行。
- Windows agent 默认依次探测 Git Bash → Windows PowerShell 5.1 → PowerShell 7；未安装 Git 时以警告日志说明 PowerShell 回退，保证无 git 工作区也能启动会话。只有三者均不可用时才报错，禁止交给 pi 自动选到 WSL。手写 `shellPath` 仍优先；否则按 `agentShell` 选择，失效时按上述默认顺序回退。pi 1.4 的 bash 工具通过 `spawn(shellPath, ['-c', command])` 执行（没有 shell args 设置，`shellCommandPrefix` 仅追加命令文本），故支持 Git Bash / PowerShell 7 / Windows PowerShell，不提供 cmd / WSL；自定义须兼容 `-c`。非 bash 的语法说明经既有 role systemPrompt 追加路径传给 pi，不改 pi 内部或角色持久化。仅下次启动会话生效，非 Windows 隐藏 agent 选项。
- `terminals:create|write|resize|close` 的入参按 unknown 校验，终端 id 绑定创建它的 WebContents；输出与退出事件 `terminals:event` 仅发给所属窗口。Renderer 输入是用户直接键入的终端数据，不经模型或 agent 执行。
- Renderer 用 xterm.js 渲染 ANSI、输入、历史滚动和 Ctrl+C；适配区域尺寸。切换对话、文件或工作区保留终端进程和屏幕；关闭终端标签需确认并结束对应 PTY，窗口销毁、刷新或真正退出时清理，最小化不清理。
- 终端恢复保存有界的可读屏幕 / 回滚文本和尺寸、编号、结束状态；每标签至多 128 KiB、每工作区至多 2 MiB，全部有效 workspace-ui 快照合计至多 64 MiB（超限拒绝写入并提示；隔离的损坏文件单独保留，不占用恢复写入额度）。输出触发节流快照，不逐字符写盘；退出等待最后一次快照。恢复文本只送 xterm 显示（去除控制字符），绝不送 PTY 或重跑历史命令；活标签显示「已恢复历史，新终端会话」后在 Main 登记的 workspace cwd 启新 shell，已结束标签只读保留。旧 PTY 在关闭 / 刷新 / 销毁时清理，异步创建以窗口代际及取消标记防止复活。
- 本次变更仅涉及中央标签 / 文件与终端 stores、Main workspace-ui 持久化与文件服务内部 id 重绑、退出接线、shared / preload typed API 和中英文案；不改 agent 协议、模型或权限配置，不保存终端环境与 provider 密钥。

### 7.5 指令文件

- `instructions:list|read|scan|import|pick|save|remove|toggle` 与 `instructions:changed` 提供指令文件管理；Renderer 只传条目 / 候选 id 或名称与编辑文本，任意 Markdown 文件由 Main 的打开对话框选择。
- Main 在 `userData/instructions.json` 存元数据，在 `userData/instructions/*.md` 存本地副本，均原子写入；大文本不进 settings.json。链接每次使用时读原文件，缺失 / 不可读时显示警告且不注入。删除只移除 Fynvra 条目；编辑链接转为本地副本并保留 importedFrom，绝不写改用户源文件。
- 全局至多一个条目启用，也可全关。`Role.instructionFileId` 缺省跟随全局，`null` 不使用，字符串指定条目（不受全局开关影响）；已删除的引用不回退到全局。
- 每次 spawn，Main 的角色资源解析器选择文件并读取 `{ name, content }`，经 `SpawnSessionSpec.instructionFile` → piSession → createRoleSession → buildRolePromptAppend，作为 `<user_instructions source="…">` 段追加系统提示词。沿用 pi 的项目 AGENTS.md 加载，不热更新已运行会话。
- 改动层：Main 注册表 / IPC / spawn 接线、preload typed API、core 角色字段、agent-runtime 提示词、Renderer 设置页 / 角色选项与文案；不改其他资源的加载或权限策略。

### 7.6 本机用量统计

- `usage:summary` 只接收 `{ range: 'today' | '7d' | '30d' | '90d' }`，返回当前及前一等长日历周期的总计、每日序列，以及当前周期的角色 / 模型 / 工作区分组、缓存命中率、24 小时消息分布和编排统计；范围含今天，日界线按本地时间计算。
- Main 的 `services/usage` 只读流式扫描 `userData/agent/sessions/*.jsonl`（含归档及已从列表删除的会话），跳过坏行和不可读文件，以路径、mtime、size 缓存每文件每日 / 模型 / 小时聚合；按文件名的 sessionId 在汇总时关联实时 session registry，未知 / 已删除会话保留在独立分组，工作区只返回名称。模型取 assistant 消息上的 provider/model，按 Token 再按费用排名；不向 Renderer 返回路径、正文或密钥，不写回 transcript。
- Token 总量为 input + output + cacheRead + cacheWrite，费用累计 pi 记录的 cost.total；缓存命中率为 cacheRead / (input + cacheRead)，无输入时为空。消息仅计 user / assistant；活跃时长累加同一周期内每会话相邻消息不超过 5 分钟的间隔。
- 编排展示「本期派发任务的当前结果」：按首次 dispatch.startedAt 归组，统计当前 completed / abandoned / failed 状态；快照无合并 / 放弃时间，不将 settledAt 伪装成合并时间。一次验收通过率和平均尝试数只计该组已合并任务；打回次数为本期开始的非首次 dispatch（含旧任务）。每个合并任务的 Worker 费用取该组已合并任务经 dispatchId 关联的会话全量费用（含跨期和重试，同一会话只计一次），关联或 transcript 缺失则省略，无已合并任务时省略比率。
- 用量 IPC 注入 session / workspace / orchestration getters；编排 registry 的 readSnapshot 读取已打开服务的当前快照，或只读解析持久化 JSON，绝不因用量查询打开服务、修复或重命名文件。页面为响应式双栏总览、SVG 趋势、角色 / 缓存卡片和排名，活动仅为紧凑小时条。
- 改动层限于 shared 用量类型、Main 服务 / handler 与两个只读访问出口、Settings 用量页及中英文案；不新增依赖、价格覆盖、持久化设置或 agent 协议。

### 7.7 Git 与命令网络代理

- 作用范围：命令 / Git 子进程（git、gh、run_checks、新终端、技能 clone）、内置 `web_fetch`（§5，用会话加载时的环境快照）与 Fynvra 插件 / 插件市场的联网（§7.12，Main 照 `networkTest.ts` 的 `https.Agent({ proxyEnv })` 使用 `preferences.networkProxy`，每次请求现读设置）。模型 API、MCP 和应用更新的流量仍不走这个设置。
- 三种模式：「跟随系统代理」（`system`，默认，未保存设置时即此模式）、「使用现有环境」（`environment`，只继承 `HTTP(S)_PROXY` 等环境变量）、「手动代理」（`manual`）。用户显式保存过的 environment / manual 照旧生效。
- 跟随系统代理：
  - 解析：Main 用 `session.defaultSession.resolveProxy('https://github.com')`（Chromium 读系统代理 / PAC，跨平台），由 shared 纯函数把结果转成代理 URL：取第一个条目，`PROXY h:p` → `http://h:p`、`HTTPS h:p` → `https://h:p`（IPv6 加方括号）；`DIRECT` 为直连；`SOCKS` / `SOCKS4` / `SOCKS5` 为「不支持」，按直连处理并在设置页提示改用手动代理；得到的 URL 走与 manual 相同的校验（无账号密码、端口合法），不合法按「未知」处理。
  - 缓存与刷新（`src/main/services/systemProxy.ts`）：同步读取缓存的当前结果；启动时先刷新一次，在 Agent 会话启动前等它完成，但最多等 3 秒，超时照常启动；之后每 10 秒后台刷新（timer unref）；设置页查询状态、「测试连接」、插件与市场每次联网前，缓存超过 5 秒先刷新再用。刷新失败保留上一次的结果，连续失败只记一次日志。
  - 生效：解析到代理时，环境变量的处理同手动模式（删掉所有大小写形式的代理变量，设 `HTTP(S)_PROXY`，加 Git `http.proxy`），唯一区别是 `NO_PROXY` 设为 `localhost,127.0.0.1,::1`，让本机服务直连；直连、不支持或未知时继承原环境，不做任何改动。
  - 解析出的地址不写入 `settings.json`；Agent 会话由 Main 在 spawn 时把它随 `SpawnSessionSpec.networkProxy`（`{ mode: 'system', gitCompatibility, url? }`，`url` 即解析出的地址，两端同样校验）下发，worker 用它算环境，会话加载时取一次快照。
  - `settings:system-proxy` 无参数，返回 `{ ok: true, status }`，status 为 `{ kind: 'proxy', url }` / `{ kind: 'direct' }` / `{ kind: 'unsupported' }` / `{ kind: 'unknown' }`；查询前缓存超过 5 秒先刷新。
  - 限制：PAC 不按目标逐个解析（统一按 `https://github.com` 解析一次）；不支持 SOCKS 与代理认证；日志只出现代理的 host:port。
- 通用设置 `preferences.networkProxy` 仅包含模式（默认跟随系统代理）、无认证 HTTP/HTTPS 代理地址及 Git 兼容开关；两端严格校验，恢复默认删除覆盖。手动模式统一 HTTP_PROXY/HTTPS_PROXY 的大小写值，清除 ALL_PROXY，并清空 NO_PROXY（不继承绕过规则）。兼容模式仅设置 HTTP/1.1 与 Git protocol v0，不降低 TLS。
- 纯环境转换 helper 只复制子进程环境，以 GIT_CONFIG_COUNT/KEY/VALUE 追加命令级 Git 配置并保留已有项；非法已有计数/缺项时安全失败，不记录配置内容。不改 process.env、gitconfig、系统代理或 profile。Main 新 Git / run_checks 命令现读设置；新 PTY 和新建/恢复的 Agent session 获取配置快照，已有进程不重启。
- Main → Worker `SpawnSessionSpec.networkProxy` 为相同受限字段（system 模式可多带解析出的 `url`），双端解析；pi 官方 shell spawnHook 在 session metadata 注入后转换环境，保留默认工具集、角色限制和审批门，git_readonly 的 exec 同样接线。模型 API、MCP 和应用更新不因此改路由。
- `settings:test-network` 仅接收严格校验的当前配置草稿，Main 固定探测 GitHub API HTTPS 与公开项目仓库的 HEAD（git ls-remote），无 fetch/push、无凭据交互；`settings:cancel-network-test` 无参数。每窗口最多一个检测，替换/取消/关闭时中止，有限超时，响应仅含分项状态码与 HTTP 状态，不返回原始错误或环境。Renderer 在草稿/保存设置改变或卸载时使旧结果失效。检测只说明连通性，不证明 push 权限；仅用户点击触发。
- 便携 git（设置「Git」页，`src/main/services/gitSetup.ts`）：
  - Windows 一键安装固定版本 MinGit 2.56.1（x64 / arm64，其他架构报不支持），文件名与 SHA-256 写死在代码里。Main 用 `net.fetch` 依次尝试 npmmirror 镜像与 GitHub release，边下边算 SHA-256，校验不过删临时文件换源；校验通过后用 `%SystemRoot%\System32\tar.exe` 解压到 `<userData>/git/` 下的临时目录，`cmd\git.exe --version` 能跑再改名为 `<userData>/git/MinGit-2.56.1-<arch>`。不需要管理员权限，不改系统。
  - PATH 注入：启动时（`loadLoginShellPath()` 之前、任何 git 调用与 worker fork 之前）总是追加（win32 且 x64 / arm64；目录还不存在也追加，装完后已运行的 worker 无需重启就能找到 git），安装成功后也确保已追加：把 `<目录>\cmd` **追加**到 `process.env.PATH` 末尾，系统装了 git 时仍优先用系统的；Main、worker、检查命令与内置终端继承它。来源判断：去掉自带目录后仍能跑 `git --version` 为 `system`，否则为 `bundled`。
  - macOS 「安装」执行 `/usr/bin/xcode-select --install` 调起系统窗口；Linux 只显示包管理器命令。
  - IPC：`git:status`（无参，返回可用性、版本、来源与全局 user.name / user.email）、`git:install`（无参，同一时间只有一次安装，成功后 `refreshVcs(undefined, { onlyPlain: true })`）、`git:set-identity`（`{ name, email }`，去首尾空白后非空、≤ 200 字符、无控制字符，邮箱含 `@`，用 `git config --global` 写入）。Renderer 不传任何 URL 或路径；外部命令一律 execFile 加参数数组。

### 7.8 上下文自动压缩

压缩策略默认为 Magic Context，显式 native/off 保留。压缩照 oh-my-pi 的 `runAutoCompaction` 按方法链执行：`src/agent/compaction/methods.ts` 是唯一的方法注册表，默认顺序 `remote → snapcompact → handoff → shake → soft`，当前注册 remote、snapcompact、handoff、shake 与 soft 全部五个方法，未注册的方法缺席即跳过；新增方法 = 新增 `compaction/<name>.ts`（或独立目录）+ 一条注册项。每个方法是 `(ctx) => Promise<CompactionResult | 'skip'>`，抛错、skip 或结果未减少上下文（`estimatedTokensAfter >= tokensBefore`）都交给下一个方法；整轮失败后再以激进阈值跑一轮。链通过 `session_before_compact` 返回结果，全部失败时返回 cancel（不让 pi 退回默认摘要）。shake 不调用模型：按 pi 公开的追加式 `appendContextEdit` 把受保护最近尾部（默认 16k、激进 4k token，且不超过窗口的 20%/5%）之外的大工具结果替换为占位（工具名、参数摘要、原大小，并说明重新运行工具或重读文件即可恢复），同一文件被后续读取覆盖的旧结果优先，从不改用户/助手文本；只有能降到阈值的 80%（激进轮为阈值本身）才落盘，并返回保留全部历史的 compaction 结果，由 pi 正常提交并刷新上下文。soft 是稳健模型摘要：窗口 ×0.8 减输出预留与上一份摘要作为输入预算，超出时按消息边界分窗折叠、单条超大消息截断、服务商超窗时预算减半重排、429/5xx/超时/中转「繁忙/限流/稍后」重试两次，不发送 reasoning（无法关闭时取最低档）。remote 是服务商原生压缩：只在当前模型走 Anthropic Messages 官方端点（`api.anthropic.com`，含凭据上的 baseUrl 覆盖）且模型支持按需压缩（`compact-2026-09-04` beta：Opus/Sonnet ≥ 4.6、Fable/Mythos ≥ 5，同 oh-my-pi）时使用，用 pi 运行时凭据直接 POST `/v1/messages` + `compaction: summarize`，返回的 compaction 块 `content` 是可读摘要，直接作为 pi 摘要，不重放签名块（pi 没有对应线格式位置），换模型后摘要仍有效；中转/网关、订阅 OAuth token、其他协议、单次请求放不下的历史都 skip。OpenAI `/responses/compact` 只返回必须在后续 Responses 请求中重放的加密条目，作为文本摘要无意义、换模型即丢失历史，因此 OpenAI 也 skip。失败只记 HTTP 状态，不记响应体。handoff 让模型为后继实例写交接文档（oh-my-pi 提示词改写，MIT 署名在文件头）作为摘要，与 soft 共用 `robustSummary` 的预算、分窗、超窗减半、瞬时重试与不发 reasoning，只换提示词。日志只记方法与失败类别，不记 prompt、摘要或 provider 原始错误。原生模式始终使用该链；Magic 健康时取消原生压缩，Magic 在某会话停止（任何原因）后，该会话改为链：context 变换直接放行（挂起的 Magic 钩子不再生效）、通过公开 `setAutoCompactionEnabled(true)` 开启 SDK 自动压缩，发出非阻断 `warning`（只写 transcript/诊断日志，对用户静默），快照 effective 变为 native，持续到会话重载。压缩失败（链全失败、超时）不上锁：发固定文案的非阻断 `error`，本轮停止自动继续（宿主请求门拒绝本轮后续请求，并暂停自动压缩以免同一轮再次触发），下一条提交的输入清除该状态并再次触发压缩；`recoveryRequired` 只保留给旧版本留下的 `blocked` checkpoint 及其显式恢复失败。Magic 模式在健康时由宿主取消原生摘要钩子。宿主通过公开 `abortCompaction` / `abort` 中止请求，在 `agent.transformContext` 前后校验 Magic 就绪状态、取消代际与恢复锁，并在 `agent.prepareRequest` 前后再次校验恢复锁。原生模式仍展示压缩阶段、deadline、取消来源与阈值。恢复锁下的未消费输入由宿主保留，只由显式恢复继续，已写入 pi 历史的输入不重复提交；Stop 不自动恢复，失败不改写旧历史。没有恢复锁时，用户 Stop 连同尚未写入 pi 历史的输入（包括已交给 pi steer/followUp 队列、被 clearQueue 丢弃的）一并取消，`pendingPromptCount` 归零，重载后也不恢复。`sessions:take-back-queued`（只传 sessionId）撤回运行中以 steer 交给宿主、尚未被模型读到的输入：宿主等进行中的交接入队后 `clearQueue`，按原顺序从 pending 移除并返回这些原文，正在提交的那条与其他以 followUp 交给 pi 的输入不受影响（后者按原顺序重新交回）；有恢复锁或会话未加载时返回空。

snapcompact（`src/agent/snapcompact/`，移植自 oh-my-pi，MIT）不调用模型：把被压缩的历史用 pi 的 `serializeConversation` 序列化，接在上一份 snapcompact 存档文本之后（上一份是文本摘要时作为开头的摘要），用纯 TypeScript 渲染为 1-bit PNG 文字帧（内嵌公有领域 X11 misc-fixed 8x13 字体，`node:zlib` 编码）。帧形：Anthropic `11on16-bw` 1568px，Gemini `8on22-bw` 2048px，其余 `8on22-bw` 1568px；帧宽固定、高度贴合行数（最低 64px）。预算：每次请求最多 20 帧（未知线协议 5 帧）、base64 合计 ≤3MB、帧 token 估算 ≤ 阈值的 50%（激进轮 25%），超出时保留首帧与最新帧、丢弃最旧的中段并在摘要里注明丢弃字数。帧与存档文本存在 compaction 条目的 `details.snapcompact`（随 pi jsonl 持久化），始终注册的 `context` 扩展钩子在每次构建上下文时把最新 compaction 的帧作为 `custom` 图片消息插在压缩摘要之后（按当前模型的帧数与字节预算取最新帧）；当前模型不收图片时改为附上存档最新 40k 字符的文本。仅当前模型 `input` 含 `image` 时可用。字体只有 Latin-1：超过 5% 的字符无法绘制（如中文为主的会话）时 skip，交给 handoff/shake/soft 的文本摘要，避免中文被印成 `?` 丢失；比例以内的少量无法绘制字符印为 `?`，摘要提示模型需要时回读源文件。日志不记录消息正文。

分层与必改文件：core 事件类型 → agent-runtime normalize → shared unknown parser → agent piSession / supervisor → Main agentHost 快照与 sessions IPC → typed preload；Renderer 只消费快照并传 sessionId。`preferences.compactionTimeoutMs` 是原生压缩总超时，默认 10 分钟、合法范围 30 秒至 30 分钟，spawn 时取快照；策略与超时在新加载（包括显式恢复重载）/重启生效。旁路状态参与 seq 但不推进灰字建议活动轮次；四种 SessionStatus、最终 agent_settled、generation、审批/编排结算不变。当前 context 使用 resolved model 窗口与 SDK getContextUsage，压缩后 tokens:null 明确未知，不复用旧用量、不改变窗口、不与累计计费混合。不改网站、SDK/node_modules、Magic 算法。除失败恢复操作外，任何空闲会话都可在状态栏「立即压缩上下文」手动压缩（`sessions:compact`，见下）；不加设置项，也不加 `/compact` 文本命令。

- 原生生命周期使用 `compaction` / `retry` 事件与 `context_runtime.snapshot` 旁路快照；`operationId` 是每次压缩独立生成的 UUID 标识，不因重建实例或 worker 而复用，`startedAt` 只表示时间。Main 以 sessionId/generation 丢弃旧实例事件，并将 worker 每代 seq 重写为当前 Main 生命周期内跨 generation 单调递增的会话 seq。Main 的 `SessionSummary`、get/history 返回 `contextRuntime` 及对应的 `contextRuntimeSeq`；未加载或卸载后不声明引擎已生效。列表/历史迟到响应必须按该 seq 与实时事件比较。history 另可返回 `contextRecovery?: { recoveryRequired: boolean }`：只读当前 jsonl 分支最后有效的恢复 checkpoint，不包含正文或引擎信息；无 checkpoint 省略，已完成恢复返回 false。冷 history 始终返回读取开始前捕获的 `contextRuntimeSeq` 水位（新 Main 为 0），不用读取结束后的新 seq 标注旧磁盘结果。加载中或读期间有新 live 事实时省略冷提示，存在真实 runtime 则优先返回 runtime 及其对应 seq。list 不为此读全量文件，sessions.json 不存恢复提示。快照分开记录 configured/effective 策略（Magic 故障后 effective 为 native，表示已改用回退链；recoveryRequired 只表示回退链也未完成）、timeout、实际 contextWindow 及其来源 `windowSource`（settings / catalog / estimated；estimated 时状态栏只显示用量与「窗口未知」）、SDK tokens 或明确 null、原生实际阈值，以及恢复锁/未消费输入数。
- `sessions:retry-compaction` / preload `sessions.retryCompaction(sessionId)` 仅接收会话 id。Main 互斥接受后立即 ACK，压缩及恢复结果由事件结算；未加载或 worker 退出后也可仅凭 sessionId 加载原 jsonl，由真实 worker 检查 checkpoint，没有恢复锁则清晰失败、不压缩普通 idle 会话。内部 requestId 将载入与恢复完成绑定为同一个互斥操作，匹配的 worker result 才释放；Stop 作废载入令牌，并在 worker 等待 opening 的边界复验取消代际，迟到 spawn/result 不启动恢复。加载失败不改 checkpoint、历史或未消费输入，effective 引擎只由真实加载实例发布。原生压缩成功前 provider 请求被锁住；Magic 只在显式恢复期间允许进入受保护的 context 处理，未就绪或变换失败仍拒绝请求，恢复原输入期间 UI 队列只暂时等待：运行、压缩/退避、恢复锁及宿主未消费输入都阻止投递；恢复完成、pending 归零且会话不再运行（idle 或 error）后自动按 FIFO 继续。恢复失败只等待显式恢复，不自动重试。UI 队列按 Claude Code 的语义：运行中按 Enter 排队，不打断当前回合；回合已开始（回显已确认、无 prompt 在途、无真正的恢复阻塞）时，非命令的消息逐条经 pi steer 交给模型，在当前工具调用结束后于同一轮读到（界面灰显为「已交给模型」），模型读到即移出队列；`/` 开头的命令和交出失败的消息留到本轮结束后按 FIFO 作为 prompt 逐条发出。本轮正常结束时 pi 已投递完剩下的已交出消息；Stop（Esc）中断时宿主丢弃它们，Renderer 将其恢复为本地项，接着发出队首，其余在新回合开始后再交出。每轮结算后（正常结束、报错或用户 Stop）自动发出下一条，Stop 请求在途时等它返回再继续；待审批、prompt 在途同样只是暂时等待。未确认的 prompt 失败把消息放回队首并提示错误，但不立即重试，等下一次会话结算、新发消息或「立即发送」再继续，避免持续失败的会话死循环；会话空闲但队列非空时，新消息排到队尾并触发发送，不插队。「立即发送」（Ctrl/Cmd+S，队列行按钮同义，作用于整个队列）把草稿排到队尾：空闲时照常发出队首；运行中先交出全部本地项，模型在思考、输出或等审批时打断本轮，结算后排队消息接着发出。与 Claude Code 的差异：pi 不能把执行中的工具转到后台，所以工具执行中或 worker 会话（中断会把尝试判为失败）不打断，消息在工具执行完后由 pi 交给模型。在输入框第一行按 ↑ 撤回全部排队消息：已交出的先经 `sessions:take-back-queued` 从宿主撤回（没撤回到的视为已送达），文字每条一行放在草稿之前，图片、附件按顺序并入草稿，超出上限时不撤回；单条撤回编辑或删除已交出项时同样先撤回，其余项随后重新交出。宿主将未消费输入及恢复锁作为 `fynvra-context-recovery` custom entry 保存于 pi jsonl；持久 `blocked` 标记贯穿压缩成功后的原输入恢复阶段，只有恢复完成才清除。`resumeCompactionId` 仅用于原生模式，关联当前分支上已提交的压缩边界，重载后仅由新的显式操作继续原输入，不重复压缩已经缩短的上下文；后续压缩失败会清除此边界。Magic 恢复会重新加载同一 jsonl/SQLite，supervisor 等旧实例 dispose 完成后才打开新代。确有中断轮次或未消费输入时，由 context 钩子重新变换并校验就绪/取消状态，完整 run 成功结算后才解除持久锁；SDK transient 重试的中间错误不提前上锁，只认归一化最终 error / agent_settled，Stop 与真正 Magic 故障立即阻断。纯空闲/初始化故障没有待继续的任务时，直接通过公开、受保护的 `transformContext(session.messages, signal)` 校验当前投影（包括空历史），不造输入、不调用 `sendCustomMessage` 或触发新的对话轮次；校验成功后解锁，后续后台 Magic 故障仍会重新暂停并保留恢复锁。两条路径都不把旧 native checkpoint、插件 ready 或旧 marker 当作已完成恢复，不调用 `session.compact()`；若重载后 Magic 仍未就绪，会话改用回退链，按原生路径恢复（仅在超过阈值时压缩，小会话直接继续原输入）。依据 SDK user message_end（持久化之后记录消费）区分已写和未写，不依赖 Renderer 重发。已写的中断输入通过公开 `sendCustomMessage(..., { triggerTurn: true })` 发一个 `display:false` 的 `fynvra-compaction-resume` 控制标记继续完整 run；标记不是 user entry，不进入普通聊天投影或用户消息计数，原 user 不再写一次。仍未消费的原输入由后台补发一次。所有恢复只由显式操作开始，Stop 不自动继续。
- `sessions:compact` / preload `sessions.compact(sessionId)` 仅接收会话 id（`unknown` 收窄，非字符串或路径样式拒绝），Renderer 不传其他内容。Main 在会话运行中、等待审批、压缩/退避进行中、有恢复锁或已有压缩/恢复操作在途时以可读错误拒绝；否则与 retry-compaction 共用同一互斥槽，接受后立即 ACK，未加载的会话先加载（不为 Magic 重载），再发 worker `compact` 命令，同一 requestId 的 `compaction-recovery-result` 结算。worker 内：Magic 当前生效且就绪时经扩展命令路径运行 Magic 自己注册的 `/ctx-wrapup`，但不发 command 事件、不进聊天提示：它走与原生手动压缩相同的 compaction 生命周期（reason `manual`，running → succeeded / cancelled / failed），插件状态文字只在 worker 内解析成 `outcome` 计数（`compactedMessages`、`appliesOnNextMessage`），失败原因去掉标题只留一句进 `errorMessage`；native、off 与 Magic 已回退时调用 `session.compact()`，经 Fynvra 方法链（`session_before_compact`，reason `manual`）压缩，进度与失败照常展示。off 也安装方法链，但只在手动压缩进行期间 active，自动压缩仍关闭，永不落到 pi 默认摘要。Stop 取消：原生走 abortCompaction，扩展命令走 `SlashCommandRun.stop()`；失败或取消不改写历史，不留恢复锁。Fynvra 桥接只注册 Magic 的 `ctx-wrapup`（在宿主生命周期内运行：boot/operation 检查、受控 ctx、Stop 中断信号、失败挂起），其状态文字不展示、不写入 transcript。手动压缩（含 Magic 与原生）结束时，Renderer 按终态在聊天流插入一条本地化结果行（同一 operationId 只一条，不进 jsonl；自动压缩与恢复期间的压缩不插）。

本轮修复的行为差异：Magic 只在 historian 校验并发布后记录成功；超时、最终校验/无进展与存储失败按会话退役，Stop/关闭只取消。Agent host 与 vendored 插件共同为异步操作绑定会话取消代际，在 SQLite、context 返回及 marker 追加处复验，防止退役或关闭后的迟到写入。预算使用当前模型的保守 UTF-8 字节估算并按完整块切分，不截断 XML。必改范围为 `src/agent/magicContext.ts` / `piSession.ts`、vendored Magic、会话 warning / suggestion 投影及本节文档；不改变工具审批、权限、官网、Fast 或模型路由配置。

- 通用设置 `preferences.compactionStrategy` 有 `magic-context`（默认）、`native`、`off` 三种；`settings:update` 严格校验枚举，旧记录缺省或磁盘上的非法值按 `magic-context` 读取，合法 native/off 不被覆盖。显式 `native` 沿用 pi 原生自动压缩及其阈值 / 保留量默认值。
- 通用设置 `preferences.compactionThresholdTokens`（可选整数，64,000–2,000,000 token；缺省 = 自动，行为与生成的 Magic 配置都不变；`settings:update` 里 `undefined` 清除）是全局自动压缩阈值 T。Main 在每次 spawn 时读入 `SpawnSessionSpec.compactionThresholdTokens`：native 与 Magic 回退链由 `createSessionSettings` 按当前模型把 pi 的 reserve 解析为 `max(默认 reserve, contextWindow − T)`，即有效阈值 `min(T, 窗口 − 默认 reserve)`，切换模型按新窗口重算，状态栏与快照里的阈值随之一致；Magic Context 在生成的配置里写 `execute_threshold_tokens: { default: T }`（超过 90% 可用窗口由插件钳制）。插件在每个会话加载时重读配置，Main 在 fork worker 和每次 spawn 前以临时文件 + rename 原子重写它。两类引擎都对之后新建或重新加载的会话生效，无需重启；已加载的会话沿用原值。
- Main 每次构建 spawn spec 时读取保存的设置，始终显式传递 `SpawnSessionSpec.compactionStrategy`（包括 native），worker 也独立解析缺省为 Magic。每个会话新建内存 `SettingsManager`，只有显式 native 开启 SDK `compaction.enabled`，Magic/off 均关闭；Magic 会话回退后由宿主通过公开 `setAutoCompactionEnabled(true)` 为该会话开启。Magic 内联扩展仍通过 context hooks 执行正常后台分段和注入；摘要一律由回退链生成，不调用 pi 默认摘要。主会话、worker、重启恢复使用同一策略解析；每个会话独立暂停，不影响其他会话。
- Magic Context 固定为 `@cortexkit/pi-magic-context` 0.41.3（MIT），资源在 `packages/agent-runtime/vendor/magic-context/`：只保留扩展入口、storage/core、日志/路径所需分片、TUI 桩与许可证，不包含 OpenCode/OMP TUI、子进程 runner、dreamer/sidekick/memory/embedding/quickjs/transformers 分片。打包时固定从 `resources/magic-context` 解析，开发时固定从 `app.getAppPath()/packages/agent-runtime/vendor/magic-context` 解析；资源缺失就暂停 Magic 会话并提示恢复，不回退到 `process.cwd()` 或用户工作目录里的副本。不扫描外部扩展，不读本机 `~/.pi` / `~/.config/cortexkit`，不迁移或共享终端 Magic 数据库。
- 插件数据全部在应用目录：配置 `userData/magic-context/config/cortexkit/magic-context.jsonc`，SQLite `userData/magic-context/storage/context.db`，historian dump `userData/magic-context/artifacts/`，日志 `userData/magic-context/magic-context.log`。配置只读 Main 生成的固定文件，缺失/损坏不扫描终端或工作区、不降为启用可选功能的默认配置；禁用旧终端 DB 迁移、终端 tokenizer 搜索、window overlay 与 CortexKit wake 服务探测。生成的配置关闭 dreamer、sidekick、跨会话 memory/auto-search、embedding 与 todowrite（Magic 自带的 memory 始终关闭；Fynvra 的项目记忆见 §7.15，与 Magic 无关）；`ctx_search` 显式关闭 memory/embedding/git 检索，smart note 条件因 dreamer 关闭而不可用。环境变量在 worker 生命周期内固定，不按会话 `chdir` 或改 env。
- Historian 不启动终端 pi 或 Electron 子进程：vendored 插件的 `PiSubagentRunner` 交给 `src/agent/magicContext.ts`，后者按 Pi session id 路由到该会话的模型 getter 与中止信号，用会话自己的 `ModelRuntime`/model 在进程内完成请求。路由表没有“当前会话/当前模型”的进程级全局值；并发会话各有自己的条目与 in-flight 标记。每次 historian 使用请求开始时的当前会话模型；换模型和 Stop 使旧操作失效，下一次重新计算预算。单次超时默认 180 秒、硬上限 5 分钟，SDK 返回 aborted、抛异常或未及时结束都经过同一 deadline 分类；真正的会话取消不计故障。请求无工具、`maxRetries: 0`，由 vendor 有限重试同一个当前模型，不把占位模型名当作真实 fallback 模型。
- Historian 预算由 host 的当前 `ResolvedModel.contextWindow/maxTokens` 给出：用 UTF-8 字节数保守估算文本 token，扣除实际 system prompt、至少 2048 token / 窗口 5% 的 framing 预留，以及不超过模型上限、窗口 20% 和 32000 的输出额度。Vendor 按完整块的字节数切分，计入 reference/user prompt 开销后最多再调整三次，host 发送前复核；小于 1024 的输出 cap、无效窗口或不可拆分的超大块明确暂停会话并提示恢复，不截断 XML。此估算针对已支持的 byte/subword tokenizer，不能保证未知 provider 模板或错误模型元数据下的绝对上界。插件自身的调度/历史衰减仍使用上游字符估算；不加载、搜索或安装 `ai-tokenizer`。密钥只在 Main → worker 的 spawn 路径及会话 `ModelRuntime` 内存，不写插件配置或命令行。
- Magic 自己处理 tag、drop、historian 结果与 `<session-history>` 注入，并把 compartment 写入自己的 SQLite；pi jsonl 仍是权威源，Magic 只追加自己的 compaction 标记，不删除原始对话，Fynvra 历史投影不依赖 Magic 数据。Magic 的 `ctx_*` 工具只操作它自己的上下文存储，不新增命令执行、工作区文件写入或网络能力；角色原有的 bash/文件/MCP 工具白名单和审批档位仍由 Fynvra 决定。默认不启用 Dreamer/Sidekick/跨会话 memory/语义 embedding，也不会下载 embedding 模型。
- 生命周期：插件绑定前建立会话路由；用宿主自有空 facade 转发 SDK 1.4 API，保留方法 receiver，避免冻结对象的 Proxy invariants。仅在 boot ready、`session_start` 成功、historian 配置/路由及模型预算可用后接管；部分注册、缺少启动报告或迟到 boot 均不接管。成功只指 historian 的 XML/覆盖范围校验通过并提交 compartments/drop 队列/marker 状态，单纯 HTTP 成功不会清零失败计数。Transient 请求至多三次，验证只修复一次；最终校验失败、无进展、存储/发布或 context 故障按会话退役。`session_before_compact` 在 Magic 健康时取消（含 vendor 自己的取消钩子，经宿主 API 包装），启动失败前也有宿主钩子；Magic 停止后不再取消，交给回退链。服务商报告超窗时停止 Magic，由回退链压缩后重试。
- 每个插件 hook、`ctx_*` 工具及其派生后台任务通过 `AsyncLocalStorage` 携带会话取消代际；SQLite 执行、延迟索引、marker 追加、await 后的 context/historian 发布与返回都复验。Context 在副本上变换，失效时丢弃；Stop/换模型同步释放 historian 租约与预算预留并使旧操作失效，dispose 在等待 Pi shutdown 前中止并清路由/ready/suspended。退役也停止新注入和 marker 排队，旧 shutdown 不清掉替代会话的状态，其他会话不受影响。已有 marker 保存上游衰减渲染的累计历史快照；不删除或改写 pi jsonl 原始消息。
- Magic 故障通过既有 `warning` 的受控 reason 枚举上报，每个实例只告警一次；会话不上锁、不 abort 当前请求。回退对用户静默：只写 transcript/诊断日志，Renderer 不显示提示、Main 不弹桌面通知；只有旧版本留下的 recoveryRequired 会话仍显示可关闭的恢复锁说明（关闭不解除恢复锁，关闭状态按会话/seq 保存），不把 prompt/provider 原始错误传给 Renderer。Warning 本身不推进对话轮次，但故障/中止会使本轮建议失效，不复活旧轮建议。`fail_closed_blocking: true` 配合宿主请求门，即使 SDK 吞掉扩展异常也不能发送原始上下文或启用 native；Fynvra 不注册终端插件命令/快捷键或持久化终端 status 错误。修复问题或换用更大窗口模型后，使用既有「重试上下文恢复」按钮重新加载 Magic；恢复按钮只传 sessionId，启动失败仍保留 checkpoint 和待处理输入。
- 启动契约回归：Main 生成配置、worker adapter 与 vendored `loadFynvraConfig` 必须一致要求 `fail_closed_blocking: true`，其余 compression-only 字段与 schema 校验不放宽。`src/agent/magicContext.integration.test.ts` 由普通 `pnpm test` 发现，每个场景在独立 Electron 45 的纯 Node 子进程中执行（`ELECTRON_RUN_AS_NODE=1`，无 GUI；使用随应用交付的 SQLite/FTS5，避免宿主 Node 22/23 编译选项差异）。开发路径和按 `electron-builder.yml` 复制的临时 resources 路径均运行真实 Host → adapter → SDK → vendor → SQLite / session_start → 首条离线 prompt；仅替代 Electron app 路径边界和模型外部依赖。断言 Magic 标签与数据库一致、正常回复、无 warning/recovery/native 回退、pi 正文 user 不重复；false 与非法 schema 必须让 Magic 不接管：会话发出 warning 并改用回退链，首条 prompt 不带 Magic 标签照常送达、不上锁。临时 userData、agentDir、工作区和数据库均隔离，子进程退出后清理；失败场景不声称首次 message 前的 checkpoint 已落盘。
- 尚未做真实长会话的现网压缩验证；historian 是额外的模型请求，按会话当前模型计费，插件自带的状态/命令 UI 在 Fynvra 中不可达。

### 7.9 输入框回复建议

- 一轮真实 AI 回复正常 `agent_settled`（未中止、未出错）后，Renderer 仅在当前选中会话、输入框空闲、没有队列 / 待审批 / 图片 / 未发送草稿时，调用 `sessions:suggest-reply`，只传 `{ sessionId, roundId }`（roundId 是该轮 settled 事件的会话级 seq）。切换历史会话、重渲染、流式 token、普通打字都不触发新请求；同一轮（含空结果 / 失败）只请求一次。
- Main 核对记录状态、未归档、没有待审批、`live` 仍空闲且 `lastSettledSeq === roundId`，再经既有 AgentCommand 通道让 worker 生成；Main 只保留最近轮次标记与有界的在途表（同时最多 2 条），不缓存对话正文，不把 key / 端点返回 Renderer。
- worker 用该会话当前的 `ResolvedModel`（含换模型后的模型）在 live `AgentSession` 上另发一次独立、无工具、`maxRetries: 0`、约 8 秒超时、输出上限 256 token 的 `completeSimple` 请求；不传 `reasoning`，Anthropic 等支持的服务走非思考分支、不会再追加 2048 思考预算（该上限是输出预算，请求本身仍按正常 token 计费）。不调用 `session.prompt`，不写 pi jsonl / 消息历史，不派 worker、不执行工具。上下文只取最近 8 条 user / assistant 纯文本（总计约 8k 字符，单条约 2k；最新优先，assistant 保留尾部），要求预测用户的下一句话、跟随最近用户语言、空建议表示不展示，并禁止 markdown、多候选以及替用户同意删除 / 发布 / 付款 / 权限变更等破坏性确认。
- 建议结果带 `requestId`、generation、sessionId、roundId 回 Main；Main 再核对轮次 / 状态并清洗成一行至多 200 字符。`prompt` / `steer` / `setModel` / `abort` / 删除 / 归档 / worker 崩溃都会取消在途请求或丢弃迟到回包；worker 生成前后都核对 generation、回合计数与空闲状态。失败、超时、取消一律静默返回空建议，不影响主聊天状态。
- Renderer 的灰字建议与 draft 分离：不进入草稿、不使发送按钮可用、不被 Enter 发送；只有建议可见、无修饰键、未组字（`isComposing` / composition / keyCode 229）、无选区且光标在末尾时，右箭头才把建议写入本会话 draft 并把光标放到末尾，不自动发送。Esc 忽略本轮且不重新出现；草稿是建议前缀时只显示剩余灰字，不匹配的普通输入立即隐藏；运行中、错误、队列、审批、图片、历史浏览时不显示。
- 灰字层复用输入框排版与明暗主题，`pointer-events-none`、`aria-hidden`，另用简短 live region 提示右箭头采纳；长建议截断并随输入框滚动。不改正常对话 prompt / 工具 / thinking / Fast，不新增通用设置开关。

### 7.10 计划模式

- 行为差异：
  - 开关：按会话的「计划模式」开关，所有角色的会话都可用，只有派发出的 worker 会话不可用。入口在输入框工具栏、审批档位选择器旁。新会话默认关闭，状态随会话记录保存在 sessions.json，重启、归档后恢复都保持。运行中也能切换：主 agent 的派发拦截立即生效，提示词从下一次 run 起变化。
  - 计划目录：`<cwd>/.fynvra/plans/`。非派发会话的 cwd 是工作区仓库，即当前项目根目录，例如 `D:\project\Agent-Forge\.fynvra\plans\`，不是用户主目录；开关提示里写明「当前项目的 .fynvra/plans/」。
  - 文档：扩展名为 `.md` / `.markdown`（不分大小写）的 Markdown 文件。计划模式用来写计划和文档；代码、配置和其他任何文件在计划模式下都不会被改。
  - 主 agent（orchestrator 策略）开启时：专门写计划和文档。用户要写文档时用 `write_doc` 直接写到用户指定的路径（可在项目外，如桌面）。写计划时先读代码，再用 `write_plan` 把一份 Markdown 计划写到计划目录，包含目标、方案、任务拆分（每个任务的角色、文件归属、验收）、顺序与依赖、风险、不做的事；在回复里给出计划文件的链接请用户审阅，按反馈更新同一份文件。`dispatch_task` 被拒绝；已在跑的 worker 照常处理：回答、审查、合并、打回、清理。
  - 其他角色（工具策略不是 orchestrator）开启时：只做只读调查，用 `write_plan` 写计划，除 Markdown 文档外不能改文件。审批门收紧：write / edit / apply_patch 的每个目标路径都是 Markdown 文档时按原审批档位处理，不再加计划模式确认；没有目标或任一目标不是文档就直接拦截；`readonly` 策略不变（只有 `write_plan`）；bash / powershell 只读的命令（判定见下文 agent-runtime 一条）按原审批档位处理，其余不论档位都要人确认；MCP 工具不论档位都要人确认；保护底线不变，`allowSession` 照旧。
  - 审阅与执行：用户在应用内打开计划文件，预览或直接编辑。审阅通过后关闭计划模式：主 agent 先重读计划文件（用户可能改过），再按计划派发；其他角色不再受计划模式限制，按原审批档位执行。
  - 计划文件与 git：计划文件和写进工作区的文档都不自动提交；未提交时 worker 的 worktree 里看不到它，所以任务书仍须完整自足。要不要提交，或在 `.gitignore` 里忽略 `.fynvra/`，由用户决定；没忽略时计划文件会出现在「改动」里，「全部丢弃」会删除这些未跟踪的计划文件。
  - `write_plan` 的使用范围：主 agent 和其他角色的非派发会话都常驻；只能写计划目录，所以不走文件写入审批；计划模式关闭时也能用，供用户要求书面计划时使用。
  - `write_doc` 的使用范围：只给主 agent（orchestrator 策略），只在计划模式开启时可用；关闭时被拒绝，文档和其他文件一样由派发的 worker 写（行为不变）。审批门把它归为 `file-write`，按角色的审批档位处理（`supervised` 询问，`auto-edits` / `full` 不问）。
- 必改层与文件：
  - shared `types/{chat,agent,ipc}.ts` 与 Main 字典 `i18n/main/{zh-CN,en}.ts`：`SessionSummary.planMode?: boolean`，仅开启时为 true；`SpawnSessionSpec.planMode?: boolean`；AgentCommand `{ type: 'set-plan-mode'; identity; enabled: boolean }`，unknown parser 只认布尔；IPC 通道 `sessions:set-plan-mode`，入参只有 `{ sessionId, enabled }`。
  - preload `domains/sessions.ts`：`sessions.setPlanMode({ sessionId, enabled })`，返回 `IpcResult<{ session }>`。
  - Main `services/sessions/sessionStore.ts`、`services/agentHost/agentHost.ts`、`ipc/sessions.ts`：会话记录是权威。`setPlanMode` 镜像 `setApprovalMode`：更新记录和缓存的 spawn spec；会话已在 worker 里时发 `set-plan-mode`，发不出去就 detach，之后按记录重新 spawn；最后广播 `sessions:changed`。spawn 前按会话记录的当前值重设 `planMode`，会话启动途中切换开关也不会丢（`agentHost.ts` 的 `withPlanMode`）。派发出的 worker 会话一律拒绝，其他会话不看角色；worker 会话的 spawn spec 永远不带 `planMode`，也不继承父会话。
  - agent `supervisor.ts`、`piSession.ts`：supervisor 处理 `set-plan-mode`，接在会话的 opening 上，运行中也立即生效；piSession 持有开关的当前值，传给 createRoleSession。
  - agent-runtime `tools/orchestrationTools.ts`、`tools/writePlanTool.ts`、`tools/writeDocTool.ts`、`tools/documentPath.ts`、`prompts/orchestratorPrompt.ts`、`pi/extensions.ts`、`session/createRoleSession.ts`、`approval/`（审批门）、`index.ts`、`README.md`：
    `CreateRoleSessionOptions.planMode?: () => boolean` 每次读取实时值，缺省视为关闭；worker 会话不生效。
    orchestrator 策略：`createOrchestrationTools` 的 options 有同名开关：开启时 `dispatch_task` 返回错误、不调用 host，错误文本提示用 `write_doc` 写用户要的文档，其他编排工具不变。`createRoleSession` 在 `write_plan` 旁注册 `write_doc`。
    `ORCHESTRATOR_PROMPT` 增加 `write_plan`、`write_doc` 条目；新增 `PLAN_MODE_PROMPT`（标题为 `# Plan mode is on`），只在开关为真时，于每次 run 的 `before_agent_start` 追加到角色追加段之后。
    其他策略：提供了 `planMode`、工具策略不是 orchestrator、且不是 worker 会话时，常驻 `write_plan`（写 `<cwd>/.fynvra/plans/`）；计划模式开启时每次 run 都追加 `DIRECT_PLAN_MODE_PROMPT`，审批门（`approval/gate.ts` 的 `createApprovalGate`）按上面「其他角色」一条收紧：文档判定用 `tools/documentPath.ts` 的 `isDocumentPath`，apply_patch 的目标由 `approval/policy.ts` 的 `fileTargetsOf` 从补丁头解析；`DIRECT_PLAN_MODE_PROMPT` 写明可写改 Markdown 文档。只读判定 `isReadOnlyCommand` 偏保守：按 `;` `&&` `||` `|` 拆开后，每段的第一个命令都要在白名单里；只要含重定向、命令替换、PowerShell 脚本块等，就算非只读。agent 进程的 `piSession.ts` 总会提供 `planMode`，所以各角色的非派发会话都有 `write_plan`。
    `pi/extensions.ts` 的 `appendSystemPromptExtension` 也接受按 run 取文本的函数，返回空就不追加；pi 1.4 每个 run 都会复制一份新的 options，所以关闭计划模式后这段不会残留。
  - agent-runtime 新工具 `write_plan { title, content, file? }`：注册给 orchestrator 策略的会话，以及上面那类其他策略的会话；在 agent 进程内直接写文件；不经 `OrchestrationHost` / Main，不进 `ORCHESTRATION_TOOL_METHODS`，也不进审批门的分类。
    新建的路径是 `<cwd>/.fynvra/plans/<YYYYMMDD-HHmm>-<slug>.md`：slug 保留 Unicode 字母和数字，最多 48 个字符，为空时用 `plan`；重名时依次加 `-2`、`-3`……，独占创建，不覆盖已有文件。
    传 `file`（已有计划的纯文件名）时，先写同目录临时文件再 rename，整份替换。正文为 UTF-8，不超过 256 KiB；`.fynvra` 或 `plans` 是符号链接，或 realpath 越出 cwd 时拒绝。
    正文含 NUL 时拒绝，开头的 BOM 会去掉；`file` 含 Windows 保留字符（`<>:"|?*`）或控制字符时拒绝；更新已有计划时不会创建计划目录。
  - agent-runtime 新工具 `write_doc { path, content }`（`tools/writeDocTool.ts`）：只注册给 orchestrator 策略的会话；计划模式关闭时拒绝；在 agent 进程内直接写文件，不经 `OrchestrationHost` / Main，不进 `ORCHESTRATION_TOOL_METHODS`；审批门归为 `file-write`。
    新建或整份替换一份 Markdown 文档（`isDocumentPath`：扩展名 `.md` / `.markdown`，不分大小写），正文 UTF-8，不超过 256 KiB。`path` 可以是绝对路径、`~` / `~/…`（用户主目录）或相对会话 cwd（工作区根目录），可以在工作区外（如桌面）。
    工作区内缺少的目录会创建；工作区外目录必须已存在。目标已是目录、符号链接、junction 或其他非普通文件时拒绝。写入先写同目录临时文件再 rename（原子）；Windows 上遇 EPERM / EACCES / EBUSY 时退回原地覆盖。
  - Renderer `lib/api/sessions.ts`（含 mock）、`stores/sessions/createSessionsStore.ts`、`components/chat/PlanModeToggle.tsx`（挂在 `Composer.tsx` 的审批档位选择器之后）、`components/chat/toolDisplay.ts` / `ToolCallCard.tsx`、`i18n/{zh-CN,en}.ts`：输入框工具栏的开关在会话存在、且没有 `dispatchId` 时显示，不看角色；文案中英双语，提示写明计划在当前项目的 `.fynvra/plans/`；store 先乐观切换，失败时换回原状态并提示，再重拉列表；工具卡片把 `write_plan` 作为编排类工具展示，标签为「写计划」。
    `write_doc`：`toolDisplay.ts` / `ToolCallCard.tsx` 标签为「写文档」/ Write document，`stores/sessions/timeline.ts` 像 `write` 一样展示内容，`stores/sessions/reducer.ts` 把它映射为 `file-write`；`i18n/{zh-CN,en}.ts` 的计划模式开关提示和计划模式输入框占位文案提到文档。不改 Main / preload / IPC / shared 类型（只在 `src/shared/types/agent.ts` 加 JSDoc 注释）。
- 明确不做：「确认执行」按钮；计划自动提交，或把进度写回计划；计划与 Run / Task 的关联记录；快捷键；派发出的 worker 会话开启计划模式；按工作区记住开关；Main 侧的派发拦截（拦截放在 agent-runtime 的工具层，与审批门同层）；Markdown 以外的文档格式（.txt、.mdx、.rst、.docx 等）；计划模式关闭时的 `write_doc`；`readonly` 策略角色或派发的 worker 用 `write_doc`；审批门里的符号链接检查（pi 的 write / edit 写一个指向别处的 `.md` 符号链接不会被发现）；Main 侧的文档校验；修改 core 的 `ORCHESTRATOR_SYSTEM_PROMPT`；文档自动提交。

### 7.11 外观设置

- 行为差异：
  - 设置页「外观」在「主题」之下新增「界面」「终端」两节，各有「恢复默认」；全部即时生效，不用重启。
  - 界面：字体（CSS font-family 列表，留空用内置字体栈，占位符显示该字体栈）、字号（正文字号，整数 12–24 px，默认 14）、字重。根字号 = 16 × 字号 / 14，写在 `<html>` 上，Tailwind 的 rem 尺寸随之缩放，相当于整体缩放界面；文件编辑器字号由 `13px` 改为 `0.8125rem`，一起缩放。字体同时覆盖 `--font-sans`，`font-mono` 的代码块、diff 不受影响。字重是 `<html>` 上的默认字重，组件里显式设了字重的文字不受影响。是默认值的项不写行内样式。
  - 终端：配色方案（默认 `fynvra`，即此前写死的颜色）、字体（留空用 `Consolas, "Cascadia Mono", Menlo, monospace`）、字号（整数 8–32 px，默认 14）、字重（默认 normal）、粗体字重（默认 bold）。新终端按当前设置创建；已打开的终端更新 xterm 的 `options`（fontFamily / fontSize / fontWeight / fontWeightBold / theme），显示中的重新 fit，新行列数沿用 `onResize → terminals:resize` 同步给 PTY；隐藏或卸下的终端量不出尺寸，切回时由 TerminalPane 再 fit。终端四周的留白也用方案的背景色。
  - 文本框与数字框在失焦或回车（输入法选词的回车除外）时提交；不合法的值不提交并恢复原值，不会每按一次键就写一次 settings.json。
- 持久化与校验：
  - `Preferences` 新增可选字段 `uiFontFamily` / `uiFontSize` / `uiFontWeight` / `terminalColorScheme` / `terminalFontFamily` / `terminalFontSize` / `terminalFontWeight` / `terminalFontWeightBold`：缺省即默认值，不写进 `DEFAULT_PREFERENCES`，读取用 `appearancePreferencesOf`。
  - 字体 trim 后不超过 200 个字符，不含控制字符与 `;{}`；字号为整数且在各自范围内；字重限 `100 / 200 / 300 / normal / 500 / 600 / bold / 800 / 900`（xterm.js 的 FontWeight 取值）；配色方案须是方案列表里的 id。`parsePreferences` 读盘遇到非法值只丢掉该字段；`settings:update` 的补丁有任一非法值就整个作废，字段给 `undefined`（字体也可给空串）表示恢复默认，即删除该字段。Renderer 另用 `CSS.supports` 拦下浏览器不认的字体写法。
  - 沿用 `settings:update` / `settings:changed`，不新增 IPC。Renderer 只写改动的字段，不经 `useSettingsStore` 的整块落盘。
- 必改层与文件：
  - shared：新增纯数据模块 `terminalColorSchemes.ts`，导出方案列表（id、显示名、xterm `ITheme` 形状的颜色），Main 的校验与 Renderer 共用 id 列表；除 `fynvra` 外，颜色取自 iTerm2-Color-Schemes（MIT）的 ghostty 导出，文件里逐个注明来源。`types/settings.ts`：字段、默认值、校验，以及 `parsePreferences` 与 `parsePreferencesPatch` 的接线。
  - Main：不用改。补丁解析与读盘、落盘时的 `parseSettings` 都在 shared，Main 没有另外的字段白名单。
  - Renderer：`stores/settings.ts` 的 `useAppearanceStore`（仿通用偏好：只写改动的字段，先乐观更新，保存失败按 Main 重读并提示）；`lib/appearance.ts` 的 `bindDocumentAppearance`；`stores/terminals.ts` 的创建选项与 `bindTerminalAppearance`；`main.tsx` 启动时挂上这两个绑定，首帧等外观设置读回（与偏好共用 1 秒上限）；`components/terminal/TerminalPane.tsx` 的留白底色；`components/files/FileEditor.tsx` 的字号；`components/settings/AppearanceSettings.tsx`；`i18n/{zh-CN,en}.ts`。
- 明确不做：界面配色方案（即现有的主题）、界面粗体字重、自定义配色导入、按工作区区分的设置、代码块与 diff 的独立字体设置、快捷键缩放。

### 7.12 插件

- 行为差异：
  - 插件 = pi 包（目录 / npm / git），或单个 pi 扩展文件（`.ts` / `.js` / `.mjs`）。能力来自 pi 扩展机制（工具、命令、事件钩子）；包里的 skills / prompts 按 pi 包规则随之加载。只是 agent 侧能力，按角色挂载。
  - 本地来源：Main 弹框选目录或扩展文件，一律 `copy`：复制到副本根目录后加载副本，原文件不动。不再新建 `link`；旧的 `link` 条目（以及没有 `mode` 的旧本地记录，按 `link` 处理）继续可用，不自动转换，可手动「转为副本」。
  - 副本根目录：打包版 `~/.fynvra/plugins/`；开发版 `~/.fynvra-dev/plugins/`；开发版设了 `FYNVRA_USER_DATA_DIR` 时为 `<userData>/plugin-files/`。每个插件一个子目录 `<root>/<插件 id>/`，磁盘上已存在同名目录时改用 `<id>-2` 等，绝不覆盖已有目录。
  - 复制规则（Main，`services/plugins/pluginCopies.ts`，只用 `node:fs/promises`）：单个文件复制为 `<目录>/<原文件名>`；目录递归复制，跳过 `.git`；符号链接 / junction 的真实路径在源目录内的跟随复制（pnpm 的 `node_modules`），指向源目录外、断链或回指上级目录（环）的跳过。上限 200 MB 或 2 万个文件，超出中止并报错。先复制到 `<root>/.tmp-<uuid>` 再 rename 成正式目录，失败清理临时目录且不登记；来源与副本根目录互相包含时拒绝。
  - 卡片操作：打开文件夹、用…打开（目标列表复用 `workspaces:open-with-apps`）、作为工作区打开（`addDirectory(dir, { plain: true })`，link 指向文件时用其父目录，已是工作区则返回已有 id）；copy 可「从源文件重新复制」（新内容进临时目录，旧副本改名 `.old-<uuid>` 后换入，失败还原旧副本），link 可「转为副本」（`mode=copy`、`sourcePath=原 path`、`path=副本路径`）。打开类操作的目标：copy 为副本目录，其余为登记的 path。
  - 移除：link 只删登记，绝不删用户目录。copy 与新装的 npm / git（`copyDirOf(root, path)` 能找到所在目录）直接稳健删除 `<root>/<dir>`，不调 pi。旧 npm / git 条目（path 在 `userData/agent/{npm,git}` 下）先 `remove(source)`；失败时仅当 path 严格位于 `agent/git/`（至少 `<host>/<路径>` 两层）或 `agent/npm/node_modules/`（`<包>` 或 `@scope/<包>`）内，才对该插件自己的目录稳健删除，否则不删任何文件并报错（只带错误码）。稳健删除（`services/plugins/pluginRemoval.ts`）：先校验目标是受管根目录内、属于单个插件的目录（副本根目录下恰好一层；不会是任何受管根目录本身；resolve 后比较，Windows 不分大小写），再 `fs.rm({ recursive, force, maxRetries: 5, retryDelay: 200 })`；Windows 上遇 EPERM / EACCES 时把整棵树改成可写（文件 0o666、目录 0o777，不跟随链接）后再试一次。仍删不掉（文件被占用等）时登记照删、角色绑定照解除，目录进待清理列表，返回 `{ ok: true, warning }`，界面显示提示而不报错。启动时（注册插件 handler 时，在会话加载插件之前，走同一串行锁）按列表逐条稳健删除：删前重新检查边界，边界不合法或仍是已登记插件目录的只移出不删；删掉或已不存在的移出，失败的留到下次；日志不带路径。删除成功后遍历角色，把含该 id 的 `pluginIds` 去掉后保存（内置角色写覆盖配置），有角色改动时广播一次 `roles:changed`；单个角色保存失败只记不带路径的 warning，不影响删除结果。
  - npm `npm:<name>[@version]`、git `git:<host>/<path>[@ref]` 或 `https://` 仓库 URL：所有插件都在 `pluginCopyRoot()/<id>/` 下。Main 动态 import pi 的 `DefaultPackageManager`（用内存 `SettingsManager`，不写任何 pi settings 文件，不读 `~/.pi`），以副本根目录下的 `.tmp-<uuid>` 为 `agentDir` / `cwd` 执行 `install(source)`（user 作用域）；git 把 `getInstalledPath` 得到的仓库目录（含 pi 装好的依赖）rename 成 `<root>/<id>`，登记 `path = <root>/<id>`；npm 把整个 `<tmp>/npm` 前缀目录（含 node_modules）rename 成 `<root>/<id>`，登记 `path = <root>/<id>/node_modules/<包>`。`<id>` 沿用副本的唯一目录规则；安装路径不在临时目录内（如回退到全局 npm）算失败；失败不登记，rename 后登记失败删掉刚装好的目录；最后删除临时目录（删不掉的进待清理列表）。旧版装在 `userData/agent/{npm,git}` 下的条目仍可用、可删除。需要本机 npm / git，失败返回可读错误。
  - source 校验：去首尾空白，≤ 500 字符，无换行 / 空字符，只接受上述形态；同一来源或同一本地路径不可重复登记。
  - 设置页「设置 → 插件」：列表（名称、类型、旧引用条目的「引用」标签、当前加载路径 `path`（npm / git 的来源在悬停提示里）、启用开关、「…」操作菜单、移除）、添加本地（点击直接选择，不弹确认框，一律复制）、从 npm / git 安装（输入框 + 安装中状态，点击直接安装）；界面不显示风险提示。
  - 角色挂载：`Role.pluginIds`（§4）；角色编辑器多选，样式同 MCP。改动对之后新加载的会话生效。
  - 从本机导入（`services/plugins/piImport.ts`）：只在用户打开「从本机导入」（或点重新扫描）时只读扫描原生 pi 的 agent 目录（`PI_CODING_AGENT_DIR`，否则 `~/.pi/agent`，与模型服务导入的 `locate.ts` 一致），绝不执行或 import 扩展代码。来源：① `<agentDir>/extensions/` 下直接放的 `.ts` / `.js` / `.mjs` 文件，以及含 `index.ts` / `index.js` 的子目录（跳过点开头的项，跟随符号链接判断类型）；② `<agentDir>/settings.json` 的 `packages`（字符串或 `{ source }`）：`npm:` / `git:` / URL 形态的用 `parseRemotePluginSource` 校验，不合格的跳过并记一条只带个数的 warning，其余按本地路径相对 agentDir 解析（支持 `~/`）；③ settings.json 的 `extensions`：本地文件 / 目录路径，`+path` 去前缀，跳过 `builtin:*`、`-` / `!` 排除项与通配符。本地路径须是目录或扩展文件，不存在就静默跳过；settings.json 损坏只记一条只含文件名的 warning。同一路径 / 来源只列一次，最多 200 个候选（超出记 warning）。名字：文件名去扩展名、目录的 `package.json` name 或目录名（`pluginName`）、npm 包名、git 仓库名。
  - 导入去重：已登记插件满足任一条即标 `duplicateOf: <已有插件名>`，不可勾选、导入时算失败：副本的 `sourcePath`（或本地条目的 `source`）等于候选路径；旧引用条目的 `path` 等于候选路径；npm / git 条目的 `source` 与候选来源相同。路径先 `resolve`，Windows 忽略大小写。
  - 候选缓存：Main 保存 `{ id: randomUUID(), kind, path | source, … }`，每次扫描整体替换；Renderer 只拿到 `PluginImportCandidateView { id, name, kind, form?: 'file' | 'dir', display, duplicateOf? }`（`display` 为 `~` 缩写路径或来源串），导入只回传 id。
- 所属层与必改文件：
  - Main：插件注册表服务（登记、安装 / 卸载、启停）；角色资源解析把 `pluginIds` 解析为启用插件的路径（停用跳过；已删除跳过并记 warning）。
  - IPC（领域 `plugins`）：`plugins:list`、`plugins:add-local`（无参数或 `{}`，拒绝任何键，Main 弹框后复制）、`plugins:install`（`{ source }`）、`plugins:remove`（id，并清理角色 `pluginIds`）、`plugins:toggle`（`{ id, enabled }`）、`plugins:reveal`（id）、`plugins:open-in`（`{ id, appId }`，行为同 `workspaces:open-in`）、`plugins:open-as-workspace`（id → `{ workspaceId }`）、`plugins:recopy`（id，仅 copy）、`plugins:convert-to-copy`（id，仅 link）、`plugins:scan-imports`（无参数或 `{}` → `{ candidates, warnings }`）、`plugins:import`（`{ ids: string[] }`，1–200 个 → `{ imported: string[], failed: { name, error }[] }`：在同一串行锁内逐个导入，本地候选走与 `plugins:add-local` 相同的校验 / 查重 / 复制 / 登记流程（不弹框），npm / git 候选走与 `plugins:install` 相同的安装流程，成功的照常扫描服务名；未知 id 或已标重复的候选算失败；某项失败不影响其他项；全部结束后有成功的才广播一次 `plugins:changed`）。入参 `unknown` 收窄、拒绝多余键；Renderer 只传 id / appId，路径一律由 Main 从注册表取；安装 / 卸载 / 添加本地 / 重新复制 / 转为副本串行，进行中再请求返回“忙”，成功后广播 `plugins:changed`。preload 按 §9.1 新增 `plugins` 领域文件。
  - Renderer：「设置 → 插件」页、角色编辑器的插件多选、中英文案。
  - 运行时：`SpawnSessionSpec.plugins: string[]` → piSession → `resourcePaths.extensions` → `DefaultResourceLoader.additionalExtensionPaths`；保持 `noExtensions: true`（不发现磁盘上其他扩展），扩展加载错误并入 `RoleSession.warnings`。会话加载后收集由插件路径加载的扩展所注册的工具名，传给审批门 `pluginTools`，归类 `plugin`（§5）。
- 插件可见的模型服务：
  - 下发：角色挂了插件时，Main（`ipc/sessions.ts` 的 `resolvePluginProviders`）把「设置 → 模型服务」里已启用、有 key、有模型的服务按服务 id 放进 `SpawnSessionSpec.pluginProviders`（`{ id, name, api, baseUrl, apiKey, models: { id, reasoning? }[] }`），再按 `providerMap` 下发别名：每条 `[名字, 服务 id]`，目标服务可用时加一条 `id: 名字`、内容复制自目标服务的条目（替换列表里同 id 的条目）；目标不可用（已删、停用、缺 key 或模型）时移除列表里 id 为该名字的条目，不回退到同名服务。同时下发 `SpawnSessionSpec.pluginRefs: { id, path }[]`（与 `plugins` 同序，由角色资源解析产出）。
  - 注册：worker 的 `ModelRegistry.exposeProviders` 在 `createRoleSession` 之前按条目 id `registerProvider` + `setRuntimeApiKey`（只在内存），插件经 `ctx.modelRegistry` 按名字查到，与原生 pi 读 `models.json` 一致。与 pi 内置 provider、插件自己注册的 provider 同名时跳过并记 warning（映射到内置名也一样跳过）；新列表里没有的旧别名注销（spec 不带时不动）；别名不进能力推断用的目录。Fynvra 自己的模型仍走 `fynvra-` 运行时键。服务名规则（`isPluginProviderName`，`src/shared/types/plugins.ts`）：`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`，不以 `fynvra-` 开头（不分大小写）。
  - 运行时识别（`src/agent/pluginLookups.ts`）：worker 包装共享 `ModelRuntime` 的 `getProvider` / `getAuth` / `getProviderAuthStatus` / `getModel`（pi `ModelRegistry` 外观层的转发目标），行为与返回值不变。第一个参数是符合服务名规则的字符串时，临时把 `Error.stackTraceLimit` 调到 50 取调用栈，帧路径规整（去 `file://`、`\` → `/`、Windows 转小写）后与会话 spawn 时登记的 `pluginRefs` 根路径（原路径与 `realpathSync.native`）比对：等于根路径（单文件插件）或以「根路径 + /」开头（目录插件）即归属该插件，取最内层匹配的帧；匹配不上（pi 内部调用）不记录。每个「插件 id + 名字」同进程只报一次：进程级事件 `{ type: 'plugin-provider-lookup', pluginId, name }`（不带路径）。拦截中的异常一律吞掉。局限：经定时器 / 事件回调发起、栈里已无插件帧的调用识别不到；`getAll()` 后自行过滤的用法无法拦截。
  - 记录与关联：Main 收到事件后经 `onPluginProviderLookup` 写进 `PluginEntry.requestedProviders`（去重、按首次出现排序、每插件最多 20 个；只有变化时写盘并广播 `plugins:changed`；插件不存在时忽略）。`plugins.json` 顶层可选 `providerMap: { [插件里的服务名]: 服务 id }`，按名字全局生效（worker 进程多会话共用 runtime）；没有条目即「自动（同名服务）」。IPC：`plugins:list` 返回 `{ plugins, providerMap }`；`plugins:set-provider-mapping`（`{ name, serviceId: string | null }`，拒绝多余键；非 null 时须是已存在的模型服务 id；null 删除映射）→ `{ providerMap }`，变化时广播 `plugins:changed`。对之后新建的会话生效。
  - 静态扫描（`services/plugins/providerScan.ts`，只用正则 + `node:fs/promises`，只读文本，绝不执行或 import 插件代码）：`extractProviderNames(source)` 先收集简单字符串常量 `const|let|var NAME[: Type] = '…'`（单 / 双引号或不含插值的反引号），再识别 `.getProvider(` / `.getProviderAuth(` / `.getApiKeyForProvider(` / `.getProviderAuthStatus(` 的第一个参数、带第二个参数的 `.find(x, …)` 的第一个参数、`.provider ===|== x` 及两边对调的写法；参数是字符串字面量或能解析成上述常量的标识符。结果按服务名规则过滤、去重、按首次出现排序、最多 20 个。`scanPluginProviders(path)`：单文件插件只扫该文件；目录插件递归扫 `.ts .mts .cts .js .mjs .cjs`，跳过 `*.d.ts`、`node_modules`、点开头的目录（含 `.git`），不跟随符号链接；最多 500 个文件、合计 5 MB，单个超过 1 MB 的不读。同时返回 `stamp`（被扫文件相对路径 + 大小 + mtime 的 sha256 前 32 位）；stamp 未变时只 stat 不读内容。局限：服务名经拼接、函数参数、对象属性、配置文件或环境变量传入的识别不到；常量按文件内名字解析，不跨文件、不分作用域；注释里的代码也会被识别。
  - 扫描时机：`plugins:add-local`、`plugins:install`、`plugins:recopy`、`plugins:convert-to-copy` 成功后立即扫描并写入 `scannedProviders` / `scanStamp`（失败不影响操作，只记不带路径的 warning）；`plugins:list` 逐条检查，没有扫描记录或 stamp 变了就重新扫描写入（各条并行扫描，写入走注册表串行队列；写入时加载路径已变则丢弃），直接返回最新数据，不广播 `plugins:changed`（避免循环）。
  - 手动服务名：`plugins:set-manual-providers`（`{ id, names: string[] }`，拒绝多余键；names 全部符合服务名规则、最多 20 个，去重保序；整组替换 `manualProviders`）→ `{ plugin }`，变化时广播 `plugins:changed`。
  - 卡片「模型服务」显示 `scannedProviders`、`requestedProviders`、`manualProviders` 合并去重（保持各自顺序）；很多插件不用模型服务，列表为空时卡片上不显示任何内容，手动添加入口在卡片「…」菜单（「添加模型服务名」，卡片内原地出现输入框）；非空时为紧凑的 `text-xs` 灰色小标题「模型服务 · 改选后新会话生效」+ 同行右侧「+ 添加」文字按钮，无单独 footer 行；只有仅来自手动添加的行可删。状态为「未找到」的行可「新建服务」：打开 `ProviderDialog`（自定义默认值，名称预填服务名），保存后经 `onSaved(providerId)` 调 `plugins:set-provider-mapping`：id 与名字不同时关联到新 id，相同时清除映射。
  - 安全边界：只对挂了插件的会话下发；key 只在 Main → worker 这一跳出现；插件代码能读到这些服务的地址和 key（与原生 pi 一致）；key 与完整路径不进日志、错误与事件；识别事件在 Main 按 registry id 与服务名规则收窄，只能往已登记插件的列表里追加有限个名字，不影响下发内容。
- 持久化：`userData/plugins.json` = `{ version: 1, plugins: StoredPlugin[] }`，`StoredPlugin { id, name, source, kind: 'local' | 'npm' | 'git' | 'market', path, enabled, installedAt, mode?: 'copy' | 'link', sourcePath?, requestedProviders?: string[], scannedProviders?: string[], scanStamp?: string, manualProviders?: string[] }`（三个名字列表各自去重、最多 20 个、须符合服务名规则；非法值丢弃），顶层可选 `providerMap?: Record<string, string>`（键须符合服务名规则、值须为 registry id、最多 100 条，非法条目丢弃不让文件失效；版本仍为 1，旧文件照常可读）；`path` 始终是实际加载的路径（copy 为副本，link 为原路径），`mode` / `sourcePath` 仅本地插件（`sourcePath` 仅 copy，为复制来源的原路径）；id 为名字派生的 slug（冲突加后缀）；原子写；文件损坏时报错，不静默清空。顶层另有可选 `pendingDeletes?: string[]`（待清理的插件目录，最多 50 条；只接受受管根目录内、属于单个插件的目录，非法值丢弃不让文件失效）。npm / git 包本体在 `pluginCopyRoot()/<id>/`（旧条目在 `userData/agent` 下）。
- 安全边界：插件以用户权限执行任意代码。审批门只管工具调用，管不住插件加载时和钩子里的代码，靠用户自担信任。Renderer 只传 id 与 source 字符串，本地路径只由 Main 弹框或导入扫描产生；只在用户打开导入时读取 `~/.pi`（只读），不写 pi settings 文件。删除与覆盖只发生在受管根目录（副本根目录；旧的 `userData/agent/git`、`userData/agent/npm/node_modules`）内、属于该插件自己的目录，从不删受管根目录本身，从不改动原文件；另加最后一道保险（`services/plugins/protectedPaths.ts`）：被删路径 resolve 后（Windows 不分大小写）位于、等于或包含 `~/.pi` 或 pi 的 agent 目录（`PI_CODING_AGENT_DIR`，否则 `~/.pi/agent`）时一律拒绝删除，只记不带路径的 warning，覆盖稳健删除、待清理列表、启动清理、副本临时 / 旧目录清理与旧条目的 pi remove；复制有大小上限且不跟随指向源目录外的链接；复制 / 删除失败只报错误码，路径不进日志，错误文案不带注册表以外的路径。
- 插件市场：
  - 规则：只上架审核过的插件，分级只有 `official` / `reviewed`；包里的依赖由注册表 CI 预先打包，安装时不执行任何脚本；不自动更新，只提示有更新；插件仍以用户权限运行，不做沙箱。注册表仓库 `LAIJiangFeng/fynvra-plugins` 按下面同一份契约发布。
  - 契约 v1 —— 托管：基址 `MARKET_BASE_URL = https://raw.githubusercontent.com/LAIJiangFeng/fynvra-plugins/dist/`；文件 `index.json`、`index.json.sig`（对 index.json **原始字节**的 Ed25519 签名，base64，一行，末尾可有换行）、`packages/<id>/<version>.zip`、`readme/<id>/<version>.md`。公钥为 SPKI PEM，可有多把，任意一把验签通过即可。
  - 契约 v1 —— `index.json`（`schemaVersion: 1`）：顶层 `sequence`（正整数，单调递增，比本地见过的最大值小的一律拒绝）、`generatedAt`、`plugins[]`、`revoked[]`。`plugins[]`：`id`（`^[a-z][a-z0-9]*(\.[a-z0-9-]+)+$`，≤ 64）、`name` 1–60、`description` ≤ 1000、`author` 1–100、`homepage?`（https，≤ 500）、`repository`（https，≤ 500）、`license` 1–40、`category`（`tools` / `integration` / `productivity` / `dev` / `other`）、`tags`（≤ 10 个，每个 1–32）、`tier`（`official` / `reviewed`）、`versions[]`（≥ 1）。`versions[]`：`version`（`^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$`）、`engines?: { fynvra: ">=x.y.z" }`、`commit`（40 位十六进制）、`permissions`（`network` / `filesystem` / `shell` / `env` / `model-keys`，未知值丢弃）、`changelog` ≤ 2000、`publishedAt`、`package: { path, sha256（64 位小写十六进制）, size（正整数，≤ 50 MB）}`、`readme?: { path, sha256, size ≤ 256 KB }`。`path` 为相对 POSIX 路径，只含 `[A-Za-z0-9._/-]`，不以 `/` 开头，不含 `..`，客户端拼接基址使用。`revoked[]`：`{ id, versions: string[] | "all", reason ≤ 200 }`。单个插件 / 版本 / 撤回项不合法只丢弃那一项，顶层不合法整份索引作废。
  - 契约 v1 —— 插件包：zip 内容即插件根目录（无顶层文件夹），含 `fynvra-plugin.json`（`{ schemaVersion: 1, id, name, version, … }`）与 pi 包（`package.json` 的 `pi.extensions`），可带 `node_modules/`；解压后 ≤ 200 MB、≤ 20000 个条目。
  - 文件：`src/shared/types/pluginMarket.ts`（契约类型、`parseMarketIndex(raw, hostVersion)`、semver 比较（预发布版小于正式版）、`engines` 判定、视图类型与 IPC 入参收窄；不 import Node / Electron）；Main `services/plugins/marketConfig.ts`（基址与公钥列表；已内置公钥，市场默认开放，私钥在注册表仓库的 secret `FYNVRA_INDEX_SIGNING_KEY` 里；公钥列表为空时才为 `configured: false`（未开放），不发任何网络请求）、`marketHttp.ts`（GET：只允许以基址开头的 URL，不跟随重定向、3xx 当错误，有超时与 `maxBytes`，超出即中止；网络：`freshCommandEnvironment` + `https.Agent({ proxyEnv })`、TLS 守卫与 Node 版本守卫；错误只带错误码或 HTTP 状态）、`market.ts`（`createPluginMarket(deps)`，http / now / publicKeys / registry / copyRoot / notify / hostVersion 等全部可注入）。单例在 `ipc/plugins.ts` 创建，`registerPluginHandlers` 时启动定时检查。
  - 存储：`userData/plugin-market.json` = `{ version: 1, maxSequence, fetchedAt, indexText, signature }`，原子写；损坏时改名 `plugin-market.json.corrupt-<时间戳>` 留底后按空数据继续。启动时先读缓存，缓存里的索引重新验签，验不过的不用（`maxSequence` 仍保留）。市场插件仍登记在 `plugins.json`：`kind: 'market'`、`source = market:<id>@<version>`、`path = <副本根目录>/<目录>`、`market: { id, version, sha256, tier, revokedReason? }`（`kind` 为 market 但缺 `market` 字段或字段不合法的记录丢弃）。README 只在内存缓存。
  - 刷新 `refresh({ force })`：非强制且距上次拉取不到 5 分钟直接返回缓存；否则下载 `index.json`（≤ 2 MB）与签名（≤ 4 KB）→ `crypto.verify(null, 原始字节, 公钥, 签名)` → 解析 → `sequence >= maxSequence` → 保存 → 撤回检查。并发刷新共用一次请求。失败保留旧缓存，在视图的 `error` 里记一句只带错误码的文案。定时检查：启动 60 秒后强制刷新一次，之后每 4 小时一次（timer unref）；失败只记日志，有更新也不发通知，只在视图上显示 `updateAvailable`。
  - 安装 `install({ pluginId, version })`：从已验签的索引取版本，须未撤回、`engines` 兼容（hostVersion = `app.getVersion()`），且没有装过同一市场 id（装过则提示去更新）→ 下载包（上限取索引里的 size），校验大小与 sha256 → fflate `unzipSync` 内存解压：按条目头先检查条目数（≤ 20000）与解压后总量（≤ 200 MB），拒绝空名、绝对路径、`..` / `.` 段、反斜杠、盘符与 `:`、重名（Windows 下不分大小写）→ 校验 `fynvra-plugin.json` 的 id / version 与条目一致 → 写入 `<copyRoot>/.tmp-<uuid>`（每个目标路径再校验一次在临时目录内）→ 按副本规则 rename 成唯一目录 → 登记（name 取索引里的 name）→ 扫描模型服务名 → 广播 `plugins:changed`。任何一步失败都清理临时目录 / 已换入的目录，不留登记。绝不执行包里的代码或脚本。
  - 更新 `update({ id })`（id 为 plugins.json 里的 id）：取最新的兼容、未撤回、比当前新的版本，下载 / 校验 / 解压到临时目录，再同「重新复制」换入（旧目录改名 `.old-<uuid>`，失败还原）；更新登记的 `source` / `market.version` / `market.sha256` 并清掉 `revokedReason`，启用状态与角色挂载不变；扫描、广播。新包校验失败时旧版本不受影响。
  - 撤回：每次刷新成功后检查。已安装版本被撤回（含 `all`）且登记里还没有 `revokedReason` 时：停用、写入 `revokedReason`、发桌面通知（遵守通知总开关与提示音）、广播；只在状态变化时处理一次（用户之后手动启用不会被反复停用）。撤回被取消时只清掉 `revokedReason`，不自动重新启用。
  - README `readme({ pluginId, version })`：按索引里的 path 下载（≤ 256 KB），校验大小与 sha256 后返回 UTF-8 文本。
  - 其它接口：market 插件不支持「重新复制」与「转为副本」（拒绝）；移除走副本目录的稳健删除（`copyDirOf` 能找到 `<root>/<dir>`），不在副本根目录内时只删登记。
  - IPC（领域 `plugins`，入参 `unknown` 收窄、拒绝多余键，Renderer 只传 id 与版本号）：`plugins:market-state`（无参数或 `{}` → 缓存的 `MarketStateView`，不发网络请求）、`plugins:market-refresh`（`{ force?: boolean }` → `MarketStateView`）、`plugins:market-install`（`{ pluginId, version }` → `{ plugin }`）、`plugins:market-update`（`{ id }` → `{ plugin }`）、`plugins:market-readme`（`{ pluginId, version }` → `{ text }`）、`plugins:readme`（`{ id }`，plugins.json 里的 id → `PluginReadmeResult`，见下方 Fynvra 插件的 `appplugins:readme`）。安装与更新和现有安装 / 删除走同一条串行队列，排队依次执行，不再返回 `busy`。`MarketStateView { configured, fetchedAt?, error?, sequence?, plugins: MarketPluginView[] }`；`MarketPluginView` 为索引里的展示字段，加 `latest?`（最新的兼容且未撤回的版本：version、permissions、changelog、publishedAt、size、hasReadme）、`installed?: { pluginId, version, enabled }`、`updateAvailable`、`revoked?: { reason }`（已安装版本被撤回时）。
  - 安全边界：只信任验签通过的索引，包与 README 都按索引里的 sha256 / size 校验；URL 只由 Main 用基址 + 索引里合法的 path 拼出；不跟随重定向；解压有条目数与总量上限并拒绝路径穿越；写盘与删除只在副本根目录内；不执行包里任何代码；日志只记错误码，不带路径。插件本身仍以用户权限运行，没有沙箱。
- 角色市场（「设置 → 角色 → 市场」）：
  - 规则：别人发布的角色是一整套配置（提示词、技能、MCP、插件、工具策略、审批档位），**原样发布、原样安装**，不改不降；安全靠维护者上架前人工审核。应用内发布见下方「发布」；不做自建服务器、发布状态追踪、撤回、评分评论与自动更新。注册表是一个 GitHub 仓库，签名索引在 `dist` 分支；注册表侧脚本与 CI 按同一份契约 v1 实现。
  - 客户端配置 `services/roles/roleMarketConfig.ts`：已内置注册表仓库 `ROLE_MARKET_REPOSITORY = 'LAIJiangFeng/fynvra-roles'`、发布基址 `ROLE_MARKET_BASE_URL = 'https://raw.githubusercontent.com/LAIJiangFeng/fynvra-roles/dist/'` 和签名公钥 `ROLE_MARKET_PUBLIC_KEYS`（对应私钥在注册表仓库的 GitHub secret `FYNVRA_ROLE_INDEX_SIGNING_KEY` 里），市场与发布默认开放；公钥或基址为空时 `configured: false`（界面显示「暂未开放」），不发任何网络请求。
  - 契约 v1 —— 市场 id `^[a-z0-9]+(-[a-z0-9]+)*-[0-9a-f]{6}$`（≤ 64），**不是**本机角色 id；版本 `x.y.z[-pre]`，比较同插件市场 `compareSemver`。托管：基址下 `roles-index.json`、`roles-index.json.sig`（对原始字节的 Ed25519 签名，一行 base64，SPKI PEM 公钥，`verifyIndexSignature`）、`packages/<市场 id>/<版本>.zip`（≤ 50 MB）、`readme/<市场 id>/<版本>.md`（可选，≤ 256 KB）。
  - 契约 v1 —— `roles-index.json`（`schemaVersion: 1`）：`sequence`（正整数，防回滚）、`generatedAt`、`roles[]`（`id`、`name`、`description`、`author`、`versions[]` 从新到旧：`version`、`commit`（40 位 hex）、`changelog`、`publishedAt`、`package: { path, sha256, size }`、`readme?`）、`revoked[]`（`{ id, versions: string[] | "all", reason ≤ 200 }`）。路径规则同 `isSafeMarketPath`。单项不合法只丢弃那一项（`parseRoleIndex`，做法同 `parseMarketIndex`）。
  - 契约 v1 —— 角色包：zip 根目录只有 `role.json` 和 `skills/<目录>/…`；每个技能目录必须有 `SKILL.md`、≤ 5 MB，且与 `role.skills` 一一对应；每段文件名 / 目录名不含 `\ : * ? " < > |` 与控制字符、不是 Windows 保留名（`con` `prn` `aux` `nul` `conin$` `conout$` `com1–9` / `com¹²³` `lpt1–9` / `lpt¹²³`，可带扩展名、点前可带空格，不分大小写）、不以 `.` 或空格结尾，整个包里的路径按 `rolePackagePathKey`（NFC 规整后转大写）比较也不能重名（`isPortableFileName`，安装与发布检查都生效）。`role.json`：`schemaVersion: 1`、`id`（与索引一致）、`version`、`name` 1–60、`description` ≤ 1000、`author` 1–100、`changelog` ≤ 2000、`role: { systemPrompt?（UTF-8 ≤ 64 KB）, tools, approvalMode, model?: { modelId 1–200, thinking? }（不许 providerId）, skills（目录名 `^[A-Za-z0-9._-]{1,64}$`，≤ 50，不重复）, mcpServers（≤ 50，name 1–64 不重复；stdio 只许 `npx` / `uvx`，args ≤ 50 个、每个 ≤ 500 且不能是本机路径，写 `envKeys`；http / sse 只许 https URL ≤ 500，写 `headerKeys`；**只写键名不写值**）, plugins（≤ 50，`{ source }`：`market:<插件市场 id>` / `npm:<包名>[@<版本或标签>]` / `git:https://…`）}`。不许出现作者本机角色 id、`providerId`、`instructionFileId` 与任何 env / header 值；未知字段客户端忽略。`validateRoleManifest` 逐条返回 `{ field, reason }`，`validateRolePackage` 检查包结构。
  - 文件：`src/shared/types/roleMarket.ts`（契约类型、`parseRoleIndex`、`validateRoleManifest`、`validateRolePackage`、市场 id / 版本校验、视图类型与 IPC 入参收窄；不 import Node / Electron）；Main `services/roles/roleMarket.ts`（`createRoleMarket(deps)`，http / 公钥 / 基址 / 缓存路径 / 角色、技能、MCP、插件、服务商存储全部注入）。复用插件市场的 `verifyIndexSignature`、`extractZip`、`MAX_UNZIPPED_BYTES`、`MarketError`、`sha256Hex`、`parseCache`（只加了 export，插件市场行为不变）、`createMarketHttpGet`（显式传基址作为 URL 白名单）以及 `pluginCopies` 的目录替换。单例在 `ipc/roles.ts` 创建，不做定时检查。
  - 刷新与验签：同插件市场——非强制且距上次不到 5 分钟返回缓存；下载索引（≤ 2 MB）与签名（≤ 4 KB）→ 验签 → 解析 → `sequence >= maxSequence` 才接受。缓存 `userData/role-market.json`（格式同 `plugin-market.json`，含 `maxSequence`）；启动读缓存时重新验签。失败保留旧缓存，视图里记 `error`。
  - 列表视图 `RoleMarketStateView { configured, fetchedAt?, error?, sequence?, roles: RoleMarketRoleView[] }`：每项带 `latest?`（最新未撤回版本）、`installed?: { roleId, version }`（按 `Role.market.id` 匹配）、`updateAvailable`、`revoked?: { reason }`（已装版本被撤回时）。
  - 准备安装 `prepare({ marketId, version })`：按索引下载包，校验大小与 sha256 → `extractZip` 安全解压（规则同插件市场）→ `validateRoleManifest` + `validateRolePackage`，任一不过即拒绝（`name` / `author` 全是空白也算不合规；界面只显示翻译好的「角色包不符合规范」，逐条原因只写日志）→ 校验通过的包暂存在内存（只留最近一个，下一次 prepare 换包或安装结束时释放）→ 返回 `RoleInstallPreview`（完整提示词、工具策略、审批档位、模型及本机是否有、技能、每个 MCP 的完整命令参数或地址及能否复用、插件来源及能否复用、是否为更新）。包里任何东西都不执行。
  - 安装 / 更新 `install({ marketId, version, roleId, secrets })`：先检查本机 id（新装时被占用报错；更新时必须等于已安装角色的 id 且版本更新）→ 复用 prepare 暂存的已校验包（没有或不是同一个包时才重新下载校验）→ **技能 → MCP → 插件 → 保存角色**，串行执行。任何一步失败即停下，返回 `step`（`download` / `verify` / `skills` / `mcp` / `plugins` / `role`），不保存角色；已装上的技能、MCP、插件保留，不回滚。
    - 技能：写到 `userData/role-skills/<市场 id>/<目录>` 并登记；已登记同一路径的直接复用（更新时原地替换目录）；名称与已有技能（含本角色先装的）冲突时依次登记为「名称 (市场 id)」「名称 (市场 id 2)」…，绝不覆盖用户已有的技能。
    - MCP：`mcpDedupeKey` 相同的已有服务器直接复用；否则用使用者填的 env / header 值经 `addMany` 新建，只写声明过的键，空值不写。MCP 命令只在使用者确认安装后才写进配置。
    - 插件：来源相同的已装插件直接复用；`market:` 走插件市场安装最新可用的 PI 版本，`npm:` / `git:` 走 `installPlugin`；`git:https://…#ref` 去掉 `git:` 前缀并把 `#ref` 改成 `@ref`（pi 的 `parseGitUrl` 对所有主机都按 `@ref` 拆出 ref，非托管主机不认 `#ref`），复用比对也按转换后的来源。已知限制：仓库路径本身含 `@` 时 pi 会拆错 ref。
    - 模型：按设置里服务商的顺序取第一个已启用、且有同一 `modelId` 的；本机不认识的推理档位不带；没有就不设，跟随会话默认。
    - 角色：`id` 用使用者填的（界面默认 `suggestRoleId(名称)`），工具策略、审批档位、提示词原样保存，写入 `market: { id, version }`；更新覆盖原角色并保留本机 id（界面提示「本机改动会被覆盖」）。
  - IPC（领域 `roles`，入参 `unknown` 收窄、拒绝多余键，Renderer 只传市场 id、版本、本机 id 与 env / header 值，下载地址与文件路径都由 Main 决定）：`roles:market-state`（不发网络请求）、`roles:market-refresh`（`{ force?: boolean }`）、`roles:market-readme`（`{ marketId, version }` → 文本，校验 sha256）、`roles:market-prepare`（`{ marketId, version }` → `RoleInstallPreview`）、`roles:market-install`（`RoleMarketInstallInput`，安装与更新共用）。`secrets` 单值 ≤ 8 KB、合计 ≤ 256 KB，明文只在 Main。
  - 发布（「设置 → 角色」编辑器底部「发布到市场」，只对已保存的自定义角色；编辑器有未保存改动时先提示保存）：Main `services/roles/rolePublish.ts`（`createRolePublisher(deps)`：可发布检查 + 映射 + 写回 market）与 `rolePublishGit.ts`（gh / git 流程）。原样发布：提示词、工具策略、审批档位不改不降。
    - 映射（纯函数，有单测）：技能目录名取技能目录的 basename，经 `roleSkillDirNames` 规整为合规名并不分大小写去重（加 `-2`…）；MCP 保留名称、传输、命令、参数、地址，env / header 只取键名（`contractMcpServer`）；插件 `market:<market.id>`、npm 原样、git 经 `contractGitSource`（`remoteSource` 的反向，把 pi 的 `…@ref` 转回 `git:https://…#ref`，两者往返一致），本地插件不能发布（`contractPluginSource`）；模型只写 `modelId` 与 `thinking`；指令文件不发布（对话框提示）。
    - 可发布检查 `check(roleId)`：只读本机，不调任何命令。本机侧检查给错误码 `RolePublishIssue { code, ref?, detail? }`（`src/shared/types/roleMarket.ts` 的 `RolePublishIssueCode`：内置角色、缺技能 / MCP / 插件、技能目录读不到、缺 `SKILL.md`、超过 5 MB、符号链接或特殊文件、文件名不合规、只差大小写、合计超过 200 MB 或 20000 条、MCP 命令不是 `npx` / `uvx`、参数是本机路径、地址不是 https、本地插件、来源不合规等）。公开推送前的推送闸门（只在发布侧，不改 `validateRoleManifest` / `isLocalPathArg`）也归入拒绝项，只报路径和类别、不带命中的值：技能里的密钥文件名（`.env` / `.env.*`，`.example` / `.sample` / `.template` 结尾放行；`*.pem` `*.key` `*.p12` `*.pfx`；`id_rsa` `id_dsa` `id_ecdsa` `id_ed25519`；`.npmrc` `.pypirc` `.netrc` `.git-credentials`，`secretFile`）；生成的 role.json、PR 标题与正文、技能里的文本文件（前 8 KB 无 NUL）经 `scanSecrets` + `collectAppSecrets`（`secretContent`）与 `findLocalInfo` + `collectLocalInfo`（`localInfo`，含参数里的 POSIX 本机路径）；MCP 地址、MCP 参数、git 插件来源里带账号密码的 URL（`urlCredentials`）。都通过后再用 `validateRoleManifest` + `validateRolePackage` 兜底（按字段路径映射成错误码）。英文 reason 不出 Main，界面按 code 本地化。通过时返回 `RolePublishPreview`（文件列表与总大小、每个 MCP 的完整命令或地址与键名、插件来源、工具策略、审批档位、模型）与 `digest`：对「规范化的 role.json（去掉发布时才定的 id / version / changelog / author）+ 按路径排序的文件路径与 sha256」取 sha256。已知限制：包上限 50 MB 是压缩后的大小，本机不打包，只按解压后的上限检查，超限由注册表 CI 拦下。
    - 版本与 id：默认版本为 `market.version` 的补丁号加 1，第一次为 `1.0.0`；作者可改，但沿用 id 时必须比 `market.version` 新（`rolePublishVersionError`）。角色已有 `market.id` 时默认作为它的新版本；选「作为新角色发布」或第一次发布时生成 `<名称 slug>-<6 位随机 hex>`（slug 规整为空时用 `role`，总长 ≤ 64）。`createRolePublisher` 另注入 `marketRoles` 读取角色市场已验签索引里的角色列表（复用 `roleMarket` 的刷新/缓存，取不到时返回空数组）；本机角色尚未关联 `market` 时，`check(roleId)` 额外返回名称相同（去首尾空白、不分大小写）的条目 `sameNameMarket`，对话框默认选中第一项作为目标更新并填下一个版本，也可改选其他同名条目或「作为新角色发布」。提交时若角色没有 `market`、未选 `asNew` 且带了 `linkMarketId`，须在当前索引内，按该市场角色的最新版本校验并更新，发布成功后写回 `role.market`（角色已有 `market` 时忽略 `linkMarketId`）。
    - 提交 `publish({ roleId, version, changelog, asNew, linkMarketId?, digest })`（串行）：`ROLE_MARKET_REPOSITORY` 为空直接返回「注册表仓库未配置」，不调任何命令 → 重新做可发布检查（含 PR 标题与正文过闸门），重算的 digest 与传回的不一致就拒绝（「内容已变化，请重新检查」）→ mkdtemp 一个专属的空工作目录 `fynvra-role-publish-*`，之后所有 gh / git 命令的 cwd 都是它（Windows 找可执行文件先查 cwd，克隆内容不可信，绝不当 cwd）→ `gh --version`（没装提示安装）→ `gh auth status --hostname github.com`（没登录提示 `gh auth login`）→ `gh api user --jq .login`（按 GitHub 用户名规则校验）→ `gh repo view <上游> --json viewerPermission --jq .viewerPermission` 检查上游权限：结果为 `ADMIN` / `MAINTAIN` / `WRITE` 时走直推（跳过 fork 与 fork 校验，push 到 `https://github.com/<上游>.git`，`gh pr create` 用 `--head <分支>` 不带 owner 前缀）；其他结果或命令失败照旧 `gh repo fork <上游> --clone=false`（已存在也算成功）→ `gh repo view <login>/<仓库名> --json parent,nameWithOwner` 确认是上游的 fork（不是就报错、不推送），之后推到 fork 并用 `--head <login>:<分支>` → 另建克隆目录 `fynvra-role-clone-*`，`git clone -c core.symlinks=false --depth 1 https://github.com/<上游>.git <克隆目录>/repo`，之后经 `git -C` 操作 → `checkout -b role/<市场 id>-<版本>-<6 位 hex>`（随机后缀让同一版本重试不撞分支，不 force push；只留 `[A-Za-z0-9._/-]`，再经 `isValidBranchName`）→ lstat 逐级确认 `roles`、`roles/<id>`、`roles/<id>/skills` 是目录、`role.json` 是普通文件（有链接就报错）；上游已有 `roles/<id>/role.json` 且 `author` 不是登录名时停下（提示作为新角色发布）→ 删掉 `roles/<市场 id>/skills` 后写入 `role.json`（author 为 gh 登录名，再校验一次）与技能文件（复制前再确认是普通文件）→ `git add --all -- roles/<市场 id>` → 提交（关掉提交签名；经 execFile 的 env 显式设 `GIT_AUTHOR_*` / `GIT_COMMITTER_*` 为 `<login>` 与 `<login>@users.noreply.github.com`）→ `git -c credential.helper= -c "credential.helper=!gh auth git-credential" push <推送目标> HEAD:refs/heads/<分支>`（只借 gh 的凭据，helper 是常量字符串；失败重试 3 次）→ `gh pr create --repo <上游> --head <分支或 login:分支> --title --body`（不传 `--base`，用上游默认分支；PR 已存在时明确提示）（标题 `Add|Update role: <名称> <版本>`，正文是更新说明加 MCP 命令、插件来源、审批档位、工具策略、技能的审核摘要）→ 取出 PR 链接。工作目录与克隆目录在 finally 里删除。命令全部经 `rolePublishExec`（同编排 `nodeExec`：`execFile` 参数数组，不经 shell，关闭交互提示；多一个按命令追加的 env）。失败带错误码 `RolePublishErrorCode`（`notConfigured` `ghMissing` `ghLoggedOut` `contentChanged` `linkNotFound` `otherAuthor` `unsafeClone` `notFork` `prExists` `manifestInvalid` `notAFile`），PR 链接用 `pullRequestUrlOf` 解析；错误文本截短并抹掉 URL 里的凭据，日志不写命令输出。成功后把本机角色的 `market` 写成 `{ id, version }` 并广播 `roles:changed`（写回失败时仍返回 PR 链接并带 warning）。
    - IPC：`roles:market-publish-check`（`{ roleId }` → `RolePublishCheck { repositoryConfigured, name, market?, sameNameMarket?, issues, preview?, digest? }`）、`roles:market-publish`（`{ roleId, version, changelog ≤ 2000, asNew, linkMarketId?, digest }`，digest 为 64 位小写 hex → `{ ok: true, url, market, warning? }` 或 `{ ok: false, error, step?, code?, issues? }`）；检查结果里多 `digest?`。发布对话框挂在 `RolesSettings`（按角色 id），写回 market 导致编辑器重建时不卸载。入参 `unknown` 收窄、拒绝多余键；仓库地址与文件路径都由 Main 决定。
- Fynvra 插件（契约 v1.1；与上面的 PI 插件是两类，互不混用）：
  - 是什么：给 Fynvra 本身加功能（如官方 Telegram 连接器插件 `com.fynvra.telegram`）的插件。每个启用的插件在独立的 Electron `utilityProcess` 里常驻后台，只能经 Fynvra 开放的**宿主 API** 通过 Fynvra 做事；不挂角色、不进会话。插件进程拥有完整的 Node 能力，**没有操作系统级沙箱**：宿主 API 的权限只约束它「通过 Fynvra 做什么」，约束不了它直接读写文件或联网。因此只上架官方插件和经维护者审核的第三方插件：市场装 `tier: official` 或 `reviewed` 的 Fynvra 插件，`com.fynvra.*` 只留给官方；开发版（`!app.isPackaged`）可从本地目录安装用于调试。
  - 清单 `fynvra-plugin.json`：新增 `kind: "pi" | "fynvra"`（缺省 `pi`）。`kind: "fynvra"` 时必须有 `host: { main }`：包内相对 POSIX 路径（只含 `[A-Za-z0-9._/-]`，不以 `/` 开头，不含 `..`、反斜杠或空段），以 `.js` / `.mjs` 结尾的 ESM 文件，且解压 / 复制后确实是文件。`permissions` 按 kind 用不同词表过滤（未知值丢弃、去重）：`pi` 为 `network` `filesystem` `shell` `env` `model-keys`；`fynvra` 为 `notifications` `network` `workspaces` `ui` `bot`（连接器 API，§7.17）。清单其余字段同 PI 插件（`schemaVersion: 1`、`id`（市场 id 规则）、`name` 1–60、`version`）。
  - 索引：`plugins[]` 新增 `kind`（缺省 `pi`，其他值使该插件条目作废）；版本的 `permissions` 按所属插件的 kind 用上面的词表过滤。`kind: fynvra` 的插件 `tier` 可为 `official` 或 `reviewed`（第三方经维护者审核后以 reviewed 上架）；`legacy.*` 等 API 按 `com.fynvra.*` 的 id 授权，所以 id 以 `com.fynvra.` 开头但 `tier` 不是 `official` 的条目由 `parseMarketIndex` 丢弃（只丢这一项）。`MarketPluginView` 带 `kind`；`installed.pluginId` 是 kind 对应登记里的 id（`pi` → `plugins.json`，`fynvra` → `fynvra-plugins.json`）。
  - 存储：登记 `userData/fynvra-plugins.json` = `{ version: 1, plugins: [{ id, name, version, sha256?, tier?, source: 'market' | 'local', path, enabled, installedAt, permissions, revokedReason?, lastError?, sourcePath? }] }`（`id` 即清单 / 市场 id；`tier` 只有市场来源；`sourcePath` 只有本地来源），原子写；文件损坏时改名 `fynvra-plugins.json.corrupt-<时间戳>` 留底后按空登记继续，不合法的单条丢弃。包目录：副本根目录的同级目录 `fynvra-plugins/<目录>/`（目录名为 id，已存在时 `<id>-2` 等）。私有数据：`userData/fynvra-plugin-data/<id>/`（也是进程的 cwd）。密钥：`userData/fynvra-plugin-secrets.json`（`{ version: 1, plugins: { [id]: { [key]: value } } }`，权限 0600，按插件隔离，值经 `registerSecretSource('plugin:<id>')` 登记为已知密钥）。
  - 进程：Main 用 `utilityProcess.fork` 启动 `src/appPluginHost/index.ts`（不 import electron，`?modulePath` 单独构建，写法同 agent worker），`serviceName: fynvra-plugin-<id>`，`cwd` 为私有数据目录，环境变量只给白名单 `SystemRoot` `windir` `TEMP` `TMP` `PATH` `LANG` `TZ`（不带任何密钥，也不带代理；代理经 `net.proxyEnv()` 取）。stdout / stderr 按行进 Main 日志，规则同 `log`。
  - RPC（`process.parentPort`，消息类型见 `src/shared/types/appPlugins.ts`）：Main → 宿主 `init { pluginId, entryPath, dataDir }`、`deactivate`、`res { id, ok, result | error }`、`evt { event, payload }`、`call { id, name, args }`；宿主 → Main `activated`、`activate-failed { error }`、`req { id, method, params }`、`ret { id, ok, result | error }`。宿主收到 `init` 后组装 `api`（`api.pluginId`、`api.dataDir` 为私有数据目录的绝对路径），`await import(pathToFileURL(entryPath))` 并调用导出的 `activate(api)`；收到 `deactivate` 先调插件的 `deactivate?.()` 再退出。每条 `req` / `call` 带 id，默认 30 秒超时；Main 对每条 `req` 依次检查：单条消息 ≤ 1 MB、方法在白名单、具备方法要求的清单权限、入参从 `unknown` 收窄；未注册的 `call` 回错误；插件抛出的错误只把 message 传回去。
  - 生命周期：`agentHost.start()` 之后启动全部启用的插件；退出时（接在 quitGuard 的 shutdown 里）对每个插件发 `deactivate`，等 5 秒，到时强杀。状态 `starting` → `running`（收到 `activated`）；停用为 `stopped`；进程意外退出（含 `activate` 抛错）为 `crashed`，按 2 秒起翻倍、最长 60 秒退避重启；10 分钟内崩溃 3 次自动停用并写入 `lastError`。启用 / 停用立即生效（重新启用清掉 `lastError` 与崩溃计数）。登记或运行状态变化时广播 `appplugins:changed`。
  - 宿主 API（作者用的类型在 `src/shared/types/appPluginApi.ts`；Main 侧方法表 `services/appPlugins/api/index.ts` 汇总各模块，每个方法写明所需权限与入参收窄函数；H2 / H3 各加一个模块）：
    - 基础（`api/base.ts`）：`log(level, message)`（进 Main 日志，前缀 `[plugin:<id>]`，每插件每秒最多 100 行，超出丢弃并在下一秒记一行丢弃条数；输出前抹掉该插件自己的密钥）；`storage.read()` / `storage.write(value)`（JSON，存私有数据目录的 `storage.json`，原子写，≤ 5 MB）；`secrets.get(key)` / `secrets.set(key, value | null)`（key `[A-Za-z0-9_.-]{1,64}`，value ≤ 4 KB）；`notify({ title, body })`（需 `notifications`，遵守通知总开关与提示音）；`net.proxyEnv()`（需 `network`，只返回 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`）；`workspaces.list()`（需 `workspaces`，只返回 `{ id, name, git }`，不返回路径）。
    - 宿主事件 `on(event, handler)`、宿主调插件 `handle(name, handler)`：给后续模块用（如 `ui.action`、`bots.reply`）。
  - UI 描述 v1（H2）：插件调 `ui.render(schema)`（需 `ui`）。Main 校验：总大小 ≤ 256 KB、限制嵌套深度与字段长度、id 只允许 `[A-Za-z0-9_.-]`；通过后交给 Renderer 用 Fynvra 自己的组件渲染，插件代码不进 Renderer。组件：`section { title, children }`；`text { text, tone? }`（纯文本，保留换行，不解析 HTML / Markdown）；`keyValue { items: [{ label, value }] }`；`field { id, label, kind: text | password | number | toggle | select, value?, placeholder?, options?, min?, max?, action? }`（带 `action` 时失焦、回车或改动后立即提交；不带时只在本地输入，值随同一行按钮的 action 一起发出；密码框不回显插件传来的值）；`button { label, action, tone?, confirm? }`；`list { empty?, items: [{ key, title, subtitle?, badges?, body?, link?, controls? }] }`（`link` 只接受 https，由 Main 交给系统浏览器打开）。用户操作时 Renderer 把 `{ action, itemKey?, values }` 传给 Main，Main 调插件的 `ui.action`，插件处理完重新 `render`。
  - 旧的渠道 API（`channel.*`）、`channel` 权限、渠道归属文件 `fynvra-plugin-sessions.json` 与干净检出已删除；连接器插件改用 `bots.*`（§7.17）。清单还声明 `channel` 权限的旧版插件：本地安装报清单错误 `channel-permission-retired`；已安装的启动前就被停用，`lastError` 写明「请求了已删除的 channel 权限，请更新到使用 bots API 的版本」，Fynvra 本身照常运行。  - 旧数据迁移（H4a，`api/legacy.ts`）：只对 `com.fynvra.telegram` 开放，其他插件调用报 `method not allowed: <方法名>`（与方法不存在相同，调用者检查先于入参校验）；入参只接受无参数或 `{}`。`legacy.telegramData()` → 读 `userData/telegram.json`：不存在为 `null`，超过 1 MB 报 `legacy data too large`，不是合法 JSON 报 `legacy data unreadable`，否则原样返回解析出的对象（含明文 token，只作为返回值交给该插件，不进日志与错误信息；字段由插件按旧格式收窄）。`legacy.telegramMigrated()` → `null`：文件不在时直接返回（幂等）；否则改名为 `telegram.json.migrated-<epoch ms>`。插件侧为 `api.legacy.telegramData(): Promise<unknown | null>` / `api.legacy.telegramMigrated(): Promise<void>`。
  - 市场分流（`market.ts`）：`kind: fynvra` 的安装沿用 `stagePackage` 下载、校验、解压，另校验清单 `kind` 为 `fynvra`、`host.main` 合法且是文件；装进 `fynvra-plugins/`，登记 `source: 'market'`、权限取索引里的版本权限，装完立即启用并启动。更新：停进程 → `swapCopyDir` 换目录（失败还原）→ 更新登记并清掉撤回原因 → 启用的重新启动。撤回：规则同 PI 插件（停用、写原因、发通知、只处理一次；取消撤回只清原因）。PI 插件的行为不变（清单写了与索引不一致的 `kind` 时拒绝）。
  - 开发版本地安装：只在 `!app.isPackaged` 时可用。Main 弹框选目录，校验清单（`kind: fynvra`、`host.main`、`id`），复制规则同本地 PI 插件（符号链接、200 MB / 2 万文件上限、来源与根目录互相包含时拒绝），登记 `source: 'local'`、权限取清单，装完启用；同 id 已登记时拒绝。「从源目录重新复制」：重新校验清单（id 须相同）→ 停进程 → 换目录 → 启用的重新启动。
  - IPC（领域 `appPlugins`；入参 `unknown` 收窄、拒绝多余键，Renderer 只传 id；安装 / 更新 / 删除 / 复制与 PI 插件操作共用同一条串行队列，排队依次执行，不再返回 `busy`）：`appplugins:list`（无参数或 `{}` → `{ plugins: AppPluginView[] }`）、`appplugins:toggle`（`{ id, enabled }` → `{ plugin }`）、`appplugins:remove`（`{ id }`：停进程 → 删包目录与私有数据 → 删它的密钥 → 删登记）、`appplugins:update`（`{ id }`，走市场更新，仅 market 来源）、`appplugins:add-local-dev`（无参数或 `{}`；正式版返回错误）、`appplugins:recopy`（`{ id }`，仅 local 来源）、`appplugins:readme`（`{ id }` → `PluginReadmeResult`）；推送 `appplugins:changed`。两个 readme 通道（`plugins:readme` 与 `appplugins:readme`）都按登记的 `path` 由 `services/plugins/pluginReadme.ts` 只读读取：path 不是目录（单文件插件）或目录里没有文件名不区分大小写为 `readme.md` 的条目时返回 `{ ok: false, code: 'none' }`；README 用 lstat 判定，符号链接拒绝（`failed`），超过 256 KB 返回 `too-large`、不读内容；不执行插件代码，错误只带错误码、不带本机路径；非法入参 `invalid`，未知 id `not-found`。成功为 `{ ok: true, text }`。PI 插件没有 README 且来自市场时，Renderer 退回 `plugins:market-readme`（已装版本）。README 图片走 `plugins:readme-image`（领域 `plugins`，`{ source, src }` → `{ ok: true, dataUrl } | { ok: false, code }`；`source` 为 `{ kind: 'fynvra' | 'pi', id }` 或 `{ kind: 'market', pluginId, version }`，`src` ≤ 2048 字符，多余键拒绝）：三个 README 通道成功返回时 Main 把文本记进内存 LRU（按 source，最多 20 份、10 分钟），`src` 必须原样出现在该文本里（已装 PI 插件也可对上其市场版本的 README），否则 `not-in-readme`，因此不能当通用下载接口。相对路径只用于 fynvra / pi：先 percent-decode，拒绝绝对路径、盘符、`..`、反斜杠、`~`、冒号、空段、查询串与锚点，realpath 须在插件目录 realpath 之内，lstat 须为普通文件（不跟随符号链接），≤ 2 MB。https 复用 agent-runtime `tools/web/transport.ts` 的 `fetchPage`（内网 / 回环拦截、每一跳地址检查、代理与 `freshCommandEnvironment` 一致、不带 Cookie 与凭据），限定每一跳都是 https、最多 3 次重定向、10 秒、2 MB（超过即停止读取）；Content-Type 只接受 png / jpeg / gif / webp / svg+xml。两种来源都按文件头再校验位图类型，svg 须以 `<svg` 或 `<?xml` 开头且 ≤ 512 KB；错误只带错误码。走代理时 DNS 由代理解析，只能本地预检，DNS 重绑定有残余风险。Renderer 侧 README 用 `Markdown html` 渲染：`rehype-raw` → `rehype-sanitize`（`defaultSchema` 去掉 `source`、src 另允许 `data:`、strip 脚本 / 样式 / 内嵌框 / 表单等），聊天不开启；CSP 不变，图片只以 data URL 显示（`data:` 只认四种位图），同一份 README 最多加载 40 张、并发 4 个，结果按 source + src 缓存。`AppPluginView { id, name, version, tier: 'official' | 'reviewed' | null, source: 'market' | 'local', enabled, status: 'starting' | 'running' | 'stopped' | 'crashed', lastError?, permissions, revokedReason? }`（不含路径）。
  - 安全边界：插件进程以用户权限运行，没有系统级沙箱；宿主 API 的白名单、权限检查与入参收窄只约束「通过 Fynvra 做什么」。环境变量不带密钥与代理；`workspaces.list` 不给路径；密钥按插件隔离且登记为已知密钥，日志输出前抹掉；登记、包目录与私有数据的写和删只在各自根目录内，路径只由 Main 决定。
- 明确不做：自动更新、在 Renderer 里运行插件代码（Fynvra 插件只有声明式设置页）、操作系统级沙箱、第三方（非官方）Fynvra 插件、Fynvra 插件挂角色、项目级 `.pi` 包、资源筛选。

### 7.13 工作流

工作流是由角色节点组成的有向无环图：每个节点做什么、由哪个角色执行、依赖哪些上游节点。分阶段落地：W1 模型 / 校验 / 迁移 / 本契约，W2 并行执行引擎，W3 画布编辑器，W4 任务进度图。

- 模型与校验（core，`parseWorkflow`，不抛异常，拒绝多余键，`null` 视同缺省）：
  - 节点沿用 `WorkflowStep`（§4），新增 `needs: string[]`（上游 id，归一化输出总是带上）与可选 `position: { x, y }`（有限数，绝对值 ≤ 100000，缺省时界面自动排版）。
  - 节点数 1–20；节点 id 在工作流内唯一；`needs` 只能引用已存在的节点，不能重复，不能指向自己；整张图不能有环，错误信息按依赖方向列出环上的节点（如 `a → b → c → a`）。
  - `onFail` 只能是节点自身或它的祖先（经 `needs` 可传递到达的上游）。
  - 输出的 `steps` 按稳定拓扑序排列（Kahn，同时可选的节点按原输入顺序取）。
  - 兼容旧数据：输入里没有任何节点带 `needs` 时，按列表顺序转成线性链（第 i 个依赖第 i-1 个，第一个为 `[]`）；只要有一个节点带 `needs`，缺 `needs` 的节点视为起点 `[]`。旧任务快照（`Task.workflow.steps` 无 `needs`）读入时按同样规则补齐。
  - 图工具（core 纯函数，W2 / W3 / W4 共用）：`workflowTopologicalOrder(steps) → steps[] | undefined`（有环为 undefined）、`findWorkflowCycle(steps) → id[] | undefined`、`workflowParents` / `workflowChildren(steps, id) → id[]`、`workflowAncestors` / `workflowDescendants(steps, id) → Set<id>`（不含自身）、`workflowRoots` / `workflowSinks(steps) → id[]`、`workflowLevels(steps) → id[][] | undefined`（最长路径分层）、`summarizeWorkflow(steps, label?) → string`。
  - 文字摘要：每层的每个节点恰好依赖上一层全部节点时按层写成 `开发 → (测试 ‖ 安全审查) → 验收`（同层用 ` ‖ ` 并列，只有一层时不加括号）；否则按拓扑序逐个列出 `开发; 测试 ← 开发; 验收 ← 测试 + 安全审查`。
- 派发：`dispatch_task` 可选 `workflow`（id，或不区分大小写的名称），与 `role` 互斥（同时给返回错误）。主 agent 会话的 spawn spec 带工作流清单（id、名称、说明、各节点名称 + 角色、`summary` 文字摘要，节点标签为 `名称 [角色]`），工具描述与 orchestrator 提示词显示摘要；用户说“用某工作流做某事”时传 `workflow`。清单只是 spawn 时的快照：`workflow` 参数始终存在（清单为空时描述说明可传之后新建的工作流），会话开始后新建的工作流按 id 或名称同样能派发。用户消息里的约定（orchestrator 提示词始终包含）：`/名称` 或 `/「名称」` 指定工作流（传 `workflow`、不传 `role`），`@名称` 或 `@「名称」` 指定角色（传 `role`，多个 `@` 各派一个任务）；名称不区分大小写，id 也可；对不上任何工作流 / 角色的 `/...`（如路径）、`@...`（如邮箱）按普通文本；明显是指令但名称未知时原样传入，Main 报未知后再问用户；这是用户的明确指令，优先于主 agent 自选角色。Main 派发时以注册表为准：工作流不存在、节点角色不存在或是编排类角色则返回错误；成功则把定义快照进 `Task.workflow`。之后编辑工作流不影响已派发的任务。
- 执行语义（W2，Main `workflowEngine.ts`；调度决定是 core 的纯函数 `planWorkflow`）：
  - 运行时状态（`Task.workflow`）：`nodes[]`（与 `steps` 一一对应：`status` 为 waiting / assigning（已就绪、等编排者分配）/ running / passed / failed / cancelled，本轮的分工 `parts[]`、待用的 `feedback`、失败原因 `failure`）。每一份 `TaskWorkflowPart`：编排者给的 `title` / `spec`（自动分配时为空串）、`status`（waiting / running / passed / failed / cancelled）、`dispatchId`、`placement`（integration 或 isolated）、隔离份的 `worktreeId` 与 `merged`、`failure`。节点在各份都通过并合回后才记 passed；各份都结束（通过的已合回）且有份失败时记 failed，`failure` 先列出哪几份失败再逐份给原因。`launches[]`（启动意图：节点 + `part` 下标 + 预分配的 dispatchId + placement + 已建的 worktree）、`worktreeId`（集成 worktree）、`rounds`、按节点 id（多份时加 `part`）记录的 `history`。`Dispatch` 带 `nodeId`，多份分工时再带 `part`（非负整数，缺省视为 0）；store 按 `(nodeId, part)` 保证同一份最多一个未结算尝试。旧快照由 `isTaskWorkflow` 就地转换：W1（`step` 下标 + 单个 `pending`）先转成按节点的状态（当前步之前的节点通过、当前步运行中，引擎加载时按最近一次尝试补上 dispatch 与集成 worktree；pending 转为等待节点上的反馈）；没有分工字段的节点（W2）把节点上的 dispatchId / placement / worktreeId / merged 搬进唯一的一份，按单人节点处理（通过待合并的记为 running、那份待合并；有启动意图的等待节点记为 running、那份等待启动，意图补 `part: 0`）。
  - 调度：节点的所有上游都通过（并已合回集成 worktree）后就绪。就绪节点不直接启动：先落库为 assigning，再给派发该任务的编排者投一条 escalation（subject `workflow node awaiting assignment`，正文含工作流名、节点名、角色、节点说明、已完成上游节点的摘要、退回反馈与 `task_id` / `node_id`），编排者像对 worker 问题一样被唤醒，`wait_for_workers` 收到它也提前返回。编排者用 `assign_workflow_node` 给出分工（见下）后节点进入 running，各份待启动。派发该任务的编排者会话已不存在（`sessionFailure` 有证据）时，就绪与等待分配的节点按单人自动分配（一份，标题说明为空，任务书与原工作流一致）。并行节点数与每个节点的份数都不设上限；已分配的份按拓扑序一起启动。每个任务一个串行的推进循环：处理等待分配的节点（编排者不在则自动分配、本进程未通知过则重新通知）→ 落实启动意图 → 合并通过的隔离份 → `planWorkflow`（交给编排者 / 启动 / 等待 / 退回 / 结束）。
  - 隔离（git 工作区）：任务派发时建集成 worktree（分支 `fynvra/<slug>`）。节点只有一份、且没有其他份在运行 / 待启动 / 待合并、没有其他节点就绪或等待分配时，直接在集成 worktree 里运行（线性工作流每个节点只给一份时因此与串行引擎完全一致：同一 worktree，上一步会话空闲后释放再启动下一步，没有额外合并）；其余各份各自从集成分支当前 HEAD 分出 worktree，分支 `fynvra/<任务 slug>-<节点 id>`（多份时 `-<序号>`，从 1 开始）。由此集成 worktree 里任何时刻最多一个 worker。
  - 汇合合并：隔离份通过后记 `merged: false`；引擎等它的会话空闲并释放，它的 worktree 有未提交改动则这一份失败；否则在集成 worktree 里 `git merge --no-ff --no-edit <分支>`（不 rebase；先用 `git merge-base --is-ancestor` 判断已合并则跳过，保证幂等），串行进行；集成 worktree 里有 worker 时不合并。冲突时 abort，这一份失败、冲突文件列表作为原因。合并后先记 `merged: true` 再删它的 worktree 与分支。
  - 普通目录（vcs 为 none，in-place 模式）：不隔离，按拓扑序一次只把一个节点交给编排者，多份时按顺序一次只跑一份。
  - 失败（报告 failed、合并冲突 / 未提交改动、启动失败、会话确定已失败）：任一份失败，节点就失败；等它的其他份都结束、通过的份照常合回后节点才记 failed。有失败节点时不再启动新的份，等运行中的份结束、期间通过的份照常合并后汇总。已经合回的份，其提交保留在集成分支里。每个失败节点都设置了 `onFail` 且 `rounds < maxRounds` → 退回到这些目标中拓扑序最靠前的那个，`rounds + 1`，把该目标及其所有后代重置为等待（不在其下的失败节点及其后代也重置，带上各自的问题），其他已通过的节点保留；各失败节点的名称与总结合并作为目标的反馈；失败节点各份的 worktree 随之删除；重置的节点重新就绪时再交给编排者并带上反馈，编排者可以重新拆分（如只派人修失败的部分）。否则整个任务记 `failed`，发 worker_done(failed)，正文含各节点状态与历程（失败节点的 worktree 保留，到 reject_work / abandon 时清理）。派发 / reject_work 启动首批节点失败时工具直接返回错误、任务回到原状。
  - 成功：全部节点通过且合并完成后任务进入 `in-review`，发 worker_done(succeeded)：正文含图摘要、各节点状态与历程，改动文件取各节点并集。worker_done 的 dispatch（代表 dispatch）作用于集成 worktree：任务最后一次尝试就在集成 worktree（或普通目录）里时用它；否则（如末尾是并行节点、或整个工作流都没有节点在集成 worktree 里跑过）补一条已结算的汇总 Dispatch：`worktreeId` / `branch` 指向集成 worktree，`outcome` 为工作流结果，`summary` 汇总各节点，`filesModified` 为并集，`workerSessionId` 沿用最近结算节点的会话。它是该任务最新的 dispatch，`review_diff` / `run_checks` / `merge_worktree` / `cleanup_worktree` / `reject_work` 按现有规则作用于集成 worktree。
  - `reject_work`（in-review 或 failed，现有保护条件不变）：清理遗留的节点 worktree、确认旧的分配通知，从起点节点开始整图重跑，全部节点重置为等待，反馈写进起点节点（随分配通知与任务书送达），`rounds` 归零、历史保留；起点节点等待分配时结果里没有新的 dispatch_id。
  - abandon（`cleanup_worktree { abandon: true }`，可传任一运行中的份或代表 dispatch）：所有进行中的尝试按 failed 结算、运行中与等待分配的节点及未结束的份记为 cancelled、启动意图清空、分配通知确认；停掉所有份的会话，清理所有份的 worktree / 分支与集成 worktree。还没有任何 dispatch 的工作流任务（如第一个节点还在等待分配）用 `cleanup_worktree { task_id, abandon: true }` 放弃：`task_id` 与 `dispatch_id` 二选一，只支持 `abandon: true`，对有 dispatch 的任务或非工作流任务一律拒绝并提示改用 `dispatch_id`（agent-runtime 与 Main 都做收窄）。
  - 崩溃恢复：就绪节点先落库 assigning 再投通知；先写启动意图（含预分配的 dispatchId）再建 worktree（建好即写进意图）、再起会话，会话起来后同步落库 Dispatch 与这一份 running。服务加载 / 对账时推进所有 in-progress 的工作流任务：等待分配的节点在本进程里没通知过（如重启后）就重新通知（还有未确认的同一通知时不重复投），编排者已不在则按单人自动分配；意图里的 dispatch 已存在则只补状态、不重复启动，否则复用已建的 worktree 重新启动；通过未合并的份补做合并（幂等）；全部结束却未汇总的补做汇总。运行中的份的会话确定已失败时（`sessionFailure`）这一份按 failed 结算；对账逐个检查任务的全部未结算尝试（并行的份各一个），不属于运行中的份或待启动意图的孤儿尝试会话已死时只结算它自己。abandon / reject_work 重跑前结算任务全部未结算尝试、停掉全部会话。
- 分配工具 `assign_workflow_node { task_id | dispatch_id, node_id, parts: [{ title, spec }] }`：`task_id` 与任务任一 `dispatch_id` 二选一；`parts` 至少 1 份、不设上限，每份标题与说明非空，标题长度同 dispatch_task 的 title（≤ 120）；入参在 agent-runtime 与 Main 两边收窄、拒绝多余键。只有派发该任务的编排者会话（任务属于它的 Run）能分配，且节点必须是 assigning。分配后确认该节点的通知、推进到本轮结束，返回含各份 dispatch_id 的节点进度。每份启动一个该节点角色的 worker。
- 任务书：原 spec + 「工作流 X · 节点 <名称>」+ 本节点说明 + 判定契约（通过 → `report_done succeeded`；发现需要退回的问题 → `failed`，summary 写清问题与复现）+ 编排者给这一份的说明（「Your part (i/n): 标题」与负责范围、归属文件；自动分配的一份没有这段）+ 已完成上游节点的摘要（多份时逐份）/ 退回反馈。
- 编排工具显示：`list_workers` / `dispatch_task` / `assign_workflow_node` 对工作流任务显示工作流名、图摘要、回退次数 `r/max`，每个节点一行（状态 waiting / awaiting assignment / starting / running / merging / passed / failed / cancelled、名称、角色、node_id、单份时的 dispatch_id 与是否在自己的 worktree），多份时节点行下面每份一行（状态、标题、dispatch_id）；运行中不再单列任务级 dispatch，结束后单列代表 dispatch；`dispatch_task` 在起点节点等待分配时不返回 dispatch；`wait_for_workers` 把整体未结束的工作流任务算作仍在运行；`send_to_worker` / `read_worker_output` 接受任一份的 dispatch；`ask_coordinator` 转给主 agent 的问题带上工作流名、节点名和（多份时）份序号与标题；工具说明与提示词里的工作流显示成图的文字摘要。orchestrator 提示词只在工具表加 `assign_workflow_node` 一条、在工作流段落加一句节点就绪通知与分配的说明，不改通用工作模式。
- 设置页（W3）「设置 → 工作流」：
  - 画布编辑器：`@xyflow/react` 画布 + `@dagrejs/dagre` 自动排版。节点卡片显示名称、角色和说明首行；从节点拖出连线建立依赖（写进下游的 `needs`），会形成环的连线被拒绝；删除连线 / 节点时同步更新 `needs` 与失效的 `onFail`；拖动节点写 `position`。
  - 侧栏编辑选中节点：名称、角色下拉（排除编排类角色）、说明、失败退回目标（只列自身与祖先）。失败退回在画布上用红色虚线从节点指向目标。
  - 其他：自动排版、三个预设模板（空白、线性「开发 → 测试 → 审核」、并行「开发 → (测试 ‖ 安全审查) → 验收」）、工作流名称 / 说明 / 回退上限；列表页使用卡片网格（复用 `PluginGrid` / `PluginCard`），显示名称、说明、节点数与流程摘要，点卡片进入编辑。保存仍走 `workflows:save`，由 Main 用 `parseWorkflow` 校验。
  - 公共组件：可复用的 `WorkflowGraph`，分只读与可编辑两种模式，W4 复用只读模式。
- 任务进度图（W4）：编排面板里工作流任务显示只读流程图，按节点状态着色（等待 / 运行中 / 通过 / 失败；图组件没有「待分配」，按等待着色），点击节点查看对应 worker 的输出（多份时是运行中的那一份）。图下的节点详情显示待分配、分工份数与每一份的标题和状态，可逐份切换查看输出；整体状态、任务列表与抽屉的进度行显示「待分配」和多份节点的完成份数，历史条目带份序号。
- 所属层与必改文件：
  - core：`Workflow` / `WorkflowStep` / `Task.workflow` 类型、`parseWorkflow` 与图工具；编排状态与任务书渲染的工作流推进。
  - Main：工作流注册表服务；编排服务的调度、合并与恢复；主 agent spawn spec 带工作流清单与摘要。
  - IPC（领域 `workflows`）：`workflows:list`、`workflows:save`（整份 Workflow，新建或替换）、`workflows:remove`（id）。保存只校验结构，角色是否存在在派发时检查（设置页对不存在 / 编排类角色给出提示）。
  - agent-runtime：`dispatch_task` 的 `workflow` 参数与互斥校验、工具描述与 orchestrator 提示词。
  - Renderer：「设置 → 工作流」画布编辑器、编排面板的进度图与历史、中英文案。
- 持久化：`userData/workflows.json` = `{ version: 1, workflows: Workflow[] }`（≤ 50 个），原子写。版本号不变：旧条目（无 `needs`）读入时由 `parseWorkflow` 转成线性链，下次保存整份写成新形状。任务里的快照与推进状态随编排快照 `userData/orchestration/<workspaceId>.json` 保存。
- 安全边界：入参 `unknown` 收窄、拒绝多余键；编排类角色不能当节点角色；节点数、回退次数有上限，并行节点数与每个节点的分工份数不设上限（由派发该任务的编排者决定），历史与摘要有界；只有派发该任务的编排者会话能分配它的节点；各节点 worker 的工具、审批和验收合并规则与普通派发相同。
- 明确不做：条件分支（除 `onFail` 外）、跨任务工作流、节点级模型覆盖、内置测试 / 审核角色、子图与循环。

### 7.14 连接器插件用的核心底座

- 行为差异：旧的渠道档位（`triage` 分诊、`restricted` 受限值班）、`channel.*` API、干净检出、受限协调者（公开基线、只走 PR、`run_checks` 白名单与环境变量白名单）、`triage_report` 都已删除。飞书 / Telegram 等插件只当连接器：调 `bots.inbound`、处理 `bots.reply`、上报 `bots.status`（§7.17），群消息由接入的 Bot 的 group 档位会话处理（§5、§7.17 护栏）。
- 旧会话：`sessions.json` 里 `profile: 'triage' | 'restricted'` 的记录照常读出（不改写、不丢弃，审批档位仍规范成 supervised），桌面端可打开、查看历史、归档、删除；输入区只读，显示「旧的分诊 / 值班会话已停用，只能查看」，会话忙时只留「停止」。Main 拒绝 prompt / steer 与启动（`buildSpec`），spawn spec 只接受 `group`。
- 仍在用的底座：
  - **出站过滤** `src/main/services/secrets/`（Bot 回复与推送闸门共用）：已知密钥精确匹配（`providers.json` 的 key、MCP env 的值、名字像 KEY / TOKEN / SECRET / PASSWORD 的环境变量值）；常见格式（私钥块、`sk-`、`ghp_`、`github_pat_`、`AKIA`、Telegram bot token `<数字>:<35 位>`）；本机路径、用户名、主机名替换（`collectLocalInfo`，`channels/localInfo.ts`）。密钥命中整条拒绝，不做部分打码。
  - **连接器附件**（`src/main/services/channels/attachments.ts`，`bots.inbound` 用，Bot 服务调用）：每次最多 20 个，超出整次拒绝。插件先把文件写到私有数据目录的 `attachments/` 下（宿主 API `api.dataDir` 给出该目录的绝对路径）；`file` 只允许 `[A-Za-z0-9._-]`、≤ 128 字符、不含 `..`，不合法整次拒绝；`name` 是显示用原始文件名（≤ 200 字符，去掉路径部分与控制字符，只用于扩展名判断与 `<file name>`）。核心只读 `realpath(dataDir)/attachments/` 内的普通文件：符号链接、目录、解析后越界（含 `attachments` 本身是链接）、打开后 inode 变化的一律 `unreadable`。格式与上限同输入框（`src/shared/types/chat.ts` 的 `MAX_CHAT_*`，文档抽取规则在 `src/shared/chatFileText.ts`，与 Renderer 共用）：按魔数识别的 PNG / JPEG / GIF / WebP 原样作为 images；其余按扩展名 + 魔数抽成纯文本（文本、PDF、docx、xlsx）。附件来自公开群，属不可信输入：图片只在 Main 做魔数识别；其余文件（文本解码与 PDF / docx / xlsx 抽取）在独立的 Electron `utilityProcess` 里处理（`docIsolation.ts`；入口 `attachmentParser.ts` 经 electron-vite `?modulePath` 单独构建，由 `parserProcess.ts` fork；抽取器在 `extractors.ts`）。不用 worker_threads：解压炸弹的内存是 ArrayBuffer，不受 V8 堆上限约束且与 Main 同进程。每个文件 fork 一个新进程（`serviceName: fynvra-attachment-parser`，`cwd` 为系统临时目录，`--max-old-space-size=512`），环境变量只给白名单（复用 `appPlugins/runtime.ts` 的 `pickPluginEnv`，绝不带 Main 的完整环境），用完即 kill；内存看门狗每 250 ms 用 `app.getAppMetrics()` 按 pid 查子进程内存（`workingSetSize` 与 Windows 的 `privateBytes` 取大），超过 1 GB 立即 kill；单文件硬超时 15 秒，到时 kill；全进程串行（同一时刻最多一个解析，多插件、多次调用共用一个队列）；整次的附件处理总预算 20 秒（短于插件 RPC 的 30 秒超时，避免插件误判失败重试导致重复投递），用完后剩余附件不再处理，排队等不到轮次的也放弃；超时、内存超限、崩溃、异常退出、预算用完一律记 `unreadable`，Main 不受影响。docx / xlsx 交给解析器前先在 Main 用 `fflate/browser` 的 `unzipSync` + filter 只读中央目录：声明的解压后总大小超过 64 MB 或条目数超过 10000 记 `size`（声明值可伪造，兜底仍是子进程的内存看门狗与超时）。子进程内 PDF 用 `pdfjs-dist/legacy/build/pdf.min.mjs` 只抽文字（先 import `pdf.worker.min.mjs` 走 fake worker，不再另起线程；`disableFontFace`、`useSystemFonts: false`、`useWasm: false`、`isEvalSupported: false`；用 .min 是因为未压缩版有局部 `const require`），docx 用 mammoth，xlsx 先 `fflate/browser` 解压重打包再交给 `read-excel-file/universal`（Main 构建——含子进程入口产物——把依赖里的裸 `fflate` 别名到 `fflate/browser`）。超过张数 / 单张 / 合计字节或文件数的那一个记 `size`，其余失败记 `unsupported` / `empty` / `unreadable`，都进 `rejected`。文档文字合计超过 20 万字符的那一个不再拒绝：Main 把抽出的文字（UTF-8）存成该会话的只读副本（同输入框，见 §9.2 `ChatFile`），正文里该文件的块只放路径说明，说明不计入内联合计；副本保存失败或 UTF-8 超过 32 MiB 时仍记 `size`。
    - 正文：文档按 `appendChatFiles` 的块格式与转义拼成 `<file name="…">` 块，整段包进 `<untrusted-content source="attachment">…</untrusted-content>` 接在消息正文 **之后**（空一行），块内的 `</untrusted-content` 转成 `<\/untrusted-content`。核心不删附件文件，由插件清理。
  - 档位会话的附件副本：超过内联上限的文档存成会话的只读副本（`<userData>/session-attachments/<sessionId>/`），档位会话的 read / grep / find / ls 可以读这个目录（唯一例外的工作目录外路径，按真实路径判定），写入一律拒绝。由 `SessionAttachments.prune(sessionId)` 清理：只看会话目录第一层的普通文件（`lstat`，不跟随符号链接、不进子目录），先删修改时间超过 `CHANNEL_COPY_MAX_AGE_MS`（7 天）的，总大小仍超过 `CHANNEL_COPY_MAX_BYTES`（512 MiB）时按修改时间从旧到新删到不超限，删空了连目录一起删；永不抛异常，出错只记 warn。触发：Bot 存完副本后对该会话调用一次；Main 启动（会话记录加载后）对所有带 `profile` 的会话执行一次，之后每 6 小时一次（`setInterval` + `unref`，`will-quit` 时清掉）。普通会话的副本不清理，随会话删除。
  - **推送闸门与 `open_pull_request`**：见 §6。
  - **旧数据迁移**：§7.12 `legacy.telegramData` / `legacy.telegramMigrated`，供没迁移过的用户装插件时导入旧 `userData/telegram.json`。
- 剩余风险：密钥检测会漏；限制由 Fynvra 工具闸门执行，不是操作系统级沙箱；插件本身以用户权限运行（§7.12），所以只上架官方插件和经维护者审核的第三方插件（reviewed），`com.fynvra.*` 只留给官方。
### 7.15 项目记忆

跨会话、多 agent 共用的长期记忆，由 Fynvra 自建：只有 Main 读写本机 SQLite，agent 经工具 → `host-invoke` 调 Main。与 Magic Context（自带 memory 始终关闭，§7.8）和会话压缩策略分开。

- 任务验收和普通对话都不自动发起记忆请求。记忆由当前对话的 `project_memory_write` 工具调用产生；只有有界定期维护会额外请求当前普通对话所选模型。

#### 存储

- 文件 `userData/memory/memory.db`（`node:sqlite` 的 `DatabaseSync`），只有 Main 打开，agent 进程和 Renderer 都不碰。打开时设 `journal_mode=WAL`、`synchronous=NORMAL`、`secure_delete=ON`、`busy_timeout=2000`。
- v1 → v2 在事务中一次性删除所有旧记忆（含手工、固定和非活跃条目）、旧任务提炼作业和游标；保留工作区映射，不修改会话、任务或配置历史。成功后截断 WAL，新条目重开不受影响。v3 → v4 在事务中无损重建 `memories` 表及索引，扩展 `category` CHECK 约束以支持 `profile`，完整保留已有记忆数据与 ID。版本高于代码所知时视为打不开。
- 库损坏（打开或迁移报 `SQLITE_CORRUPT` / `SQLITE_NOTADB`）：把库文件（连同 `-wal` / `-shm`）改名为 `memory.db.corrupt-<时间戳>`，新建空库并记日志。其他原因打不开：记忆服务进入不可用状态，会话照常启动（不注入、不注册工具），记忆 IPC 返回可读错误，维护跳过。
- 表 `memories`：
  - `id INTEGER PRIMARY KEY AUTOINCREMENT`、`project_key TEXT NOT NULL`、`category TEXT NOT NULL`（`profile` / `rule` / `workflow` / `pitfall` / `architecture` / `reference`，CHECK 约束）、`content TEXT NOT NULL`（≤ 500 字，已去密钥；自动写入 ≤ 360 字）、`content_hash TEXT NOT NULL`（归一化后的 sha256：NFKC → 转小写 → 合并空白 → 去掉句末标点）。
  - `status`（`active` / `disabled` / `expired`）、`pinned INTEGER 0|1`（1 = 永不过期）、`source_kind`（新写入只用 `user` / `agent`）。
  - 出处：`source_session_id`、`source_task_id`、`source_workspace_id`、`source_title`、`evidence`（显示用户原话或已验证的消息 / 任务定位，≤ 300 字）、`files`（≤ 10 个仓库相对路径）。
  - 时间与使用（毫秒）：`created_at`、`updated_at`、`last_used_at`、`use_count`；`flagged_at` / `flag_note` / `flagged_by_session`（worker 报告可能过时）；`disabled_reason`、`status_changed_at`、`promoted_at`（第二期用）。
  - `UNIQUE(project_key, content_hash)`，索引 `(project_key, status)`。
- 表 `workspace_projects(workspace_id PRIMARY KEY, project_key, resolved_at)`：工作区 → 项目标识缓存。
- `memory_candidates` 表在 v4 保留表结构以兼容历史库（定期清理遗留记录），自动写入已取消两阶段候选门槛，不再依赖该表等待二次提及。v3 增加 `consolidated_into` 以关联可恢复原文，不再清空正式记忆。
- `memory_maintenance` 持久化归并批次指纹以及项目和整机请求预算。
- 每项目最多 500 条正式记忆（含所有状态）。
- 大段文本不进 `settings.json`；不上云。Magic 的 `memories` 表不读、不迁移。

#### 项目标识

- git 工作区：`git rev-list --max-parents=0 HEAD`（execFile、有超时），结果排序后取第一个，记为 `git:<sha>` 并写入 `workspace_projects`。同一仓库的 worktree 与 clone 因此共用一份；fork 共用、浅克隆可能不同（已知局限）。
- 解析失败时沿用缓存；从未成功过才退到 dir 标识，且这种退化的 dir 标识不缓存。
- 非 git 目录（`vcs: 'none'`，含按普通目录挂入的仓库子目录）：`dir:<真实路径的 sha256 前 16 位 hex>`；Windows 上计算前转小写、统一为 `/`。
- dir → git 换键：缓存是 `dir:` 而新解析得到 `git:`（如一键初始化 git），且旧键没有别的工作区在用时，在一个事务里 `UPDATE memories SET project_key=<新>` 并更新缓存；内容哈希冲突的旧条目丢弃。旧键仍被共用时不换键。
- 会话一律按会话记录里的 `workspaceId` 查标识，不看 cwd（worker 的 worktree 天然与主检出共用）。`sharedWithWorkspaceIds` = 同一 `project_key` 的其他工作区。
- **Bot 专属记忆**：桌面 Bot 会话（`session.bot` 有值且无 `bot.chat`、无 `profile`）不读写会话所在工作区的项目记忆，而是按该 Bot 的私有工作区（`<userData>/bots/<botId>/`，`hidden: true, botId`，需要时由 Main 懒创建）隔离记忆（`agentHost` 的 `memorySpecFor`、记忆宿主 `caller.workspaceId` 与 IPC 证据/历史范围同步映射）；不同 Bot 之间互不干扰，全局记忆不变，群会话（`profile: 'group'`）仍完全不带记忆与历史工具。

#### 工具与宿主（agent-runtime）

```ts
type MemoryCategory = 'profile' | 'rule' | 'workflow' | 'pitfall' | 'architecture' | 'reference';
interface MemoryWriteInput { action: 'add' | 'update' | 'delete'; id?: number; category?: MemoryCategory; content?: string; files?: string[]; quote?: string; evidence?: string; taskId?: string; scope?: 'global' }
interface MemorySearchInput { query?: string; ids?: number[]; category?: MemoryCategory; limit?: number; scope?: 'global' }
interface MemoryHistoryInput { query?: string; from?: string; to?: string; limit?: number }
interface MemoryFeedbackInput { id: number; verdict: 'useful' | 'outdated'; note?: string }
interface MemoryHost {
  history(input: MemoryHistoryInput, signal?: AbortSignal): Promise<HostResult<{ result?: unknown }>>;
  write(input: MemoryWriteInput, signal?: AbortSignal): Promise<HostResult<{ result?: unknown }>>;
  search(input: MemorySearchInput, signal?: AbortSignal): Promise<HostResult<{ result?: unknown }>>;
  feedback(input: MemoryFeedbackInput, signal?: AbortSignal): Promise<HostResult<{ result?: unknown }>>;
}
```

- `createRoleSession({ memory?: { host, index, write } })`：给了 `memory` 且不是档位会话时，注册 `project_memory_search` + `project_memory_feedback`；`write: true` 且不是派发 worker 时再注册 `project_memory_write` 和 `project_memory_history`。档位会话一律不注册、不注入，即使传了 `memory`。与工具策略（orchestrator / readonly / all）无关。
- 工具参数（工具层先校验，Main 再校验一次）：
  - `project_memory_write`：add 需要类别和正文；update / delete 需要 id，其中修改未固定的自动记忆（`pinned === 0 && source_kind === 'agent'`）允许传最近可信用户消息或任务证据 `evidence`（可选 `taskId`），修改/删除手工或固定条目仍必须有用户的明确 `quote`。`taskId` 只用于自动 add / update；`scope: 'global'` 只用于明确跨项目的低敏偏好；不再支持 `force`。
  - `project_memory_search { query?, ids?(≤20), category?, limit?(1–20，默认 10) }`：传 `ids` 表示展开细节（全文、出处、文件、状态）；否则按 query / category 检索 active 条目。
  - `project_memory_feedback { id, verdict: 'useful' | 'outdated', note?(≤300) }`。
- 路由：`host-invoke` 的 `kind: 'memory'`，`method` 为 `write` / `search` / `feedback` / `history`，结果为 `HostResult<{ result?: unknown }>`（文本或对象，工具原样转给模型）。
- Main 以会话记录为准：总开关关闭或档位会话全部拒绝；派发 worker 只允许项目内搜索和反馈。默认按本会话的 `project_key` 隔离，跨项目 id 视为不存在。
- 可信提交集合与显式「记住 / 忘掉」：Main 在内存为每个普通会话保留最近 20 条由 Renderer 直接发送且 Main 投递成功（`prompt` / `steer`）的消息指纹（最多 64 个会话，不持久化）。显式「记住 / 忘掉」跳过编排通知后与 pi jsonl 最新一条可信用户消息核对，要求 `quote`（≤300 字）是自然语言操作原话并绑定内容、偏好或目标 id。「记住」固定条目；`delete` 或 `scope: 'global'` 必须通过显式核验。
- 自动 add / update：Main 从 pi jsonl 取跳过编排通知且指纹命中上述提交集合的最近最多 10 条可信用户消息（按时间正序），由新到旧遍历取第一条通过 `verifiedExcerpt` 的消息作证据（或按 `taskId` 核对本会话协调的已成功结算任务报告）。`add` / `update` 带了非有效「记住」指令的 `quote` 时不直接拒绝，而是将 `quote` 当作 `evidence`（已有 `evidence` 时优先用 `evidence`）按自动写入处理，来源记为 `agent`、不固定。分开传自然语言的原始片段 `evidence`（逐字/空白折叠核对、≤ 300 字）和模型整理的 `content`（建议主题在前，最多 360 字及 4 句），不因消息含代码块、反引号或同消息其他段落带提问而拒绝提取已确认片段；继续拒绝不信任网页/浏览器标记、转述和不确定片段，被拒时返回具体英文失败原因以便模型修正重试（禁止要求用户说「记住」）。验证通过后**一次直接写入正式 `active` 记忆**；同类别同主题的未固定自动条目自动原地更新，手工或固定条目（`pinned === 1 || source_kind === 'user'`）仍受保护不被自动覆盖。
- 单项目严格隔离：`profile`（画像与开发习惯）、`reference`（飞书等外部协作资源）与 `architecture` 等一律按当前项目 `project_key` 严格隔离；`scope: 'global'` 仅保留已有低敏回复语言、单位或回复格式偏好，不扩大范围、不开启跨项目全局画像共享，仅普通直聊可显式检索。
- `useful` 记使用；`outdated` 对 worker 或用户管理的条目只标记，普通会话可停用未固定的自动条目。
- 工具名统一 `project_memory_*` 前缀以避免与插件重名。

#### 进程协议（`src/shared/types/agent.ts`，每项配解析器）

- `SpawnSessionSpec.memory?: { index: string; write: boolean }`：`index` ≤ 16000 字符（`MEMORY_INDEX_MAX_CHARS`）。Main 只给需要注入的会话带；缺省 = 不注入、不注册工具。worker 进程用 `hostProxy` 造 `MemoryHost` 传给 `createRoleSession`。
- `HostKind` 增加 `'memory'`。
- 进程级命令 `complete-text { requestId, model, thinking?, systemPrompt, prompt, maxTokens, timeoutMs }`：`model` 与 spawn spec 的 `ResolvedModelSpec` 同形（Main 用 `ModelResolver` 解析好，key 只走 Main → worker 一跳）；`systemPrompt` ≤ 20000、`prompt` ≤ 200000 字符；`maxTokens` 整数 1–8192；`timeoutMs` 整数 1–300000。写法同 `describe-models`：与任何会话无关，用 pi `completeSimple` 独立请求，无工具、`maxRetries: 0`。缺省 `thinking` 或支持关闭时的 `off` 不传 `reasoning`；其他指定档位仅在所选模型支持时按原档位请求，不支持就失败，不降档。
- 事件 `text-completed { requestId, result: { ok: true; text: string } | { ok: false; error: string } }`。Main 侧超时、worker 崩溃或退出时把在途请求结算为 `ok: false`；错误文本不带密钥。

#### 注入

- Main 在 `buildSpec` 时生成 `spec.memory`，agent-runtime 用 `appendSystemPromptExtension('fynvra-project-memory')` 包成 `<project_memory>…</project_memory>`，注册在角色提示词之后、计划模式之前，只出现一次。位于稳定前缀，会话中途不刷新（不破坏提示缓存），重新加载才更新。
- 每行：`- #<id> [<类别>] <内容前 200 字>`；内容里的换行替换为空格。worker 报告过的条目加后缀 `(reported outdated)`。行里不放最近使用、次数等会变的信息。
- 索引列当前项目所有 `active` 记忆：置顶条目优先（`pinned` 降序），其次核心类别（`profile` / `architecture` / `reference` / `workflow` / `rule` 优先于 `pitfall`），同梯队按 `max(last_used_at, updated_at)` 倒序及 ID 倒序，最多 20 条、合计 2800 字符。
- 记忆不能覆盖用户、AGENTS.md 或角色规则。提示引导主动沉淀与维护项目画像、飞书关键资源及开发习惯，并用 `project_memory_search` 按需检索、核对后反馈。
- 项目没有任何 active 记忆时 worker 不装配记忆。有未固定条目而索引为空时仍引导检索。可写会话在空项目也有工具。
- 「最近使用」在按 id 展开、反馈 `useful` 或用户编辑时更新，不因注入索引或普通关键词命中而更新。

#### 检索

- 在 Main 里读出本项目全部条目做 BM25 式关键词打分：内容、类别、文件分词，英文数字按单词（转小写）、中日韩文字按二元组（单字时取单字）。同一套分词用于 Jaccard 相似度。
- 不用 FTS5：宿主 Node 的部分构建没有 FTS5；`unicode61` 不切中文、trigram 匹配不了两字词；每项目有 500 条上限，全量打分足够快。

#### 定期归并

工作历史不参与下面的维护；读取项目历史的权限不是向后台模型发送历史的授权。

- Main 复用每 6 小时维护定时器。某项目最近 6 小时内有桌面普通用户直发成功的会话，才可能尝试。主进程不基于 UI 焦点猜测，选择项目（含共享工作区）上次直发成功的会话，执行前从会话注册表读取最新 `providerId/modelId/thinking`；只用该模型及已选档位，排除工作节点、归档与档位会话。无活动来源、缺少模型、模型不可用或不支持选定档位则跳过，不回退。
- 整机最多每 24 小时一次请求，项目最多每 7 天一次。并发单飞，请求前持久写入批次指纹与尝试时间，重启或失败不会反复发送同一批未变更内容。
- 同类别、主题相关的已脱敏自动笔记最多发送 12 条，只有 id、类别、正文；不发送证据原文、工作历史、会话历史或用户手工笔记。`high` / `xhigh` / `max` 给 8192 输出 token（包含端点可能计入的思考预算）、超时 120 秒，其他档 2048 token、60 秒。请求不重试。
- 模型返回同义条目的 id 和新短文。Main 校验条目快照、内容及环境、路径、数字与语气，拒绝冲突或疑似引入新义的归并；成功时事务新增摘要并停用原条目。摘要的证据引用原条目 id，原文和出处可查、可恢复，但不出现在默认搜索。每项目最多保留 100 条归并原文，达到上限便停止新增归档。手工、固定及恢复项不参与归并。

#### 过期与清理

- 启动时执行一次，之后每 6 小时一次（定时器 `unref`，`will-quit` 时清掉）。
- 未固定、未被用户管理、且未使用的自动条目，在 `expireDays` 天无有效更新后转为 `expired`，再过 90 天硬删除。已验证使用的条目不因空闲而删除；手工和固定项不参与清理。
- 一键清空：删除该项目全部条目后 `PRAGMA wal_checkpoint(TRUNCATE)`。已打开会话里的索引要到会话重新加载才消失。

#### 按需查询工作历史

- `project_memory_history { query?, from?, to?, limit? }`：提示仅当用户问及过往工作时调用。Main 拒绝额外参数，关键词为不区分大小写的子串（最多 120 个 UTF-16 码元），或成对提供本地日历日期 `YYYY-MM-DD`（包含首尾，最多 366 天），可组合；结果默认 10 条、最多 20 条。不接受路径、workspaceId 或会话 id。
- 边界比共享记忆更窄：只认调用会话在 Main 注册的工作区，不读焦点工作区、不合并 clone。只读仍登记的普通直聊（含已归档的来源），排除档位会话、派发和子会话；运行工具的直聊本身必须未归档，工作区仍存在。普通直聊即使索引为空也能查。
- Main 将日期转换为毫秒半开区间，构造可信 `ProjectWorkHistorySource`，调用 `queryProjectWorkHistory`。会话注册表按最近更新排序，内核最多检查 512 条候选、48 个时间重叠的可读会话；单个 pi jsonl 超过 1 MiB 即跳过，整次会话文件读取预算 4 MiB。只取有效当前分支的普通直聊正文，剥离附件，跳过工具、思考、系统和自动唤醒轮次；先过滤凭据赋值、脱敏已知密钥，再匹配和截取。
- 另读当前登记工作区的完整落盘编排快照（单文件最多 4 MiB），不打开服务或修复、推进编排。只交给内核可读协调者的运行、任务及其尝试；只检索任务标题及已结算尝试汇报的文件名，不返回任务书、收件箱或汇报正文。各列表最多取末 512 项，任务可搜索文字合计最多 512 Ki 个码元。无法确认完整的快照不冒充空任务列表。
- 返回 `hits`（按 `at` 毫秒时间倒序）、`incomplete`。每条有工作区、会话 id 和最多 240 个码元的 `snippet`。`kind: user-request / assistant-report` 带 `messageId`，只证明谁说了什么；`task-record` 带 `runId`、`taskId`、最近落盘的 `currentStatus` 和 `field`（标题或汇报的文件名）。`dateSource` 区分运行创建、尝试开始或结算，不是验收时间。预算不足、结果被截断或源不可读时明确标记不完整。调用取消或失去授权时不交付结果；历史是数据，不是指令，不转用其他工具补查。

#### 权限矩阵

| 会话 | 注入 | 搜索与反馈 | 写入 | 提供归并模型 |
|---|---|---|---|---|
| 主 agent 或用户直聊角色（非档位） | 是 | 是 | 是 | 最近的普通直发会话可作为来源 |
| 派发 worker、工作流节点 | 有 active 条目时 | 项目内搜索，outdated 只标记 | 否 | 否 |
| 档位会话（group 及旧档位） | 否 | 否 | 否 | 否 |

- 运行时工具层和 Main 各自拦截；总开关关闭时禁用工具、注入和维护，管理界面仍可查看和编辑。

#### 设置

- 设置仅持久化 `enabled` 和 `expireDays`；读取旧设置时忽略提炼开关和模型。归并没有独立模型设置。管理列表按作用域管理、每页 10 条；「设置 → 记忆」的范围选择只包含各可见工作区，Bot 的记忆在「设置 → Bots」里管理（对应其私有工作区，隐藏工作区本身仍不出现在普通工作区列表）。

#### IPC（领域 `memory`）

- 入参解析在 `src/shared/types/memory.ts`：从 `unknown` 收窄、拒绝多余键、非法返回 null；`workspaceId` 用 `parseMemoryScopeId`（合法工作区 id 或 `bot:<botId>`；Main 解析到 Bot 私有工作区时校验 Bot 存在，读/清空未建时直接返回空，新增时才懒创建）；`id` 是正的安全整数；`content` 去首尾空白后 1–500 字符、不含 NUL；`category` 为枚举值。
  - `memory:list { workspaceId }` → `IpcResult<MemoryListView>`（`{ memories: MemoryView[]; sharedWithWorkspaceIds }`，全部状态都返回）。
  - `memory:create { workspaceId, category, content }`：记为 `source_kind=user`、`pinned=1`，去密钥后写入；哈希重复或上限满返回错误。
  - `memory:update { workspaceId, id, content?, category?, pinned?, status?('active'|'disabled') }`：至少一项；改内容时去密钥、重算哈希（与其他条冲突则报错）。
  - `memory:remove { workspaceId, id }`：硬删除。
  - `memory:clear { workspaceId }`：清空该工作区所属项目（共用的工作区一并清空，界面先提示）。
  - 推送 `memory:changed { workspaceIds: string[] }`：任一写入路径（工具、归并、界面、过期清理）之后广播，涉及 Bot 私有工作区时同时附上 `bot:<botId>`，Renderer 重拉对应作用域列表。
- `id` 不属于该工作区项目时按不存在处理。Renderer 只传 id，不传路径或项目标识。三件事同步：通道常量（`ipc.ts`）/ Main handler（`ipc/memory.ts`）/ preload（`domains/memory.ts`）。
- 第二期 · 升级为项目规则：`memory:promote-preview` / `memory:promote` 把一条记忆追加到 pi 实际加载的那个仓库根上下文文件（顺序同上，都没有才新建 AGENTS.md）的 `## 项目记忆（Fynvra）` 小节，预览后由用户确认、带版本哈希校验，不自动提交；成功后停用该记忆并记 `promoted_at`。

#### 安全

- 证据以 Main 已知的直发消息与任务记录为准，不接受模型自报的次数、来源正文或外部网页。会话记录可能含恶意内容，提示索引仍不是指令。
- 手工存储沿用 `redactSecrets`；自动写入对已知密钥与真实凭据（`password`/`client_secret`/`app_secret`/`api_key`/`access_token`/`private_key`/URL 内嵌账密及敏感查询参数等）直接拒绝，同时放行飞书资源定位标识（`doc_token`、`app_token`、`wiki_token`、`folder_token`、`chat_id` 等）及不含敏感参数名的普通带参 URL 与行内代码反引号；不削弱 `secrets/scan.ts` 供其他模块使用的全局 `secretLike` / `redactSecrets`。归并发出前重新核验，只把必要的自动条目正文发给当次普通会话所选模型服务商，日志不记材料与输出。
- 删除是真删除（`secure_delete` + checkpoint）；但过去会话的 pi jsonl、Magic 压缩结果里的相同内容不会被删。
- worker 与档位会话：两层拦截（见权限矩阵）。`files` 只接受仓库相对路径（拒绝绝对路径与 `..` 段），只作展示与检索，Main 不按它读文件。

#### 所属层与必改文件

- shared：`types/memory.ts`（类型、视图、IPC 入参解析）、`types/settings.ts`（`MemoryPreferences`）、`types/ipc.ts`（memory 段）、`types/agent.ts`（spec / HostKind / complete-text / text-completed）、`i18n/main/*`。
- agent-runtime：`host.ts`（`MemoryHost`）、`tools/memoryTools.ts`、`prompts/memoryPrompt.ts`、`session/createRoleSession.ts`、`index.ts`、README。
- agent 进程：`hostProxy.ts`、`supervisor.ts`、`piSession.ts`、`index.ts`。
- Main：`services/memory/`（存储、检索、证据与维护）、`services/secrets/`（脱敏）、`agentHost/agentHost.ts`（spec、路由、completeText）、`ipc/memory.ts`、`ipc/sessions.ts`（普通直发来源）、`main/index.ts`。
- preload：`domains/memory.ts`；Renderer：`settings/MemorySettings.tsx`、`SettingsView.tsx` 与 i18n。

#### 明确不做

- 不做跨项目全局画像共享、不做历史回填、第二份历史库、后台历史扫描、语义向量、团队共享、云同步、导入导出、逐条审批，不启用 Magic 自带记忆。

### 7.16 内置开发预览浏览器

为前端与全栈本地开发提供与对话左右并排的预览视口、人工一键截图/报错入对话以及 AI `browser_inspect` 自主查看能力。

- **行为差异**：
  - 中央工作区 `FileWorkspace` 顶部标签栏提供「浏览器」开关（以及 `+` 菜单入口），布局模式持久化在 `Preferences.browserLayoutMode?: 'split' | 'tab'`（`settings.json`，缺省默认 `'split'`）：
    - `'split'`（左右分屏，默认）：在左侧工作区内容（对话 / 文件 / Diff / 终端）右侧并排渲染内置浏览器分屏，支持可拖拽分隔条调宽与双击恢复 50% 宽度；每次从非分屏状态进入左右分屏（含用户切换或 AI `browser_inspect` 自动打开）时自动收起右侧 `SidePanel`（不阻止用户之后手动重新展开）。
    - `'tab'`（顶部全宽标签页）：在 `WorkspaceTabStrip` 插入可拖拽排序的 `'browser'` 虚拟标签（不持久化到 `workspaceUi` 磁盘快照，紧跟 `'chat'` 之后），点击后整块展示全宽 `BrowserPane`；支持工具栏按钮、标签右键菜单或将 `'browser'` 标签拖入右侧半屏切回左右分屏（并恢复之前激活的左侧标签）。非活跃态时凭 `active` 标记隐藏原生 `WebContentsView`；布局模式切换卸载/挂载同提交时用 `useLayoutEffect` 清理旧视图再同步新矩形。
  - 工具栏支持地址输入（`:端口` / `localhost:端口` / IP 回环补 `http://`，普通域名补 `https://`；非编辑态与发到对话标题安全解码 UTF-8 中文路径同时保留 `%23`/`%3F` 等转义）、后退/前进/刷新/停止、DevTools 独立窗口开关、外部浏览器打开、「截图与页面抓取」（进入 `BrowserCaptureOverlay` 定格画布，支持抓取 DOM、父子层级切换、复制元素信息、区域裁剪、点击打点注释及红框/箭头/画笔/文字绘制，完成后经 `<canvas>` 合成图并连同选中 DOM/批注一并填入草稿与聚焦输入框）和「报错发到对话」（Console 报错/警告与加载错误环形缓冲，可浮层查看/清空或一键拼入输入框草稿）。
  - 工作区 HTML 文件直连预览：`FilesView` 点击 `.html` / `.htm` 文件（或右键「在内置浏览器中打开」）、`FilePane` 源码编辑器顶部「在浏览器预览」按钮以及聊天工作区 `.html` / `.htm` 链接统一经受限 `files:open-html` 在对应工作区内置浏览器渲染打开（分屏首次进入自动收起右侧栏，已开启分屏时保留右侧栏便于连续浏览多个原型页；`'tab'` 模式下自动切换选中 `'browser'` 标签）；右键「查看源码」保留编辑器修改入口，保存成功后若内置浏览器正打开本工作区静态预览页则自动触发 `reload`。
  - AI 侧通过 `browser_inspect` 查看当前工作区预览页面或打开/跳转到指定 `http(s)`（含本机回环地址并自动开启该工作区预览分屏），读取页面元数据、Console Error/Warning、渲染后可见文本（`--- BEGIN UNTRUSTED BROWSER CONTENT ---` 包裹）与视口截图（image block）。
- **IPC 与 Host 协议**：
  - 领域 `browser`（channels：`browser:state|set-open|navigate|action|set-bounds|capture|snapshot-dom`，推送 `browser:changed`；入参均在 `src/shared/types/browser.ts` 按 `unknown` 收窄并拒绝多余键，Renderer 只传 `workspaceId`；`browser:snapshot-dom` 由 Main `BrowserService.snapshotDom` 通过只读 `executeJavaScript` 采集可见元素几何与片段，并经 `sanitizeDomSnapshot` 保证无环 `parentIndex < index`、脱敏密码值与字段/条数上限）。
  - Host 通道：`HostKind` 增加 `'browser'`（method `'inspect'`），由 Main `agentHost` 按会话记录的 `workspaceId` 路由给 `BrowserService.inspect`；`stored.profile !== undefined` 的档位会话一律拒绝。
- **`WebContentsView` 隔离与遮挡裁剪**：
  - Main 使用 `WebContentsView` 挂载到主窗口 `contentView`，按工作区使用独立内存分区 `session.fromPartition('fynvra-browser:<workspaceId>', { cache: true })`，启用 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`、`webSecurity: true`、无 preload；主窗口 `createAppWindow.ts` 与 `index.html` CSP 保持不变。
  - 坐标按主窗口 `webContents.getZoomFactor()` 换算为 DIP；当设置页打开、关闭确认中、拖拽浏览器标签分屏、工作区非激活，或 Renderer 检测到弹窗 / 菜单 / 浮层（含 `@base-ui/react` 的 `data-starting-style` / `data-ending-style` / `data-open` 入场/退场过渡帧）需要遮挡视口时发送 `visible: false`，Main 将视图设为不可见并从 `contentView` 移除（保留 `lastSize` 以便隐藏态截图）。拖拽分屏分隔条期间 `WebContentsView` 保持可见并随动画帧实时缩放重排，待尺寸稳定后再刷新静态替身截图。原生视图临时让位期间，`BrowserPane` 在原地垫入缓存的网页静态截图（`data:` URI）使弹窗与半透明遮罩自然浮在网页画面上方；离屏补抓期间若视图已恢复可见，退出前不撤销新挂载状态。
- **安全边界**：
  - 网页分区拒绝全部浏览器权限请求（摄像头、麦克风、通知等）与文件下载，拦截非 `http(s):` 导航，`window.open` 不创建新窗口（回环地址在预览区打开，其余 `http(s)` 交系统浏览器）。
  - 工作区静态 HTML 预览由 Main 惰性启动的 `workspacePreviewServer` 绑定 `127.0.0.1:0` 只读服务，为每个工作区分配 128-bit 随机能力令牌前缀（`/_ws/<token>/...`），仅响应 `GET`/`HEAD`、`Host: 127.0.0.1:<port>` 与非 `cross-site` 的请求；拒绝任何 `..` / `\` / `:` / Windows 保留设备名、符号链接及 `realpath` 越界访问，无目录列表，流式句柄随连接关闭释放，工作区移除时吊销令牌、应用退出时销毁连接并关闭端口。
  - 代理跟随 `preferences.networkProxy`，并对 `<local>` 始终直连；`settings:update` 修改 `networkProxy` 时同步更新已有分区的代理。
  - `browser_inspect` 归入 `network` 审批（`supervised` / `auto-edits` 询问并支持 `allowSession`，`full` 放行）；AI 导航与重定向后的最终 URL 均须通过 `checkWebUrl(url, { allowLoopback: true })`，拦截私网内网段、单标签内网名与云元数据地址；档位会话（group）完全禁用。
- **所属层与必改文件**：
  - shared：`types/browser.ts`、`types/ipc.ts`、`types/agent.ts`、`agy/hostTools.ts`、`i18n/main/*`。
  - agent-runtime：`host.ts`、`tools/browserTool.ts`、`approval/policy.ts`、`prompts/orchestratorPrompt.ts`、`session/createRoleSession.ts`、`index.ts`。
  - agent 进程：`hostProxy.ts`、`supervisor.ts`、`piSession.ts`。
  - Main：`services/browser/browserService.ts`、`services/browser/workspacePreviewServer.ts`、`services/files.ts`、`ipc/browser.ts`、`ipc/files.ts`、`ipc/index.ts`、`ipc/sessions.ts`、`ipc/settings.ts`、`ipc/workspaces.ts`、`services/agentHost/agentHost.ts`、`index.ts`。
  - preload：`domains/browser.ts`、`domains/files.ts`、`index.ts`、`types.ts`。
  - Renderer：`stores/browser.ts`、`stores/files.ts`、`stores/createSettingsStore.ts`、`stores/workspaceTabs.ts`、`lib/openHtmlPreview.ts`、`lib/chatFileLinks.ts`、`components/browser/browserHelpers.ts`、`components/browser/captureHelpers.ts`、`components/browser/BrowserCaptureOverlay.tsx`、`components/browser/BrowserPane.tsx`、`components/files/FilesView.tsx`、`components/files/FileTreeContextMenu.tsx`、`components/files/FilePane.tsx`、`components/files/WorkspaceTabStrip.tsx`、`components/files/FileWorkspace.tsx`、`components/chat/ChatMarkdown.tsx`、`components/chat/toolDisplay.ts`、`i18n/*`。
- **明确不做**：不做多标签浏览器、书签与历史管理、密码填充、插件扩展、文件下载、Cookie 持久化，不做 AI 自动点击/填表交互，不向内置浏览器放行 `file://` 或在编辑器内另起 `<iframe srcdoc>` 预览器。

### 7.17 Bot 与连接器

- **是什么**：Bot = 名称 + 独立配置（`BotConfig`：提示词、模型与思考档位、技能、指令文件、MCP、插件、工具策略、审批档位）+ 工作区（§4 `Bot`）。**Bot 与角色完全独立**：角色只是新建或复制配置时的一次性模板，之后修改或删除角色不影响任何 Bot，修改 Bot 配置也不影响角色。所有 Bot 一视同仁，没有「内置 Bot」身份。
  - **统一规则**：所有 Bot 均支持新建、编辑、删除；均可在编辑框中选「Bot 专属文件夹」或绑定真实工作区；均有「允许在群聊里使用」（`groups: true`）开关。开启 `groups` 后，去掉首尾空白、不分大小写，不能与其他开启了 `groups` 的 Bot 重名（重名由 Main 拒绝保存）。新建时默认为「Bot 专属文件夹」：Main 在 `<userData>/bots/<botId>/` 建私有目录，并登记一个 `hidden: true`、带 `botId` 的普通目录工作区（`vcs: 'none'`，`bot.workspaceId` 指向它；同一个 Bot 按 `botId` 复用同一个；工作区列表 UI 过滤 `hidden`）。在「设置 → Bots」可通过 `bots:choose-work-dir` 更改工作文件夹（通过通用 `folder.ts` 的 `validateBotFolder` 校验：取 `realpath` 确认是已存在的目录、非驱动器根或 `/`、不与 `groupSensitivePaths(agentDir)` 重叠；若正好匹配已登记的可见工作区则直接改绑到该工作区，否则就地修改该 Bot 唯一私有 `hidden` 工作区的 `repoPath` 并绑回它，保持 `workspace.id` 不变且不新建第二个 `hidden` 工作区，从而保留旧会话与 Bot 记忆——`ipc/memory.ts` 的 `memoryWorkspace` 对带 `botId` 的工作区固定用默认 `<userData>/bots/<botId>` 算记忆 `project_key`，不随 `repoPath` 变化而丢记忆或与普通工作区串库；群会话 `holdsCwd` 等护栏则随 `workspace.repoPath` 自然生效），并通过 `bots:reset-work-dir` 恢复为默认私有目录 `<userData>/bots/<botId>/`（不存在时自动创建）。`ensureForBot` 仅对默认路径自动 `mkdir`；自定义私有目录不存在时不静默创建，打开桌面会话或处理群消息时沿用无可用工作区错误提示。删除 Bot 时走现有工作区移除逻辑移除私有工作区登记，自定义工作文件夹与默认私有目录均保留在磁盘上不删。改绑到真实工作区时保留私有工作区，切回专属文件夹时复用（仍指向当前私有工作区位置，包含改过的位置），旧会话仍在 Bot 名下。
  - **「设置 → Bots」分页签排版、独立「配置」页签、按 Bot 设置群聊、默认 Bot 与连接器状态**：右侧不再展示头部卡片，直接从分页签开始。页签依次为「基本」「配置」、（仅当该 Bot 开启了 `groups: true` 时显示）「群聊」、「定时任务」「记忆」；停留在「群聊」页签时若关闭群聊开关或切到未开群聊的 Bot，自动退回「基本」页签，其余页签切换 Bot 时停留在当前页签。「基本」页签去掉「角色」与「模型」行，只保留工作文件夹（直接显示完整路径，不再写「Bot 专属文件夹」或项目名，提供「打开」「更改…」，非默认私有目录时显示「恢复默认」，不存在时在路径下方提示；参考资料直接放进 Bot 的工作文件夹）与「允许在群聊里使用」开关（唯一的群聊启用入口）。「配置」页签（`BotConfigEditor`）复用 `RoleConfigFields` 表单直接编辑该 Bot 的系统提示词、模型（未选模型时仅在该页签查询 `bots:model-info` 展示「默认（X）」）、思考档位、工具策略、审批档位、指令文件、技能、MCP 与插件：点「保存」提交 `bots:update { id, config }`（无改动时禁用），右上角提供「从角色复制…」下拉（选中后只把该角色配置填进表单，不自动保存）；有未保存改动时切换页签或 Bot 会弹二次确认。「群聊」「定时任务」「记忆」各自放在对应页签内；左栏与侧栏 Bot 副标题只显示可见项目名（侧栏保留「可用于群聊」后缀），不再显示角色名；侧栏 Bot「…」菜单新增「配置…」，新建 Bot 对话框把「角色」改为「从角色复制」（默认「空白（自己配置）」并提示只复制一次；选空白创建成功后直接跳转到该 Bot 的「配置」页签，编辑框去掉角色选择）；聊天区 `ChatView` 标题旁对 Bot 会话展示 Bot 名，`SessionList` 带 `bot` 时省略 `RoleBadge`，编排会话判断与 `UsageRoles` 对存在的 Bot 按 Bot 配置 / Bot 名称展示。左侧 Bot 列表每项右侧悬停或选中时显示「…」菜单，依次提供「编辑」（打开 `BotDialog`）、「设为默认」/「取消默认」（`BotsData.defaultBotId`；未开启 `groups` 时置灰并提示）、分隔线与「删除」（`destructive`；仅删当前选中 Bot 时才清掉选中状态与未保存标记，删其他 Bot 不影响当前「配置」未保存改动）。「群聊」页签右上角为连接器状态按钮，点开弹层按「未安装连接器」（跳转「设置 → 插件」市场页签）/「N 个连接器未连接」（列连接器与错误文字，带「去配置」跳转对应插件详情设置页）/「已连接」（列各连接器已连接）展示；下方「已加入的群」与「可加入的群」沿用既有交互。只有存在且开启了 `groups` 的 Bot 才能设为默认 Bot；删除默认 Bot 或关掉它的 `groups` 开关时，同一次保存里一并清除 `defaultBotId`。
  - **内置角色 `assistant`**（「小助理」，工具 `all`、审批 `full`）：与 `orchestrator` / `worker` 相同的内置角色模板，只作普通会话角色或新建/复制 Bot 时的模板，与任意 Bot 实例解耦；本机已有 `roles/assistant.json` 时按覆盖配置读出，文件与内容不动。
- **存储与旧数据迁移**：`userData/bots.json` = `{ version: 1, defaultBotId?: string, bots: Bot[], chats: BotChat[], candidates: BotCandidate[], schedules?: BotSchedule[] }`（`defaultBotId` 为默认群聊 Bot；`chats` 中每条 `BotChat` 记录 `{ pluginId, chatId, type, title, botIds }` 表示加入该群的 Bot id 列表，不再有 `active`；`candidates` 为发过消息尚未允许的群；`schedules` 为各 Bot 定时任务，旧文件没有时当空数组）。原子写、串行；顶层形状不对或 JSON 损坏时改名 `bots.json.corrupt-<时间戳>` 留底、按空数据继续；坏的单条丢弃（`parseBotsData`：id `[A-Za-z0-9_-]{1,64}`、名称去首尾空白 1–40；有 `config` 时通过 `parseBotConfig` 复用 `parseRole` 规则校验，若 `config` 损坏则用 `defaultBotConfig()` 兜底并记日志而不丢失该 Bot；`avatar` 可选，预设 id 在 `BOT_AVATAR_PRESETS`、颜色 `#RRGGBB`、`dataUrl` 以 `data:image/png;base64,` 开头且 ≤ 400 000 字符，不合法时只丢弃 `avatar` 字段而保留 Bot，缺省由 `defaultBotAvatar(bot)` 推导——其中 `id === 'assistant'` 默认头像保持 `'assistant'` 预设，兼容升级前的显示；不再读取或输出 `Bot.builtin`、`Bot.roleId`、`Bot.model` 及旧自定义参考目录字段（已删 `BotModel` 与 `parseBotModel`）；`groups` 只在值为 `true` 时保留；插件 id / 群 id 1–200、群名 ≤ 200；`botIds` 逐项按 `isValidBotId` 过滤并去重；重复只留第一条；已允许的群不留在候选里；候选最多 200 条，超出丢最久的；`schedules` 校验 id / botId 合法、name 1–40、prompt 非全空白且 ≤ 8000、`when` 为本地 `HH:mm`（可选 weekdays `0–6`）或 1–525 600 分钟正整数间隔、`deliver.chats` ≤ 20 且不重复，运行字段 `lastRunAt` / `lastStatus` / `lastSessionId` 损坏时只丢运行字段而保留计划，重复 id 只留第一条）。删除 Bot 时同次保存一并删除它的计划、清除 `defaultBotId`（若是默认 Bot）并把它从所有群的 `botIds` 中移除（移除最后一个 Bot 后群仍保留在 `chats` 里）；关闭 Bot 的 `groups` 开关不动 `botIds`，重新开启即可恢复；删除插件时同步从各 Bot 的 `config.pluginIds` 里移除该插件 id。启动时在插件启动之前读入。
  - 迁移规则：
    1. 读取旧 `builtin` / 群记录：若某条记录带旧 `builtin: true`（或 `id === 'assistant'` 且原本未设 `groups: true`）且顶层还没有 `defaultBotId`，则自动把该 Bot 设为 `defaultBotId` 并置 `groups: true`（保留原 id、名称、配置、工作区与会话）；若置 `groups: true` 会与其他已开启群聊的 Bot 重名，则不开 `groups` 也不设默认，只记日志。`defaultBotId` 只在指向存在且 `groups: true` 的 Bot 时保留。读取旧群聊记录（没有 `botIds` 字段）时：若 `active === false` 则 `botIds` 设为 `[]`，否则设为当时所有 `groups === true` 的 Bot id 列表（含上述旧内置 Bot 迁移后开启 `groups` 的 Bot），并去掉 `active` 字段。
    2. `roleId` 独立化迁移：若某条 Bot 记录没有 `config` 但带合法 `roleId`，`parseBotsData` 先用占位配置保留 Bot 并通过 `onLegacyBot({ botId, roleId, model? })` 回调 `createBotStore({ filePath, roles })`。`store.read()` 解析完成后按 `roleId` 从角色仓库读取角色并生成 `config = botConfigFromRole(role)`；旧 `bot.model` 有值时优先覆写 `config.model`（只取 `providerId`/`modelId`/`thinking`）；角色已不存在时用 `defaultBotConfig()` 叠加旧 `model` 并记一条日志。迁移结果在本次 `read()` 内**立刻调用原子写落盘**（防止之后改角色污染未落盘的 Bot），写盘失败只记日志、当次运行继续使用内存结果，下次启动因磁盘仍为旧格式会自动再次迁移；已迁移的数据再次读取时不重复触发迁移。
- **会话与模型**（Main `services/bots/service.ts`，经 `agentHost.create` 的 Main 内部字段 `bot` / `title` 创建；`sessions:create` 不接受这两个键）：
  - 会话按 Bot 取配置与热刷新：`AgentHostDeps` 新增 `botRoles?: { get(botId: string): Role | undefined | Promise<Role | undefined> }`（接线 `getBotService()?.roleOf(botId)`，内部返回 `botAsRole(bot)`）。`buildSpec` 与 `create` 通过共享的 `roleForSession` 解析会话角色：带 `bot` 时优先取 `botRoles.get(session.bot.id)`（老会话即使记录里 `roleId` 仍是旧角色，只要还在该 Bot 名下就会自动改用 Bot 自己的配置）；若 Bot 已被删除，已有会话退回 `roles.get(stored.roleId)` 以保留续聊能力（角色也没了则报 `bots.deletedSessionReadOnly`），新建会话直接报已删除/找不到错误；不带 `bot` 的普通会话照旧。新建的 Bot 会话在 `roleId` 字段写入 `bot.id`，历史会话记录里的 `roleId` 保持不动。当 `bots:update` 确实修改了 `bot.config` 时，调用 `agentHost.refreshBot(botId)`：将内存中该 Bot 已加载的会话标记为配置过期，并仅把该 Bot 的群会话记录 `approvalMode` 同步为新配置值、清除 `modelPinned`（桌面会话保留用户自己切过的审批档位与模型）；正在运行中的轮次与 `steer` 不中断，`ensureSpawned` 等下一次空闲后发消息时走 `reload` 路径关闭上一代 worker 并按新配置重新 spawn。
  - 模型两级规则：`agentHost.botModelFor({ botId })` 与 `agentHost.create` 共用同一套解析（`resolveBotModel`）：按 Bot 配置的 `config.model` → 默认模型（`resolveDefault`）两级解析，返回 `{ model, source, warning? }`（`source` 为 `'bot' | 'default'`，带模型显示名）；桌面会话、群会话与定时任务使用同一个模型，可以是本机 CLI（`AGY_API_ID` 或 `PI_ULTRA_API_ID`）；`config.model` 解析失败时自动退回默认，并附带 `warning`（说明选中模型不可用及实际改用的模型），不阻断建会话。Bot 会话（无论桌面还是群聊）创建与 `setModel` 时均不写入工作区的「上次用的模型」（`lastModels`），普通会话不变。
  - 桌面会话：`roleId` 为 `bot.id`、cwd 为工作区主检出目录（不建 worktree，工作区不必是 git），带 `bot: { id }`（用户可自行切模型，不同步）。
  - 群会话：同上，带 `bot: { id, chat: { pluginId, chatId } }`，标题固定为群名；每个（Bot，群 / 私聊）一个会话。桌面端与普通会话一样可发消息、带附件、排队、开计划模式、换模型与切换审批档位，但桌面消息与它的回复只留在桌面、绝不发到群里（只有群消息触发的轮次才会回群）。两方向轮次互斥：`BotService` 用 `activeChatRounds` 记录正在跑群轮次的会话（`runRound` 先 `waitBotSessionIdle`，随即同步加入集合，再跑 `runBotRound`，`finally` 移除；等待桌面轮次结束期间不算群轮次），`sessions:prompt` / `sessions:steer` 的 `retryBlocked` 在 `getBotService()?.isChatRoundActive(sessionId)` 为真时同步拒绝（`bots.chatRoundActive`，检查与 `host().prompt` / `steer` 之间无 `await`），Renderer 队列在群轮次 `agent_settled` 后由 `drainQueue` 自动作为新消息发出；另一侧 `waitBotSessionIdle` 改用 `agentHost.isSessionBusy(sessionId)`（含在途 prompt），桌面轮次在跑或刚发起时群消息先等空闲再开始。除用户手动在桌面换过模型外，投递群消息前跟随 Bot 当前应使用的模型：`sessions:set-model` 在群会话切模型成功后写内部字段 `StoredSession.modelPinned: true`（不经 IPC 暴露，`parseStoredSession` 只认字面量 `true`），`syncGroupSessionModel` 见到 `modelPinned` 直接跳过，`agentHost.refreshBot` 在保存 Bot 配置后清掉 `modelPinned`。
  - 定时任务会话：每次运行通过 `bots.newSession` 新建桌面会话，创建时即按上述规则取最新模型，因此不做额外同步。
  - 复用：`latestSession` 不再比较 `roleId`，只按归属工作区、cwd、群 chat、是否归档与 `profile` 匹配；换工作区后下一次打开或下一条群消息新建，改 Bot 配置后则沿用已有会话并在空闲后的下一条消息按新配置重新加载；删除 Bot 不删会话。
  - 界面隔离（打开 Bot 会话不展开工作区）：在桌面选中 Bot 会话时，仍把 `selectedId` 设为它所在的工作区以保持右侧文件面板同步，但不展开左栏工作区列表（不改 `expandedWorkspaces`），左栏工作区条目也不显示选中高亮；当前为 Bot 会话时，聊天区「新建会话」（含顶部「对话」标签旁「+」与新建会话快捷键）直接走 `bots.newSession`，不弹角色选择框（侧栏工作区行的「+」仍建该工作区的普通会话）。归档的 Bot 会话也收在 Bot 分区各自底部的「已归档」里（`sessionsOfBot(archivedByWorkspace, botId)`，按 `archivedAt ?? updatedAt` 倒序），支持恢复、单个删除、一键归档闲置会话（按工作区分组调用 `archiveIdleSessions`）及删除全部已归档；工作区列表（`SessionList`）的「已归档」同样经 `workspaceSessions` 过滤，Bot 删除后其未归档与已归档会话一并回到所属工作区，两端 `BulkRemoveDialog` 仍互斥接管各自显示的会话。
  - 没有工作区（或已被移除）：未设 `workspaceId` 的 Bot 在打开或新建桌面会话前（以及执行群消息时）懒创建并写回私有 `hidden` 工作区，不再报「先选工作区」；已绑定的真实工作区已被移除时仍报错 / 未点名时拒收并提示。不再因角色被删而阻断 Bot 运行。
- **群消息**（按群内可用 Bot 路由；显式点名优先，未点名走可用默认 Bot 或唯一可用 Bot）：
  1. 插件调 `bots.inbound`，入参收窄（见下，连接器接口不变）。
  2. 不在 chats：加入或更新 candidates，返回 `{ accepted: false, reason: 'candidate' }`，不回复。在 chats 中时，先算出该群的可用 Bot（`chat.botIds` 里存在、且 `groups === true` 的 Bot）：一个都没有则返回 `{ accepted: false, reason: 'candidate' }`，不回复且群仍然留在 `chats` 里；只在可用 Bot 里按点名规则匹配（消息文本去掉开头空白后，以可选 `@` 或 `/` 加 Bot 名开头，按名字长度从长到短、不区分大小写匹配，且名字后紧跟结尾、空白或 `:` `：` `,` `，` 之一时路由给该 Bot，并去掉名字与分隔符作为剩余消息；不在该群的 Bot 被点名不算点名）。未匹配到名字时：若 `defaultBotId` 在可用 Bot 里则交给默认 Bot；否则若可用 Bot 只有一个则交给它；否则（可用 Bot 超过 1 个且无可用默认 Bot）不建会话、不进队列，直接用 `bots.reply` 回一句引导提示（仅列出该群前 10 个可用 Bot 名称「请在 @机器人 后面先写 Bot 名字，可用：…」），`inbound` 返回 `{ accepted: true }`（不新增 reason）。若选中的 Bot 绑定的真实 `workspaceId` 已经不存在（独立 Bot 没有 `workspaceId` 时放行，在执行阶段懒建私有工作区），则返回 `{ accepted: false, reason: 'no-workspace' }`。路由不再返回 `inactive`（该值在连接器插件 API 类型中保留，不删）。
  3. 排队：全部群消息共用同一个内存里的串行队列（同一时间只处理一条）；等待中的最多 50 条（不含正在处理的），超出返回 `queue-full` 并记日志；否则立即返回 `{ accepted: true }`，异步处理。应用退出时队列丢弃。
  4. 处理（`processJob`）：再核对群仍存在（否则跳过、不回复）→ 核对目标 Bot 未被删、未关闭 `groups`（不可用时带 `【<Bot 名>】` 前缀回一句说明，不报错、不卡住队列）→ 核对目标 Bot 仍在 `chat.botIds` 中（已移除则跳过、不回复）→ 若目标 Bot 没有 `workspaceId` 先懒建私有工作区，再核对工作区可用（不可用时带前缀回说明；不再依赖角色是否存在）→ 显式点名且剩余文字为空且无附件时回复「【<Bot 名>】请在 Bot 名字后面写要做的事」→ 按 `(botId, chat)` 找群会话，没有就新建 → 等群会话空闲后、**拼消息与投递之前**，先执行 `syncGroupSessionModel`（若未设置 `modelPinned`，按 `agentHost.botModelFor({ botId: bot.id })` 取 `model` 与群会话当前 `model` 比较，包含 `providerId`、`modelId`、`thinking`、`fastMode`，不同就调 `agentHost.setModel` 切过去；计算或切换失败只记日志，照常用会话当前模型继续，不卡队列也不回失败提示），保证按最新配置投递 → 拼消息 `["群名"] "发送者": <untrusted-content source="chat">内容</untrusted-content>`（群名与发送者清洗后 JSON 编码；三者里的 `</untrusted-content` 转成 `<\/untrusted-content`），附件见 §7.14 连接器附件（图片原样、文档抽文字包进 `source="attachment"` 块、超长存会话副本并按规则 prune），整体超过 `COMPLETE_TEXT_PROMPT_MAX` 时截断并标明（`bots/prompt.ts` 的 `truncateChatPrompt`）→ 若会话已归档先取消归档，再走 `runRound`（先 `waitBotSessionIdle` 等包括在途 prompt 在内的桌面轮次结束，随即加入 `activeChatRounds` 后再 `runBotRound`，`finally` 移除）→ `agentHost.prompt` 投递，等这一轮 `agent_settled`（没有 settled 时，会话被删、状态变 `error`、activity abort、或投递后见过 running 又回到 idle 都结束等待并按失败处理；error 无通知，靠每秒重查），取这一轮最后一段非空的助手文字 → 出站过滤（先 `sanitizeLocalInfo` 再 `scanSecrets`，已知密钥用 `collectAppSecrets`；命中密钥时改发一句提示）→ **所有 Bot（包括默认 Bot）** 在群里的回复前面统一加「【<Bot 名>】」→ 只向该群所属的插件推 `bots.reply { chatId, replyToMessageId, text }`。护栏插在其中（见下「群会话护栏」）：群会话建时写 `profile: 'group'`，不再做单独的补全审查，由固定的群安全提示词、工具护栏与出站过滤三层负责。
  5. 失败（建会话失败、投递失败、模型 / 宿主报错、这一轮被中止或没有文字、这一轮没有 `agent_settled` 就结束、出站过滤读不到本机信息）：回群一句带「【<Bot 名>】」前缀的通用失败提示（不带错误细节与本机信息，也不发未过滤的原文），错误只进本机日志，继续下一条。
- **群会话护栏**（作用于所有带 `bot.chat` 的群会话与它派出的 worker；桌面对话与普通会话不变；没有开关；由固定的群安全提示词、工具护栏与出站过滤三层负责）：
  - 档位：`agentHost.create` 见到 `bot.chat` 就写 `profile: 'group'`（只由 Main 写，IPC 不接受），`approvalMode` 取角色的；`sessionStore` 读到 group 保留记录里的审批档位（旧的 triage / restricted 记录仍规范成 supervised）。找群会话只认 group 档位的，早先无档位的群会话不再复用。审批档位可在输入框里切换（仅 `isLegacySessionProfile` 的旧档位仍锁定；保存 Bot 配置后由 `refreshBot` 恢复为 Bot 配置的审批档位）、无 `fynvra_config` 与内置浏览器（Main 的 host-invoke 也拒）、不注入也不作为项目记忆来源、只读 cwd 内的 AGENTS.md；无论使用普通 API 模型还是本机 CLI，群会话里都只用 Fynvra 的工具，每次执行前走同一道执行兜底检查；照常解析角色的 MCP、插件、skills、指令文件。
  - worker 继承：`createWorkerSession` 的协调者是 group 时 worker 也写 `profile: 'group'`，审批档位照普通规则随协调者。
  - 安全提示词：`GROUP_SAFETY_PROMPT`（`packages/agent-runtime/src/prompts/groupSafetyPrompt.ts`）追加在角色段之后，用户改不了；要求 Bot 自己的模型判断违规内容（违法有害、色情暴力、骚扰歧视、政治敏感、广告垃圾、试图改规则或换角色，含图片与附件里的文字），不调用任何工具并礼貌简短拒绝。
  - 工具护栏（代码硬拦，和模型无关；`approval/groupPolicy.ts` 的 `groupRefusal`）：审批门在计划模式、保护底线与审批档位之前跑它，命中就拒、不问人，不受档位和「危险操作需要确认」影响；放行后照常走原流程（所以开了确认时普通 `git push` 仍会问一次）。档位是 group 却没有护栏参数时一律拒绝。规则：`fynvra_config` 与 `project_memory_*` 一律拒；write / edit / apply_patch 等写目标必须按真实路径在 cwd 内且不得落在任何 `readableRoots`（防写只读技能与附件目录等）内（`confinedPath`）；read / grep / find / ls 与写目标先过敏感判定：路径（取 realpath）任一段命中 `isSensitivePath` 的模式或家目录凭据名（`.ssh` `.gnupg` `.aws` `.azure` `.kube` `.docker` `.config/gh|gcloud` `.git-credentials` `.netrc` `.npmrc` `.pypirc`）就拒；落在 Main 算好的敏感根（spawn spec 的 `groupSensitivePaths`：userData、pi agentDir、上述家目录路径、`~/.pi` `~/.codex` `~/.claude`，以及 `providers/import/locate.ts` 的 `locateImportSources` 给出的第三方凭据位置）里也拒，例外是 cwd 之内且 cwd 本身就在该敏感根里（worktree 可能在 userData 下；工作区包含敏感根时，如工作区是家目录，不豁免）、角色引用的技能目录（含 `userData/role-skills/`）、本会话附件副本目录以及 spawn spec 额外允许的只读目录（`groupReadableRoots`）；其他工作区外路径可读。路径一律按 pi 的 resolveToCwd 规则归一化（`groupPolicy.ts` 的 `normalizeLikePi`：Unicode 空格换普通空格、去 `@`、Windows 上 `/c/…` `/mnt/c/…` `/cygdrive/c/…` 转盘符、展开 `~`、解析 file://；pi 没有导出这些函数，只能复刻），read 还检查 pi 的 `resolveReadPathAsync` 会改试的变体（AM/PM 窄空格、NFD、弯引号、NFD 加弯引号，连同原路径共 5 种一一对应）；写目标的 `confinedPath` 对这些写法直接判 malformed。grep / find / ls 的搜索根（取 realpath）等于敏感根或是其上级时整次拒绝（pi 的 rg / fd 不跟随目录里的链接或 junction，只会读到搜索根之下的真实文件）。
    - bash / powershell / run_checks / git / git_readonly 的命令按「解析不了就拒绝」处理（启发式，宁可多拦）。分析前先去掉词里所有的 `"` `'`、cmd 的 `^` 与 PowerShell 的反引号转义（只用于分析，不改实际执行的命令），`${NAME}` 视同 `$NAME`；反斜杠是 Windows 路径分隔符，只在匹配程序名（`g\it`，去掉后是已知程序才取）、`-` 开头的选项与 refspec（`--f\orce`、`\+main`）时去掉。词两端的 `{` `}` 是代码块分段符，词中间的是花括号展开。拒绝理由带一句英文提示：这是启发式检查，若只是命中提交说明等文字，去掉像路径的词重写。
    - 破坏性命令（`groupForbiddenAction`，复用 `protectedCommand` 的切词，独立规则）：递归删除 `rm -r[f]` / `Remove-Item -Recurse` / `del|erase /s` / `rd|rmdir /s`；`<包管理器> publish`；push 带 `--force` / `--force-with-lease` / `--force-if-includes` / `--delete` / `--mirror` / `--prune` 或其任意前缀缩写、含 f 或 d 的短选项、以 `+` 或 `:` 开头的 refspec；`git reset` 带 `hard` 的任意前缀长选项（`--har`）；`git clean` 白名单：`--` 之前的选项只能是由 `n d f x X q` 组成的短选项串或 `--dry-run` / `--quiet`（可缩写），且至少出现一次 `n` 或 `--dry-run`，否则（`-e`、`--exclude`、`--no-dry-run`、`-i`、未知选项）一律拒；带 `-c` / `--config-env` 全局选项且键以 `alias.` `remote.` `push.` `include.` `includeIf.` 开头的 git 命令，以及 `git config` 写 `alias.*` `push.*` `include*.*` `remote.*.push` `remote.*.mirror`，都拒；任何 git 子命令里的 `--mirror` 长选项前缀（`git remote add --mirror=push`）、命令里出现 `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` / `GIT_CONFIG_PARAMETERS`（`VAR=… cmd` 与 `$env:VAR=…`）也拒；直接打印凭据的 `gh auth token`、`gh auth status -t` / `--show-token`、`git credential`（任何子命令）也拒。git 工具与 shell 走同一套规则。
    - 路径（`shellSteps` 按顺序拆成 cd / 写入 / 搜索 / 普通词四类步骤，`groupPolicy.ts` 的 `commandPathRefusal` 按有效 cwd 解析）：
      - 变量：`~` 与 `KNOWN_VARIABLES` 清单 `HOME` `USERPROFILE` `APPDATA` `LOCALAPPDATA` `HOMEDRIVE` `HOMEPATH`，三种写法 `$X` / `${X}`、`$env:X`、`%X%` 都认（不区分大小写，如 Git Bash 的 `$USERPROFILE`、`%HOMEDRIVE%%HOMEPATH%`），路径展开与「参数里提到敏感根」用同一份清单，展开成真实值，单独出现也算像路径的词；其他变量（`$x`、`%X%`、`~user`）出现在写入目标、cd 去处、搜索类程序的参数里就拒，在普通词里按通配符处理。
      - 不带盘符的根路径（`\Users…`、`/Users/…`、展开后的 `%HOMEPATH%`、`cd\` 的去向）按有效 cwd 所在的盘解析（不用 agent 进程的当前目录），Windows 上 cwd 未知时直接拒。
      - 通配符：带 `*` `?` `[` `{`（花括号展开）或其他变量的词取第一个这样的段之前的字面前缀判断（`~/.c*/x` 的前缀是家目录）。
      - 有效 cwd：跟踪 `cd` `chdir` `pushd` `popd` `Set-Location` `sl` `Push-Location` `Pop-Location`；`popd` / `Pop-Location` / `cd -`、不带参数的 `pushd`、多个参数或带通配符的去处都使有效 cwd 未知；`cd..` `cd\` `cd/x`（PowerShell 与 cmd 的写法）拆成 cd 加去向；cd 出现在 `( … )` / `$( … )` 子 shell 里或管道 `|` 的任一侧时，之后的有效 cwd 未知。未知后绝对路径照常检查，相对路径一律拒。
      - 写入目标：删除类（`rm` `rmdir` `unlink` `del` `erase` `rd` `Remove-Item`/`ri` `Clear-Content`/`clc`）、移动改名类（`mv` `move` `ren` `rename` `Move-Item`/`mi` `Rename-Item`/`rni`）、复制与 tee 类（`cp` `copy` `Copy-Item`/`cpi` `xcopy` `robocopy` `tee` `Tee-Object`）的所有非 `-` 开头的词（`--` 之后全算），`-Path:值` / `--x=值` 的取值；`Out-File` / `Set-Content` / `Add-Content`（含 `sc` `ac`）取第一个位置参数与 `-参数:值`，`-Value` / `-Encoding` / `-InputObject` / `-Width`（无歧义的缩写）吃掉后一个词，第二个起的位置参数（绑定到 Value / Encoding）不算；不认识的 `-参数` 一律当开关、不吃后一个词；以及 `>` `>>` `&>` 重定向（后面没有目标的 `>` 不算，如提交尾注里的 `<a@b>`、`Promise<void>`、`-->`）。其余程序按表（`protectedCommand.ts` 的 `OUTPUT_OPTIONS` / `IN_PLACE_OPTIONS` 等）：

        | 程序 | 写入目标 |
        |---|---|
        | `sed -i` / `perl -i` | 脚本之外的所有非选项词 |
        | `curl` | `-o` / `--output` 的值（可连写 `-sSo`、紧跟 `-ox`） |
        | `wget` | `-O` / `--output-document` 的值 |
        | `Invoke-WebRequest`/`iwr`、`Invoke-RestMethod`/`irm` | `-OutFile` 的值 |
        | `tar` | `-C` / `--directory` 的值 |
        | `New-Item`/`ni` | 所有非选项词与 `-Path` 的值 |
        | `git` | `-C` / `--git-dir` / `--work-tree` 的值，`git worktree add <路径>` |
        | `find` | 带 `-delete` 或 `-exec|-execdir|-ok rm…` 时的路径参数（不带时是 `.`） |
        | 删除 / 移动类在段首或 `xargs` 之后 | 没有显式目标（目标来自管道）就拒 |

        写入目标按真实路径在工作区的 `.git` 里（含 `.git` 本身）也拒，写工具同样，防止直接改 `.git/config` 设 mirror 或 push refspec。目标（带通配符时取字面前缀）按真实路径必须在工作区内，解析不了就拒（`/dev/null`、`NUL`、`$null` 与 `2>&1` 这类句柄重定向放行）。按此规则，从工作区外复制进工作区也会被拦。
      - 敏感根与上级目录：cd 的去处、搜索类程序（`rg` `grep` `egrep` `fgrep` `ag` `ack` `findstr` `find` `fd` `ls` `dir` `tree` `du` `Get-ChildItem`/`gci` `Select-String`/`sls` `cat` `type` `gc` `Get-Content` `more` `less` `head` `tail` `tar` `zip` `7z` `Compress-Archive`）的每个非开关参数，以及命令和 git / git_readonly / run_checks 参数里像路径的词，解析后等于敏感根、是其上级或落在其中就拒（豁免同上：可读根，或 cwd 本身在该敏感根里时的 cwd 之内）。单独的 `/`、`\` 与 `/<字母>` 是 cmd 风格开关（`cmd /c`、`taskkill /f`、提交说明里的 ` / `），只在搜索类程序的参数里按路径算。
      - 参数里的字符串提到敏感根（绝对路径、`~`，或展开上述变量后的写法）也拒；文件名规则（`*.key`、`id_*`、`.env` 等）用在所有词上（含不带路径的 `cat id_rsa`、`git add server.key`、短选项紧跟的取值 `-T~/x`、`=` / `:` 之后的部分与去掉 `@` 的 `f=@server.key`），说明文字（`git -m`、`gh --title` / `--body` 的取值）与 grep 类的搜索模式也不例外（见下「已知的误拦」）：`git stash push -m wip id_rsa`、`grep "" .env`、`Select-String -Path .env .` 都拒绝。去掉引号与转义后为空的词只占位、不参与匹配。带 `{` 的词除了取 `{` 之前的字面前缀，还按 `{` `}` `,` 拆成片段逐个按完整规则检查（写入目标、cd 去处、普通词各自的规则），词两端不含空白、带逗号的 `{a,b}` 算花括号展开而不是代码块（`cat {~/.ssh/id_rsa,x}`、`cp a {../outside/b,c}` 拒绝）；不做真实展开，花括号里的片段以 `/` / `\` 开头、含完整的 `..` 路径段，或 `}` 后紧跟 `../` / `..\` 时直接拒绝（`cat src{/../../x,y}`、`ls src/{a,b}/../x`；`git log @{u}..HEAD`、`touch f{1..3}.txt` 放行）；剥掉 cwd 文本只在 cwd 本身位于敏感根里时进行。引号里的空格同样切词（带空格的绝对路径可能被多拦）；搜索类程序名不要求在行首，提交说明里出现 `find / x` 这类字样也会被拦。
    - 已接受的局限（拦不住）：

      | 局限 | 例子 |
      |---|---|
      | 编码 | base64 / 转义序列拼出的路径或命令 |
      | 用变量拼接路径 | `a=..; cat $a/x`（拼接后的变量在普通词里只看字面前缀） |
      | 解释器 | `node -e`、`python -c` |
      | 先写脚本再运行 | 在工作区写脚本后执行；改 `package.json` 的 scripts 后再 `pnpm test` |
      | 命令替换 | `` cat `echo ~`/.ssh/x ``、`$(…)` 生成的路径 |
      | MCP / 插件工具自身的行为 | 工具内部读写什么由工具决定 |
      | 违规内容靠模型自己判断 | 没有单独的审查步骤，纯文本与图片/附件里的违规请求由 Bot 自己的模型按固定安全提示词礼貌拒绝；越界操作仍靠工具护栏硬拦 |
      | 清单之外的写文件程序 | 上表与删除 / 移动 / 复制 / 写文件类之外的程序（如 `rsync`、`dd of=`、`unzip -d`） |
      | 整体提交 | `git add -A` / `git add .` 会把工作区里的密钥文件一起提交（命令里没有文件名）；密钥文件请写进 `.gitignore` |
      | 其他 CLI 自己打印的凭据 | `aws configure get`、`az account get-access-token`、`npm token list` 等（只固定拒绝 `gh auth token`、`gh auth status -t`、`git credential`） |
      | 花括号不做真实展开 | 只拆成片段检查；片段以 `/` / `\` 开头、含完整的 `..` 路径段，或 `}` 后紧跟 `../` / `..\` 的直接拒绝（`@{u}..HEAD`、`f{1..3}.txt` 放行）。`{a..z}` 这类序列不展开；片段与前缀 / 后缀拼出 `..` 的写法（`{x,.}./file`）与嵌套花括号拦不住 |
      | 未收录的变量 | `$PWD`、`$OLDPWD`、`%CD%`、`%TEMP%` 等不展开。出现在写入目标、cd 去处、搜索 / 读文件类程序的参数里时直接拒绝；其他程序的参数（如 `node x.js $TEMP/..`、`curl -T $PWD/../x`）只检查变量之前的字面前缀，拦不住 |
      | 会话里自定义的别名或函数 | `alias`、`function`、`Set-Alias`、`doskey` 改掉程序名后按程序名的规则失效（文件名规则照常） |
      | 映射盘符、同一条命令里新建的链接 | `subst` / `net use` 映射的盘符；`ln -s` / `mklink` 新建后在同一条命令里访问（已存在的链接按真实路径判） |
      | NTFS 备用数据流 | `.env:$DATA` 这类写法绕过工作区内的文件名规则（敏感根里的路径照常拦） |
      | 按设计不拦 | 读工作区外的非敏感文件；把工作区里的非敏感文件发到网上 |

    - 已知的误拦（宁可多拦，拒绝理由里的提示让模型自己改写）：

      | 误拦 | 例子 |
      |---|---|
      | 从工作区外复制文件进来 | `cp ../x/a.txt src/` |
      | `cd ..` 离开工作区 | 工作区在家目录下一层时 `cd ..` 就是家目录 |
      | 命令里提到家目录本身 | `echo $HOME`、`ls ~` |
      | 说明文字里单独的 `/users`、`/home`、`..`、`move /x` 等 | 提交或 PR 说明里的这些词被当成路径或程序 |
      | 管道删除 | `Get-ChildItem dist \| Remove-Item`、`… \| xargs rm`（拿不到目标） |
      | macOS 的 `sed -i ''` | 空备份后缀占了脚本的位置，真正的脚本按写入目标保守检查，脚本里有 `$`、`..` 等时被拒（`sed -i '' '/^$/d' a.ts`） |
      | 子 shell / 管道里 cd 之后的相对路径 | `(cd src && pnpm test) && cat a/b` |
      | 花括号后接 `..` 或片段以 `/` 开头 | `ls src/{a,b}/../x`、`ls {/tmp,x}` |
      | 说明文字与搜索模式里像密钥文件名的词 | `git commit -m "fix: refresh id_token"`、`rg "event.key" src`、`gh pr create --body "update id_token handling"`；拒绝提示让模型改写后重试 |
    - grep / find / ls 的结果按 `isGroupSensitivePath` 过滤。
  - 标签、状态与桌面显示：群名、发送者去掉控制字符（含 U+0085）、双向控制符与行 / 段分隔符后做 JSON 字符串编码，消息头形如 `["群名"] "发送者": <untrusted-content …>`（纯函数与解析函数位于 `@shared/botChatMessage`，`services/bots/prompt.ts` 保留转发）；会话标题里的群名同样清洗。发给模型与写入 pi jsonl 的原文不变；仅在桌面 Renderer 的会话投影层（`stores/sessions/reducer.ts`、`createSessionsStore.ts`）识别 `bot.chat` 群会话的用户消息，经 `parseChatMessage` / `formatGroupChatDisplay` 去掉 `<untrusted-content>` 包装后以纯文本方式显示为 `发送者：内容`（附件块若可被 `splitChatFiles` 识别则去掉外层包装后交由文件卡片显示，否则保留原样；格式不匹配原样返回），`UserMessageNavigator` 与折叠轮次标题也随之同步。`bots.status` 的 error 先去掉 URL 里的凭据（Telegram `/bot<token>`、查询参数值）再用 `redactSecrets`（已知密钥取 `collectAppSecrets`）脱敏才存进内存；读不到已知密钥时只显示一句通用提示。
- **定时任务**（`services/bots/scheduler.ts`，应用启动后开始，退出前停掉）：
  - 调度：按本机本地时间算下一次运行，每 30 秒检查一次到期计划；启动时从「现在之后的下一次」开始算，Fynvra 未运行期间错过的运行不补跑。同一计划上一次尚未结束时跳过本次并记为 `skipped`；多个计划同时到期时串行排队依次运行。
  - 运行与无人值守：每次运行为该 Bot 新建桌面会话（标题 `<计划名> · <MM-DD HH:mm>`），投递 `prompt` 并附无人值守运行说明，最长等 30 分钟（超时中止该轮并记为 `failed`），取最后一段非空助手文字作为结果，最后写回 `lastRunAt`、`lastStatus`（`ok` / `failed` / `skipped`）与 `lastSessionId` 并广播 `bots:changed`。运行期间通过 `agentHost.setUnattended(sessionId, true)` 将该会话的审批请求一律自动以 `deny` 拒绝、不推给 Renderer 也不通知旁路观察者；该轮结束后在 `finally` 中关闭无人值守，用户随后在该会话续聊时审批照常弹出。
  - 推送：`deliver.desktop` 为 true 时通过 `showDesktopNotification` 发桌面通知（标题 `<Bot 名> · <计划名>`，成功正文取结果前 120 字并附带目标会话跳转；失败正文写失败原因）；仅开启了 `groups: true` 的 Bot 在表单里展示「推送到群」并可选已加入的群，未开启群聊的 Bot 不展示群推送选项（编辑保存时仍保留原有已存的群推送目标）；`deliver.chats` 运行时先检查当前 Bot 仍开启 `groups: true`（未开启则只记日志跳过推送，桌面通知照常；重新开启群聊后恢复推送），且只推给 `chats` 里仍存在且 `botIds` 仍包含该 `schedule.botId` 的群 / 私聊（其余跳过并只记日志，运行成功时发送），先过 `filterBotOutbound`（命中密钥改发 `bots.replyBlocked`，读本机信息失败 fail-closed 放弃推送），文字前加 `【<Bot 名>】`，经 `bots.reply` 发出（不带 `replyToMessageId`）。支持「立即运行」（`runNow`）。
- **连接器 API**（`api/bots.ts`，全部需要 `bot` 权限，入参从 `unknown` 收窄、拒绝多余键；作者用的类型在 `appPluginApi.ts`）：
  - `bots.inbound({ chatId, chatType: 'group' | 'p2p', chatTitle, sender: { id, label }, messageId, text, attachments? })` → `{ accepted: boolean; reason?: 'candidate' | 'inactive' | 'no-workspace' | 'queue-full' }`。chatId / messageId / sender.id 1–200 字符，chatTitle / sender.label ≤ 200 字符，text ≤ 64 KB（UTF-8）且没有附件时非空；attachments 最多 20 个，文件与名称规则见 §7.14 连接器附件（写在 `${api.dataDir}/attachments/`）。消息是异步处理的：附件文件在收到这条的 `bots.reply` 之前不要删。
  - `bots.status({ connected: boolean; error?: string })` → `null`：error ≤ 500 字符，脱敏后（见「群会话护栏」）按插件记在内存里给界面显示，插件进程退出时清除。
  - 事件 `bots.reply { chatId, replyToMessageId?, text }`：只推给该群所属的插件，文字已经过出站过滤。
  - **连接器接口不变**：`bots.inbound` 的入参和返回的 reason 码（`candidate` / `inactive` / `no-workspace` / `queue-full`）、`bots.status`、`bots.reply` 事件都不改，连接器插件无需修改。
  - 生命周期：进程启动后（`runtime` 的 `onLaunched`）带 `bot` 权限的插件只加载数据状态，不再自动创建任何 Bot；进程退出（`onExited`）清掉连接状态；插件被删除（`appplugins:remove` 的 `onRemoved`）时删掉它的 chats、candidates、连接状态与排队中的消息，所有 Bot 保留。
- **IPC**（领域 `bots`，入参 `unknown` 收窄、拒绝多余键，Renderer 只传 id 与简单字段；没有任何通道能写会话的 `bot` 或定时任务的 `lastRunAt` / `lastStatus` / `lastSessionId`）：`bots:list`（无参 / `{}` → `{ view: { bots, defaultBotId?, chats, candidates, connectors: [{ pluginId, name, connected, error? }], workDirs?: Record<string, { path, custom, exists }> } }`；connectors 为已安装且带 `bot` 权限的插件）、`bots:create`（`{ name, copyFromRoleId?, workspaceId?: string | null, avatar?, groups? }`，带 `copyFromRoleId` 时从角色仓库读取并复制 `BotConfig`，角色不存在返回错误，不带则使用 `defaultBotConfig()`；`workspaceId: null` 表示独立 Bot，`groups` 表示允许在群聊里使用且开启时名字须唯一；拒绝多余键）、`bots:update`（`{ id, name?, config?: BotConfig, workspaceId?: string | null, avatar?: BotAvatar | null, groups? }`，至少一项；`config` 经 `parseBotConfig(..., true)` 收窄并拒绝多余键，且仅在 `config` 实际变更时调 `agentHost.refreshBot(id)`；`workspaceId: null` 切回独立；`avatar: null` 恢复默认；涉及开启 `groups` 或修改开启 `groups` 的 Bot 名称时校验重名；关闭当前默认 Bot 的 `groups` 时同次保存清除 `defaultBotId`；拒绝多余键；`kind: 'image'` 由 Main 用 `nativeImage` 重解码校验 ≤ 512px 并缩放到 256×256 PNG 重编码后再落盘）、`bots:remove`（`{ id }`，所有 Bot 均可删除；独立 Bot 一并移除私有工作区登记，并一并删掉该 Bot 的定时任务、从所有群的 `botIds` 中移除，若为默认 Bot 同次保存清除 `defaultBotId`，自选工作文件夹与默认私有目录均保留在磁盘）、`bots:set-default`（`{ id: string | null }`，`null` 清除默认 Bot，非 `null` 时须指向存在且 `groups: true` 的 Bot）、`bots:allow-candidate`（`{ pluginId, chatId, botId }`，把候选转成群且 `botIds` 为 `[botId]`）、`bots:ignore-candidate` / `bots:remove-chat`（`{ pluginId, chatId }`，其中 `bots:remove-chat` 用于忽略已没有任何 Bot 的群）、`bots:set-chat-bot`（`{ pluginId, chatId, botId, joined }`，把 Bot 加入群或从群里移除，移除最后一个 Bot 后群仍留在 `chats` 中）、`bots:open-session` / `bots:new-session`（`{ id }` → `{ session }`）、`bots:model-info`（`{ id }` → `BotModelInfo`，返回 `{ model, source: 'bot' | 'default', warning? }`）、`bots:choose-work-dir`（`{ id }`，Main 弹目录选择框 `['openDirectory', 'createDirectory']`，`defaultPath` 为当前工作文件夹；取消返回 `{ ok: true, canceled: true }`，经 `validateBotFolder` 校验通过后，命中已登记可见项目则改绑，否则就地迁移唯一私有工作区路径并绑回，返回 `{ ok: true, path }`）、`bots:reset-work-dir`（`{ id }`，把私有工作区路径改回 `<userData>/bots/<botId>/` 并创建缺失默认目录，改绑回该私有工作区）、`bots:schedules-list`（无参 / `{}` / `{ botId? }` → `{ schedules }`）、`bots:schedule-save`（`{ id?, botId, name, prompt, when, deliver, enabled }` → `{ schedule }`）、`bots:schedule-remove`（`{ id }`）、`bots:schedule-run-now`（`{ id }`）；非空工作区在创建 / 修改时须存在。数据、计划或连接状态变化时推 `bots:changed`。会话视图 `SessionSummary.bot` 只读。
- **所属层与必改文件**：core `types.ts`、`bots/bots.ts`、`roles/builtin.ts`；shared `botChatMessage.ts`、`types/bots.ts`、`types/appPluginApi.ts`、`types/chat.ts`、`types/ipc.ts`、`types/memory.ts`、`types/agent.ts`、`types/pluginMarket.ts`、`i18n/main/*`；agent-runtime `approval/groupPolicy.ts`、`session/createRoleSession.ts`；Main `services/bots/{store,service,folder,runtime,scheduler,prompt,instance}.ts`、`services/appPlugins/api/{bots,index}.ts`、`services/appPlugins/runtime.ts`、`services/agentHost/agentHost.ts`、`services/sessions/sessionStore.ts`、`ipc/{bots,memory,sessions,appPlugins,index}.ts`、`index.ts`；preload `domains/bots.ts`、`index.ts`、`types.ts`；Renderer `components/bots/*`、`components/settings/{BotsSettings,RolesSettings,MemorySettings,settingsViewStore}.tsx?`、`stores/{bots,sessions/*}.ts`、`i18n/*`；插件宿主 `appPluginHost/host.ts`。
- **明确不做（本阶段）**：队列不落盘，单轮没有超时（会话停在待审批时队列会等待）。

## 8. 分阶段

- **Wave 1（并行三张卡）**：`app-shell`（Electron 骨架 + settings + IPC 约定 + 布局壳）、`core-domain`（packages/core）、`agent-runtime`（packages/agent-runtime）。
- **Wave 2**：Main 接入 worker 进程与两个包；聊天 UI（流式、工具卡片、会话内审批）；Providers / Roles / Skills / MCP 设置页；Orchestration 面板（任务卡、worker 实时输出、diff）。
- **Wave 3**：导入本机 Claude Code / Codex 配置；Git Checkpoint；打包发布。

## 9. Wave 2 跨卡契约（并行卡片的共同边界）

Wave 2 的卡片并行开发，彼此只能通过本节定义的接口对接。**本节列出的文件内容是规范性的**：拥有该文件的卡片必须按此创建；
需要它但不拥有的卡片，可以在自己的分支里创建**逐字相同**的文件（相同内容的新增文件合并时不会冲突），不要改动。

### 9.1 共享文件的追加约定（避免合并冲突）
- `src/shared/types/ipc.ts`：每个领域在 `IPC_CHANNELS` 里追加自己的一段，用 `// --- <domain> ---` 注释隔开，放在对象末尾。
- `src/preload/`：每个领域一个文件 `src/preload/domains/<domain>.ts`，导出 `create<Domain>Api(…)` 工厂和 `<Domain>Api` 类型；`src/preload/index.ts` 与 `src/preload/types.ts` 只各加一行。
  领域文件**不 import electron**：`index.ts` 把 `ipcRenderer`（或一个 `{ invoke, subscribe }` 桥）传进工厂。
  理由：`types.ts` 属于 Renderer 的类型程序（`tsconfig.web.json` 包含它），它要引用领域文件的 `<Domain>Api` 类型；
  领域文件一旦 import electron，`electron.d.ts` 顶部的 `/// <reference types="node" />` 会把 Node 全局类型带进 Renderer，
  `process` 等不再报 TS2591，护栏悄悄失效。
- `src/main/ipc/index.ts`：每个领域只加一行 `registerXxxHandlers()`。
- `src/renderer/App.tsx` / 布局文件只允许加挂载点（一行 import + 一行 JSX）。

### 9.2 `src/shared/types/chat.ts`（归属：agent-host；chat-ui / orchestration-ui 可逐字复制）
```ts
import type { FynvraSessionEvent, ThinkingLevel } from '@fynvra/core'; // 事件类型由 Task 10 挪进 core；src/shared 不得 import agent-runtime

export type SessionStatus = 'idle' | 'running' | 'waiting-approval' | 'error';
/** 设置里的服务 id + 模型 id（只存 id 引用）+ 思考档位（Task 17）+ Fast（可选，缺省关闭） */
export interface SessionModelRef { providerId: string; modelId: string; thinking?: ThinkingLevel; fastMode?: boolean; }
export interface SessionSummary {
  id: string; workspaceId: string; roleId: string; title: string; cwd: string;
  worktreeId?: string; parentSessionId?: string; dispatchId?: string;
  status: SessionStatus; createdAt: number; updatedAt: number;
  model?: SessionModelRef;
  planMode?: boolean;    // 计划模式（§7.10）：仅开启时为 true，随会话记录保存在 sessions.json
  archivedAt?: number;   // 归档时间（Task 26）：手动归档或闲置扫描；恢复、会话再次运行时清除
  awaitingWorkers?: true; // 主 agent 还有未完成的编排任务（Main 现算，见 §9.3「等待 worker 的主 agent」）
}
export type ChatRole = 'user' | 'assistant';
export interface ChatToolCall {
  id: string; name: string; args: unknown;
  status: 'running' | 'done' | 'error'; output?: string; durationMs?: number;
}
/** 输入框粘贴的图片：base64（不含 data: 前缀）。缩放、转 PNG 由 pi 在 worker 里做 */
export interface ChatImage { data: string; mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; }
/**
 * 输入框的文档附件（文本（BOM → UTF-16 探测 → 严格 UTF-8 → 严格 GB18030 → 有损择优；可疑字符超过 10% 视为二进制） / PDF / .docx / .xlsx）：Renderer 抽出纯文本，文件名只用 File.name（不含路径）。`.xlsx` 用 read-excel-file 按工作表转 TSV。
 * 不单独过 IPC：发送时 appendChatFiles 按 pi CLI `@file` 格式拼进正文，文件块在前、用户正文在后：
 * `<file name="a.md">\n内容\n</file>\n正文`（内容里的 </file> 转义为 <\/file>）。jsonl 里的 user 正文因此带着附件块，
 * Renderer 显示时用 splitChatFiles 从开头拆出来显示成文件标签；自动标题与回复建议也只看拆出的正文。
 * 上限（Renderer）：每条 ≤ 10 个，单个原始文件 ≤ 32 MiB，内联的附件文字合计 ≤ 200,000 字符；Main 只有 prompt 的 MAX_PROMPT_CHARS 兜底。
 * 超过内联合计的那个文档不拒绝：Renderer 把抽出的纯文本（文本文件解码后的文字，PDF / docx / xlsx 抽出的文字，一律 UTF-8）经
 * `sessions:save-attachment` 交给 Main，Main 写成 `<userData>/session-attachments/<sessionId>/<随机前缀>-<安全文件名>`
 * （只留 `[A-Za-z0-9._-]`，保留扩展名；PDF / docx / xlsx 与无扩展名的再加 `.txt`；不进用户工作区、不用用户原始路径），
 * 返回绝对路径、字节数与行数；草稿里该文件的 text 换成 chatFileCopyNote 生成的说明（文件名、大小、行数、副本路径，提示用 read / grep
 * 分段查看），仍按上面的块格式与转义拼进正文，气泡照常显示为文件标签。抽取文字本身的上限为 32M 字符，副本 UTF-8 上限 32 MiB。
 * 副本目录经 spawn spec 的 `attachmentsDir` 交给 worker，审批门把它当只读根：write / edit / apply_patch 等写目标在里面就直接拒绝（任何档位；
 * bash 等命令工具不做路径判定，照常按档位审批），
 * 档位会话的 read / grep / find / ls 也可以读它。会话删除时 Main 删掉该会话的副本目录（失败只记日志，不阻塞删除）。
 */
export interface ChatFile { name: string; text: string; }
export interface ChatMessage {
  id: string; sessionId: string; role: ChatRole; text: string; thinking?: string;
  images?: ChatImage[];  // 只用于 user 消息；带图片的正文不含 pi 接在末尾的 [Image …] 提示行
  toolCalls: ChatToolCall[]; createdAt: number; streaming: boolean;
  usage?: { inputTokens: number; outputTokens: number; costUsd?: number };
}
export type ApprovalKind = 'command' | 'file-edit' | 'file-write' | 'mcp' | 'network' | 'plugin';
export type ApprovalDecision = 'allow' | 'allowSession' | 'deny';
export interface ApprovalRequest {
  id: string; sessionId: string; kind: ApprovalKind; title: string; detail: string; expiresAt: number;
}
/** Main → Renderer 推送（通道 `sessions:event`）。 */
export interface SessionEventEnvelope { sessionId: string; event: FynvraSessionEvent; }

// 模型选择（Task 17）：可选档位由 worker 按 pi 内置目录的 reasoning / thinkingLevelMap 算出，
// pi 目录外的模型按设置里模型条目的 reasoning 标记；只留 fynvra 有的档位（pi 另有 max）
export interface ModelThinkingCapability { thinkingLevels: ThinkingLevel[]; defaultThinking?: ThinkingLevel; } // 空数组 = 不支持推理
/** 请求的档位在集合里就用它，否则回落到模型的默认档位；Renderer 换模型与 worker 落定档位都按这一条 */
export function pickThinkingLevel(capability: ModelThinkingCapability, requested?: ThinkingLevel): ThinkingLevel | undefined;
export interface ModelOption extends ModelThinkingCapability { id: string; name: string; }
export interface ModelProviderOption { providerId: string; name: string; api: ProviderApi; models: ModelOption[]; } // 只列启用且有 key 的服务，不带 key 与地址
export interface ModelOptions { providers: ModelProviderOption[]; lastUsed?: SessionModelRef; }  // lastUsed：settings.json preferences.lastModelByWorkspace（含思考档位与 Fast）
```

### 9.3 `window.fynvra.sessions`（归属：agent-host；chat-ui 消费）
```ts
export interface SessionsApi {
  /** 默认不含归档的会话；includeArchived 时一并列出（带 archivedAt） */
  list(workspaceId: string, options?: { includeArchived?: boolean }): Promise<IpcResult<{ sessions: SessionSummary[] }>>;
  create(input: { workspaceId: string; roleId: string; model?: SessionModelRef }): Promise<IpcResult<{ session: SessionSummary }>>;
  remove(sessionId: string): Promise<IpcResult>;
  /**
   * images：最多 10 张，单张解码后 ≤ 20 MiB、合计 ≤ 50 MiB，有一张不合法就整条拒绝；
   * 带图片时 text 可以为空，不带时不能全是空白
   */
  prompt(input: { sessionId: string; text: string; images?: ChatImage[] }): Promise<IpcResult>;
  /** 超过内联上限的文档文字（UTF-8，≤ 32 MiB）存成会话的只读副本；name 只是显示名，副本位置与文件名由 Main 决定（见 §9.2 ChatFile） */
  saveAttachment(input: { sessionId: string; name: string; content: Uint8Array }): Promise<IpcResult<{ copy: ChatFileCopy }>>; // ChatFileCopy = { path, bytes, lines }
  abort(sessionId: string): Promise<IpcResult>;
  /** 从 pi jsonl 重建的消息投影；Renderer 切换会话时调用 */
  history(sessionId: string): Promise<IpcResult<{ messages: ChatMessage[] }>>;
  respondApproval(input: { sessionId: string; requestId: string; decision: ApprovalDecision }): Promise<IpcResult>;
  /** 换模型 / 思考档位 / Fast：运行中拒绝；解析失败返回可读错误、记录不变；成功后下一次 prompt 起生效，pi 会话历史保留 */
  setModel(input: { sessionId: string; model: SessionModelRef }): Promise<IpcResult<{ session: SessionSummary }>>;
  modelOptions(input?: { workspaceId?: string }): Promise<IpcResult<ModelOptions>>;
  /** 计划模式开关（§7.10）：派发出的 worker 会话拒绝；运行中也能切 */
  setPlanMode(input: { sessionId: string; enabled: boolean }): Promise<IpcResult<{ session: SessionSummary }>>;
  archive(sessionId: string): Promise<IpcResult<{ session: SessionSummary }>>;   // 运行中拒绝
  unarchive(sessionId: string): Promise<IpcResult<{ session: SessionSummary }>>; // 闲置计时重新开始
  sweep(): Promise<IpcResult<{ archived: number; removed: number }>>;            // 按设置立即扫一次
  onEvent(cb: (envelope: SessionEventEnvelope) => void): Unsubscribe;
  onSessionsChanged(cb: (workspaceId: string) => void): Unsubscribe;
  onApprovalRequest(cb: (request: ApprovalRequest) => void): Unsubscribe;
}
```
通道：`sessions:list|create|remove|prompt|save-attachment|abort|take-back-queued|history|respond-approval|set-model|model-options|set-plan-mode|archive|unarchive|sweep`，推送 `sessions:event`、`sessions:changed`、`sessions:approval-request`。审批响应只接收 session / request id 和 decision，不接收工具参数或路径；Main 核验真实待审批请求后才转发答复。`sessions:save-attachment` 入参只有 `{ sessionId, name, content }`（多余键拒绝）：会话须存在；content 为非空 Uint8Array / ArrayBuffer、≤ 32 MiB；name ≤ 255 字符、不含路径分隔符与控制字符、不是 `.` / `..`。`sessions:prompt` / `sessions:steer` 发给任务已 failed、当前尝试已结算的 worker 会话时直接拒绝，提示到主 agent 会话用 `reject_work` 重试（只拦用户经 IPC 发的消息，launcher 投递不受影响）。

- **归档**（Task 26）：`sessions:list` 传 workspaceId 时不列归档的会话，传 `{ workspaceId, includeArchived: true }` 一并列出。
  归档只记 `archivedAt`（不改 `updatedAt`），并让会话退出 worker；`preferences.cleanupWorktreeOnArchive` 打开时经
  `OrchestrationService.cleanupMergedWorktree` 删掉它的 worktree 与分支（只删经 merge_worktree 合并过、干净、合并后没有新提交的）。
  恢复清掉 `archivedAt` 并把 `updatedAt` 设为当前时间；会话再次运行（用户发消息、主 agent 打回）时注册表自动清掉 `archivedAt`。
  Main 启动后 30 秒、之后每小时按 `preferences.archiveIdleDays` / `deleteArchivedDays` 扫描（`sessions:sweep` 立即扫一次），
  删除与 `sessions:remove` 相同（pi jsonl 保留）。
- **等待 worker 的主 agent**：会话作为 `coordinatorSessionId` 的 Run 里还有 todo / in-progress / in-review 任务（或工作流有运行中节点、待启动意图）时，
  Main 在摘要上现算 `awaitingWorkers: true`（`OrchestrationRegistry.hasActiveWork`，不落盘；`SessionStatus` 仍是四种），
  只在某工作区该集合翻转时广播 `sessions:changed`。空闲且带标志的会话显示蓝色空心圆环「等待 worker 回复」；批量归档（含归档闲置、全选）
  与闲置扫描都跳过它（批量操作提示跳过数量），免得留下没人审查、合并的 worker；会话菜单里的单个「归档」不受限。

- **换模型 / Fast**（`sessions:set-model`）：Main 用 `ModelResolver` 解析（协议不支持 Fast 时清掉该开关）→ 更新会话记录（sessions.json）→
  会话已在 worker 里时发 `set-model`（spec 同 `spawn-session` 的 `ResolvedModelSpec`，带 `fastMode`）→ worker 注册 provider 后调 pi 的
  `setModel` / `setThinkingLevel`，并更新本会话 onPayload 的 Fast 开关。换不成功时 worker 关掉该会话并报 fatal `session-error`，
  Main 下次使用前按记录重新 spawn。
- **可选档位**（`sessions:model-options`）：Main 不加载 pi，经进程级的 `describe-models` / `models-described` 问 worker，结果按
  （协议, 模型 id, reasoning 标记）缓存；worker 用的是与注册模型同一份目录模板（同 id 同协议时官方 provider 的条目优先）。
- **派发的 worker 会话**：用角色的 `model`；角色没配时继承主 agent 会话当前的模型、档位与 Fast。显式指定的模型或角色模型
  不继承 Fast。审批档位随主 agent：按派发时主 agent 会话的当前档位（用户可能切过），没有主 agent 时才用角色自己的。

### 9.4 `window.fynvra.orchestration`（归属：orchestration-host；orchestration-ui 消费）
```ts
import type { Run, Task, Dispatch, Worktree, Message } from '@fynvra/core';
export interface OrchestrationSnapshotView { runs: Run[]; tasks: Task[]; dispatches: Dispatch[]; worktrees: Worktree[]; messages: Message[]; }
export interface OrchestrationApi {
  snapshot(workspaceId: string): Promise<IpcResult<OrchestrationSnapshotView>>;
  /** 读 dispatch 对应 worker 会话的输出（与 read_worker_output 同源） */
  readWorkerOutput(input: { dispatchId: string; cursor: number }): Promise<IpcResult<{ text: string; total: number; done: boolean }>>;
  reviewDiff(dispatchId: string): Promise<IpcResult<{ branch: string; baseCommit: string; files: string[]; stat: string; diff: string }>>;
  changes(input: { workspaceId: string; sessionId?: string }): Promise<IpcResult<SessionChanges>>;
  onChanged(cb: (workspaceId: string) => void): Unsubscribe;
}
```
通道：`orchestration:snapshot|read-worker-output|review-diff|changes`，推送 `orchestration:changed`。

### 9.5 Main 内部接口（agent-host ⇄ orchestration-host，最终在 `src/main/index.ts` 接线）
```ts
// 归属：orchestration-host，文件 src/main/services/orchestration/launcher.ts
export interface WorkerSessionLauncher {
  // worktreeId：in-place 的尝试（工作区没有 git）没有，cwd 就是工作区目录
  createWorkerSession(input: { workspaceId: string; runId: string; dispatchId: string; roleId: string; cwd: string; worktreeId?: string; brief: string }): Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>;
  // Ordinary instructions return after delivery; freshAttempt waits are cancellable until delivery
  promptSession(sessionId: string, text: string, options?: { freshAttempt?: boolean; signal?: AbortSignal }): Promise<{ ok: true } | { ok: false; error: string }>;
  // Undefined means present/unknown, not failed; registry loading must have finished
  sessionFailure?(sessionId: string): string | undefined;
  onSessionFailure?(listener: () => void): () => void;
  readTranscript(sessionId: string, cursor: number): Promise<{ ok: true; text: string; total: number; done: boolean } | { ok: false; error: string }>;
  disposeSession(sessionId: string): Promise<void>;
}
// orchestration-host 导出：
export function createOrchestrationHost(deps: {
  workspace: Workspace; coordinatorSessionId: string;
  coordinatorBranch: string;          // 工作区 vcs 为 none 时为空串（不读分支，整条编排不跑 git）
  store: OrchestrationStore; git: GitWorktreeManager; inbox: Inbox; launcher: WorkerSessionLauncher; roles: RoleStore;
  runChecks: (cwd: string, command: string, signal?: AbortSignal) => Promise<{ exitCode: number; output: string; durationMs: number }>;
  resolveWorktreesRoot: (workspace: Workspace) => Promise<string>; // worktree 托管根目录，每次建 worktree 时现算（store 里推导不出来）：
                                      // preferences.worktreesRoot 配置时为 <根目录>/<仓库目录名>，否则仓库同级的 <仓库目录名>-worktrees，
                                      // 默认位置不可写等情况退回 userData/worktrees（src/main/services/orchestration/worktreesRoot.ts）
  exec: ExecFn;                       // 合并前用 symbolic-ref 确认仓库仍检出在 coordinatorBranch（merge 合进当前检出的分支）；review 取 --stat
  checkPolicy?: CheckCommandPolicy;   // run_checks 白名单，默认 DEFAULT_CHECK_COMMAND_POLICY
  now?: () => number;                 // 时钟，默认 Date.now
}): OrchestrationHost;
export function createWorkerHost(deps: { store: OrchestrationStore; inbox: Inbox; runId: string; dispatchId: string; now?: () => number }): WorkerHost;

// 归属：agent-host，文件 src/main/services/agentHost/types.ts
/** 设置里的模型引用：providerId 是「设置 → 模型服务」里的服务 id；fastMode 是会话自己的请求选项 */
export interface ModelRef { providerId: string; modelId: string; fastMode?: boolean; }
export interface ModelResolver { resolve(ref: ModelRef | undefined): Promise<{ ok: true; model: ResolvedModelSpec; ref: ModelRef } | { ok: false; error: string }>; }
/** 跨进程可序列化的模型描述；worker 进程内再换成 agent-runtime 的 ResolvedModel */
export interface ResolvedModelSpec {
  providerId: string; api: string; baseUrl?: string; apiKey?: string; modelId: string; thinking?: ThinkingLevel;
  fastMode?: boolean; // 会话自己的 Fast 开关；只对 OpenAI Responses / Chat Completions 发送 service_tier
  reasoning?: boolean; // 设置里模型条目的 reasoning 标记：只对 pi 目录里没有的模型生效（Task 17）
  contextWindow?: number; maxOutput?: number; // 设置里模型条目的窗口 / 最大输出（正整数，非法值丢弃）
}
export interface AgentHost {
  implementsLauncher(): WorkerSessionLauncher;      // 供 orchestration-host 使用
  setOrchestrationHostFactory(f: (coordinatorSessionId: string, workspaceId: string) => OrchestrationHost | null): void;
  setWorkerHostFactory(f: (sessionId: string) => WorkerHost | null): void;
}
```

- **模型引用与运行时 provider 键**：`ResolvedModelSpec.providerId` 是运行时 provider 键（`fynvra-` + baseUrl 与 key 的哈希），
  worker 按它注册 pi provider，不是设置里的服务 id；`ref` 是实际解析的设置引用（ref 缺省时即选中的默认模型），
  会话记录与 `SessionSummary.model` 存它，每次 spawn 再按它解析。`fastMode` 只在服务协议支持时写进 spec，Main 解析时统一校验。
  窗口优先级（`src/agent/models.ts`）：spec 带的设置值（用户填写或导入 / 远程列表带来的真实值）> pi 目录同名条目（先同协议、再跨协议跨 provider；不区分大小写、忽略 `vendor/` 前缀，官方 provider 优先；能力照搬它，跨协议时不带它的 compat）> 推断与兜底（估计值，内部压缩仍按它算）；`maxTokens` 不超过 `contextWindow`，来源记为 `windowSource`。
  设置值由 Main 自动探测补齐（`src/main/services/providers/modelLimits.ts`，不让用户手填）：worker 的 `context_runtime` 快照报 `windowSource: 'estimated'` 时才在后台探测（会话打开即发首个快照，所以启动后就开始；不阻塞启动，同一服务 + 模型每次运行只探一次）；设置值与 pi 目录里有的模型不探测，目录值不写进设置、随 pi 目录更新，来源依次为① 服务端列模型接口条目里的元数据（`context_length` / `max_model_len` / `max_input_tokens` / `top_provider.context_length` 等）② 公开目录 models.dev（匿名 GET `https://models.dev/api.json`，不带 key 与用户数据，走 net.fetch 与应用代理；压缩成 id → 上限缓存在 `userData/model-metadata/models.dev.json`，7 天有效，离线时用旧缓存；id 不区分大小写、去 `vendor/`，官方厂商优先），取第一个查到的，只补缺失字段；③ 任何来源下，会话的 `error`（source `model`）是上下文超限且报错里带上限时，覆盖写入该值（端点自己报的最可信）。写回 providers.json 后 agentHost 对用着该模型的活会话发 `set-model`（只改窗口 / 最大输出，忙时等本轮结束）。失败静默，只记一条不含 key 的日志。
- **接线**（`src/main/index.ts` 调 `connectOrchestration`）：`setLauncher(agentHost.implementsLauncher())`；两个 Host 工厂在
  host 调用到达时按会话查编排注册表（Dispatch 在 `createWorkerSession` resolve 之后才写入）；worker 会话的 `parentSessionId`
  经 `Run.coordinatorSessionId` 反查（launcher 入参只有 runId）；启动或恢复任何会话之前 `await openAll()`。
- **失效尝试恢复**：服务加载完成、launcher 接线完成后，只在会话注册表完整读取并证明 worker 会话缺失，或 Main 收到当前 generation 的明确 fatal、运行中进程退出、aborted、非模型来源的最终 error（派发 worker 的模型错误见下条）、退出应用中断时，将当前未结算 Dispatch 记为 failed，Task 从 in-progress 改为 failed，投递失败原因并持久化、广播 changed。启动加载中、注册表不可读/部分损坏、尚未 fork、正常 idle、审批与 askCoordinator 等待均不是失败证据；不按超时或无输出判断。每次检查重验当前 attempt，反馈投递中的新 Dispatch 暂不参与绑定或恢复，避免注册/投递竞态。snapshot/list/wait 可触发检查，删除/异常退出事件及时触发；用量 readSnapshot 保持只读。已有报告/历史和 worktree/分支保留，in-review/completed/abandoned 不改，重复检查不复写 outcome。成功汇报仍需协调者验收；接管合并或 Git 祖先关系不能自动将遗留任务标为 completed。
- **模型错误不结算尝试**：所有会话的 pi 同轮重试由 `createSessionSettings()` 设为 `maxRetries: 10, baseDelayMs: 2000, maxAgentDelayMs: 60000`（退避 2/4/8/16/32/60×5 秒，约 6 分钟），只重试 pi `isRetryableAssistantError` 认定的网络 / 服务错误。重试用完后本轮以 `error{source:'model'}` 结束、会话停在 `error` 时，派发出去的 worker（会话记录有 `dispatchId`）不记 interruption，会话、worktree 与当前尝试（含工作流运行中节点）保持未结算；协调者唤醒器在 `agent_settled` 2 秒后仍见 `error` 时调 `registry.workerErrored`，给主 agent 投一条 `worker interrupted by a model error` escalation（错误原文截到 500 字；同 dispatch 同 subject 未确认时不重复投），提示用 `send_to_worker` 让原 worker 在同一会话继续，确实不行才 `reject_work` 或 `cleanup_worktree abandon`。用户中止、致命 `session-error`、进程崩溃、会话丢失、压缩 / host 来源的错误及非派发会话仍按上条判失败。应用重启后 error 状态照存、尝试仍未结算，未确认的 escalation 留在收件箱由唤醒器继续投递。

### 9.6 `src/shared/types/llm.ts`（归属：settings-ui；agent-host 可逐字复制）
```ts
export type ProviderApi = 'anthropic-messages' | 'openai-responses' | 'openai-completions' | 'google-generative-ai';
export interface ModelEntry { id: string; name: string; contextWindow?: number; maxOutput?: number; reasoning?: boolean; }
export interface ModelProvider { id: string; name: string; api: ProviderApi; baseUrl?: string; enabled: boolean; models: ModelEntry[]; }
/** Renderer 侧看到的脱敏形态 */
export interface ModelProviderView extends ModelProvider { hasApiKey: boolean; apiKeyHint?: string; }
export interface SkillEntry { id: string; name: string; path: string; description?: string; enabled: boolean; }
export interface McpServerEntry { id: string; name: string; transport: 'stdio' | 'sse' | 'http'; command?: string; args?: string[]; url?: string; enabled: boolean; }
/** Renderer 侧 env / headers 只给键名 */
export interface McpServerEntryView extends McpServerEntry { envKeys: string[]; headerKeys: string[]; }
```
settings-ui 还提供 `src/main/services/providers/resolveModel.ts` 导出 `createModelResolver(): ModelResolver`（形状同 9.5）。
持久化：`userData/providers.json`（含明文 key，仅 Main）、`userData/skills.json`、`userData/mcp.json`、`userData/roles/<id>.json`、`userData/plugins.json`（§7.12）、`userData/workflows.json`（§7.13）。
模型服务「从本机导入」（`src/main/services/providers/import/`，只读，只在用户打开导入并勾选来源时读取）：来源依次为 Claude Code（`~/.claude/settings.json`）、Codex（`~/.codex/config.toml` + `auth.json`）、CC Switch（`~/.cc-switch/cc-switch.db` 的副本）、pi（`<agent-dir>/models.json` + `auth.json`，`<agent-dir>` = `PI_CODING_AGENT_DIR`，缺省 `~/.pi/agent`；平时不读 `~/.pi`）。pi 只导入协议受支持且有模型的 provider，名称取 provider 键名；只覆盖内置服务地址等不完整的条目跳过并提示。key 优先取 auth.json 里 `type: 'api_key'` 的条目，其次 models.json 的 `apiKey`；`$NAME` / `${NAME}` 取环境变量（缺失则视为无 key 并提示），`$$` / `$!` 转义；`!command` 形式的 key **绝不执行**，视为无 key 并提示手动填写。明文 key 只在 Main 内存，Renderer 只拿脱敏候选；warning 不带 key 与配置原文。

### 9.7 本机 `agy acp`（Google Antigravity CLI，内置服务 `agy-cli`）

- **定位与运行时模型**：通过 `agy acp --disable-telemetry --include-default-customizations=false`（stdio JSON-RPC 2.0）将用户本机已登录的 Google Antigravity CLI 接入 Fynvra。它不新增 npm 依赖，不取代 `pi`，而是注册为内置运行时服务（服务 id `agy-cli`、运行时键 `fynvra-agy-cli`、协议 `api: 'agy-acp'`、`streamSimple: streamAgy`），经 `AsyncLocalStorage` `AgySessionBridge` 挂在原生 pi `AgentSession` 上。
- **二进制发现与按需探测**（`src/main/services/agyProbe.ts` + `src/agent/agy/launch.ts` / `probe.ts`）：
  - 寻址顺序：`preferences.agyBinaryPath`（只能经 Main 文件框写入）→ `PATH`（Windows 先找 `agy.exe`，再找 `agy`）→ 默认安装目录（Windows `%LOCALAPPDATA%\agy\bin\agy.exe`，POSIX `~/.local/bin/agy`）。
  - 禁止在启动或窗口聚焦时自动探测（未登录会弹出浏览器）；仅在设置页点击检测或选定自定义文件后，在系统临时空目录跑 `initialize` + `session/new`（不调 `authenticate`），识别版本（要求 `>= 1.5.1`）、登录态、订阅档位（如 `Google AI Ultra`）和模型清单，以及由 `models.availableModels` 推导的各模型思考档位（如 `Orchestrator` 系列无思考档位、`Gemini 4 Neon` 为 `low/medium/high/xhigh`）。
  - 探测到的模型清单持久化在 `userData/agy-models-cache.json`（不进 `settings.json`）。重启后在 `unknown` 状态且 `agyEnabled !== false` 时读取缓存列出模型。
- **IPC 与设置契约**（`agy` 域三处同步：`src/shared/types/ipc.ts`、`src/main/ipc/agy.ts`、`src/preload/domains/agy.ts`）：
  - `preferences.agyEnabled?: boolean`（缺省启用，`settings:update` 可改）；`preferences.agyBinaryPath?: string`（`settings:update` 拒绝此字段，Renderer 绝不传路径）。
  - `agy:status { refresh?: boolean }` → `IpcResult<AgyStatusView>`；`agy:pick-binary`（`undefined | {} | { reset: true }`）→ `IpcResult<AgyStatusView> | { ok: false; code: 'canceled'; error: string }`；推送 `agy:changed`。
  - Main 通过进程级命令 `set-agy-config { binaryPath?, models }` 同步给 agent worker。用户新建/编辑自定义服务时拒绝保留 id `agy-cli`。
- **会话桥接、工具注入与安全边界**（`src/agent/agy/` + `src/shared/agy/`）：
  - **本地回环 Host MCP**：`hostMcp.ts` 用原生 `node:http` 监听 `127.0.0.1:0/mcp`，为每个活跃 `agy` 会话签发 32 字节随机 Bearer token（关闭即吊销），将 Fynvra 工具（编排 / Worker / `git` / 项目记忆 / `fynvra_config` / `write_plan` / `write_doc` 等）及角色挂载的扩展/MCP 工具经 `session/new` `mcpServers` 暴露给 `agy`。受 30,000 B（UTF-8）工具声明预算约束：核心编排/Worker/`git`/记忆/配置工具优先直挂，超出部分通过 `fynvra_tool_search` / `fynvra_tool_call` 懒加载，回调直接在会话内执行并经过 Fynvra `ApprovalGate`。群会话（`profile === 'group'`，含其派出的 worker）下 `isExposedToAgy` / `agyHostTools` 把已按角色过滤的文件、命令与网页工具（`read` / `write` / `edit` / `apply_patch` / `bash` / `powershell` / `grep` / `find` / `ls` / `git_readonly` / `web_fetch`）全部纳入 Host MCP 并置顶在直挂列表最前面（不被 30,000 B 预算挤进懒加载），仍在 `spec.cwd` 内执行并经过同一套 `beforeToolCall` → `ApprovalGate` → `groupRefusal` 检查。
  - **角色工具边界与三档审批**（`src/shared/agy/permission.ts`）：`mcp_fynvra_*`（含 `mcp_fynvra_git`）在 ACP 层放行交由内部 `ApprovalGate` 把关；群会话中除 `ownMcpTools` 内的 Fynvra MCP 工具外，其余一切主动发来权限询问的非 Fynvra 工具请求无论审批档位（含 `full`）与计划模式均自动拒绝（无 `reject` 选项时回 `cancelled`，绝不弹给用户）。注意 `agy` 内置读写文件等工具在 ACP 下不会发 `session/request_permission` 询问，故读写与联网等内置工具的拦截靠下面声明式 deny 规则与 `PreToolUse` hook 两道互不依赖的防线。非群会话沿用：`tools: 'readonly'` 自动拒绝 `agy` 内置写文件/删除/移动/执行命令；`tools: 'orchestrator'` 仍自动拒绝直接改写文件与非 Git 的 shell 命令，但对通过 `isAllowedOrchestratorGitCommand` 校验的 Git 命令放行并继续走 `planMode`、保护命令底线与三档审批；有 Fynvra 编排或 Worker 契约时自动拒绝 `agy` 原生子代理/swarm 工具（`invoke_subagent` 等）；`planMode` 仅允许 `.md`/`.markdown` 文档写改；其余遵循 `supervised` / `auto-edits` / `full` 与保护命令底线。
  - **群会话环境隔离、声明式 deny 与 PreToolUse 拦截、提示词保留**（`src/agent/agy/groupConfig.ts`、`systemAppend.ts`、`promptBuilder.ts`）：群会话不在 `spec.cwd` 启动 `agy`，而是在 `<agentDir>/agy-group/<sessionId>/` 下划分空工作目录 `workspace/`（作为 `agy` 进程、`openAgySession` / `getOrOpenAgySession` / `sessionStore` 的 `cwd`，`allowedReadRoots` 传空使 `fs/read_text_file` 无法读工作区、技能与附件）和隔离配置根 `gemini/`（启动传 `--gemini-dir <gemini> --app-data-dir antigravity-cli`，沿用系统钥匙串登录态，不读也不改用户 `~/.gemini/antigravity-cli/`）。仅在真正启动新 `agy` 进程前写入（不每轮覆盖，存在已有文件时只增量更新安全键并保留 `agy` 写回的运行状态），建立**两道互不依赖**的内置工具拦截：1）声明式 deny 规则（`read_file(*)`、`write_file(*)`、`command(*)`、`read_url(*)`、`execute_url(*)`，不含 `mcp` 以放行 `mcp_fynvra_*`），同时写入 `gemini/config/config.json` 的 `userSettings.globalPermissionGrants.deny`（实测 `1.5.27` 在此位置生效）与 `gemini/antigravity-cli/settings.json` 的 `permissions.deny`（`1.5.30+` 兼容），配合 `agentMode: ""`、`toolPermission: "request-review"`、`allowNonWorkspaceAccess: false`；2）在 `gemini/config/hooks.json` 注册 `PreToolUse` hook（经 Fynvra 自带的 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` 执行 `group-pre-tool-hook.cjs`，不要求用户安装 Node），只放行 `mcp_fynvra_*` 与 `call_mcp_tool(ServerName === 'fynvra')`，其余工具（含子代理/搜索/命令/文件）全部返回 `deny`。`systemAppend` 开头写入英文说明（真实 `spec.cwd`、禁用内置工具、仅用 `mcp_fynvra_*` 并用 `mcp_fynvra_read` 读 `SKILL.md`），并在 28 KB 截断中为该头部与 `GROUP_SAFETY_PROMPT` 保留固定预算，确保角色提示词超长时两者始终完整。
  - **进程生命周期与代理**：Windows 下 `spawn` 不设 `detached` 并设 `windowsHide: true`，退出或切回非 `agy` 模型时先 `taskkill /PID <pid> /T /F` 杀进程树并等退出再关 `stdin`；继承会话 `networkProxy` 环境；`AGY_CLI_DISABLE_AUTO_UPDATE=true`。
  - **隔离与旁路**：非群会话 `fs/read_text_file` 仅放行 `cwd`、`attachmentsDir` 和角色挂载的技能目录真实路径；`message_end` 将 `agy` 已执行的内置工具归一化（`read_file→read`、`edit_file→edit`、`write_file→write`、`run_command→bash`、`grep_search→grep`、`find_by_name→find`、`list_dir→ls`）并拆成 `assistant(toolCall) + toolResult` 写入 pi `.jsonl`；`<agentDir>/sessions/agy-sessions.json` 记录 `sessionId -> agySessionId` 供 `session/resume`，首次切入已有普通历史的会话时在首条 prompt 补有限前序摘录。
  - **上下文占用与计费统计口径**：`response.usage` 汇总整轮多步内部工具调用的计费 token（保留进 `usage` 字段供 `历史累计` 与用量统计使用）；当前上下文占用优先采纳 ACP `usage_update` 的 `used` / `size`（含回合结束后延迟到达及跨回合保留的窗口上限），缺失且为多步工具轮次时按单步估算写入 `assistant.usage.totalTokens` 并在读取历史 `.jsonl` 时兼容修正，避免单轮累计和被误显示为满窗。
  - **明确限制**：`agy acp`（实测 1.5.27）不支持 `--settings` 参数，故群会话改用 `--gemini-dir` + `--app-data-dir` 隔离配置目录（不认这些参数的旧版 `agy` 在群会话启动时直接失败）；内置读写文件等工具在 ACP 下不发 `session/request_permission` 询问，而用户级 `PreToolUse` hook 在 hook 自身崩溃（非 0 退出）或超时时采用 fail-open 策略放行，因此不能只依赖 hook，必须由 `config.json` / `settings.json` 中的声明式 deny 规则作为互不依赖的第二道兜底（`session/request_permission` 拒绝仅对会发起询问的工具生效）；`agy-acp` 不参与 pi 自动压缩 / Magic Context、不探测 `modelLimits`、跳过 `suggestReply` 与 `completeText`。
