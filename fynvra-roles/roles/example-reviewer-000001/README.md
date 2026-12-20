# 示例：代码审查员

这是角色注册表自带的示例角色，用来演示 `roles/<市场 id>/` 的写法，也用于 CI 自检。

- 工具策略：只读（`readonly`），不会修改文件。
- 审批档位：`supervised`。
- 技能：`review-checklist`，代码审查清单。
- MCP：`context7`（`npx -y @upstash/context7-mcp@latest`），可选填写 `CONTEXT7_API_KEY`。
