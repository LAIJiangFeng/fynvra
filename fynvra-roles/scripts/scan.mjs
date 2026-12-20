#!/usr/bin/env node
// 给 PR 生成角色审核报告（Markdown），追加到 $GITHUB_STEP_SUMMARY；没有该变量时打印到 stdout。只作参考，总是以 0 退出。
// 用法：node scripts/scan.mjs [--root <注册表目录>] [市场 id ...]（不传 id 时报告全部角色）
import { appendFileSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadRoles, REGISTRY_ROOT } from './lib/roles.mjs';

const { values, positionals } = parseArgs({
  options: { root: { type: 'string' } },
  allowPositionals: true,
});
const { roles, errors } = loadRoles(values.root ?? REGISTRY_ROOT);

// 表格单元格里的 | 和换行会破坏 Markdown，转义掉
const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const code = (s) => `\`${cell(s).replace(/`/g, "'")}\``;
const keys = (list) => (list?.length ? list.map(code).join(', ') : '无');

function renderRole(r) {
  const j = r.role;
  const role = j.role;
  const prompt = role.systemPrompt ?? '';
  const lines = [
    `### ${cell(j.name)}（${code(j.id)} @ ${code(j.version)}）`,
    '',
    `- 作者：${cell(j.author)}`,
    `- 工具策略：${code(role.tools)}`,
    `- 审批档位：${code(role.approvalMode)}${role.approvalMode === 'full' ? '（注意：完全自动，不需要人工确认）' : ''}`,
    `- 模型：${role.model ? `${code(role.model.modelId)}${role.model.thinking ? ` / ${code(role.model.thinking)}` : ''}` : '未指定'}`,
    `- 提示词：${[...prompt].length} 字符，${Buffer.byteLength(prompt, 'utf8')} 字节`,
    '',
  ];
  const skills = role.skills ?? [];
  lines.push(`**技能（${skills.length}）**`, '');
  for (const s of skills) {
    const files = r.files.filter((f) => f.path.startsWith(`skills/${s}/`));
    const size = files.reduce((n, f) => n + f.size, 0);
    lines.push(`- ${code(s)}：${files.length} 个文件，${size} 字节`);
  }
  const mcps = role.mcpServers ?? [];
  lines.push('', `**MCP（${mcps.length}）**`, '');
  for (const m of mcps) {
    if (m.transport === 'stdio') {
      lines.push(
        `- ${code(m.name)}（stdio）：${code(m.command)} ${code(JSON.stringify(m.args ?? []))}，env 键名：${keys(m.envKeys)}`
      );
    } else {
      lines.push(
        `- ${code(m.name)}（${m.transport}）：${code(m.url)}，header 键名：${keys(m.headerKeys)}`
      );
    }
  }
  const plugins = role.plugins ?? [];
  lines.push('', `**插件（${plugins.length}）**`, '');
  for (const p of plugins) lines.push(`- ${code(p.source)}`);
  if (prompt) {
    lines.push('', '<details><summary>提示词全文</summary>', '', '```text');
    lines.push(prompt.replace(/```/g, "'''"), '```', '', '</details>');
  }
  return lines.join('\n');
}

const out = [
  '## Fynvra 角色审核报告',
  '',
  '> 报告只作参考，是否上架由维护者人工审核决定；重点看提示词、MCP 命令、插件来源和审批档位。',
  '',
];
if (errors.length) out.push('**校验错误**', '', ...errors.map((e) => `- ${cell(e)}`), '');
const picked = positionals.length ? roles.filter((r) => positionals.includes(r.dir)) : roles;
for (const r of picked) out.push(renderRole(r), '');
if (!picked.length) out.push('没有需要报告的角色。', '');
// README 也列出大小，方便审核时去看
for (const r of picked.filter((x) => x.readme)) {
  out.push(`- ${code(r.dir)} README：${readFileSync(r.readme).length} 字节`);
}

const text = `${out.join('\n')}\n`;
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
else process.stdout.write(text);
