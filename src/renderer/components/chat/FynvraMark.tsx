import { cn } from '@/lib/utils';

/**
 * Fynvra 品牌徽标：基于官方几何 F 标识，并延伸出代表并行 Worktree 编排的紫色节点。
 * 零宿主依赖，可直接用于空会话欢迎页与未选会话占位页。
 */
export function FynvraMark({ className }: { className?: string }) {
  return (
    <div
      className={cn(
        'flex size-12 shrink-0 items-center justify-center rounded-2xl border border-border/80 bg-gradient-to-b from-card via-card to-muted/60 shadow-sm ring-1 ring-black/[0.04] dark:ring-white/[0.07]',
        className
      )}
    >
      <svg viewBox="0 0 28 28" aria-hidden="true" className="size-6">
        <rect x="5" y="4" width="4.4" height="20" rx="1.4" className="fill-foreground" />
        <rect x="5" y="4" width="14.5" height="4.4" rx="1.4" className="fill-foreground" />
        <rect x="5" y="12" width="10.2" height="4.2" rx="1.4" className="fill-foreground" />
        <circle cx="21" cy="14.1" r="4.2" className="fill-violet-500/15 dark:fill-violet-400/20" />
        <path
          d="M15.2 14.1H19.4"
          className="stroke-violet-500/75 dark:stroke-violet-400/80"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <circle cx="21" cy="14.1" r="2.5" className="fill-violet-500 dark:fill-violet-400" />
      </svg>
    </div>
  );
}
