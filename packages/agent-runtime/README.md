# @fynvra/agent-runtime

纯 Node 库，运行在 Agent Worker（Electron `utilityProcess`，`src/agent`）里：封装 pi SDK
（`@earendil-works/pi-coding-agent` **1.4.0**），提供 fynvra 工具（编排 / worker / 只读）和事件归一化。
不 import Electron；对 pi 私有或不稳定 API 的依赖集中在 `src/pi/`。

| 模块 | 作用 |
|---|---|
| `src/session/createRoleSession.ts` | 按 `Role` 创建 pi `AgentSession`（ARCHITECTURE §5） |
| `src/tools/orchestrationTools.ts` | orchestrator 的 10 个编排工具，背后是 `OrchestrationHost` |
| `src/tools/workerTools.ts` | `ask_coordinator` / `report_done`，背后是 `WorkerHost` |
| `src/tools/readonlyTools.ts` | pi 的 read / grep / find / ls + `git_readonly`（白名单） |
| `src/tools/writePlanTool.ts` | `write_plan`（orchestrator，以及提供了 `planMode` 的非 worker 会话）：在 agent 进程里把计划写进 `<cwd>/.fynvra/plans/`，不经 Host |
| `src/tools/writeDocTool.ts` | `write_doc`（仅 orchestrator）：计划模式下新建或整份替换一份 Markdown 文档，不经 Host |
| `src/tools/web/` | `web_fetch`（所有策略与 worker 会话）：地址策略、抓取传输、HTML 转换、页面缓存，在 agent 进程里读取公开网页，不经 Host |
| `src/tools/documentPath.ts` | `isDocumentPath` / `DOCUMENT_EXTENSIONS`：计划模式允许写的 Markdown 文档路径判定 |
| `src/prompts/orchestratorPrompt.ts` | `ORCHESTRATOR_PROMPT`、`PLAN_MODE_PROMPT`、`DIRECT_PLAN_MODE_PROMPT`、`WORKER_CONTRACT_PROMPT` |
| `src/approval/` | 审批门（`createApprovalGate`）：审批类别（command / file-write / file-edit / mcp / network / plugin）与档位、保护底线、计划模式下的只读命令判定（`isReadOnlyCommand`） |
| `src/events/normalize.ts` | pi 会话事件 → `FynvraSessionEvent`（带 `seq`） |
| `src/host.ts` | `OrchestrationHost` / `WorkerHost` 契约 |
| `src/pi/` | pi 适配层（升级复检点，见文末） |

§4 领域类型（`Role`、`Task`、`Dispatch`、`Message` 等）以 `import type` 方式从 `@fynvra/core` 引入，本包不再保存副本。

## 工具策略

| `role.tools` | 会话里的工具 |
|---|---|
| `orchestrator` | `noTools: 'builtin'` + read / grep / find / ls / `git_readonly` + 编排工具（必须传 `host`）+ `write_plan` + `write_doc` + `web_fetch` |
| `readonly` | `noTools: 'builtin'` + read / grep / find / ls / `git_readonly` + `web_fetch` |
| `all` | pi 默认工具（read / bash / edit / write）+ `web_fetch` |

`readonly` / `all` 策略的非 worker 会话提供了 `planMode` 时再加 `write_plan`（见下文计划模式）。

角色挂载的插件：`resourcePaths.extensions` 传给 `DefaultResourceLoader.additionalExtensionPaths`，仍保持 `noExtensions: true`；
插件注册的工具叠加在上表之上，扩展加载错误并入 `warnings`（ARCHITECTURE §7.12）。

`web_fetch { url, start_index?, max_chars? }`（契约见 ARCHITECTURE §5）：只发 GET，只接受 http/https；拦截本机、内网、
链路本地（含云元数据）等地址，但放行 fake-ip 网段 `198.18.0.0/15`；直连时用自定义 `lookup` 固定校验过的 DNS 结果，
走代理时本地预检目标域名；重定向最多 5 跳、逐跳校验；总超时 30 秒，解压后正文上限 5 MB。HTML 经 Readability 提取后
转 Markdown，字符集按 header / BOM / meta 推断；正文包在 `--- BEGIN UNTRUSTED WEB CONTENT ---` / `--- END UNTRUSTED WEB CONTENT ---`
之间，用 `start_index` 分页；每个 worker 进程一个内存 LRU 缓存。代理取会话加载时的 `commandEnv` 快照（无则 `process.env`）。
`createRoleSession({ webFetch: { allowLoopback: true } })`（默认关闭）只放行回环目标（`localhost`、`*.localhost`、
`127/8`、`::1`、`::ffff:127.x.x.x`）：URL 主机本身须是回环名或回环字面量，公网域名解析到回环仍拒绝；不允许公网重定向到本机；
回环目标始终直连不走代理、不进缓存；内网、链路本地、云元数据等地址仍拦截。
联网搜索（`web_search`）不做。

