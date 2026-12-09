import { Wrench } from 'lucide-react';
import feishu from '@/assets/plugin-icons/feishu.svg';
import github from '@/assets/plugin-icons/github.svg';
import gitlab from '@/assets/plugin-icons/gitlab.svg';
import telegram from '@/assets/plugin-icons/telegram.svg';
import { cn } from '@/lib/utils';
import type { McpBrand } from './mcpBrand';

function BrandGlyph({
  brand,
}: {
  brand: Exclude<McpBrand, 'default' | 'github' | 'gitlab' | 'feishu' | 'telegram'>;
}) {
  switch (brand) {
    case 'context7':
      return (
        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          className="size-5 fill-none stroke-current"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M7.5 5.5H5v13h2.5" />
          <path d="M16.5 5.5H19v13h-2.5" />
          <path d="M14.5 8h-5l3.2 4-3.2 4h5" />
        </svg>
      );
    case 'figma':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="size-4.5">
          <path d="M9 3.5h3v5.5H9a2.75 2.75 0 0 1 0-5.5Z" fill="#F24E1E" />
          <path d="M12 3.5h3a2.75 2.75 0 0 1 0 5.5h-3V3.5Z" fill="#FF7262" />
          <path d="M9 9h3v5.5H9a2.75 2.75 0 0 1 0-5.5Z" fill="#A259FF" />
          <circle cx="14.75" cy="11.75" r="2.75" fill="#1ABCFE" />
          <path d="M9 14.5h3v2.75a2.75 2.75 0 1 1-5.5 0A2.75 2.75 0 0 1 9 14.5Z" fill="#0ACF83" />
        </svg>
      );
    case 'notion':
      return (
        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          className="size-4.5 fill-none stroke-foreground"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="4.5" y="4.5" width="15" height="15" rx="2.5" />
          <path d="M8.5 16V8l7 8V8" />
        </svg>
      );
    case 'linear':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="size-4.5 fill-none">
          <circle cx="12" cy="12" r="8" stroke="#5E6AD2" strokeWidth="1.8" />
          <path
            d="M5.5 14.5 14.5 5.5M8 18l10-10M11.5 19.5l8-8"
            stroke="#5E6AD2"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      );
    case 'supabase':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="size-4.5">
          <path
            d="M13.3 21.1c-.6.7-1.8.3-1.8-.6v-7H6.2c-1 0-1.5-1.1-.9-1.9L11.7 3c.6-.7 1.8-.3 1.8.6v7h5.3c1 0 1.5 1.1.9 1.9l-6.4 8.6Z"
            fill="#3ECF8E"
          />
        </svg>
      );
    case 'slack':
      return (
        <svg viewBox="0 0 24 24" aria-hidden="true" className="size-4.5">
          <rect x="9" y="3.5" width="2.5" height="7" rx="1.25" fill="#36C5F0" />
          <rect x="13.5" y="9" width="7" height="2.5" rx="1.25" fill="#2EB67D" />
          <rect x="12.5" y="13.5" width="2.5" height="7" rx="1.25" fill="#ECB22E" />
          <rect x="3.5" y="12.5" width="7" height="2.5" rx="1.25" fill="#E01E5A" />
        </svg>
      );
  }
}

/** MCP 服务左侧图标块：识别知名服务品牌图标，未识别统一展示简洁扳手默认图标 */
export function McpBrandIcon({ brand }: { brand: McpBrand }) {
  if (brand === 'default') {
    return (
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/50 bg-muted/70 text-muted-foreground dark:border-white/[0.06] dark:bg-white/[0.06]">
        <Wrench aria-hidden="true" className="size-4" />
      </span>
    );
  }

  if (brand === 'context7') {
    return (
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-[#059669] text-white">
        <BrandGlyph brand="context7" />
      </span>
    );
  }

  if (brand === 'figma') {
    return (
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-zinc-900 dark:border-white/10 dark:bg-black/70">
        <BrandGlyph brand="figma" />
      </span>
    );
  }

  if (brand === 'github' || brand === 'gitlab') {
    return (
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/50 dark:bg-white/[0.06]">
        <span
          aria-hidden="true"
          className={cn(
            'size-4.5 bg-current',
            brand === 'github' ? 'text-foreground' : 'text-[#FC6D26]'
          )}
          style={{
            maskImage: `url("${brand === 'github' ? github : gitlab}")`,
            maskSize: 'contain',
            maskPosition: 'center',
            maskRepeat: 'no-repeat',
          }}
        />
      </span>
    );
  }

  if (brand === 'feishu' || brand === 'telegram') {
    return (
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/50 dark:bg-white/[0.06]">
        <img
          src={brand === 'feishu' ? feishu : telegram}
          alt=""
          aria-hidden="true"
          className="size-4.5 select-none object-contain"
        />
      </span>
    );
  }

  return (
    <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/50 dark:bg-white/[0.06]">
      <BrandGlyph brand={brand} />
    </span>
  );
}
