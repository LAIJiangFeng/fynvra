import type { MemoryCategory } from '@shared/types/memory';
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
const secretLike =
  /(?:password|passwd|client[_ -]?secret|secret|api[_ -]?key|(?:access[_ -]?)?token|authorization|bearer|口令|密码|私钥|密钥|令牌)\s*(?:[=:：]|is\b)|\b(?:bearer|basic)\s+[\w./+=-]+|:\/\/[^/\s]*[@?]|[?&][\w-]+=/iu;

export function factParts(content: string) {
  if ([...content].length > AUTO_CONTENT_MAX || /[\p{Cc}\p{Cf}`{}<>]/u.test(content)) return;
  if (secretLike.test(content)) return;
  const match = /^([\p{L}\p{N}][\p{L}\p{N} _./-]{0,39})[:：]\s*(\S.*)$/u.exec(content);
  if (!match) return;
  const statements = match[2]
    .split(sentenceEnd)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!statements.length || statements.length > 2) return;
  return { topic: match[1].trim().normalize('NFC').toLowerCase(), statements };
}

const confirmation = /^(?:我确认|确认|再次确认)\s*[：:]\s*|^I (?:can )?confirm\s*:\s*/iu;
const forwarded =
  /^(?:\s*(?:转述|转发|引用|据.+(?:所说|转述|报告))|\s*>|\s*(?:forwarded|quoted|via\s|according to)\b)/iu;
const personalOrTransient =
  /(?:偏好|画像|我喜欢|我习惯|工作风格|个人|本次|进度|日志|猜测|可能|临时|\b(?:prefer(?:ence)?s?|profile|personality|progress|logs?|maybe|guess|probably|temporary|this task|I (?:like|usually))\b)/iu;
const criticalTopic =
  /(?:服务器角色|服务器|环境|配置文件|资源入口|\b(?:server(?: role)?|environment|config file|resource entry)\b)/iu;
const sensitivePath = /(?:^|[/.])(?:\.env(?:\.|$)|id_rsa|credentials?|secrets?)(?:[./_-]|$)/iu;

export function hasFact(text: string, content: string): boolean {
  if (text.length > 8_000 || forwarded.test(text) || /```|BEGIN UNTRUSTED WEB CONTENT/u.test(text))
    return false;
  return text.split(/\r?\n/u).some((line) => {
    const claim = line
      .trim()
      .replace(/^[-*] /u, '')
      .replace(confirmation, '');
    return claim === content;
  });
}

export function admissibleFact(content: string, files: string[], store: MemoryStore): boolean {
  return (
    !!factParts(content) &&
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
  witness: MemoryWitness
): boolean {
  return (
    !witness.sourceTaskId &&
    ['reference', 'workflow', 'architecture'].includes(category) &&
    criticalTopic.test(factParts(content)?.topic ?? '') &&
    witness.text
      .split(/\r?\n/u)
      .some(
        (line) =>
          confirmation.test(line.trim()) && line.trim().replace(confirmation, '') === content
      )
  );
}

const remember = /^(?:请\s*)?(?:(?:跨项目(?:通用)?[：: ]*)?记住|remember)\s*[：: ]\s*/iu;
const forget =
  /^(?:请\s*)?(?:(?:跨项目(?:通用)?[：: ]*)?(?:忘掉|忘记|删除(?:记忆)?)|forget)\s*[：: ]\s*/iu;
const globalConsent =
  /^(?:请\s*)?跨项目(?:通用)?[：: ]*(?=记住|忘掉|忘记|删除)|^(?:remember|forget)\s*:\s*(?:across (?:all )?projects|globally)\s*:/iu;

export function verifyDirective(
  text: string,
  quote: string,
  action: string,
  global: boolean
): boolean {
  if ([...quote.replace(/\s/gu, '')].length < 4 || !text.trimStart().startsWith(quote))
    return false;
  if (text.trim().length !== quote.length && !/^\s/u.test(text.trimStart().slice(quote.length)))
    return false;
  return (
    (action === 'delete' ? forget : remember).test(quote) &&
    (!global || (text.trim() === quote && globalConsent.test(quote)))
  );
}

export function directiveBody(quote: string, action: string, global: boolean): string {
  const directive = action === 'delete' ? forget : remember;
  return (global ? quote.replace(globalConsent, '') : quote).replace(directive, '').trim();
}

export function globalPreference(content: string): string | undefined {
  const [topic, value, extra] = content.split(/[:：]/u).map((part) => part.trim().toLowerCase());
  if (extra !== undefined) return;
  if (
    /^(?:回复语言|response language)$/u.test(topic) &&
    /^(?:简体中文|繁體中文|中文|英文|english|chinese)$/u.test(value)
  )
    return 'language';
  if (/^(?:单位|units)$/u.test(topic) && /^(?:公制|英制|metric|imperial)$/u.test(value))
    return 'units';
  if (
    /^(?:回复格式|response format)$/u.test(topic) &&
    /^(?:简洁|详细|纯文本|concise|detailed|plain text|markdown)$/u.test(value)
  )
    return 'format';
  return undefined;
}

export function sweepCandidates(store: MemoryStore, at: number): void {
  store.db.prepare('DELETE FROM memory_candidates WHERE updated_at <= ?').run(at - CANDIDATE_TTL);
}

/** 只保存第一份证据的定位和指纹，不复制用户消息或 worker 汇报。 */
export function candidateEvidence(
  store: MemoryStore,
  projectKey: string,
  factKey: string,
  witness: MemoryWitness,
  at: number
): string | false {
  const { db } = store;
  const key = witness.sourceTaskId
    ? `task:${witness.sourceTaskId}`
    : `message:${witness.sourceSessionId}:${witness.id}`;
  const locator = witness.sourceTaskId ? `${key}/${witness.id}` : key;
  const fingerprint = contentHash(
    witness.text.replace(confirmation, '').replace(/[\p{P}\p{Z}]/gu, '')
  );
  const prior = db
    .prepare(
      'SELECT witness FROM memory_candidates WHERE project_key = ? AND fact_key = ? AND updated_at > ?'
    )
    .get(projectKey, factKey, at - CANDIDATE_TTL) as { witness: string } | undefined;
  if (prior) {
    const [priorKey, priorFingerprint, priorLocator] = JSON.parse(prior.witness) as [
      string,
      string,
      string,
    ];
    if (priorKey === key || priorFingerprint === fingerprint) return false;
    return `${priorLocator}; ${locator}`;
  }
  db.prepare('INSERT OR REPLACE INTO memory_candidates VALUES (?, ?, ?, ?)').run(
    projectKey,
    factKey,
    JSON.stringify([key, fingerprint, locator]),
    at
  );
  db.prepare(`DELETE FROM memory_candidates WHERE rowid IN (
    SELECT rowid FROM memory_candidates WHERE project_key = ? ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?
  )`).run(projectKey, PROJECT_CANDIDATES);
  db.prepare(`DELETE FROM memory_candidates WHERE rowid IN (
    SELECT rowid FROM memory_candidates ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?
  )`).run(TOTAL_CANDIDATES);
  return false;
}