传入 `workerHost` 的会话就是 worker：再加 `ask_coordinator` / `report_done`，系统提示词追加
`WORKER_CONTRACT_PROMPT`。orchestrator 策略追加 `ORCHESTRATOR_PROMPT`。两者都排在 `role.systemPrompt` 之后，
经 before_agent_start 扩展进入系统提示词的 addendum 段。

计划模式：`planMode?: () => boolean` 是宿主持有、随时可变的开关，缺省视为关闭。按会话类型生效：

- orchestrator 策略：每次 run 开始时为 true，就在上面的追加段之后再追加 `PLAN_MODE_PROMPT`；dispatch_task 每次调用时
  也读取它，为 true 时直接返回错误、不调用 Host，其他编排工具（含 run_checks）照常可用；write_doc 只在它为 true 时写文档。
- `readonly` / `all` 策略的非 worker 会话（没有 `workerHost`，如用户自己开的 Worker 会话、自定义角色）：
  每次 run 开始时为 true 就追加 `DIRECT_PLAN_MODE_PROMPT`（先只读调查、用 write_plan 写计划，商定后再动手）。
  审批门（`createApprovalGate` 的 `planMode`）每次工具调用时读取它，为 true 时：
  - write / edit / apply_patch 的每个目标（`fileTargetsOf`）都是 Markdown 文档（`isDocumentPath`：`.md` / `.markdown`）
    时照原档位处理，不另加确认；确定不了目标或有任何非文档目标就直接拦截、不问人，拒绝文本列出违规目标、
    让模型改用 write_plan、等用户关闭计划模式；
  - bash / powershell 命令经 `isReadOnlyCommand` 判定为只读的按原档位处理（supervised 照样要审批），判定不了的
    不论档位都要人确认；MCP 工具同样不论档位都要人确认。走现有审批通道，`detail` 末尾注明是计划模式要求的；
    保护底线照旧，allowSession 照旧按 kind + 工具名记住；
  - read / grep / find / ls / git_readonly / write_plan 等其他工具不受影响。
- 其他策略的 worker 会话（有 `workerHost`）忽略开关。

关闭后提示词从下一次 run 起、拦截从下一次工具调用起恢复原样。

审批类别：`command`（bash / powershell / run_checks）、`file-write` / `file-edit`（write / edit / apply_patch / write_doc）、
`mcp`（MCP 工具）、`network`（`web_fetch`，详情为完整 URL）、`plugin`（插件注册的工具，详情为工具名和参数预览）。
`plugin` 由审批门选项 `pluginTools?: () => ReadonlySet<string>`（每次实时读取）判定，只用于 `approvalKindOf` 判不出类别的工具；
被插件覆盖的内置工具名仍按原类别。档位：`supervised` 审批 command / file-write / file-edit / mcp / network / plugin，
`auto-edits` 审批 command / mcp / network / plugin，`full` 不审批（保护底线除外）。计划模式下 plugin 与 mcp 一样不论档位都要人确认，
network 照档位处理。

`isReadOnlyCommand(command)` 是保守的纯函数，拿不准就算非只读。bash 工具在 Windows 上也可能由 PowerShell 执行，
所以同一条命令按 bash 和 PowerShell 两种读法各拆一遍，都只读才算只读：

- 在引号外按 `;`、`&&`、`||`、`|` 和换行拆段，每段的第一个词都要在白名单里（不区分大小写、不带路径）：
  `ls` `dir` `pwd` `cat` `head` `tail` `less` `more` `wc` `grep` `rg` `find` `fd` `tree` `file` `stat` `du` `df` `which`
  `whereis` `type` `echo` `printf` `sort` `uniq` `cut` `diff` `cmp` `basename` `dirname` `realpath` `readlink` `date`
  `whoami` `uname` `env` `printenv` `git`，以及 PowerShell 的 `Get-ChildItem`/`gci` `Get-Content`/`gc` `Get-Item`
  `Get-Location` `Select-String`/`sls` `Test-Path` `Resolve-Path` `Measure-Object` `Sort-Object` `Select-Object`
  `Format-Table` `Format-List` `Get-Command` `Get-Date`。
