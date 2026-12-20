# Fynvra 角色注册表

这是 Fynvra 角色市场的注册表。Fynvra 的「设置 → 角色 → 市场」从这里读取角色列表并安装。结构和发布流程参照插件注册表 `fynvra-plugins`，但两者互相独立。

> **现状**：暂时放在 Fynvra 项目里的 `fynvra-roles/` 目录下，以后整个目录搬到单独的 GitHub 仓库（下文的路径都相对本目录，搬过去后就是仓库根目录）。校验、构建、签名、验签、扫描脚本和 CI 工作流已经就绪；`.github/workflows/` 要搬到独立仓库后才会生效。仓库建好后，要把仓库地址和签名公钥填进 Fynvra 客户端的角色市场配置；在此之前，Fynvra 里的角色市场显示「暂未开放」。

## 目录结构

```
roles/<市场 id>/role.json          角色配置（不含作者本机的角色 id）
roles/<市场 id>/skills/<目录>/      打包进来的技能（每个技能一个目录，含 SKILL.md）
roles/<市场 id>/README.md          可选：角色说明
revoked.json                       撤回列表
keys/role-index-public.pem         签名公钥（第一次发布前提交，publish 工作流用它验签）
scripts/                           validate / check-author / build / verify / gen-key / scan（只用 Node 22+ 内置模块）
.github/workflows/                 check.yml（PR 检查）、publish.yml（发布）
```

角色目录里只允许 `role.json`、`README.md` 和 `skills/`，其他文件会被校验拒绝。示例见 `roles/example-reviewer-000001/`。

CI 的构建产物写入 `dist` 分支：

```
roles-index.json                   角色索引
roles-index.json.sig               对 roles-index.json 原始字节的 Ed25519 签名（base64，一行）
packages/<市场 id>/<版本>.zip       角色包（role.json + skills/）
readme/<市场 id>/<版本>.md          角色说明
```

## 市场 id

- 格式 `^[a-z0-9]+(-[a-z0-9]+)*-[0-9a-f]{6}$`，总长不超过 64，例如 `fullstack-dev-3f9a1c`、`role-3f9a1c`。
- 市场 id 不使用作者本机的角色 id。第一次从 Fynvra 发布时自动生成，格式为 `<名称 slug>-<6 位随机十六进制>`；名称规整后为空（比如纯中文）时用 `role-<随机>`。同一个角色以后再发布沿用这个 id，作为新版本。
- 使用者安装时，由他自己给本机的角色定 id：默认按名称自动生成，可以修改。

## role.json

```jsonc
{
  "schemaVersion": 1,
  "id": "fullstack-dev-3f9a1c",          // 市场 id，必须和目录名一致
  "version": "1.0.0",                    // x.y.z[-pre]
  "name": "全栈开发工程师",               // 1–60 字符
  "description": "一句话用途",            // 0–1000 字符
  "author": "GitHub 用户名",              // 1–100 字符
  "changelog": "这个版本的说明",          // 0–2000 字符
  "role": {
    "systemPrompt": "……",                // 可选，UTF-8 不超过 64 KB
    "tools": "all",                      // all | readonly | orchestrator，原样安装
    "approvalMode": "auto-edits",        // supervised | auto-edits | full，原样安装，不改不降
    "model": { "modelId": "claude-opus-5-5", "thinking": "high" }, // 可选，不写 providerId
    "skills": ["frontend-review"],       // 对应 skills/ 下的目录名，一一对应
    "mcpServers": [
      { "name": "playwright", "transport": "stdio", "command": "npx", "args": ["-y", "@playwright/mcp@latest"], "envKeys": [] },
      { "name": "context7", "transport": "http", "url": "https://mcp.context7.com/mcp", "headerKeys": ["CONTEXT7_API_KEY"] }
    ],
    "plugins": [
      { "source": "market:com.example.foo" },
      { "source": "npm:pi-foo@1.2.3" },
      { "source": "git:https://github.com/example/pi-bar.git" }
    ]
  }
}
```

