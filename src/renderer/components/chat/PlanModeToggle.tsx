import { NotebookPen } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { selectSessionOf, useSessionsStore } from '@/stores/sessions';

/**
 * 输入框工具栏里、审批胶囊旁的「计划模式」开关。所有角色的会话都有，只有派发出的 worker 会话不显示。
 * 开启时写计划和文档：计划存在当前项目的 .fynvra/plans/ 下，也可以写 Markdown 文档（.md / .markdown）。
 * 主 agent 用 write_plan 写计划、write_doc 写文档，不派发任务；其他角色只能写/改 Markdown 文档，
 * 不改其他文件；审阅后关掉再按计划执行。运行中也能切，状态随会话保存。
 */
export function PlanModeToggle({ sessionId }: { sessionId: string }) {
  const exists = useSessionsStore((state) => selectSessionOf(sessionId)(state) !== undefined);
  const dispatched = useSessionsStore(
    (state) => selectSessionOf(sessionId)(state)?.dispatchId !== undefined
  );
  const enabled = useSessionsStore((state) => selectSessionOf(sessionId)(state)?.planMode === true);
  const setPlanMode = useSessionsStore((state) => state.setPlanMode);
  const t = useT();
  if (!exists || dispatched) return null;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className={cn(
              'flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50',
              enabled &&
                'bg-violet-500/15 text-violet-700 hover:bg-violet-500/25 hover:text-violet-800 dark:text-violet-300 dark:hover:text-violet-200'
            )}
          />
        }
        aria-pressed={enabled}
        aria-label={t('planMode.label')}
        onClick={() => void setPlanMode(sessionId, !enabled)}
      >
        <NotebookPen aria-hidden className="size-4 shrink-0" />
      </TooltipTrigger>
      <TooltipContent>{t('planMode.hint')}</TooltipContent>
    </Tooltip>
  );
}
