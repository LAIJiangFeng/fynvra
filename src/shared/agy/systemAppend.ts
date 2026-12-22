/**
 * Build Fynvra-specific system prompt sections for `agy acp` (role instructions,
 * orchestration/worker contract, project memory, project AGENTS.md if loaded, and skills).
 * Pure string helpers only: `src/shared` must not import `node:*`.
 */

import { AGY_MCP_SERVER_NAME } from './constants';
import { FYNVRA_TOOL_CALL, FYNVRA_TOOL_SEARCH } from './hostTools';

export interface AgyAppendSkill {
  name: string;
  description: string;
  filePath: string;
  disableModelInvocation?: boolean;
}

export interface AgySystemAppendGroupOptions {
  /** 真实工作目录（spec.cwd），用于提醒模型不要操作空的 agy 启动目录 */
  cwd: string;
  /** 群会话实际通过 Host MCP 暴露的工具名列表（不含 mcp_fynvra_ 前缀） */
  exposedTools: readonly string[];
  /** 固定的群安全说明（GROUP_SAFETY_PROMPT），无论角色提示词多长都必须完整保留 */
  safetyPrompt: string;
}

export interface AgySystemAppendOptions {
  group?: AgySystemAppendGroupOptions;
}

export const AGY_SYSTEM_APPEND_MAX_BYTES = 40 * 1024;
export const AGY_SECTIONS_MAX_BYTES = 28 * 1024;
export const AGY_SKILLS_MAX_BYTES = 8 * 1024;
const SKILL_DESCRIPTION_MAX = 160;
const TRUNCATED = '[Fynvra instructions truncated]';
const PI_IDENTITY = /running inside pi/i;
const SKILLS_INTRO = [
  'Skills are tested playbooks kept as SKILL.md files.',
  'When a request falls under a skill, read its SKILL.md with your file-read tool before starting the work.',
  'Relative paths inside a skill resolve against the directory that contains its SKILL.md.',
].join('\n');
const GROUP_SKILLS_INTRO = [
  'Skills are tested playbooks kept as SKILL.md files.',
  `When a request falls under a skill, read its SKILL.md with \`mcp_${AGY_MCP_SERVER_NAME}_read\` before starting the work.`,
  'Relative paths inside a skill resolve against the directory that contains its SKILL.md.',
].join('\n');
const META_TOOL_NAMES = new Set([FYNVRA_TOOL_SEARCH, FYNVRA_TOOL_CALL]);

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).length;

function sectionBody(prompt: string, name: string): string | undefined {
  const pattern = new RegExp(`(?:^|\\n)<${name}>\\n([\\s\\S]*?)\\n</${name}>(?=\\n|$)`);
  return pattern.exec(prompt)?.[1];
}