要点（完整规则见 `scripts/lib/contract.mjs`）：

- **任何一层出现未知字段都直接报错**，用来挡住误带进来的密钥值。`providerId`、`instructionFileId`、`env`、`headers` 以及作者本机的角色 id 都不允许出现。
- `thinking` 取 `off | minimal | low | medium | high | xhigh | max`，或 `effort:<名称>`。
- 技能、MCP、插件各最多 50 个，不重复。技能目录名匹配 `^[A-Za-z0-9._-]{1,64}$`。
- MCP `stdio`：`command` 只能是 `npx` 或 `uvx` 本身；`args` 最多 50 个、每个不超过 500 字符，不能是本机路径（以 `.` `/` `\` `~` 开头、含盘符、以 `file:` 开头）；不能有 `url`、`headerKeys`。
- MCP `http` / `sse`：`url` 是不超过 500 字符的 `https://` 地址；不能有 `command`、`args`、`envKeys`。
- `envKeys` / `headerKeys` 只写键名，匹配 `^[A-Za-z_][A-Za-z0-9_-]{0,127}$`，同一服务器内不重复。
- 插件 `source` 只能是 `market:<插件市场 id>`、`npm:<包名>[@<版本或标签>]` 或 `git:https://…`（可带 `#<ref>`）。`git:` 地址不能含空白字符，必须带仓库路径（`git:https://github.com`、`git:https://github.com/` 不合法）。
- 每个技能目录必须含 `SKILL.md`，整个目录不超过 5 MB，不能有符号链接。`README.md` 不超过 256 KB，且不能是空文件。
- 技能里的文件名和目录名（包括技能目录名本身）要能在 Windows 上写盘：不能含 `\ : * ? " < > |` 或控制字符；不能是 Windows 保留名 `CON`、`PRN`、`AUX`、`NUL`、`CONIN$`、`CONOUT$`、`COM1`–`COM9`、`COM¹`–`COM³`、`LPT1`–`LPT9`、`LPT¹`–`LPT³`（不分大小写，带扩展名或名字后跟空格也算，如 `con.md`、`nul.txt`、`con .md`；`console.md`、`com10.md`、`lpt0` 不算）；不能以 `.` 或空格结尾。整个包里的路径经 Unicode NFC 规整、转成大写后不能重复（比如不能同时有 `Notes.md` 和 `notes.md`、`σ.md` 和 `ς.md`、NFC 与 NFD 写法的 `é.md`；`role.skills` 里也不能同时有 `Foo` 和 `foo`）。
- `name`、`author` 去掉首尾空白后不能为空。版本号的预发布标识每一段都不能为空（`1.0.0-a.`、`1.0.0-.a` 不合法）。
- 客户端的硬上限，构建时检查：单个角色包解压后总量不超过 200 MB、条目数不超过 20000；`roles-index.json` 不超过 2 MB。

## 什么样的角色能发布

Fynvra 发布前会先检查一遍，PR 检查时再按同样的规则查一遍。**只要有一项不满足就不能发布**，并说明是哪一项。

| 引用 | 能发布的条件 | 包里写什么 |
| --- | --- | --- |
| 技能 | 本机技能目录存在，单个不超过 5 MB；文件名不含 `\ : * ? " < > \|` 和控制字符，不是 Windows 保留名（`CON`、`NUL`、`COM1` 等，带扩展名也算），不以 `.` 或空格结尾，路径不分大小写不重复；整包解压后不超过 200 MB、不超过 20000 个文件 | 原样打包进 `skills/` |
| MCP | stdio 且命令是 `npx` / `uvx`，包名参数不是本机路径；或 http / sse 且地址以 `https://` 开头 | 名称、传输方式、命令、参数、地址；env / headers **只写键名，不写值** |
| 插件 | 插件市场的插件、npm 包，或 https 的 git 仓库（地址不含空白、带仓库路径） | 来源（含版本） |
| 模型 | 可选 | 只写 `modelId` 和 `thinking` |
| 本地插件、本地路径的 MCP、全局指令文件 | **不能发布** | — |

