import type { ModelProviderView } from '@shared/types/llm';

export type ProviderBrand =
  | 'antigravity'
  | 'anthropic'
  | 'openai'
  | 'gemini'
  | 'deepseek'
  | 'xai'
  | 'qwen'
  | 'glm'
  | 'openrouter'
  | 'moonshot'
  | 'minimax'
  | 'siliconcloud'
  | 'volcengine'
  | 'mistral'
  | 'groq'
  | 'ollama'
  | 'relay';

export type ProviderBrandInput = Pick<ModelProviderView, 'id' | 'name' | 'api' | 'baseUrl'>;

const NAME_PATTERNS: readonly [ProviderBrand, RegExp][] = [
  ['antigravity', /antigravity|\bagy\b/i],
  ['anthropic', /anthropic|claude/i],
  ['openai', /\b(?:codex|chatgpt)\b/i],
  ['gemini', /\b(?:google|gemini|vertex)\b/i],
  ['deepseek', /deepseek|深度求索/i],
  ['xai', /\b(?:xai|grok)\b|x\.ai/i],
  ['qwen', /\b(?:qwen|tongyi|dashscope|bailian)\b|通义|千问|百炼|阿里云/i],
  ['glm', /\b(?:zhipu|chatglm|glm|bigmodel)\b|\bz\.ai\b|智谱/i],
  ['openrouter', /openrouter/i],
  ['moonshot', /moonshot|\bkimi\b|月之暗面/i],
  ['minimax', /minimax|minimaxi|海螺/i],
  ['siliconcloud', /siliconflow|siliconcloud|硅基流动/i],
  ['volcengine', /volcengine|volces|\bark\b|\bdoubao\b|火山|方舟|豆包/i],
  ['mistral', /mistral/i],
  ['groq', /\bgroq\b/i],
  ['ollama', /\bollama\b/i],
  // 将泛化词 openai 放在所有具体厂商之后，避免 "DeepSeek (OpenAI)" 等别名被抢先判为 OpenAI
  ['openai', /\bopenai\b/i],
];

const HOST_PATTERNS: readonly [ProviderBrand, RegExp][] = [
  ['anthropic', /(?:^|\.)anthropic\.com$/i],
  ['openai', /(?:^|\.)(?:openai\.com|chatgpt\.com)$/i],
  ['gemini', /^(?:generativelanguage|aiplatform)\.googleapis\.com$/i],
  ['deepseek', /(?:^|\.)deepseek\.com$/i],
  ['xai', /(?:^|\.)x\.ai$/i],
  ['qwen', /(?:^|\.)dashscope(?:-intl)?\.aliyuncs\.com$/i],
  ['glm', /(?:^|\.)(?:bigmodel\.cn|z\.ai|zhipuai\.cn)$/i],
  ['openrouter', /(?:^|\.)openrouter\.ai$/i],
  ['moonshot', /(?:^|\.)moonshot\.(?:cn|ai)$/i],
  ['minimax', /(?:^|\.)(?:minimaxi\.com|minimax\.io)$/i],
  ['siliconcloud', /(?:^|\.)siliconflow\.(?:cn|com)$/i],
  ['volcengine', /(?:^|\.)(?:volces\.com|volcengine\.com)$/i],
  ['mistral', /(?:^|\.)mistral\.ai$/i],
  ['groq', /(?:^|\.)groq\.com$/i],
  ['ollama', /(?:^|\.)ollama\.com$/i],
];

const GENERIC_PROTOCOL_SUFFIX_PATTERN = /openai[\s_-]*(?:compatible|compat|兼容)/gi;
const GENERIC_TEMPLATE_ID_PATTERN = /^(?:openai|anthropic|google)(?:[-_]\d+)?$/i;

function cleanBrandLabel(rawLabel: string | undefined): string {
  return (rawLabel ?? '').replace(GENERIC_PROTOCOL_SUFFIX_PATTERN, '').trim();
}

function matchBrandByLabel(cleanedLabel: string): ProviderBrand | undefined {
  if (!cleanedLabel) return undefined;
  return NAME_PATTERNS.find(([, pattern]) => pattern.test(cleanedLabel))?.[0];
}

function hostMatches(baseUrl: string): ProviderBrand | undefined {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(baseUrl) ? baseUrl : `https://${baseUrl}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.port === '11434') return 'ollama';
    const host = parsed.hostname;
    if (!host) return undefined;
    return HOST_PATTERNS.find(([, pattern]) => pattern.test(host))?.[0];
  } catch {
    return undefined;
  }
}

/** 识别模型服务所属主流厂商，未命中官方名称或域名时归为通用中转站 `relay` */
export function detectProviderBrand(provider: ProviderBrandInput): ProviderBrand {
  const baseUrl = provider.baseUrl?.trim() ?? '';

  // 第一步：优先匹配明确的官方域名或 Ollama 默认端口，避免被遗留默认名称或历史 ID 覆盖
  if (baseUrl) {
    const byHost = hostMatches(baseUrl);
    if (byHost) return byHost;
  }

  // 第二步：单独匹配用户可见的显示名称，绝不与历史不可变 ID 混拼
  const byName = matchBrandByLabel(cleanBrandLabel(provider.name));
  if (byName) return byName;

  // 第三步：仅在域名和显示名称均未命中时谨慎回退检查历史 ID；非官方地址场景忽略模板残留的纯协议通用 ID
  const cleanedId = cleanBrandLabel(provider.id);
  const shouldIgnoreGenericId = Boolean(baseUrl) && GENERIC_TEMPLATE_ID_PATTERN.test(cleanedId);
  if (!shouldIgnoreGenericId) {
    const byId = matchBrandByLabel(cleanedId);
    if (byId) return byId;
  }

  // 第四步：未配置自定义地址时按默认官方协议兜底，否则归为通用中转站
  if (!baseUrl) {
    switch (provider.api) {
      case 'anthropic-messages':
        return 'anthropic';
      case 'openai-responses':
      case 'openai-completions':
        return 'openai';
      case 'google-generative-ai':
        return 'gemini';
    }
  }

  return 'relay';
}
