/**
 * Renderer ⇄ Main 的全部 IPC 通道，命名 `domain:action`。
 * 新增通道必须三处同步：这里的常量、`src/main/ipc/<domain>.ts` 的 handler、`src/preload` 的 typed 出口。
 */
export const IPC_CHANNELS = {
  /** 更新操作无参；更新源和安装路径只由 Main 决定 */
  UPDATES_STATE: 'updates:state',
  UPDATES_CHECK: 'updates:check',
  UPDATES_INSTALL: 'updates:install',
  UPDATES_CHANGED: 'updates:changed',

  /** git 环境：无参检测；安装只用 Main 写死的地址与校验值；身份只收 { name, email } */
  GIT_STATUS: 'git:status',
  GIT_INSTALL: 'git:install',
  GIT_SET_IDENTITY: 'git:set-identity',

  SETTINGS_GET: 'settings:get',
  SETTINGS_UPDATE: 'settings:update',
  SETTINGS_TEST_NETWORK: 'settings:test-network',
  SETTINGS_CANCEL_NETWORK_TEST: 'settings:cancel-network-test',
  /** 无参：Main 返回当前检测到的系统代理（缓存超过 5 秒先刷新） */
  SETTINGS_SYSTEM_PROXY: 'settings:system-proxy',
  SETTINGS_AVAILABLE_SHELLS: 'settings:available-shells',
  SETTINGS_PICK_SHELL: 'settings:pick-shell',
  /** Main → Renderer：偏好已变更，各窗口重读 */
  SETTINGS_CHANGED: 'settings:changed',
  /** 无参时 Main 弹目录选择框、校验后写入 worktreesRoot；`{ reset: true }` 恢复默认。Renderer 不传路径 */
  SETTINGS_PICK_WORKTREES_ROOT: 'settings:pick-worktrees-root',
  /** 生效的 worktree 根目录与各工作区登记的 worktree 占用 */
  SETTINGS_WORKTREES_ROOT_INFO: 'settings:worktrees-root-info',

  WORKSPACES_LIST: 'workspaces:list',
  /** Main 弹目录选择框并校验；Renderer 不传路径 */
  WORKSPACES_ADD: 'workspaces:add',
  WORKSPACES_REMOVE: 'workspaces:remove',
  WORKSPACES_OPEN_WITH_APPS: 'workspaces:open-with-apps',
  WORKSPACES_OPEN_IN: 'workspaces:open-in',
  WORKSPACES_COPY: 'workspaces:copy',
  WORKSPACES_PICK_APP: 'workspaces:pick-app',
  /** 参数 `{ workspaceId }`：把普通目录工作区一键初始化为 git 仓库；没装 git 时返回 code 'git-missing' */
  WORKSPACES_INIT_GIT: 'workspaces:init-git',
  TERMINALS_CREATE: 'terminals:create',
  TERMINALS_WRITE: 'terminals:write',
  TERMINALS_RESIZE: 'terminals:resize',
  TERMINALS_CLOSE: 'terminals:close',
  /** PTY 输出 / 退出仅发送给创建它的窗口 */
  TERMINALS_EVENT: 'terminals:event',
  /** Main → Renderer：工作区列表已变更 */
  WORKSPACES_CHANGED: 'workspaces:changed',

  /** 按工作区 / 目录 id 列出一层条目，Renderer 不传路径 */
  FILES_LIST: 'files:list',
  /** 查询工作区 Git 状态摘要（仅传 workspaceId，不传路径） */
  FILES_GIT_STATUS: 'files:git-status',
  /** 按 Main 签发的文件 id 只读预览内容 */
  FILES_READ: 'files:read',
  /** 按读取版本保存文本，冲突时不覆盖磁盘内容 */
  FILES_WRITE: 'files:write',
  /** 在目录里新建空文件 / 空子目录（名称由 Main 校验，路径不回传） */
  FILES_CREATE: 'files:create',
  /** 同目录内重命名（条目 id 不变，缓存同步改写） */
  FILES_RENAME: 'files:rename',
  /** 删除文件 / 目录（移到系统回收站，不直接抹除） */
  FILES_DELETE: 'files:delete',
  /** 同目录创建文件副本（copy / copy 2 …） */
  FILES_DUPLICATE: 'files:duplicate',
  /** 在系统文件资源管理器中显示条目 */
  FILES_REVEAL: 'files:reveal',
  /** 把条目复制到系统剪贴板（Windows 为文件本体，其他平台退回路径文本） */
  FILES_COPY: 'files:copy',
  /** 解析条目绝对路径（展示或匹配本地引用，不能作为文件参数回传） */
  FILES_RESOLVE: 'files:resolve',
  /** 仅将工作区内已签发的 HTML 文件交给默认浏览器 */
  FILES_OPEN_HTML: 'files:open-html',
  /** 聊天里工作区外的绝对路径：白名单扩展名用系统应用打开，其余只在文件夹中显示 */
  FILES_OPEN_OUTSIDE: 'files:open-outside',

  WINDOW_MINIMIZE: 'window:minimize',
  WINDOW_TOGGLE_MAXIMIZE: 'window:toggle-maximize',
  WINDOW_CLOSE: 'window:close',
  /** Main → 当前 Renderer：显示应用内关窗选择 */
  WINDOW_CLOSE_REQUESTED: 'window:close-requested',
  /** Renderer 只回传 cancel / tray / quit；Main 绑定 sender 窗口 */
  WINDOW_RESPOND_CLOSE: 'window:respond-close',
  WINDOW_IS_MAXIMIZED: 'window:is-maximized',
  /** Main → Renderer：窗口最大化状态变化 */
  WINDOW_MAXIMIZED_CHANGED: 'window:maximized-changed',

  // --- orchestration ---
  /** 工作区的编排快照（Run / Task / Dispatch / Worktree / Message） */
  ORCHESTRATION_SNAPSHOT: 'orchestration:snapshot',
  /** 按 dispatch id 分页读 worker 输出（与 read_worker_output 同源） */
  ORCHESTRATION_READ_WORKER_OUTPUT: 'orchestration:read-worker-output',
  /** 当前会话登记目录的改动；无会话时读工作区主目录 */
  ORCHESTRATION_CHANGES: 'orchestration:changes',
  /** Renderer 只传 id / action / 仓库相对路径，绝对路径与 ref 由 Main 从工作区记录推导。 */
  ORCHESTRATION_CHANGES_ACTION: 'orchestration:changes-action',
  /** 按 dispatch id 取 worker 分支相对基准提交的历史改动 */
  ORCHESTRATION_REVIEW_DIFF: 'orchestration:review-diff',
  /** Main → Renderer：某工作区的编排状态已变更（参数：workspaceId） */
  ORCHESTRATION_CHANGED: 'orchestration:changed',
  // --- sessions ---
  /** 参数为 workspaceId（不含归档的会话），或 `{ workspaceId, includeArchived: true }` */
  SESSIONS_LIST: 'sessions:list',
  /** Renderer 只传 workspaceId / roleId（/ 模型引用）；cwd 由 Main 从工作区记录推导 */
  SESSIONS_CREATE: 'sessions:create',
  /** 会话 id，或 `{ sessionId, force? }`：一并删会话的 worktree 与分支；有未合并的改动时只在 force 时删 */
  SESSIONS_REMOVE: 'sessions:remove',
  /** 会话 id 数组 → 其中 worktree 有未合并或未提交改动的会话 id（删除确认框用） */
  SESSIONS_WORKTREE_BLOCKED: 'sessions:worktree-blocked',
  SESSIONS_PROMPT: 'sessions:prompt',
  /**
   * `{ sessionId, name, content }`：把超过内联上限的文档文字（UTF-8 字节，≤ 32 MiB）存成会话的只读副本；
   * name 只是显示名（不含路径），副本文件名与目录由 Main 决定，返回副本绝对路径、字节数与行数
   */
  SESSIONS_SAVE_ATTACHMENT: 'sessions:save-attachment',
  /** 运行中插话（入参同 sessions:prompt），立即注入当前回合；会话空闲时等同 prompt */
  SESSIONS_STEER: 'sessions:steer',
  SESSIONS_RETRY_COMPACTION: 'sessions:retry-compaction',
  SESSIONS_COMPACT: 'sessions:compact',
  SESSIONS_TAKE_BACK_QUEUED: 'sessions:take-back-queued',
  SESSIONS_ABORT: 'sessions:abort',
  /** 从 pi jsonl 重建的消息投影 */
  SESSIONS_HISTORY: 'sessions:history',
  SESSIONS_RESPOND_APPROVAL: 'sessions:respond-approval',
  /** 换会话的模型 / 思考档位：Renderer 只传会话 id 与设置里的模型引用；会话运行中拒绝 */
  SESSIONS_SET_MODEL: 'sessions:set-model',
  /** 新建会话 / 换模型的可选项：启用且有 key 的服务，每个模型带可选的思考档位；传 workspaceId 时带上次用过的模型 */
  SESSIONS_MODEL_OPTIONS: 'sessions:model-options',
  /** 换会话的审批档位：Renderer 只传会话 id 与档位；运行中也可以切，即时生效 */
  SESSIONS_SET_APPROVAL_MODE: 'sessions:set-approval-mode',
  /** 开关会话的计划模式（不分角色）：Renderer 只传会话 id 与布尔值；运行中也可以切，派发出的 worker 会话拒绝 */
  SESSIONS_SET_PLAN_MODE: 'sessions:set-plan-mode',
  /**
   * 为刚正常结束的一轮生成一条输入框回复建议：Renderer 只传 `{ sessionId, roundId }`（settled 事件的会话级 seq），
   * 不传对话正文 / 模型 / 路径；失败或超时返回空建议，不影响主对话
   */
  SESSIONS_SUGGEST_REPLY: 'sessions:suggest-reply',
  /** 归档会话（只传会话 id）：运行中拒绝；按设置清理它绑定的、已合并且干净的 worktree */
  SESSIONS_ARCHIVE: 'sessions:archive',
  /** 恢复归档的会话（只传会话 id），闲置计时从现在重新开始 */
  SESSIONS_UNARCHIVE: 'sessions:unarchive',
  /** 按「通用 → 会话」的设置立即扫描一次：归档闲置会话、删除过期的归档记录（定时扫描也走它） */
  SESSIONS_SWEEP: 'sessions:sweep',
  /** Main → Renderer：会话事件（SessionEventEnvelope） */
  SESSIONS_EVENT: 'sessions:event',
  /** Main → Renderer：某工作区的会话列表已变更（参数为 workspaceId） */
  SESSIONS_CHANGED: 'sessions:changed',
  /** Main → Renderer：待审批请求（ApprovalRequest） */
  SESSIONS_APPROVAL_REQUEST: 'sessions:approval-request',
  // --- providers ---
  PROVIDERS_LIST: 'providers:list',
  /** apiKey 明文只在这一跳从 Renderer 进入 Main */
  PROVIDERS_UPSERT: 'providers:upsert',
  PROVIDERS_REMOVE: 'providers:remove',
  /** 用已保存的 key 发一个最小请求（列模型）验证连通性；只传 id */
  PROVIDERS_TEST: 'providers:test',
  /** 只读扫描本机 Claude Code / Codex / CC Switch 的配置，返回脱敏候选；含 key 的结果在 Main 缓存 10 分钟 */
  PROVIDERS_SCAN_IMPORTS: 'providers:scan-imports',
  /** 按候选 id 导入最近一次扫描的结果；key 从 Main 的缓存取，不经过 Renderer */
  PROVIDERS_IMPORT: 'providers:import',
  /**
   * 按协议请求服务端的模型列表（不写盘）：已保存的服务传 providerId，key 从 providers.json 取；
   * 表单里未保存的协议 / 地址 / 新 key 放在 draft，key 明文只在这一跳。返回的模型视图不含 key
   */
  PROVIDERS_LIST_REMOTE_MODELS: 'providers:list-remote-models',
  /** Main → Renderer：模型服务列表已变更 */
  PROVIDERS_CHANGED: 'providers:changed',

  // --- roles ---
  ROLES_LIST: 'roles:list',
  ROLES_GET: 'roles:get',
  ROLES_SAVE: 'roles:save',
  ROLES_REMOVE: 'roles:remove',
  /** Main → Renderer：角色已变更 */
  ROLES_CHANGED: 'roles:changed',
  /** 角色市场：Renderer 只传市场 id、版本、本机 id 与 MCP 的 env / header 值 */
  ROLES_MARKET_STATE: 'roles:market-state',
  ROLES_MARKET_REFRESH: 'roles:market-refresh',
  ROLES_MARKET_README: 'roles:market-readme',
  ROLES_MARKET_PREPARE: 'roles:market-prepare',
  ROLES_MARKET_INSTALL: 'roles:market-install',
  ROLES_MARKET_PUBLISH_CHECK: 'roles:market-publish-check',
  ROLES_MARKET_PUBLISH: 'roles:market-publish',

  // --- workflows ---
  WORKFLOWS_LIST: 'workflows:list',
  /** 参数是整份 Workflow，Main 经 parseWorkflow 收窄；新建或按 id 整份替换 */
  WORKFLOWS_SAVE: 'workflows:save',
  WORKFLOWS_REMOVE: 'workflows:remove',

  // --- skills ---
  SKILLS_LIST: 'skills:list',
  /** 按已登记技能 id 只读读取 SKILL.md 的完整描述与提示词正文；Renderer 只传 id */
  SKILLS_READ: 'skills:read',
  /** 无参时 Main 弹目录选择框；传 candidateIds 时登记 skills:scan 找到的技能。Renderer 不传路径 */
  SKILLS_ADD: 'skills:add',
  SKILLS_REMOVE: 'skills:remove',
  SKILLS_TOGGLE: 'skills:toggle',
  /** 扫描 ~/.claude/skills、~/.codex/skills、~/.pi/agent/skills；只读，不登记 */
  SKILLS_SCAN: 'skills:scan',
  /** Main → Renderer：技能注册表已变更 */
  SKILLS_CHANGED: 'skills:changed',

  // --- mcp ---
  MCP_LIST: 'mcp:list',
  /** env / headers 明文只在这一跳从 Renderer 进入 Main */
  MCP_UPSERT: 'mcp:upsert',
  MCP_REMOVE: 'mcp:remove',
  MCP_TOGGLE: 'mcp:toggle',
  /** 导入 ~/.claude.json 与 ~/.claude/settings.json 里的 mcpServers（界面已改用下面两个通道，保留给旧调用方） */
  MCP_IMPORT_CLAUDE: 'mcp:import-claude',
  /** 只读扫描本机 8 个工具的 MCP 配置，返回脱敏候选；含 env / headers 的结果在 Main 缓存 10 分钟 */
  MCP_SCAN_IMPORTS: 'mcp:scan-imports',
  /** 按候选 id 导入最近一次扫描的结果；env / headers 从 Main 的缓存取，不经过 Renderer */
  MCP_IMPORT: 'mcp:import',
  /** Main → Renderer：MCP 服务器列表已变更 */
  MCP_CHANGED: 'mcp:changed',

  // --- memory（项目记忆，§7.15；入参见 @shared/types/memory 的 parseMemory*Input） ---
  /** `{ workspaceId }` → `MemoryListView` */
  MEMORY_LIST: 'memory:list',
  /** `{ workspaceId, category, content }` → `{ memory }`；记为 user、pinned */
  MEMORY_CREATE: 'memory:create',
  /** `{ workspaceId, id, content?, category?, pinned?, status? }` → `{ memory }` */
  MEMORY_UPDATE: 'memory:update',
  /** `{ workspaceId, id }` */
  MEMORY_REMOVE: 'memory:remove',
  /** `{ workspaceId }` → `{ removed }`；清空该工作区所属项目 */
  MEMORY_CLEAR: 'memory:clear',
  /** Main → Renderer：`{ workspaceIds: string[] }` 这些工作区的记忆变了 */
  MEMORY_CHANGED: 'memory:changed',

  // --- plugins ---
  PLUGINS_LIST: 'plugins:list',
  /** 无参数（或 `{}`）：Main 弹框选目录或扩展文件，复制到副本目录后登记；Renderer 不传路径 */
  PLUGINS_ADD_LOCAL: 'plugins:add-local',
  /** id：用系统文件管理器打开插件所在位置 */
  PLUGINS_REVEAL: 'plugins:reveal',
  /** `{ id, appId }`：用「用…打开」目标打开插件目录（目标列表复用 workspaces:open-with-apps） */
  PLUGINS_OPEN_IN: 'plugins:open-in',
  /** id：把插件目录按普通目录挂为工作区，返回 workspaceId */
  PLUGINS_OPEN_AS_WORKSPACE: 'plugins:open-as-workspace',
  /** id：仅 copy 模式，从来源重新复制覆盖副本 */
  PLUGINS_RECOPY: 'plugins:recopy',
  /** id：仅 link 模式，把原路径复制成副本并改为 copy 模式 */
  PLUGINS_CONVERT_TO_COPY: 'plugins:convert-to-copy',
  /** `{ source }`：npm: / git: / https:// 来源，经 pi 包管理器安装到 user 作用域 */
  PLUGINS_INSTALL: 'plugins:install',
  /** 无参数（或 `{}`）：只读扫描原生 pi 的扩展与包，返回候选视图；候选缓存在 Main，每次扫描替换 */
  PLUGINS_SCAN_IMPORTS: 'plugins:scan-imports',
  /** `{ ids }`：按扫描缓存里的候选 id 逐个导入（本地复制、npm / git 安装）；Renderer 不传路径 */
  PLUGINS_IMPORT: 'plugins:import',
  /** id：删除插件，并从所有角色的 pluginIds 中移除（有改动时广播 roles:changed） */
  PLUGINS_REMOVE: 'plugins:remove',
  PLUGINS_TOGGLE: 'plugins:toggle',
  /** `{ name, serviceId: string | null }`：插件里的服务名改用哪个模型服务；null 恢复「自动（同名）」 */
  PLUGINS_SET_PROVIDER_MAPPING: 'plugins:set-provider-mapping',
  /** `{ id, names: string[] }`：整组替换某插件手动添加的服务名（合法、去重、最多 20 个） */
  PLUGINS_SET_MANUAL_PROVIDERS: 'plugins:set-manual-providers',
  /** 无参数（或 `{}`）：缓存的插件市场状态 `{ state }`，不发网络请求 */
  PLUGINS_MARKET_STATE: 'plugins:market-state',
  /** `{ force?: boolean }`：拉取并验签索引（非强制时 5 分钟内直接用缓存）→ `{ state }` */
  PLUGINS_MARKET_REFRESH: 'plugins:market-refresh',
  /** `{ pluginId, version }`：从市场安装指定版本 */
  PLUGINS_MARKET_INSTALL: 'plugins:market-install',
  /** `{ id }`（plugins.json 里的 id）：更新到最新的兼容、未撤回版本 */
  PLUGINS_MARKET_UPDATE: 'plugins:market-update',
  /** `{ pluginId, version }`：该版本的 README 文本 `{ text }` */
  PLUGINS_MARKET_README: 'plugins:market-readme',
  /** `{ id }`（plugins.json 里的 id）：只读插件目录里的 README.md → `PluginReadmeResult` */
  PLUGINS_README: 'plugins:readme',
  /**
   * `{ source, src }`：加载 README 里的一张图片 → `PluginReadmeImageResult`（data URL）。
   * src 必须原样出现在该 source 最近读到的 README 里；相对路径读插件目录，https 由 Main 下载
   */
  PLUGINS_README_IMAGE: 'plugins:readme-image',
  /** Main → Renderer：插件列表已变更 */
  PLUGINS_CHANGED: 'plugins:changed',

  // --- appPlugins（Fynvra 插件；id 为 fynvra-plugins.json 里的 id） ---
  /** 无参数或 `{}` → `{ plugins: AppPluginView[] }` */
  APP_PLUGINS_LIST: 'appplugins:list',
  /** `{ id, enabled }`：立即启停进程 */
  APP_PLUGINS_TOGGLE: 'appplugins:toggle',
  /** `{ id }`：停进程，删包目录、私有数据与密钥，删登记 */
  APP_PLUGINS_REMOVE: 'appplugins:remove',
  /** `{ id }`：走市场更新（仅 market 来源） */
  APP_PLUGINS_UPDATE: 'appplugins:update',
  /** 无参数或 `{}`：仅开发版，Main 弹框选目录后复制安装 */
  APP_PLUGINS_ADD_LOCAL_DEV: 'appplugins:add-local-dev',
  /** `{ id }`：仅 local 来源，从源目录重新复制 */
  APP_PLUGINS_RECOPY: 'appplugins:recopy',
  /** Main → Renderer：登记或运行状态变化 */
  APP_PLUGINS_CHANGED: 'appplugins:changed',
  /** `{ id }` → `{ ui: PluginUi | null }`：插件最新的一份设置页描述 */
  APP_PLUGINS_UI_GET: 'appplugins:ui-get',
  /** `{ id, action, itemKey?, values? }`：Main 转给插件的 `ui.action`，带回 `{ ok } | { ok: false, error }` */
  APP_PLUGINS_UI_ACTION: 'appplugins:ui-action',
  /** `{ id, url }`：只接受 https，在系统浏览器打开 */
  APP_PLUGINS_OPEN_LINK: 'appplugins:open-link',
  /** Main → Renderer `{ id }`：该插件的设置页描述变了（含清掉） */
  APP_PLUGINS_UI_CHANGED: 'appplugins:ui-changed',
  /** `{ id }`：只读插件包目录里的 README.md → `PluginReadmeResult` */
  APP_PLUGINS_README: 'appplugins:readme',

  // --- instructions ---
  INSTRUCTIONS_LIST: 'instructions:list',
  INSTRUCTIONS_READ: 'instructions:read',
  INSTRUCTIONS_SCAN: 'instructions:scan',
  /** Only fixed scan candidate IDs; no renderer-supplied paths. */
  INSTRUCTIONS_IMPORT: 'instructions:import',
  /** Main opens a Markdown file picker. */
  INSTRUCTIONS_PICK: 'instructions:pick',
  INSTRUCTIONS_SAVE: 'instructions:save',
  INSTRUCTIONS_REMOVE: 'instructions:remove',
  INSTRUCTIONS_TOGGLE: 'instructions:toggle',
  INSTRUCTIONS_CHANGED: 'instructions:changed',

  // --- notifications ---
  /** 立即弹一条测试通知（不看聚焦与启动静默期），无参 */
  NOTIFICATIONS_TEST: 'notifications:test',
  /** Renderer 报告窗口里正看着的会话（`{ sessionId: string | null }`）：窗口聚焦时这个会话的通知不弹 */
  NOTIFICATIONS_SET_VIEWING: 'notifications:set-viewing',
  /** Main → Renderer：点了通知，切到该会话（`{ sessionId, workspaceId }`） */
  SESSIONS_FOCUS: 'sessions:focus',

  // --- workspace UI ---
  WORKSPACE_UI_SELECTION: 'workspaceui:selection',
  WORKSPACE_UI_LOAD: 'workspaceui:load',
  WORKSPACE_UI_SAVE: 'workspaceui:save',
  WORKSPACE_UI_FLUSH: 'workspaceui:flush',
  WORKSPACE_UI_FLUSHED: 'workspaceui:flushed',

  // --- app dialog ---
  /** Main → Renderer：用应用内对话框显示提示框（AppMessageBoxRequest） */
  APP_DIALOG_REQUEST: 'appdialog:request',
  /** Renderer → Main：已接手显示（参数为 requestId）；Main 约 3 秒收不到就回退原生对话框 */
  APP_DIALOG_SHOWN: 'appdialog:shown',
  /** Renderer → Main：用户的选择 `{ requestId, response }`；只接受目标窗口的回复 */
  APP_DIALOG_RESPOND: 'appdialog:respond',

  // --- usage ---
  /** 本机全部 jsonl 的用量，只接收时间范围，不接收路径 */
  USAGE_SUMMARY: 'usage:summary',

  // --- agy ---
  /** `{ refresh?: boolean }` → `AgyStatusView`；refresh=true 时实测本机 `agy acp` */
  AGY_STATUS: 'agy:status',
  /** 无参 / `{}` 弹文件框选择可执行文件；`{ reset: true }` 恢复自动检测 */
  AGY_PICK_BINARY: 'agy:pick-binary',
  /** Main → Renderer：`agy` 状态或模型缓存已变化 */
  AGY_CHANGED: 'agy:changed',

  // --- pi-ultra ---
  /** `{ refresh?: boolean }` → `PiUltraStatusView`；refresh=true 时实测本机 `pi` CLI */
  PI_ULTRA_STATUS: 'pi-ultra:status',
  /** 无参 / `{}` 弹文件框选择 `pi` 可执行文件；`{ reset: true }` 恢复自动检测 */
  PI_ULTRA_PICK_BINARY: 'pi-ultra:pick-binary',
  /** 无参 / `{}`：启动后台 OAuth 登录或重开在途授权页 */
  PI_ULTRA_LOGIN: 'pi-ultra:login',
  /** 无参 / `{}`：取消当前在途的后台登录进程 */
  PI_ULTRA_CANCEL_LOGIN: 'pi-ultra:cancel-login',
  /** Main → Renderer：`pi-ultra` 状态或模型缓存已变化 */
  PI_ULTRA_CHANGED: 'pi-ultra:changed',

  // --- browser ---
  /** `{ workspaceId }` → `{ state: BrowserStateView }` */
  BROWSER_STATE: 'browser:state',
  /** `{ workspaceId, open }` → `{ state: BrowserStateView }` */
  BROWSER_SET_OPEN: 'browser:set-open',
  /** `{ workspaceId, url }` → `{ state: BrowserStateView }` */
  BROWSER_NAVIGATE: 'browser:navigate',
  /** `{ workspaceId, action }` → `{ state: BrowserStateView }` */
  BROWSER_ACTION: 'browser:action',
  /** `{ workspaceId, visible, bounds? }` → `{}` */
  BROWSER_SET_BOUNDS: 'browser:set-bounds',
  /** `{ workspaceId }` → `{ image: ChatImage }` */
  BROWSER_CAPTURE: 'browser:capture',
  /** `{ workspaceId }` → `{ snapshot: BrowserDomSnapshot }` */
  BROWSER_SNAPSHOT_DOM: 'browser:snapshot-dom',
  /** Main → Renderer：`{ workspaceId, state: BrowserStateView }` */
  BROWSER_CHANGED: 'browser:changed',
  /** Main → Renderer：内置浏览器内按下截图抓取快捷键（`{ workspaceId }`） */
  BROWSER_CAPTURE_SHORTCUT: 'browser:capture-shortcut',

  // --- bots ---
  /** 无参 / `{}` → `{ view: BotsView }`（全部 Bot、默认 Bot id、群与候选、连接器状态） */
  BOTS_LIST: 'bots:list',
  /** `{ name, roleId, workspaceId?, avatar?, groups? }` → `{ bot }` */
  BOTS_CREATE: 'bots:create',
  /** `{ id, name?, roleId?, workspaceId?: string | null, avatar?, groups? }` → `{ bot }` */
  BOTS_UPDATE: 'bots:update',
  /** `{ id }`；会话保留，若为默认 Bot 一并清除默认设置 */
  BOTS_REMOVE: 'bots:remove',
  /** `{ id: string | null }`：设置或清除全局默认群聊 Bot */
  BOTS_SET_DEFAULT: 'bots:set-default',
  /** `{ pluginId, chatId, botId }`：候选 → 已允许（并加入指定 Bot） */
  BOTS_ALLOW_CANDIDATE: 'bots:allow-candidate',
  /** `{ pluginId, chatId }`：从候选移除 */
  BOTS_IGNORE_CANDIDATE: 'bots:ignore-candidate',
  /** `{ pluginId, chatId, botId, joined }`：把 Bot 加入群或从群里移除 */
  BOTS_SET_CHAT_BOT: 'bots:set-chat-bot',
  /** `{ pluginId, chatId }`：移除已允许的群 */
  BOTS_REMOVE_CHAT: 'bots:remove-chat',
  /** `{ id }` → `{ session }`：最近一次桌面会话，没有（或角色 / 工作区变了）就新建 */
  BOTS_OPEN_SESSION: 'bots:open-session',
  /** `{ id }` → `{ session }`：新建桌面会话 */
  BOTS_NEW_SESSION: 'bots:new-session',
  /** `{ id }` → `{ canceled: true } | { path }`：Main 弹目录选择框并校验后更换工作文件夹 */
  BOTS_CHOOSE_WORK_DIR: 'bots:choose-work-dir',
  /** `{ id }`：恢复默认私有工作文件夹（不存在时自动创建） */
  BOTS_RESET_WORK_DIR: 'bots:reset-work-dir',
  /** `{ id }`：确保默认资料文件夹存在（自定义目录不自动创建）并用系统文件管理器打开 */
  BOTS_OPEN_KNOWLEDGE: 'bots:open-knowledge',
  /** `{ id }` → `{ canceled: true } | { path }`：Main 弹目录选择框并校验后设置自定义资料文件夹 */
  BOTS_CHOOSE_KNOWLEDGE_DIR: 'bots:choose-knowledge-dir',
  /** `{ id }`：清除自定义资料文件夹，恢复默认位置（不删磁盘文件） */
  BOTS_RESET_KNOWLEDGE_DIR: 'bots:reset-knowledge-dir',
  /** `{ botId? }` → `{ schedules }`：列出指定 Bot 或全部定时任务 */
  BOTS_SCHEDULES_LIST: 'bots:schedules-list',
  /** `{ id?, botId, name, prompt, when, deliver, enabled }` → `{ schedule }`：新建或修改定时任务 */
  BOTS_SCHEDULE_SAVE: 'bots:schedule-save',
  /** `{ id }`：删除定时任务 */
  BOTS_SCHEDULE_REMOVE: 'bots:schedule-remove',
  /** `{ id }`：立即运行一次定时任务 */
  BOTS_SCHEDULE_RUN_NOW: 'bots:schedule-run-now',
  /** Main → Renderer：Bot 数据或连接器状态变了 */
  BOTS_CHANGED: 'bots:changed',
} as const;

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];
export type WindowCloseAction = 'cancel' | 'tray' | 'quit';

/** 跨 IPC 边界的统一返回形状：handler 不抛异常，失败时带可展示的错误信息。 */
export type IpcResult<T extends object = object> =
  | ({ ok: true } & T)
  | { ok: false; error: string };