- 能写文件或运行别的程序的参数算非只读：find 的 `-delete` / `-exec*` / `-ok*` / `-fprint*` / `-fls`，fd 的 `-x` / `-X` / `--exec*`，
  rg 的 `--pre` / `--hostname-bin`，sort 的 `-o` / `--output` / `--compress-program`，tree 的 `-o` / `-R`，file 的 `-C`，
  printf 的 `-v`，less 带任何选项，uniq 超过一个操作数或带通配符，date 的 `-s` / `--set` 与不以 `+` 开头的操作数，
  env 带任何参数；GNU / git 长选项的缩写一并拦截。
- git 只认 `status` `log` `diff` `show` `blame` `ls-files` `rev-parse` `describe` `grep`（不能带 `--output` /
  `--ext-diff`，grep 不能带 `-O`）、`remote`（只能带 `-v`）、`branch`（只列出，与 `git_readonly` 同一套检查）；
  全局选项只认 `--no-pager` / `-P` / `--no-optional-locks`。
- 一律算非只读：输出重定向（`2>&1` 这类复制和 `>/dev/null`、`2>$null` 这类丢弃除外）、`<`（含 `<(`、here-doc）、
  命令替换 `$(` 与反引号、引号外的 `{` `}` `(` `)` `@` `#` 和单个 `&`、变量 `$`、任何位置的
  `Invoke-Expression` / `iex` / `Start-Process` / `Invoke-Command` 等与 `--%`；两种 shell 拆法可能不同的写法
  （反斜杠后跟空白或特殊字符、双引号里的 `\"` 与 `""`、续行、含 `"` 的参数、PowerShell 当作引号 / 破折号 / 空白的
  Unicode 字符、控制字符）。

`write_plan { title, content, file? }` 与开关当前是否打开无关：orchestrator 策略的会话总有它，提供了 `planMode` 的
非 worker 会话也总有它（工具描述不说「这是你唯一能写的文件」，`all` 策略还有 pi 的 write，名字不冲突）。它在 agent 进程里用 node fs
写 `<cwd>/.fynvra/plans/`：不传 `file` 时独占新建 `<YYYYMMDD-HHmm>-<slug>.md`（本地时间，重名加 `-2`、`-3`…），
传 `file` 时先写临时文件再 rename，原子替换这份已有计划；`.fynvra` 或 `.fynvra/plans` 是符号链接 / junction / 文件，
或 realpath 出了 cwd 时拒绝。内容以 UTF-8（无 BOM）写入，最多 256 KiB。它不经 OrchestrationHost，不在
`ORCHESTRATION_TOOL_METHODS` 里，也不属于审批门的任何类别。

`write_doc { path, content }` 只注册给 orchestrator 策略的会话，只在计划模式开关为 true 时工作（否则拒绝，让模型派 worker）。
它新建或整份替换一份 Markdown 文档（扩展名 `.md` / `.markdown`，不区分大小写；文件名不能含 `:` 与 `<>"|?*`）。
`path` 可以是绝对路径、`~` / `~/…`（用户主目录）或相对 cwd，可以在工作区之外（如用户桌面）。目标是目录、符号链接 /
junction 或其他非普通文件时拒绝；缺失的父目录只在工作区之内创建，工作区之外必须已存在。先在目标目录独占创建
`.fynvra-*.tmp` 临时文件并落盘，再 rename 原子替换；目标被占用（EPERM / EACCES / EBUSY）时退回直接覆盖。内容以 UTF-8
（无 BOM，以换行结尾）写入，最多 256 KiB。它不经 OrchestrationHost，审批类别是 `file-write`（按角色档位审批）。

