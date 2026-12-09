import { Waypoints } from 'lucide-react';
import antigravity from '@/assets/model-icons/antigravity.svg';
import claude from '@/assets/model-icons/claude.svg';
import deepseek from '@/assets/model-icons/deepseek.svg';
import gemini from '@/assets/model-icons/google-gemini.svg';
import groq from '@/assets/model-icons/groq.svg';
import minimax from '@/assets/model-icons/minimax.svg';
import mistral from '@/assets/model-icons/mistral.svg';
import moonshot from '@/assets/model-icons/moonshot.svg';
import ollama from '@/assets/model-icons/ollama.svg';
import openai from '@/assets/model-icons/openai.svg';
import openrouter from '@/assets/model-icons/openrouter.svg';
import qwen from '@/assets/model-icons/qwen.svg';
import siliconcloud from '@/assets/model-icons/siliconcloud.svg';
import volcengine from '@/assets/model-icons/volcengine.svg';
import xai from '@/assets/model-icons/xai.svg';
import glm from '@/assets/model-icons/zai.svg';
import { cn } from '@/lib/utils';
import type { ProviderBrand } from './providerBrand';

type MaskBrand = Exclude<ProviderBrand, 'antigravity' | 'relay'>;

const BRAND_STYLE: Record<MaskBrand, { icon: string; colorClass: string }> = {
  anthropic: { icon: claude, colorClass: 'text-[#D97757]' },
  openai: { icon: openai, colorClass: 'text-foreground' },
  gemini: { icon: gemini, colorClass: 'text-[#4E86FF]' },
  deepseek: { icon: deepseek, colorClass: 'text-[#4D6BFE]' },
  xai: { icon: xai, colorClass: 'text-foreground' },
  qwen: { icon: qwen, colorClass: 'text-[#615CED]' },
  glm: { icon: glm, colorClass: 'text-[#3859FF]' },
  openrouter: { icon: openrouter, colorClass: 'text-foreground' },
  moonshot: { icon: moonshot, colorClass: 'text-foreground' },
  minimax: { icon: minimax, colorClass: 'text-[#F23F5D]' },
  siliconcloud: { icon: siliconcloud, colorClass: 'text-[#7C3AED]' },
  volcengine: { icon: volcengine, colorClass: 'text-[#3370FF]' },
  mistral: { icon: mistral, colorClass: 'text-[#FA520F]' },
  groq: { icon: groq, colorClass: 'text-[#F55036]' },
  ollama: { icon: ollama, colorClass: 'text-foreground' },
};

/** 模型服务列表卡片左侧的品牌图标块；未识别出官方厂商时统一展示中转路由图标 */
export function ProviderBrandIcon({ brand }: { brand: ProviderBrand }) {
  return (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/40 dark:bg-white/[0.04]">
      {brand === 'antigravity' ? (
        <img
          src={antigravity}
          alt=""
          aria-hidden="true"
          className="size-4.5 select-none object-contain"
        />
      ) : brand === 'relay' ? (
        <Waypoints aria-hidden="true" className="size-4 text-sky-500 dark:text-sky-400" />
      ) : (
        <span
          aria-hidden="true"
          className={cn('size-4 bg-current', BRAND_STYLE[brand].colorClass)}
          style={{
            maskImage: `url("${BRAND_STYLE[brand].icon}")`,
            maskSize: 'contain',
            maskPosition: 'center',
            maskRepeat: 'no-repeat',
          }}
        />
      )}
    </span>
  );
}