function stripPiIdentity(text: string): string {
  return text
    .split('\n')
    .filter((line) => !PI_IDENTITY.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function capBytes(text: string, limit: number): string {
  if (byteLength(text) <= limit) return text;
  const budget = limit - byteLength(`\n${TRUNCATED}`);
  const kept: string[] = [];
  let used = 0;
  for (const line of text.split('\n')) {
    const cost = byteLength(line) + (kept.length > 0 ? 1 : 0);
    if (used + cost > budget) break;
    kept.push(line);
    used += cost;
  }
  return kept.length > 0 ? `${kept.join('\n')}\n${TRUNCATED}` : TRUNCATED;
}

/** 构造群会话开头说明：指明真实工作目录、禁用内置工具并列出可用的 mcp_fynvra_* 工具 */
function buildGroupToolsHeader(group: AgySystemAppendGroupOptions): string {
  const exposed = group.exposedTools
    .filter((name) => !META_TOOL_NAMES.has(name))
    .map((name) => `\`mcp_${AGY_MCP_SERVER_NAME}_${name}\``);
  const hasLazy =
    group.exposedTools.includes(FYNVRA_TOOL_SEARCH) &&
    group.exposedTools.includes(FYNVRA_TOOL_CALL);
  const toolList = exposed.length > 0 ? exposed.join(', ') : '(none)';
  const lines = [
    '# Group chat tools and workspace',
    `- Your real working directory is \`${group.cwd}\` (this agent process runs in an empty directory, so always pass paths inside \`${group.cwd}\` to Fynvra tools).`,
    '- Built-in file, terminal/shell, browser, web, and subagent tools are disabled in this group session and will be automatically refused. Never call them.',
    `- For reading/writing/editing files, searching, fetching web pages, and running commands, always use Fynvra MCP tools (${toolList}). Read skill \`SKILL.md\` files with \`mcp_${AGY_MCP_SERVER_NAME}_read\` as well.`,
  ];
  if (hasLazy) {
    lines.push(
      `- Additional role MCP and plugin tools are available via \`mcp_${AGY_MCP_SERVER_NAME}_${FYNVRA_TOOL_SEARCH}\` and \`mcp_${AGY_MCP_SERVER_NAME}_${FYNVRA_TOOL_CALL}\`.`
    );
  }
  return lines.join('\n');
}

/** 从角色追加段中剥离已附带的固定群安全说明，避免截断后丢失或重复输出 */
function stripSafetyPrompt(text: string, safety: string): string {
  if (!safety || !text.includes(safety)) return text;
  return text
    .split(safety)
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function fynvraSystemAppend(
  piSystemPrompt: string,
  skills: readonly AgyAppendSkill[] = [],
  options?: AgySystemAppendOptions
): string {
  const normalized = piSystemPrompt.replace(/\r\n/g, '\n');
  const addendum = stripPiIdentity(sectionBody(normalized, 'addendum') ?? '');
  const projectContext = stripPiIdentity(sectionBody(normalized, 'project_context') ?? '');

  let base: string;
  if (options?.group) {
    const header = buildGroupToolsHeader(options.group);
    const safety = options.group.safetyPrompt.trim();
    const cleanAddendum = stripSafetyPrompt(addendum, safety);
    const variable = [cleanAddendum, projectContext].filter(Boolean).join('\n\n');
    const fixedParts = [header, safety].filter(Boolean);
    const fixedJoined = fixedParts.join('\n\n');
    if (!variable) {
      base = fixedJoined;
    } else {
      const budget = AGY_SECTIONS_MAX_BYTES - byteLength(fixedJoined) - (fixedJoined ? 2 : 0);
      const minTruncatedBytes = byteLength(TRUNCATED);
      const cappedVariable = budget >= minTruncatedBytes ? capBytes(variable, budget) : '';
      base = [header, cappedVariable, safety].filter(Boolean).join('\n\n');
    }
  } else {
    const parts: string[] = [];
    if (addendum) parts.push(addendum);
    if (projectContext) parts.push(projectContext);
    base = capBytes(parts.join('\n\n'), AGY_SECTIONS_MAX_BYTES);
  }

  const skillsRoom = Math.min(
    AGY_SKILLS_MAX_BYTES,
    AGY_SYSTEM_APPEND_MAX_BYTES - byteLength(base) - (base ? 2 : 0)
  );
  const skillsBlock = renderSkillsBlock(skills, skillsRoom, options?.group !== undefined);
  if (!skillsBlock) return base;
  return base ? `${base}\n\n${skillsBlock}` : skillsBlock;
}

function pathBaseName(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

function pathDirName(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return idx > 0 ? filePath.slice(0, idx) : idx === 0 ? filePath.slice(0, 1) : '.';
}

function visibleSkills(skills: readonly AgyAppendSkill[]): AgyAppendSkill[] {
  return skills.filter((item) => !item.disableModelInvocation);
}

/** Directories/files allowed for `fs/read_text_file` so agy can read role-mounted skills. */
export function agySkillReadRoots(skills: readonly AgyAppendSkill[]): string[] {
  return visibleSkills(skills).map((item) =>
    pathBaseName(item.filePath) === 'SKILL.md' ? pathDirName(item.filePath) : item.filePath
  );
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, Math.max(0, max - 1))}…`;
}

function renderSkillsBlock(
  skills: readonly AgyAppendSkill[],
  limit: number,
  isGroup = false
): string {
  if (limit <= 0) return '';
  const visible = visibleSkills(skills).sort((a, b) => a.name.localeCompare(b.name, 'en'));
  if (visible.length === 0) return '';
  const intro = isGroup ? GROUP_SKILLS_INTRO : SKILLS_INTRO;
  const rows = visible.map((skill) => {
    const name = oneLine(skill.name, 10_000);
    const filePath = oneLine(skill.filePath, 10_000);
    const desc = oneLine(skill.description, SKILL_DESCRIPTION_MAX);
    return desc ? `- ${name} [${filePath}] — ${desc}` : `- ${name} [${filePath}]`;
  });
  const wrap = (body: string) => `<skills>\n${body}\n</skills>`;
  const kept: string[] = [];
  for (const row of rows) {
    if (byteLength(wrap([intro, ...kept, row].join('\n'))) > limit) break;
    kept.push(row);
  }
  if (kept.length === 0) return '';
  if (kept.length === rows.length) return wrap([intro, ...kept].join('\n'));
  while (kept.length > 0) {
    const note = `[${rows.length - kept.length} more skills omitted]`;
    const block = wrap([intro, ...kept, note].join('\n'));
    if (byteLength(block) <= limit) return block;
    kept.pop();
  }
  return '';
}