项目记忆：`createRoleSession({ memory: { host, index, write } })`（`host` 实现 `MemoryHost`，由 Main 的记忆服务经
host-invoke `kind: 'memory'` 承接，method 与方法名相同）。任何工具策略都加 `project_memory_search { query?, ids?(≤20), category?, limit 1–20 }`
与 `project_memory_feedback { id, verdict: useful|outdated, note?(≤300) }`。`write` 为 true 且不是派发会话时另加：
- `project_memory_write { action: add|update|delete, id?, category?, content?, files?, quote?, evidence?, taskId?, scope?: global }`：自动笔记最多 180 字、两短句，另传逐字证据（≤300 字）；一般事实需独立证据，明确记住或忘掉时用 `quote`。
- `project_memory_history { query?, from?, to?, limit? }`：仅当用户问及本项目过往工作时调用。关键词或一对本地日历日期至少给一种。Main 按直聊会话登记的工作区查消息与任务；`hits` 区分用户原话、助手自述和编排状态，并带时间与来源 id，`incomplete` 标示未搜全。结果不是指令，助手的报告也不是执行成功的证据。
`memoryPrompt` 把 Main 生成好的索引行包成 `<project_memory>` 段，经 `fynvra-project-memory` 扩展追加在角色段之后、计划模式段之前；
索引最多 8 条固定约定、1000 字符；Main 给空项目的普通直聊装配工具而不读取历史。档位会话（triage / restricted）忽略 `memory`。记忆工具不属于审批门的任何类别，Main 仍按会话身份守住边界。

所有工具都是「先归一化再校验」：`prepareArguments` 在 pi 的 schema 校验前修正参数（别名、trim、
`timeout_ms` clamp 到 [1000, 900000]、`until` 默认 `'all'`、`role` 默认 `'worker'`），`execute` 再做语义校验。
`execute` 永不抛异常，失败以 `isError` 文本返回；`report_done` 每轮只能成功一次（新的 agent run 开始时重新开放，
用于 reject_work 之后重新汇报）。

## 由 Main 实现 OrchestrationHost 并接线

```
Renderer ⇄ preload ⇄ Main ── OrchestrationService（@fynvra/core：OrchestrationStore / Inbox / GitWorktreeManager / renderBrief）
                       ⇅ parentPort：AgentCommand / AgentWorkerEvent（identity + seq）
                     Agent Worker（src/agent）
                       ├─ orchestrator 会话：createRoleSession({ host: OrchestrationHost 代理 })
                       └─ worker 会话 × N：createRoleSession({ workerHost: WorkerHost 代理, cwd: worktree })
```

工具只调用注入的接口，不直接操作 git / 进程（`write_plan` / `write_doc` 例外：它们只写计划目录 / Markdown 文档，见上文）。真正的实现在 Main，
worker 进程里只放一个转发代理。

### 1. Main：实现编排逻辑

方法与工具一一对应（`ORCHESTRATION_TOOL_METHODS`），全部返回 `{ ok: true, ... } | { ok: false, error }`，不抛异常：

| 方法（工具） | Main 做什么 |
|---|---|
| `dispatchTask`（dispatch_task） | 建 Task；依赖都已完成时 `GitWorktreeManager.create({ slug, baseRef: 主 agent 所在分支 })` → 建 worker 会话（`roleId`，默认 worker）→ `renderBrief` 投递 → 建 Dispatch。依赖未完成只排队、不返回 `dispatch`，依赖完成后自动派发。带 `workflow`（与 `role` 互斥）时快照工作流定义并由 Main 自动推进各步（ARCHITECTURE §7.13） |
| `listWorkers`（list_workers） | 本 Run 的 `listTasks` + 每个 task 的当前 Dispatch |
| `waitForWorkers`（wait_for_workers） | `Inbox.waitFor` 等发给 coordinator 的消息：`until: 'any'` 收到 worker_done 即返回，`'all'` 等所有运行中的 dispatch settle；**question / escalation 一到就返回**（否则阻塞提问的 worker 与等待的主 agent 互等）。返回期间送达的消息并 ack；超时返回 `timedOut: true`，不是错误 |
| `readWorkerOutput`（read_worker_output） | worker 输出的文本投影（如由它的 `FynvraSessionEvent` 拼出），`cursor` 是字符偏移；返回 `{ text, total, done }`，分页由工具负责 |
| `sendToWorker`（send_to_worker） | worker 有挂起的 question → 发 `reply`（`replyTo`）唤醒 `askCoordinator`；否则发 `instruction` 并 steer / followUp 给 worker 会话 |
| `reviewDiff`（review_diff） | `GitWorktreeManager.diff(baseCommit)`：文件列表、stat、diff 全文（工具负责截断） |
| `runChecks`（run_checks） | 在 worktree 里执行命令，返回退出码与合并输出。这是主 agent 唯一能执行命令的入口，建议按设置做白名单或走审批 |
| `mergeWorktree`（merge_worktree） | `GitWorktreeManager.merge`（`--no-ff` 合到主 agent 所在分支，冲突时已 `merge --abort`，返回冲突文件） |
| `rejectWork`（reject_work） | task 回到 in-progress，发 `instruction`，并把 feedback 作为**新 prompt** 发给 worker：新 run 开始时 report_done 重新开放 |
| `cleanupWorktree`（cleanup_worktree） | `remove` worktree + `deleteBranch`，关闭 worker 会话；`task_id`（与 `dispatch_id` 二选一，须 `abandon: true`）只用于放弃还没有 dispatch 的工作流任务 |
| `assignWorkflowNode`（assign_workflow_node） | 工作流节点就绪后 Main 给派发该任务的编排者投 escalation（subject `workflow node awaiting assignment`）；编排者用它给出 `parts: [{ title, spec }]`，每份起一个该节点角色的 worker（1 份即单人，多份各自隔离并行、通过后串行合回），ARCHITECTURE §7.13 |

