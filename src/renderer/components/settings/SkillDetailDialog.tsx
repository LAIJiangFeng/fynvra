import type { SkillEntry } from '@shared/types/llm';
import { Loader2, Sparkles } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Components } from 'react-markdown';
import { CopyButton } from '@/components/chat/CopyButton';
import { Markdown } from '@/components/chat/Markdown';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { useSkillsStore } from '@/stores/skills';
import type { SkillDetail } from '../../../preload/domains/skills';
import { InlineMessage } from './common';

type PromptViewMode = 'rendered' | 'raw';

const isHttp = (url: unknown): url is string =>
  typeof url === 'string' && /^https?:\/\//i.test(url);

const SAFE_SKILL_MD_COMPONENTS: Components = {
  a: ({ href, children }) =>
    isHttp(href) ? (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className="font-medium text-primary underline underline-offset-4"
      >
        {children}
      </a>
    ) : (
      <span className="font-mono text-muted-foreground text-xs">{children}</span>
    ),
};

type DetailLoadState =
  | { forId: string; status: 'loading' }
  | { forId: string; status: 'ready'; detail: SkillDetail }
  | { forId: string; status: 'error'; error: string }
  | null;

/** 技能详情与 SKILL.md 提示词查看弹窗 */
export function SkillDetailDialog({
  skillId,
  onClose,
  onError,
}: {
  skillId: string | null;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const skill = useSkillsStore((state) =>
    skillId ? (state.skills.find((item) => item.id === skillId) ?? null) : null
  );
  const loaded = useSkillsStore((state) => state.loaded);
  const toggle = useSkillsStore((state) => state.toggle);
  const t = useT();

  // 关闭动画期间沿用上一次的技能信息，避免弹窗内容闪烁为空
  const [shownSkill, setShownSkill] = useState<SkillEntry | null>(skill);
  const [viewMode, setViewMode] = useState<PromptViewMode>('rendered');
  const [detailState, setDetailState] = useState<DetailLoadState>(null);

  if (skill && skill !== shownSkill) {
    setShownSkill(skill);
  }

  useEffect(() => {
    if (skillId !== null && loaded && !skill) {
      onClose();
    }
  }, [skillId, loaded, skill, onClose]);

  useEffect(() => {
    if (!skillId) return;
    let active = true;
    setViewMode('rendered');
    setDetailState({ forId: skillId, status: 'loading' });
    void useSkillsStore
      .getState()
      .read(skillId)
      .then((result) => {
        if (!active) return;
        setDetailState(
          result.ok
            ? { forId: skillId, status: 'ready', detail: result.detail }
            : { forId: skillId, status: 'error', error: result.error }
        );
      });
    return () => {
      active = false;
    };
  }, [skillId]);

  const activeSkill = skill ?? shownSkill;
  const matchedState = activeSkill && detailState?.forId === activeSkill.id ? detailState : null;
  const currentDetail = matchedState?.status === 'ready' ? matchedState.detail : null;
  const fullDescription = currentDetail?.description ?? activeSkill?.description;
  const copyText = currentDetail
    ? viewMode === 'raw'
      ? currentDetail.raw
      : currentDetail.body || currentDetail.raw
    : '';

  return (
    <Dialog
      open={skillId !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-3xl">
        {activeSkill && (
          <div className="grid min-w-0 gap-4">
            <DialogHeader className="gap-2 text-left">
              <div className="flex items-center gap-3">
                <span
                  className={cn(
                    'grid size-10 shrink-0 place-items-center rounded-lg border',
                    activeSkill.enabled
                      ? 'border-primary/20 bg-primary/10 text-primary'
                      : 'bg-muted text-muted-foreground'
                  )}
                >
                  <Sparkles className="size-4.5" aria-hidden="true" />
                </span>
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <DialogTitle className="truncate">{activeSkill.name}</DialogTitle>
                  {!activeSkill.enabled && <Badge variant="outline">{t('common.disabled')}</Badge>}
                </div>
                <Switch
                  className="mr-6 shrink-0"
                  checked={activeSkill.enabled}
                  aria-label={t('common.enableItem', { name: activeSkill.name })}
                  onCheckedChange={async (enabled) => {
                    const result = await toggle(activeSkill.id, enabled);
                    if (!result.ok) onError(result.error);
                  }}
                />
              </div>
              <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
                <span className="shrink-0">{t('settings.skills.detailPath')}:</span>
                <span className="min-w-0 flex-1 truncate font-mono" title={activeSkill.path}>
                  {activeSkill.path}
                </span>
                <CopyButton text={activeSkill.path} label={t('settings.skills.copyPath')} />
              </div>
            </DialogHeader>

            <div className="grid min-w-0 gap-1.5">
              <div className="font-medium text-muted-foreground text-xs">
                {t('settings.skills.detailDescription')}
              </div>
              {fullDescription ? (
                <p className="whitespace-pre-wrap text-foreground/90 text-sm leading-relaxed">
                  {fullDescription}
                </p>
              ) : (
                <p className="text-muted-foreground text-sm">
                  {t('settings.skills.noDescription')}
                </p>
              )}
            </div>

            <div className="grid min-w-0 gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-muted-foreground text-xs">
                  {t('settings.skills.detailPrompt')}
                </span>
                {currentDetail && (
                  <div className="flex items-center gap-1.5">
                    <div className="inline-flex rounded-md border bg-muted/40 p-0.5 text-xs">
                      <button
                        type="button"
                        aria-pressed={viewMode === 'rendered'}
                        onClick={() => setViewMode('rendered')}
                        className={cn(
                          'rounded px-2 py-0.5 transition-colors outline-none focus-visible:ring-[2px] focus-visible:ring-ring/50',
                          viewMode === 'rendered'
                            ? 'bg-background font-medium text-foreground shadow-xs'
                            : 'text-muted-foreground hover:text-foreground'
                        )}
                      >
                        {t('settings.skills.viewRendered')}
                      </button>
                      <button
                        type="button"
                        aria-pressed={viewMode === 'raw'}
                        onClick={() => setViewMode('raw')}
                        className={cn(
                          'rounded px-2 py-0.5 transition-colors outline-none focus-visible:ring-[2px] focus-visible:ring-ring/50',
                          viewMode === 'raw'
                            ? 'bg-background font-medium text-foreground shadow-xs'
                            : 'text-muted-foreground hover:text-foreground'
                        )}
                      >
                        {t('settings.skills.viewRaw')}
                      </button>
                    </div>
                    <CopyButton text={copyText} label={t('settings.skills.copyPrompt')} />
                  </div>
                )}
              </div>

              <div className="max-h-[50vh] overflow-y-auto rounded-lg border bg-muted/20 p-4">
                {!matchedState || matchedState.status === 'loading' ? (
                  <p className="flex items-center justify-center gap-2 py-8 text-muted-foreground text-sm">
                    <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                    {t('settings.skills.loadingDetail')}
                  </p>
                ) : matchedState.status === 'error' ? (
                  <InlineMessage tone="error">{matchedState.error}</InlineMessage>
                ) : viewMode === 'raw' ? (
                  <pre className="whitespace-pre-wrap break-words font-mono text-foreground/90 text-xs leading-relaxed">
                    {matchedState.detail.raw}
                  </pre>
                ) : matchedState.detail.body ? (
                  <Markdown
                    text={matchedState.detail.body}
                    cacheKey={`skill:${matchedState.detail.id}`}
                    components={SAFE_SKILL_MD_COMPONENTS}
                  />
                ) : matchedState.detail.raw ? (
                  <pre className="whitespace-pre-wrap break-words font-mono text-foreground/90 text-xs leading-relaxed">
                    {matchedState.detail.raw}
                  </pre>
                ) : (
                  <p className="py-4 text-center text-muted-foreground text-xs">
                    {t('settings.skills.emptyPrompt')}
                  </p>
                )}
              </div>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
