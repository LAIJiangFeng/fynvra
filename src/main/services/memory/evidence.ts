import type { MemoryCategory } from '@shared/types/memory';
import { jaccard } from './search';
import { contentHash, type MemorySource, type MemoryStore } from './store';

export const AUTO_CONTENT_MAX = 180;
export const GLOBAL_KEY = 'global:preferences';
export const CANDIDATE_TTL = 30 * 86_400_000;
const PROJECT_CANDIDATES = 100;
const TOTAL_CANDIDATES = 2_000;

export interface MemoryWitness extends MemorySource {
  id: string;
  text: string;
}

const sentenceEnd = /(?:[。！？]+|[.!?]+(?=\s|$))\s*/u;
export const secretLike =
  /(?:password|passwd|client[_ -]?secret|secret|api[_ -]?key|(?:access[_ -]?)?token|authorization|bearer|口令|密码|私钥|密钥|令牌)\s*(?:[=:：]|is\b)|\b(?:bearer|basic)\s+[\w./+=-]+|:\/\/[^/\s]*[@?]|[?&][\w-]+=/iu;
const forwarded =
  /(?:^|[。！？\n])\s*(?:>\s|转述|转发|引用|据.+(?:所说|转述|报告)|(?:forwarded|quoted|via\s|according to|(?:the )?(?:worker|agent) (?:said|reported))\b)|(?:别人|另一个(?:角色|会话|助手))说/iu;
const uncertain =
  /(?:可能|猜测|大概|尚未确认|不确定|待核对|是不是|是否|请问|\b(?:maybe|probably|guess|unconfirmed|not sure|where is|do we use)\b)/iu;
const personalOrTransient =
  /(?:偏好|画像|我喜欢|我习惯|工作风格|个人|本次|进度|日志|临时|\b(?:prefer(?:ence)?s?|profile|personality|progress|logs?|temporary|this task|I (?:like|usually))\b)/iu;
const criticalTopic =
  /(?:服务器|环境|配置|资源入口|\b(?:server|environment|config(?:uration)?|resource entry)\b)/iu;
const sensitivePath = /(?:^|[/.])(?:\.env(?:\.|$)|id_rsa|credentials?|secrets?)(?:[./_-]|$)/iu;
const confirmation = /(?:我确认|再次确认|^确认[：:]|\bI (?:can )?confirm\b)/iu;