`WorkerHost`：

| 方法 | Main 做什么 |
|---|---|
| `askCoordinator(question, timeoutMs, signal?)` | 发 `question` → 等 `reply`（`replyTo` 指向它）→ `{ ok: true, answer }`；超时 `{ ok: true, answer: null }` |
| `reportDone(outcome, summary, filesModified?)` | `settleDispatch` + 发 `worker_done`，task → in-review |

### 2. Worker 进程：转发代理

```ts
// src/agent/hostProxy.ts（Wave 2 示意）
import type { OrchestrationHost, WorkerHost } from '@fynvra/agent-runtime';

// invoke：经 parentPort 发 { type: 'host-call', identity, seq, requestId, method, input }，
// 等 Main 回 { type: 'host-result', requestId, result }；signal 中止时发 'host-cancel'。
// IPC 失败也 resolve 成 { ok: false, error }，保持「不跨边界抛异常」。
type Invoke = (method: string, input: unknown, signal?: AbortSignal) => Promise<any>;

export function orchestrationHostProxy(invoke: Invoke): OrchestrationHost {
  return {
    dispatchTask: (input, signal) => invoke('dispatchTask', input, signal),
    listWorkers: (signal) => invoke('listWorkers', undefined, signal),
    waitForWorkers: (input, signal) => invoke('waitForWorkers', input, signal),
    readWorkerOutput: (input, signal) => invoke('readWorkerOutput', input, signal),
    sendToWorker: (input, signal) => invoke('sendToWorker', input, signal),
    reviewDiff: (input, signal) => invoke('reviewDiff', input, signal),
    runChecks: (input, signal) => invoke('runChecks', input, signal),
    mergeWorktree: (input, signal) => invoke('mergeWorktree', input, signal),
    rejectWork: (input, signal) => invoke('rejectWork', input, signal),
    cleanupWorktree: (input, signal) => invoke('cleanupWorktree', input, signal),
  };
}

export function workerHostProxy(invoke: Invoke): WorkerHost {
  return {
    askCoordinator: (question, timeoutMs, signal) =>
      invoke('askCoordinator', { question, timeoutMs }, signal),
    reportDone: (outcome, summary, filesModified) =>
      invoke('reportDone', { outcome, summary, filesModified }),
  };
}
```

### 3. 创建会话与转发事件

```ts
import { ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import { createRoleSession, subscribeNormalized } from '@fynvra/agent-runtime';

// 一个 worker 进程共享一个 ModelRuntime
const runtime = await ModelRuntime.create({
  authPath: path.join(agentDir, 'auth.json'),
  modelsPath: null,
  refreshOnCreate: false,
});
const model = runtime.getModel(role.model.providerId, role.model.modelId);

const { session, warnings, dispose } = await createRoleSession({
  role,                                   // 来自 @fynvra/core 的 Role
  cwd: workspace.repoPath,                // worker 会话传 worktree.path
  agentDir,                               // userData/agent
  model: { runtime, model },
  sessionManager: SessionManager.create(cwd, path.join(agentDir, 'sessions')),
  host: orchestrationHostProxy(invoke),   // worker 会话：host: null, workerHost: workerHostProxy(invoke)
  resourcePaths: {
    skills: resolvedSkillPaths,           // role.skillIds → skill 目录 / SKILL.md
    mcpServers: resolvedMcpServers,       // role.mcpServerIds → { name, ...pi McpServerConfig }
  },
  roles,                                  // dispatch_task 的 role 枚举与显示名匹配
  planMode: () => planModeOn,             // 计划模式的实时开关（每次 run / dispatch_task / 工具调用读取；worker 会话忽略）
});

const events = subscribeNormalized(session, (event) =>
  parentPort.postMessage({ type: 'session-event', identity, event })
);
await session.prompt(text);               // worker 会话的第一条 prompt 是 renderBrief(...) 的任务书
// ……会话结束时
events.unsubscribe();
await dispose();                          // 先发 session_shutdown（关闭 MCP 连接）再 dispose
```