提示词、工具策略和审批档位原样发布、原样安装。

## roles-index.json

`dist` 分支根目录的索引，客户端读取它和 `roles-index.json.sig`，用内置公钥验签后再使用：

```jsonc
{
  "schemaVersion": 1,
  "sequence": 12,                        // 正整数，每次发布加 1；客户端拒绝比见过的最大值小的索引（防回滚）
  "generatedAt": "2026-12-20T03:10:00.000Z",
  "roles": [
    {
      "id": "fullstack-dev-3f9a1c",
      "name": "全栈开发工程师",           // name / description / author 取 roles/ 里的当前内容
      "description": "一句话用途",
      "author": "someone",
      "versions": [                      // 按版本从新到旧排列
        {
          "version": "1.0.0",
          "commit": "<40 位 hex>",        // 这个版本合并进 main 时的 commit
          "changelog": "……",
          "publishedAt": "2026-12-20T03:10:00.000Z",
          "package": { "path": "packages/fullstack-dev-3f9a1c/1.0.0.zip", "sha256": "<64 位小写 hex>", "size": 12345 },
          "readme": { "path": "readme/fullstack-dev-3f9a1c/1.0.0.md", "sha256": "<64 位小写 hex>", "size": 678 } // 可选
        }
      ]
    }
  ],
  "revoked": [{ "id": "fullstack-dev-3f9a1c", "versions": ["1.0.0"], "reason": "……" }] // versions 也可以是 "all"
}
```

- 文件路径只含 `[A-Za-z0-9._/-]`，不以 `/` 开头，不含 `..`，没有空段。
- 角色包根目录只有 `role.json` 和 `skills/<目录>/…`，不超过 50 MB。包是确定性的：同样的内容打出来字节完全相同。
- 已发布的版本永远保留原包和原 `publishedAt`；从 `roles/` 删掉的角色也照样保留在索引里，下架请用 `revoked.json`。

## 脚本

都在本目录下运行，只需要 Node 22+，没有 npm 依赖。

| 命令 | 作用 |
| --- | --- |
| `node scripts/validate.mjs [--root <dir>]` | 按契约校验 `roles/*/` 和 `revoked.json`；出错时逐条列出「文件: 原因」，退出码非 0 |
| `node scripts/build.mjs --out <dir> [--prev <上一版 dist>] [--commit <sha>] [--root <dir>]` | 生成 `roles-index.json`、`packages/`、`readme/`。传 `--prev` 时保留上一版的全部版本，`sequence` 取上一版加 1；同一版本号内容不同时失败。`--commit` 缺省用 `git rev-parse HEAD`。环境变量 `FYNVRA_ROLE_INDEX_SIGNING_KEY`（PKCS8 PEM）存在时写 `roles-index.json.sig`，否则只构建不签名 |
| `node scripts/verify.mjs --dist <dir> --public-key <pem>` | 用 SPKI 公钥验签，检查索引符合契约，核对每个文件的 sha256 和大小 |
| `node scripts/gen-key.mjs [--out <dir>]` | 生成 Ed25519 密钥对：私钥 `fynvra-role-index-signing-key.pem`（PKCS8）和公钥 `role-index-public.pem`（SPKI），默认写到 `~/.fynvra-signing/`，不覆盖已有文件 |
| `PR_AUTHOR=<登录名> node scripts/check-author.mjs --base <基线 ref> [--root <dir>]` | 对 `<基线 ref>...HEAD` 改动到的角色校验作者：新 `role.json` 和基线 `role.json` 的 `author` 都必须是 PR 作者（不分大小写）。没有 `PR_AUTHOR` 时跳过并提示 |
| `node scripts/scan.mjs [--root <dir>] [市场 id ...]` | 生成审核报告（名称、版本、工具策略、审批档位、提示词长度、技能大小、MCP 命令 / 地址与键名、插件来源），写入 `$GITHUB_STEP_SUMMARY`，没有该变量时打印出来 |
| `node --test "scripts/**/*.test.mjs"` | 脚本自测 |

