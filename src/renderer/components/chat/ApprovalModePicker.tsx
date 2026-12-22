import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '@base-ui/react/radio-group';
import { APPROVAL_MODES, type ApprovalMode, isApprovalMode } from '@fynvra/core';
import { isLegacySessionProfile } from '@shared/types/chat';
import { Check, type LucideIcon, ShieldCheck, ShieldHalf, ShieldOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { selectSessionOf, useSessionsStore } from '@/stores/sessions';

const MODE_ICON: Record<ApprovalMode, LucideIcon> = {
  supervised: ShieldCheck,
  'auto-edits': ShieldHalf,
  full: ShieldOff,
};

/** 档位的配色：越宽松越醒目，完全放行用琥珀色提醒 */
const MODE_TONE: Record<ApprovalMode, string> = {
  supervised: '',
  'auto-edits': 'text-sky-700 dark:text-sky-300',
  full: 'text-amber-700 hover:text-amber-700 dark:text-amber-300 dark:hover:text-amber-300',
};

const OPTION_ICON_TONE: Record<ApprovalMode, string> = {
  supervised: 'text-muted-foreground',
  'auto-edits': 'text-sky-600 dark:text-sky-400',
  full: 'text-amber-600 dark:text-amber-400',
};

/** 切换后闪一下（ring）的时长 */
const FLASH_MS = 700;

/** 值变了之后的一小段时间返回 true（挂载时不算）：档位切换后胶囊与状态栏闪一下 */
function useFlash(value: unknown): boolean {
  const [flashing, setFlashing] = useState(false);
  const previous = useRef(value);
  useEffect(() => {
    if (Object.is(previous.current, value)) return;
    previous.current = value;
    setFlashing(true);
    const timer = setTimeout(() => setFlashing(false), FLASH_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return flashing;
}

/**
 * 输入框左下角权限图标：点击弹出紧凑档位切换浮窗；
 * 普通会话与 Bot 群会话均可在三档之间切换（旧的分诊 / 值班会话由只读输入框接管，不渲染此组件）。
 * 运行中也能切，下一次需要审批的工具调用起生效。
 */
export function ApprovalModePicker({ sessionId }: { sessionId: string }) {
  const mode = useSessionsStore((state) => selectSessionOf(sessionId)(state)?.approvalMode);
  const setApprovalMode = useSessionsStore((state) => state.setApprovalMode);
  const [open, setOpen] = useState(false);
  const flashing = useFlash(mode);
  const t = useT();
  if (!mode) return null;

  const Icon = MODE_ICON[mode];
  const triggerLabel = t(`approval.modes.${mode}`);
  const tooltipText = `${triggerLabel} · ${t('approval.cycleHint')}`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip disabled={open}>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <button
                  type="button"
                  aria-label={triggerLabel}
                  data-flash={flashing ? '' : undefined}
                  className={cn(
                    'flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-[color,background-color,box-shadow] hover:bg-accent hover:text-accent-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 data-[flash]:ring-2 data-[flash]:ring-primary/60 data-[popup-open]:bg-accent data-[popup-open]:text-accent-foreground',
                    MODE_TONE[mode]
                  )}
                />
              }
            />
          }
        >
          <Icon aria-hidden className="size-4 shrink-0" />
        </TooltipTrigger>
        <TooltipContent>{tooltipText}</TooltipContent>
      </Tooltip>

      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        className="w-72 rounded-xl border border-border/80 bg-popover p-1.5 text-popover-foreground shadow-xl dark:border-white/10 dark:bg-[#141518]"
      >
        <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-1.5">
          <span className="font-medium text-[11px] text-muted-foreground">
            {t('approval.title')}
          </span>
          <span className="font-mono text-[10px] text-muted-foreground/75">Shift+Tab</span>
        </div>

        <RadioGroup
          aria-label={t('approval.title')}
          value={mode}
          onValueChange={(next) => {
            if (!isApprovalMode(next)) return;
            void setApprovalMode(sessionId, next);
            setOpen(false);
          }}
          className="grid gap-0.5"
        >
          {APPROVAL_MODES.map((option) => {
            const OptionIcon = MODE_ICON[option];
            const selected = option === mode;
            return (
              <Radio.Root
                key={option}
                value={option}
                className="flex cursor-pointer select-none items-start gap-2.5 rounded-lg px-2.5 py-2 text-left outline-none transition-colors hover:bg-accent/60 focus-visible:bg-accent data-[checked]:bg-accent/70 dark:hover:bg-white/[0.05] dark:data-[checked]:bg-white/[0.08]"
              >
                <OptionIcon
                  aria-hidden
                  className={cn('mt-0.5 size-4 shrink-0', OPTION_ICON_TONE[option])}
                />
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-foreground text-xs">
                    {t(`approval.modes.${option}`)}
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground leading-snug">
                    {t(`approval.modeHints.${option}`)}
                  </p>
                </div>
                <Check
                  aria-hidden
                  className={cn(
                    'mt-0.5 size-4 shrink-0 text-foreground',
                    selected ? 'opacity-100' : 'opacity-0'
                  )}
                />
              </Radio.Root>
            );
          })}
        </RadioGroup>
      </PopoverContent>
    </Popover>
  );
}

/** 状态栏里的审批档位：切换后同样闪一下；屏幕阅读器会读出新的档位 */
export function ApprovalModeStatus({ sessionId }: { sessionId: string }) {
  const mode = useSessionsStore((state) => selectSessionOf(sessionId)(state)?.approvalMode);
  const profile = useSessionsStore((state) => selectSessionOf(sessionId)(state)?.profile);
  const flashing = useFlash(mode);
  const t = useT();
  if (!mode) return null;
  if (isLegacySessionProfile(profile)) {
    return (
      <span title={t('approval.ruleGatedHint')} className="flex shrink-0 items-center gap-1 px-1">
        <ShieldCheck aria-hidden className="size-3 shrink-0" />
        {t('approval.ruleGated')}
      </span>
    );
  }
  const Icon = MODE_ICON[mode];
  return (
    <span
      title={t('approval.statusHint')}
      aria-live="polite"
      data-flash={flashing ? '' : undefined}
      className={cn(
        'flex shrink-0 items-center gap-1 rounded-sm px-1 transition-[color,box-shadow] data-[flash]:ring-2 data-[flash]:ring-primary/60',
        mode === 'full' && 'text-amber-700 dark:text-amber-300'
      )}
    >
      <Icon aria-hidden className="size-3 shrink-0" />
      {t(`approval.modes.${mode}`)}
    </span>
  );
}