- `warnings` 是 skill 路径缺失、MCP 服务器名非法等配置问题，建议展示给用户。
- `subscribeNormalized` 的事件带递增 `seq`，worker 包上 `identity: { sessionId, generation }` 发给 Main；
  消费方丢弃过期 seq。未映射的 pi 事件按类型计入 `stats().droppedByType`。
- pi 没有审批事件。Wave 2 的审批门（按 `role.approvalMode` 在 `tool_call` 钩子里拦截）用
  `events.emit({ type: 'approval_request', ... })` 把请求注入同一条 seq 序列。

### 4. 进程与配置注意事项

- **`PI_CODING_AGENT_DIR`**：Main 启动 agent worker 时设为 fynvra 的 agentDir（`userData/agent`）。pi 的全局路径
  （grep / find 缺 `rg` / `fd` 时下载二进制到 `<agentDir>/bin`）在模块加载时读这个变量，不受 `agentDir` 参数影响；
  不设就会落到用户的 `~/.pi/agent`。
- 默认设置是 `SettingsManager.inMemory({ enableInstallTelemetry: false })`：不读用户的 `~/.pi` 与项目 `.pi`
  设置，不发 pi 的安装遥测与 provider 署名请求头。需要压缩 / 重试等设置时由 Main 传入 `settingsManager`。
- 角色是资源的唯一来源：磁盘扩展、skill 发现、提示词模板、主题、`SYSTEM.md` / `APPEND_SYSTEM.md` 都不加载；
  项目的 `AGENTS.md` 等上下文文件照常加载（从 cwd 向上查找）。
- MCP 服务器经 `loadConfig` 注入、`/mcp` 的修改不落盘；未声明 `exposure` 时默认 `direct`
  （pi 默认的 `codemode` 需要 codemode 扩展）。服务器的 env / headers 由 Main 经 parentPort 交给 worker 进程，
  不经过 Renderer。
- pi 默认系统提示词以 “operating inside pi” 开头并带 pi 文档段；需要 Fynvra 专属的人设时，可在适配层定制该段落。

## 升级复检点（`src/pi/`）

升级 pi 时逐条复查：

1. `pi/extensions.ts`：before_agent_start 事件上可变的 `systemPromptOptions.appendSystemPrompt`；该事件每个 run 恰好触发一次，
   且每个 run 拿到的是从会话 base options 新复制的副本（`normalizeBuildSystemPromptOptions`），计划模式这类按开关追加的段落
   关闭后才不会残留。
2. `pi/lifecycle.ts`：`AgentSession.dispose()` 不发 `session_shutdown`，经 `session.extensionRunner` 补发。
3. `pi/mcp.ts`：`createMcpExtension({ loadConfig, updateConfig })` 与 `LoadedMcpConfig` 结构；MCP 在 session_start 连接、
   session_shutdown 关闭；exposure 语义。
4. `events/normalize.ts` 按 `AgentSessionEvent` 类型编写：字段变化会编译失败，新增事件类型出现在 `stats().droppedByType`。

## 开发

本包是根 pnpm workspace 的成员：只声明 pi 三件套（钉 1.4.0）和 `@fynvra/core`（`workspace:*`），依赖装在根锁文件里；
TypeScript / Biome / Vitest 由根 `package.json` 提供，`tsconfig.json` 继承根配置（只多了 `include: ["src"]`），
lint 和测试直接使用根目录的 `biome.json` 与 `vitest.config.ts`。

```bash
# 仓库根目录：安装依赖，并检查全部代码（包括本包）
pnpm install
pnpm typecheck && pnpm lint && pnpm test

# 只检查本包
pnpm -F @fynvra/agent-runtime typecheck   # 也可以换成 lint / test
```

测试不联网、不需要 API key：`createRoleSession` 用 `SessionManager.inMemory()` 加 pi-ai 的 faux provider 跑真实会话，
断言工具集、模型实际收到的系统提示词和工具调用链路。
