/**
 * Build Fynvra-specific system prompt sections for `agy acp` (role instructions,
 * orchestration/worker contract, project memory, project AGENTS.md if loaded, and skills).
 * Pure string helpers only: `src/shared` must not import `node:*`.
 */

export interface AgyAppendSkill {
  name: string;
  description: string;
  filePath: string;
  disableModelInvocation?: boolean;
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

export function fynvraSystemAppend(
  piSystemPrompt: string,
  skills: readonly AgyAppendSkill[] = []
): string {
  const normalized = piSystemPrompt.replace(/\r\n/g, '\n');
  const parts: string[] = [];
  const addendum = stripPiIdentity(sectionBody(normalized, 'addendum') ?? '');
  if (addendum) parts.push(addendum);
  const projectContext = stripPiIdentity(sectionBody(normalized, 'project_context') ?? '');
  if (projectContext) parts.push(projectContext);

  const base = capBytes(parts.join('\n\n'), AGY_SECTIONS_MAX_BYTES);
  const skillsRoom = Math.min(
    AGY_SKILLS_MAX_BYTES,
    AGY_SYSTEM_APPEND_MAX_BYTES - byteLength(base) - (base ? 2 : 0)
  );
  const skillsBlock = renderSkillsBlock(skills, skillsRoom);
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

function renderSkillsBlock(skills: readonly AgyAppendSkill[], limit: number): string {
  if (limit <= 0) return '';
  const visible = visibleSkills(skills).sort((a, b) => a.name.localeCompare(b.name, 'en'));
  if (visible.length === 0) return '';
  const rows = visible.map((skill) => {
    const name = oneLine(skill.name, 10_000);
    const filePath = oneLine(skill.filePath, 10_000);
    const desc = oneLine(skill.description, SKILL_DESCRIPTION_MAX);
    return desc ? `- ${name} [${filePath}] — ${desc}` : `- ${name} [${filePath}]`;
  });
  const wrap = (body: string) => `<skills>\n${body}\n</skills>`;
  const kept: string[] = [];
  for (const row of rows) {
    if (byteLength(wrap([SKILLS_INTRO, ...kept, row].join('\n'))) > limit) break;
    kept.push(row);
  }
  if (kept.length === 0) return '';
  if (kept.length === rows.length) return wrap([SKILLS_INTRO, ...kept].join('\n'));
  while (kept.length > 0) {
    const note = `[${rows.length - kept.length} more skills omitted]`;
    const block = wrap([SKILLS_INTRO, ...kept, note].join('\n'));
    if (byteLength(block) <= limit) return block;
    kept.pop();
  }
  return '';
}
