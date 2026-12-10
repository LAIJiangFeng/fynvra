import { describe, expect, it } from 'vitest';
import { detectProviderBrand } from './providerBrand';

describe('detectProviderBrand', () => {
  it('优先从服务名称/id 识别主流厂商，同时将通用兼容模板交由 URL 判定', () => {
    expect(
      detectProviderBrand({
        id: 'claude-code',
        name: 'Claude Code',
        api: 'anthropic-messages',
        baseUrl: 'https://74.82.222.79/v1',
      })
    ).toBe('anthropic');
    expect(
      detectProviderBrand({
        id: 'claude-sub2api',
        name: 'claude-sub2api',
        api: 'anthropic-messages',
        baseUrl: 'http://localhost:8080',
      })
    ).toBe('anthropic');
    expect(
      detectProviderBrand({
        id: 'codex',
        name: 'Codex',
        api: 'openai-responses',
        baseUrl: 'https://proxy.example.com/v1',
      })
    ).toBe('openai');
    expect(
      detectProviderBrand({
        id: 'openai-compatible-1',
        name: 'OpenAI Compatible',
        api: 'openai-completions',
        baseUrl: 'https://api.deepseek.com/v1',
      })
    ).toBe('deepseek');
  });

  it('无明确名称且配置自建或第三方代理地址时回退为中转站 relay', () => {
    expect(
      detectProviderBrand({
        id: 'sub2api',
        name: 'sub2api',
        api: 'openai-responses',
        baseUrl: 'http://192.168.1.28:8080',
      })
    ).toBe('relay');
    expect(
      detectProviderBrand({
        id: 'relay-1',
        name: '公司中转外网',
        api: 'openai-responses',
        baseUrl: 'https://74.82.222.79',
      })
    ).toBe('relay');
    expect(
      detectProviderBrand({
        id: 'compat-custom',
        name: 'OpenAI 兼容',
        api: 'openai-completions',
        baseUrl: 'https://relay.custom.dev/v1',
      })
    ).toBe('relay');
  });

  it('覆盖国内外主流厂商名称、官方域名、Ollama 端口与缺省官方协议兜底', () => {
    expect(detectProviderBrand({ id: 'ds', name: '深度求索', api: 'openai-completions' })).toBe(
      'deepseek'
    );
    expect(detectProviderBrand({ id: 'kimi', name: 'Kimi', api: 'openai-completions' })).toBe(
      'moonshot'
    );
    expect(
      detectProviderBrand({
        id: 'custom',
        name: '我的服务',
        api: 'openai-completions',
        baseUrl: 'https://api.siliconflow.cn/v1',
      })
    ).toBe('siliconcloud');
    expect(
      detectProviderBrand({
        id: 'local',
        name: '本地模型',
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:11434/v1',
      })
    ).toBe('ollama');
    expect(
      detectProviderBrand({
        id: 'ark',
        name: '自定义',
        api: 'openai-completions',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      })
    ).toBe('volcengine');
    expect(
      detectProviderBrand({
        id: 'g',
        name: '未知服务',
        api: 'openai-completions',
        baseUrl: 'https://api.groq.com/openai/v1',
      })
    ).toBe('groq');
    expect(detectProviderBrand({ id: 'x', name: 'Grok', api: 'openai-completions' })).toBe('xai');
    expect(detectProviderBrand({ id: 'or', name: 'OpenRouter', api: 'openai-completions' })).toBe(
      'openrouter'
    );
    expect(detectProviderBrand({ id: 'mm', name: 'MiniMax', api: 'openai-completions' })).toBe(
      'minimax'
    );
    expect(detectProviderBrand({ id: 'qw', name: '通义千问', api: 'openai-completions' })).toBe(
      'qwen'
    );
    expect(detectProviderBrand({ id: 'glm', name: '智谱 GLM', api: 'openai-completions' })).toBe(
      'glm'
    );
    expect(detectProviderBrand({ id: 'ms', name: 'Mistral', api: 'openai-completions' })).toBe(
      'mistral'
    );
    expect(
      detectProviderBrand({ id: 'official-g', name: '官方', api: 'google-generative-ai' })
    ).toBe('gemini');
  });

  it('官方域名优先于遗留名称/ID，且历史 openai ID 不应抢占用户设置的品牌名或中转站判定', () => {
    expect(
      detectProviderBrand({
        id: 'openai',
        name: 'deepseek',
        api: 'openai-completions',
        baseUrl: 'https://api.deepseek.com',
      })
    ).toBe('deepseek');
    expect(
      detectProviderBrand({
        id: 'openai-2',
        name: 'deepseek',
        api: 'openai-completions',
        baseUrl: 'https://74.82.222.79/v1',
      })
    ).toBe('deepseek');
    expect(
      detectProviderBrand({
        id: 'custom-1',
        name: 'DeepSeek (OpenAI)',
        api: 'openai-completions',
        baseUrl: 'https://74.82.222.79/v1',
      })
    ).toBe('deepseek');
    expect(
      detectProviderBrand({
        id: 'custom-2',
        name: '通义千问 OpenAI',
        api: 'openai-completions',
        baseUrl: 'https://74.82.222.79/v1',
      })
    ).toBe('qwen');
    expect(
      detectProviderBrand({
        id: 'openai',
        name: 'OpenAI',
        api: 'openai-completions',
        baseUrl: 'https://api.deepseek.com',
      })
    ).toBe('deepseek');
    expect(
      detectProviderBrand({
        id: 'openai',
        name: '公司中转外网',
        api: 'openai-responses',
        baseUrl: 'https://74.82.222.79',
      })
    ).toBe('relay');
    expect(
      detectProviderBrand({
        id: 'openai-2',
        name: '公司中转外网',
        api: 'openai-responses',
        baseUrl: 'https://74.82.222.79',
      })
    ).toBe('relay');
  });
});
