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
  ['openai', /\b(?:openai|codex|chatgpt)\b/i],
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
  const cleanedLabel = [provider.name, provider.id]
    .filter(Boolean)
    .join(' ')
    .replace(/openai[\s_-]*(?:compatible|兼容)/gi, '')
    .trim();

  const byName = NAME_PATTERNS.find(([, pattern]) => pattern.test(cleanedLabel))?.[0];
  if (byName) return byName;

  const baseUrl = provider.baseUrl?.trim() ?? '';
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

  return hostMatches(baseUrl) ?? 'relay';
}