本地试构建：`node scripts/build.mjs --out dist`（`dist/` 已被 `.gitignore` 和 Biome 忽略），或输出到系统临时目录。

## 发布流程

- **作者**：在 Fynvra 的「设置 → 角色」里选中一个已保存的自定义角色，点编辑区底部的「发布到市场」按钮，填写版本号（默认是上次版本的补丁号 +1）和更新说明。之后 Fynvra 依次：
  1. 做可发布检查，包括推送闸门：技能文本、role.json 和 PR 正文不能含密钥或本机路径，不能带常见的密钥文件（`.env`、`*.pem`、`id_rsa`、`.npmrc` 等），URL 里不能带账号密码。检查结果给作者确认。
  2. 检查本机 `gh`：已安装，并且已登录 github.com。
  3. fork 注册表仓库，确认得到的确实是 fork。
  4. 浅克隆上游到临时目录，建分支 `role/<市场 id>-<版本>-<6 位随机 hex>`。
  5. 写入 `roles/<市场 id>/`，其中 `author` 取 gh 登录名。
  6. 用 `<登录名>@users.noreply.github.com` 提交。
  7. 推到 fork，再向上游开 PR，最后把 PR 链接返回给作者。
  8. 成功后，本机角色记下 `market { id, version }`，以后再发布沿用这个市场 id。

  例外：上游已有这个市场 id、而且作者不是当前登录名时，Fynvra 会停下来，提示作者「作为新角色发布」。
- **PR 检查**（`check.yml`）：CI 校验条目、按上面的规则复查、校验作者（改动到的角色，新 `role.json` 的 `author` 必须是 PR 作者；基线上已有的角色，原 `author` 也必须是 PR 作者；不分大小写）、不签名地打包，并在运行的 Summary 页生成扫描报告。扫描只作参考，是否上架由维护者人工审核决定，重点看提示词、MCP 命令、插件来源和审批档位。
  CI 跑的是 PR 自己的脚本和工作流，PR 可以改掉检查本身。普通作者的 PR 只应改动 `roles/<自己的 id>/`；改动了 `scripts/`、`.github/`、`package.json`、`revoked.json` 或其他根目录文件的 PR，CI 结果不可信，必须逐行人工审查或直接拒绝。审核报告会把 `roles/` 以外的改动路径单独列出来提醒，但判断改动范围以 PR 的 Files changed 为准：PR 能改掉 `check.yml`，Summary 里没有这一节不代表没有这类改动。
- **合并到 main**（`publish.yml`）：构建全部版本、签名索引、用公钥验证后写入 `dist` 分支。已发布的版本直接复用原来的包；同一个版本号内容不同时，构建失败。
- **第一次发布前**要做这些事：
  - 用 `node scripts/gen-key.mjs` 生成签名密钥；
  - 把私钥设为仓库 secret `FYNVRA_ROLE_INDEX_SIGNING_KEY`；
  - 把公钥提交为 `keys/role-index-public.pem`；
  - 在 Settings → Actions → General 里把 Workflow permissions 设为 **Read and write**。

  最后把公钥内置进 Fynvra 客户端。

## 撤回

在 `revoked.json` 里追加一条 `{ "id": "...", "versions": ["1.2.0"]（或 "all"）, "reason": "..." }`（`reason` 不超过 200 字符），合并后 CI 会重新签名发布。

## 安装（使用者）

Fynvra → 设置 → 角色 → 市场，找到角色后点「安装」：

- 填写本机的角色 id（默认自动生成）；
- 填写 MCP 需要的 env / header 的值；
- 确认后，Fynvra 依次安装技能、MCP 和插件，本机已有的直接复用；
- 装好的角色出现在角色列表里，可以直接用，也可以点「用于 Bot」挂到某个 Bot 上。