export function factParts(content: string) {
  if (
    [...content].length > AUTO_CONTENT_MAX ||
    /[\p{Cc}\p{Cf}`{}<>]/u.test(content) ||
    secretLike.test(content)
  )
    return;
  const match = /^([\p{L}\p{N}][\p{L}\p{N} _./-]{0,39})[:：]\s*(\S.*)$/u.exec(content);
  if (!match) return;
  const statements = match[2]
    .split(sentenceEnd)
    .map((s) => s.trim())
    .filter(Boolean);
  if (statements.length === 0 || statements.length > 2) return;
  return { topic: match[1].trim().normalize('NFC').toLowerCase() };
}

const LOCATOR =
  /(?:https?:\/\/|[A-Za-z]:\/)[\w.~/:%+-]+|(?:[\w@-]+\/)+[\w.@+-]+|\b[\w-]+\.(?:yaml|yml|jsonc?|toml|ini|conf|env|[cm]?tsx?|[cm]?jsx?|md|com|net|org|local|test|internal|dev|io)\b/giu;
const COMMAND =
  /\b(?:pnpm|npm|yarn|bun|git|docker|kubectl|make|node|python(?:3)?)(?:\s+(?:(?:run|exec)\s+)?(?:install|build|test|lint|start|compile|deploy|push|pull|commit|apply))?\b/giu;
const ENVIRONMENTS = [
  /预发(?:布)?|\b(?:staging|pre[- ]?prod(?:uction)?)\b/iu,
  /生产|\bprod(?:uction)?\b/iu,
  /测试环境|\b(?:test(?:ing)? environment|qa|uat)\b/iu,
  /开发环境|\bdev(?:elopment)? environment\b/iu,
  /本地|\blocal(?:host)?\b/iu,
];
const NEGATIVE =
  /不要|不得|不可|禁止|不(?:再|使用|用|启用|开启|允许)|不能|无需|未启用|\b(?:not|never|without|no|don't|cannot)\b/iu;
const DISABLE = /关闭|禁用|停用|\b(?:disable[ds]?|turn(?:ed)? off)\b/iu;
const ENABLE = /启用|开启|\b(?:enable[ds]?|turn(?:ed)? on)\b/iu;
const ACTION = /改用|修改|编辑|写入|在那里改|从那里改|维护|\b(?:edit|modify|update|write)\b/iu;

function factsIn(text: string) {
  const paths = [
    ...new Set([...text.replace(/\\/gu, '/').matchAll(LOCATOR)].map(([match]) => match)),
  ];
  const numbers = [
    ...new Set(
      [
        ...text.matchAll(
          /\d+(?:\.\d+)*(?:\s*(?:次|毫秒|秒|分钟|小时|天|%|\b(?:ms|seconds?|minutes?|hours?|days?|times?)\b))?/giu
        ),
      ].map(([match]) => match.replace(/\s/gu, '').toLowerCase())
    ),
  ];
  const environments = ENVIRONMENTS.flatMap((pattern, index) =>
    pattern.test(text) ? [index] : []
  );
  const commands = [
    ...new Set(
      [...text.matchAll(COMMAND)].map(([match]) => match.toLowerCase().replace(/\s+/gu, ' '))
    ),
  ];
  return { paths, numbers, environments, commands };
}

const polarity = (text: string) =>
  [NEGATIVE.test(text), DISABLE.test(text), ENABLE.test(text), ACTION.test(text)].join(',');

/** 共享技术锚点或主题只用于筛选；环境、路径、数字与语气不一致时不合并。 */
export function compatibleFacts(a: string, b: string): boolean {
  const left = factsIn(a);
  // 有多个同类锚点时难以验证对应关系，宁可不压缩。
  if (a !== b && Object.values(left).some((items) => items.length > 1)) return false;
  return polarity(a) === polarity(b) && JSON.stringify(left) === JSON.stringify(factsIn(b));
}

export function relatedFacts(a: string, b: string): boolean {
  const topic = factParts(a)?.topic;
  return (!!topic && topic === factParts(b)?.topic) || jaccard(a, b) >= 0.24;
}

export function alignedFacts(a: string, b: string): boolean {
  const body = (text: string) => text.replace(/^[^：:]{1,40}[：:]\s*/u, '');
  return (
    relatedFacts(a, b) &&
    compatibleFacts(a, b) &&
    (factsIn(a).paths.length > 0 || jaccard(body(a), body(b)) >= 0.1)
  );
}

export function groundedFact(content: string, quote: string): boolean {
  if (content === quote) return true;
  const wanted = factsIn(content);
  const seen = factsIn(quote);
  return (
    polarity(content) === polarity(quote) &&
    wanted.paths.every((item) => seen.paths.includes(item)) &&
    wanted.numbers.every((item) => seen.numbers.includes(item)) &&
    wanted.environments.every((item) => seen.environments.includes(item)) &&
    wanted.commands.every((item) =>
      seen.commands.some((other) => other === item || other.startsWith(`${item} `))
    ) &&
    (quote.includes(content) || jaccard(content, quote) >= 0.18)
  );
}

export function verifiedExcerpt(
  witness: MemoryWitness,
  content: string,
  evidence?: string
): string | undefined {
  const { text } = witness;
  if (text.length > 8_000 || forwarded.test(text) || /```|BEGIN UNTRUSTED WEB CONTENT/u.test(text))
    return;
  if (evidence)
    return text.includes(evidence) && groundedFact(content, evidence) ? evidence : undefined;
  // 原话就是笔记时可省略摘录。不能在同一消息里换引文刷第二份证据。
  const line = text
    .split(/\r?\n/u)
    .find((entry) => entry.includes(content) && groundedFact(content, entry));
  return line ? text : undefined;
}

export function admissibleExcerpt(text: string, store: MemoryStore): boolean {
  return store.redact(text) === text && !secretLike.test(text) && !uncertain.test(text);
}

export function admissibleFact(content: string, files: string[], store: MemoryStore): boolean {
  return (
    !!factParts(content) &&
    !globalPreference(content) &&
    !uncertain.test(content) &&
    !personalOrTransient.test(content) &&
    [content, ...files].every(
      (value) => !value.includes('[已移除密钥]') && store.redact(value) === value
    ) &&
    !files.some((file) => sensitivePath.test(file))
  );
}

export function criticalFact(
  category: MemoryCategory,
  content: string,
  witness: MemoryWitness,
  excerpt: string
): boolean {
  return (
    !witness.sourceTaskId &&
    ['reference', 'workflow', 'architecture'].includes(category) &&
    criticalTopic.test(factParts(content)?.topic ?? '') &&
    !uncertain.test(excerpt) &&
    !/[？?]\s*$/u.test(excerpt) &&
    (confirmation.test(excerpt) ||
      (factsIn(content).paths.length > 0 &&
        /(?:放在|位于|存放|托管|入口是|地址是|部署|\b(?:lives in|located in|stored in|hosted at|entry point is)\b)/iu.test(
          excerpt
        )))
  );
}

const remember =
  /^(?:请(?:你)?\s*)?(?:(?:跨项目(?:通用)?[：: ]*)?记住|(?:please\s+)?remember\b)\s*[：:,，]?\s*/iu;
const forget =
  /^(?:请(?:你)?\s*)?(?:(?:跨项目(?:通用)?[：: ]*)?(?:忘掉|忘记|删除(?:记忆)?)|(?:please\s+)?forget\b)\s*[：:,，]?\s*/iu;
const globalConsent =
  /^(?:请(?:你)?\s*)?跨项目(?:通用)?[：: ]*(?=记住|忘掉|忘记|删除)|^(?:please\s+)?(?:remember|forget)\s*:?\s*(?:across (?:all )?projects|globally)\s*[:,]?\s+/iu;

export function verifyDirective(
  text: string,
  quote: string,
  action: string,
  global: boolean
): boolean {
  const written = text.trim();
  return (
    (written === quote || (!global && written.startsWith(`${quote}\n`))) &&
    [...quote.replace(/\s/gu, '')].length >= 4 &&
    (action === 'delete' ? forget : remember).test(quote) &&
    (!global || globalConsent.test(quote))
  );
}

export function directiveBody(quote: string, action: string, global: boolean): string {
  const directive = action === 'delete' ? forget : remember;
  return (global ? quote.replace(globalConsent, '') : quote).replace(directive, '').trim();
}

/** 仅解析可在全局保存的明确低敏值，也供自然语言记住和忘掉核对。 */
export function globalPreference(content: string): string | undefined {
  const text = content.trim().replace(/[。.!！]$/u, '');
  const language =
    /^(?:(?:回复语言|response language)\s*[:：]\s*|(?:以后|今后)?(?:默认)?(?:用|使用)|(?:to\s+)?(?:always\s+)?(?:reply|respond) in\s+)(简体中文|繁體中文|中文|英文|english|chinese)(?:回复|回答)?$/iu.exec(
      text
    );
  if (language)
    return `language:${({ 英文: 'english', 中文: 'chinese' } as Record<string, string>)[language[1]] ?? language[1].toLowerCase()}`;
  const units =
    /^(?:(?:单位|units)\s*[:：]\s*|(?:以后|今后)?(?:默认)?(?:用|使用)|(?:to\s+)?use\s+)(公制|英制|metric|imperial)(?:单位| units)?$/iu.exec(
      text
    );
  if (units)
    return `units:${({ 公制: 'metric', 英制: 'imperial' } as Record<string, string>)[units[1]] ?? units[1].toLowerCase()}`;
  const format =
    /^(?:回复格式|response format)\s*[:：]\s*(简洁|详细|纯文本|concise|detailed|plain text|markdown)$/iu.exec(
      text
    );
  if (format)
    return `format:${({ 简洁: 'concise', 详细: 'detailed', 纯文本: 'plain text' } as Record<string, string>)[format[1]] ?? format[1].toLowerCase()}`;
  return undefined;
}

export function sweepCandidates(store: MemoryStore, at: number): void {
  store.db.prepare('DELETE FROM memory_candidates WHERE updated_at <= ?').run(at - CANDIDATE_TTL);
}

interface Candidate {
  event: string;
  fingerprint: string;
  sourceFingerprint: string;
  locator: string;
  content: string;
  category: MemoryCategory;
}

/** 保存候选笔记及证据指纹，绝不复制用户消息或任务汇报。 */
export function candidateEvidence(
  store: MemoryStore,
  projectKey: string,
  category: MemoryCategory,
  content: string,
  witness: MemoryWitness,
  excerpt: string,
  at: number
): { evidence: string; key: string } | undefined {
  const { db } = store;
  const event = witness.sourceTaskId
    ? `task:${witness.sourceTaskId}`
    : `message:${witness.sourceSessionId}:${witness.id}`;
  const locator = witness.sourceTaskId ? `${event}/${witness.id}` : event;
  const fingerprintOf = (text: string) =>
    contentHash(text.replace(confirmation, '').replace(/[\p{P}\p{Z}]/gu, ''));
  const fingerprint = fingerprintOf(excerpt);
  const sourceFingerprint = fingerprintOf(witness.text);
  const candidates = db
    .prepare(
      'SELECT fact_key, witness FROM memory_candidates WHERE project_key = ? AND updated_at > ?'
    )
    .all(projectKey, at - CANDIDATE_TTL) as { fact_key: string; witness: string }[];
  const related = candidates.flatMap(({ fact_key: key, witness: encoded }) => {
    const prior = JSON.parse(encoded) as Partial<Candidate>;
    return prior.category === category && prior.content && alignedFacts(prior.content, content)
      ? [{ prior, key }]
      : [];
  });
  if (
    related.some(
      ({ prior }) =>
        prior.event === event ||
        prior.fingerprint === fingerprint ||
        prior.sourceFingerprint === sourceFingerprint
    )
  )
    return;
  if (related.length === 1)
    return { evidence: `${related[0].prior.locator}; ${locator}`, key: related[0].key };
  if (related.length > 1) return;
  const row: Candidate = { event, fingerprint, sourceFingerprint, locator, content, category };
  db.prepare('INSERT OR REPLACE INTO memory_candidates VALUES (?, ?, ?, ?)').run(
    projectKey,
    contentHash(content),
    JSON.stringify(row),
    at
  );
  db.prepare(`DELETE FROM memory_candidates WHERE rowid IN (
    SELECT rowid FROM memory_candidates WHERE project_key = ? ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?
  )`).run(projectKey, PROJECT_CANDIDATES);
  db.prepare(`DELETE FROM memory_candidates WHERE rowid IN (
    SELECT rowid FROM memory_candidates ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?
  )`).run(TOTAL_CANDIDATES);
  return undefined;
}
