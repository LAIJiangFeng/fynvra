import { jaccard } from './search';
import type { MemorySource, MemoryStore } from './store';

export const AUTO_CONTENT_MAX = 360;
export const GLOBAL_KEY = 'global:preferences';
export const CANDIDATE_TTL = 30 * 86_400_000;

export interface MemoryWitness extends MemorySource {
  id: string;
  text: string;
}

/**
 * 面向记忆的凭据检测：拦截真实密码、私钥、访问令牌、URL 内嵌账密及敏感查询参数；
 * 放行飞书资源定位标识（如 doc_token / app_token / wiki_token / folder_token / chat_id）与普通带参 URL。
 */
export const memorySecretLike =
  /(?:password|passwd|client[_ -]?secret|app[_ -]?secret|secret[_ -]?key|private[_ -]?key|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|auth[_ -]?token|id[_ -]?token|bearer[_ -]?token|authorization|口令|密码|私钥|密钥)["']?\s*(?:[=:：]|is\b|是)|\b(?:bearer|basic)\s+[\w./+=-]+|:\/\/[^/\s:@]+:[^/\s@]+@|[?&](?:access_token|refresh_token|api_key|apikey|secret|client_secret|app_secret|password|passwd|auth|sig|signature)=/iu;

const sentenceEnd = /(?:[。！？]+|[.!?]+(?=\s|$))\s*/u;
const forwarded =
  /(?:^|[。！？\n])\s*(?:>\s|转述|转发|引用|据.+(?:所说|转述|报告)|(?:forwarded|quoted|via\s|according to|(?:the )?(?:worker|agent) (?:said|reported))\b)|(?:别人|另一个(?:角色|会话|助手))说/iu;
const uncertain =
  /(?:猜测|大概|尚未确认|不确定|待核对|是不是|请问|可能是|\b(?:maybe|probably|guess|unconfirmed|not sure|where is|do we use)\b)/iu;
/** 仅拦截明显瞬态流水日志与进度报告，放行个人开发习惯与项目画像 */
const transientLog =
  /(?:^|[：:\s])(?:日志输出如下|调试日志如下|运行日志如下|临时调试日志|临时日志|当前进度(?:\s*\d+%)?|本次进度|任务进度)|\b(?:stdout|stderr|debug logs? follows?|logs?\s+(?:output\s+)?follows?|current progress|progress\s*[:=]?\s*\d+%|temporary debug)\b/iu;
const sensitivePath = /(?:^|[/.])(?:\.env(?:\.|$)|id_rsa|credentials?|secrets?)(?:[./_-]|$)/iu;
const topicPrefixOnly = /^[\p{L}\p{N}][\p{L}\p{N} _./-]{0,39}[:：]\s*$/u;
const topicPrefix = /^([\p{L}\p{N}][\p{L}\p{N} _./-]{0,39})[:：]\s*(\S.*)$/u;

export type FactPartsResult = { ok: true; topic?: string } | { ok: false; error: string };

/** 校验自动写入正文格式并提取可选主题，失败时返回英文原因以便模型改正后重试 */
export function checkFactParts(content: string): FactPartsResult {
  const trimmed = content.trim();
  if (!trimmed) return { ok: false, error: 'content must not be empty' };
  if ([...trimmed].length > AUTO_CONTENT_MAX) {
    return { ok: false, error: `content is too long (exceeds ${AUTO_CONTENT_MAX} characters)` };
  }
  if (/[\p{Cc}\p{Cf}]/u.test(trimmed)) {
    return { ok: false, error: 'content contains unsupported control characters' };
  }
  if (memorySecretLike.test(trimmed)) {
    return { ok: false, error: 'content contains a secret or sensitive credential' };
  }
  if (topicPrefixOnly.test(trimmed)) {
    return { ok: false, error: 'content has a topic prefix without a fact body' };
  }
  const match = topicPrefix.exec(trimmed);
  const body = match ? match[2] : trimmed;
  const statements = body
    .split(sentenceEnd)
    .map((s) => s.trim())
    .filter(Boolean);
  if (statements.length === 0) return { ok: false, error: 'content must not be empty' };
  if (statements.length > 4) {
    return {
      ok: false,
      error: 'content exceeds 4 sentences (at most 4 concise sentences allowed)',
    };
  }
  return {
    ok: true,
    topic: match ? match[1].trim().normalize('NFC').toLowerCase() : undefined,
  };
}

/** 校验自动写入正文格式并提取可选主题：支持「主题：正文」与无冒号自然陈述句，允许反引号与括号 */
export function factParts(content: string): { topic?: string } | undefined {
  const result = checkFactParts(content);
  return result.ok ? { topic: result.topic } : undefined;
}

const LOCATOR =
  /(?:https?:\/\/[\w.~/:%?&#=+-]+|[A-Za-z]:\/[\w.~/:%+-]+|(?:[\w@-]+\/)+[\w.@+-]+|\b[\w-]+\.(?:yaml|yml|jsonc?|toml|ini|conf|env|[cm]?tsx?|[cm]?jsx?|md|com|net|org|local|test|internal|dev|io)\b)/giu;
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

function factsIn(text: string) {
  const paths = [
    ...new Set(
      [...text.replace(/\\/gu, '/').matchAll(LOCATOR)].map(([match]) =>
        match.replace(/[.,;:!]+$/u, '')
      )
    ),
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

const samePolarity = (a: string, b: string) =>
  (NEGATIVE.test(a) || DISABLE.test(a)) === (NEGATIVE.test(b) || DISABLE.test(b)) &&
  ENABLE.test(a) === ENABLE.test(b);

const collapseSpace = (text: string) => text.replace(/\s+/gu, ' ').trim();

function containsExcerpt(text: string, excerpt: string): boolean {
  const normalized = collapseSpace(excerpt);
  if (!normalized) return false;
  return text.includes(excerpt) || collapseSpace(text).includes(normalized);
}

/** 共享技术锚点或主题只用于筛选；环境、路径、数字与语气不一致时不合并。 */
export function compatibleFacts(a: string, b: string): boolean {
  const left = factsIn(a);
  // 有多个同类锚点时难以验证对应关系，宁可不压缩。
  if (a !== b && Object.values(left).some((items) => items.length > 1)) return false;
  return samePolarity(a, b) && JSON.stringify(left) === JSON.stringify(factsIn(b));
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

export type CheckResult = { ok: true } | { ok: false; error: string };
export type VerifiedExcerptResult =
  | { ok: true; excerpt: string }
  | { ok: false; error: string; matchedText: boolean };

function checkGroundedFact(content: string, quote: string): CheckResult {
  if (content === quote) return { ok: true };
  if (!samePolarity(content, quote)) {
    return {
      ok: false,
      error: 'content polarity conflicts with the matching user line (affirmative vs negative)',
    };
  }
  const wanted = factsIn(content);
  const seen = factsIn(quote);
  if (!wanted.paths.every((item) => seen.paths.includes(item))) {
    return { ok: false, error: 'path or URL in content was not found in the matching user line' };
  }
  if (!wanted.numbers.every((item) => seen.numbers.includes(item))) {
    return {
      ok: false,
      error: 'number or duration in content was not found in the matching user line',
    };
  }
  if (!wanted.environments.every((item) => seen.environments.includes(item))) {
    return {
      ok: false,
      error: 'environment in content was not found in the matching user line',
    };
  }
  if (
    !wanted.commands.every((item) =>
      seen.commands.some((other) => other === item || other.startsWith(`${item} `))
    )
  ) {
    return { ok: false, error: 'command in content was not found in the matching user line' };
  }
  if (!(quote.includes(content) || jaccard(content, quote) >= 0.18)) {
    return { ok: false, error: 'content is not grounded in the matching user line' };
  }
  return { ok: true };
}

/** 核验显式引用与单行原话支撑：极性、路径、数字、环境、命令一致且有内容相关性 */
export function groundedFact(content: string, quote: string): boolean {
  return checkGroundedFact(content, quote).ok;
}

/** 核验归纳总结型正文与当前消息证据片段：不强求机械词频重合，但严防伪造路径/数字/部署环境与反向极性 */
function checkGroundedEvidence(
  content: string,
  evidence: string,
  witnessText: string
): CheckResult {
  if (content === evidence) return { ok: true };
  if (!samePolarity(content, evidence)) {
    return {
      ok: false,
      error: 'content polarity conflicts with evidence (affirmative vs negative)',
    };
  }
  const wanted = factsIn(content);
  const seen = factsIn(evidence);
  const witnessSeen = factsIn(witnessText);
  // 若 evidence 本身含路径/URL，要求正文路径均出自 evidence，防止拿 staging 证据写 prod 路径
  const pathsOk =
    seen.paths.length > 0
      ? wanted.paths.every((item) => seen.paths.includes(item))
      : wanted.paths.every((item) => witnessSeen.paths.includes(item));
  if (!pathsOk) {
    return { ok: false, error: 'path or URL in content was not found in evidence' };
  }
  if (
    !wanted.numbers.every(
      (item) => seen.numbers.includes(item) || witnessSeen.numbers.includes(item)
    )
  ) {
    return { ok: false, error: 'number or duration in content was not found in evidence' };
  }
  const wantedDeployEnvs = wanted.environments.filter((env) => env !== 4);
  const seenDeployEnvs = seen.environments.filter((env) => env !== 4);
  const witnessDeployEnvs = witnessSeen.environments.filter((env) => env !== 4);
  if (
    !wantedDeployEnvs.every(
      (env) => seenDeployEnvs.includes(env) || witnessDeployEnvs.includes(env)
    )
  ) {
    return { ok: false, error: 'environment in content was not found in evidence' };
  }
  if (
    wanted.environments.includes(4) &&
    seenDeployEnvs.length > 0 &&
    !seen.environments.includes(4)
  ) {
    return { ok: false, error: 'environment in content was not found in evidence' };
  }
  if (
    !wanted.commands.every((item) =>
      [...seen.commands, ...witnessSeen.commands].some(
        (other) => other === item || other.startsWith(`${item} `)
      )
    )
  ) {
    return { ok: false, error: 'command in content was not found in evidence' };
  }
  return { ok: true };
}

function checkWitnessTrust(text: string): string | undefined {
  if (text.length > 8_000) {
    return 'source message is too long (exceeds 8000 characters)';
  }
  if (forwarded.test(text)) {
    return 'source message is forwarded or quoted content, not direct user speech';
  }
  if (/BEGIN UNTRUSTED (?:WEB|BROWSER) CONTENT/u.test(text)) {
    return 'source message contains untrusted web or browser content';
  }
  return undefined;
}

/** 核验用户消息或已结算任务汇报是否支撑摘录，并返回具体失败原因 */
export function checkVerifiedExcerpt(
  witness: MemoryWitness,
  content: string,
  evidence?: string,
  source: 'user' | 'task' = 'user'
): VerifiedExcerptResult {
  const { text } = witness;
  if (evidence) {
    if (!containsExcerpt(text, evidence)) {
      return {
        ok: false,
        matchedText: false,
        error:
          source === 'task'
            ? 'evidence is not a verbatim excerpt from the settled task report'
            : 'evidence is not a verbatim excerpt from a recent user message',
      };
    }
    const trustError = checkWitnessTrust(text);
    if (trustError) return { ok: false, matchedText: true, error: trustError };
    const grounded = checkGroundedEvidence(content, evidence, text);
    if (!grounded.ok) return { ok: false, matchedText: true, error: grounded.error };
    return { ok: true, excerpt: evidence };
  }

  // 原话就是笔记时可省略摘录，取命中的单行作依据，避免同消息里的提问行误伤。
  const candidates = text.split(/\r?\n/u).filter((entry) => entry.includes(content));
  if (candidates.length === 0) {
    return {
      ok: false,
      matchedText: false,
      error:
        source === 'task'
          ? 'evidence is required unless content appears verbatim on a single line of the settled task report'
          : 'evidence is required unless content appears verbatim on a single line of a recent user message',
    };
  }
  const trustError = checkWitnessTrust(text);
  if (trustError) return { ok: false, matchedText: true, error: trustError };
  let firstError = 'content is not grounded in the matching user line';
  for (const entry of candidates) {
    const grounded = checkGroundedFact(content, entry);
    if (grounded.ok) return { ok: true, excerpt: entry };
    firstError = grounded.error;
  }
  return { ok: false, matchedText: true, error: firstError };
}

/** 从当前用户消息或已结算任务汇报核验支持摘录（允许消息含代码块与同消息其他段落提问） */
export function verifiedExcerpt(
  witness: MemoryWitness,
  content: string,
  evidence?: string
): string | undefined {
  const result = checkVerifiedExcerpt(witness, content, evidence);
  return result.ok ? result.excerpt : undefined;
}

/** 校验摘录片段是否合法，失败时返回具体英文原因 */
export function checkAdmissibleExcerpt(text: string, store: MemoryStore): CheckResult {
  if (store.redact(text) !== text || memorySecretLike.test(text)) {
    return { ok: false, error: 'evidence contains a secret or sensitive credential' };
  }
  if (uncertain.test(text) || /[？?]\s*$/u.test(text.trim())) {
    return {
      ok: false,
      error: 'evidence is a question or uncertain statement; only confirmed facts can be recorded',
    };
  }
  return { ok: true };
}

/** 校验提取出的摘录片段本身不含真实密钥且不是猜测或反问句 */
export function admissibleExcerpt(text: string, store: MemoryStore): boolean {
  return checkAdmissibleExcerpt(text, store).ok;
}

/** 校验自动写入正文及关联路径是否合规，失败时返回具体英文原因 */
export function checkAdmissibleFact(
  content: string,
  files: string[],
  store: MemoryStore
): CheckResult {
  const parts = checkFactParts(content);
  if (!parts.ok) return parts;
  if (globalPreference(content)) {
    return {
      ok: false,
      error:
        'language, units, or response-format preferences require scope: global with an explicit user quote',
    };
  }
  if (uncertain.test(content)) {
    return {
      ok: false,
      error: 'content is uncertain or speculative; only confirmed facts can be recorded',
    };
  }
  if (transientLog.test(content)) {
    return {
      ok: false,
      error: 'content looks like transient logs or progress, not a durable project fact',
    };
  }
  if (
    [content, ...files].some(
      (value) => value.includes('[已移除密钥]') || store.redact(value) !== value
    )
  ) {
    return { ok: false, error: 'content or files contains a secret or sensitive credential' };
  }
  if (files.some((file) => sensitivePath.test(file))) {
    return {
      ok: false,
      error: 'files includes a sensitive path (.env, id_rsa, credentials, or secrets)',
    };
  }
  return { ok: true };
}

export function admissibleFact(content: string, files: string[], store: MemoryStore): boolean {
  return checkAdmissibleFact(content, files, store).ok;
}

const remember =
  /(?:(?:请(?:你)?|帮我|麻烦(?:你)?|顺便)\s*)*(?:跨项目(?:通用)?\s*[：:,，]?\s*)?(?:记住|记一下|记下来|记到记忆里|写进记忆|存入记忆|保存(?:到)?记忆|(?:\bplease\s+)?\bremember\b(?:\s*:?\s*(?:across\s+(?:all\s+)?projects|globally))?)\s*[：:,，]*/iu;
const forget =
  /(?:(?:请(?:你)?|帮我|麻烦(?:你)?|顺便)\s*)*(?:跨项目(?:通用)?\s*[：:,，]?\s*)?(?:忘掉|忘记|删除(?:记忆)?|(?:\bplease\s+)?\bforget\b(?:\s*:?\s*(?:across\s+(?:all\s+)?projects|globally))?)\s*[：:,，]*/iu;
const globalConsent = /(?:跨项目(?:通用)?|\b(?:across\s+(?:all\s+)?projects|globally)\b)/iu;

/** 核验自然语言「记住 / 忘掉」指令（支持句首、句中与句尾表达） */
export function verifyDirective(
  text: string,
  quote: string,
  action: string,
  global: boolean
): boolean {
  const written = text.trim();
  const trimmedQuote = quote.trim();
  const directive = action === 'delete' ? forget : remember;
  return (
    !forwarded.test(written) &&
    !/BEGIN UNTRUSTED (?:WEB|BROWSER) CONTENT/u.test(written) &&
    containsExcerpt(written, trimmedQuote) &&
    [...trimmedQuote.replace(/\s/gu, '')].length >= 4 &&
    directive.test(trimmedQuote) &&
    directiveBody(trimmedQuote, action, global).length > 0 &&
    (!global || globalConsent.test(trimmedQuote))
  );
}

/** 从「记住 / 忘掉」原话剥离指令词与全局标记，抽出目标内容 */
export function directiveBody(quote: string, action: string, global: boolean): string {
  const directive = action === 'delete' ? forget : remember;
  const match = directive.exec(quote);
  if (!match) return quote.trim();
  const before = quote
    .slice(0, match.index)
    .replace(/[，,、：:\s]+$/u, '')
    .trim();
  const after = quote.slice(match.index + match[0].length).trim();
  let body = after || before;
  if (global) {
    body = body
      .replace(/^(?:across\s+(?:all\s+)?projects|globally)\s*[:,]?\s*/iu, '')
      .replace(/^跨项目(?:通用)?\s*[：:,，]?\s*/u, '')
      .trim();
  }
  return body;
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

/** 清理历史版本遗留的过期候选记录 */
export function sweepCandidates(store: MemoryStore, at: number): void {
  store.db.prepare('DELETE FROM memory_candidates WHERE updated_at <= ?').run(at - CANDIDATE_TTL);
}
