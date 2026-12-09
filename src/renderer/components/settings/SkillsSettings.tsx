import type { SkillEntry } from '@shared/types/llm';
import { ChevronRight, FolderPlus, ScanSearch, Sparkles, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useT } from '@/i18n/I18nProvider';
import { summarizeSkillDescription } from '@/lib/skillSummary';
import { cn } from '@/lib/utils';
import { useSkillsStore } from '@/stores/skills';
import { EmptyState, InlineMessage, SettingsSection } from './common';
import { SkillDetailDialog } from './SkillDetailDialog';
import { SkillScanDialog } from './SkillScanDialog';

type Status = { tone: 'error' | 'success'; text: string };

export function SkillsSettings() {
  const skills = useSkillsStore((state) => state.skills);
  const loaded = useSkillsStore((state) => state.loaded);
  const error = useSkillsStore((state) => state.error);
  const add = useSkillsStore((state) => state.add);
  const [status, setStatus] = useState<Status | null>(null);
  const [adding, setAdding] = useState(false);
  const [scanSession, setScanSession] = useState<number | null>(null);
  const [activeSkillId, setActiveSkillId] = useState<string | null>(null);
  const sessions = useRef(0);
  const t = useT();

  const openScan = () => {
    sessions.current += 1;
    setScanSession(sessions.current);
  };

  // Main 弹目录选择框并校验 SKILL.md，Renderer 不传路径
  const addDirectory = async () => {
    setAdding(true);
    const result = await add();
    setAdding(false);
    if (result.ok) {
      setStatus({
        tone: 'success',
        text: t('settings.skills.registered', {
          names: result.skills.map((skill) => skill.name).join(t('settings.import.itemSeparator')),
        }),
      });
    } else if (result.code !== 'canceled') {
      setStatus({ tone: 'error', text: result.error });
    }
  };

  return (
    <SettingsSection
      title={t('settings.skills.title')}
      actions={
        <>
          <Button size="sm" variant="outline" onClick={openScan}>
            <ScanSearch />
            {t('settings.skills.scan')}
          </Button>
          <Button size="sm" disabled={adding} onClick={() => void addDirectory()}>
            <FolderPlus />
            {t('settings.skills.addDir')}
          </Button>
        </>
      }
    >
      {status && (
        <InlineMessage tone={status.tone} className="mb-3 break-all">
          {status.text}
        </InlineMessage>
      )}
      {error && <InlineMessage tone="error">{error}</InlineMessage>}

      {loaded && skills.length === 0 ? (
        <EmptyState icon={Sparkles} title={t('settings.skills.empty')}>
          <Button size="sm" variant="outline" onClick={openScan}>
            <ScanSearch />
            {t('settings.skills.scan')}
          </Button>
        </EmptyState>
      ) : (
        <ul className="flex min-w-0 flex-col gap-2">
          {skills.map((skill) => (
            <SkillCard
              key={skill.id}
              skill={skill}
              onOpen={() => setActiveSkillId(skill.id)}
              onError={(text) => setStatus({ tone: 'error', text })}
            />
          ))}
        </ul>
      )}

      <SkillDetailDialog
        skillId={activeSkillId}
        onClose={() => setActiveSkillId(null)}
        onError={(text) => setStatus({ tone: 'error', text })}
      />

      <SkillScanDialog
        session={scanSession}
        onClose={() => setScanSession(null)}
        onRegistered={(text) => setStatus({ tone: 'success', text })}
      />
    </SettingsSection>
  );
}

function SkillCard({
  skill,
  onOpen,
  onError,
}: {
  skill: SkillEntry;
  onOpen: () => void;
  onError: (message: string) => void;
}) {
  const toggle = useSkillsStore((state) => state.toggle);
  const remove = useSkillsStore((state) => state.remove);
  const t = useT();
  const summary = summarizeSkillDescription(skill.description);

  return (
    <li className="relative flex w-full min-w-0 items-center gap-3 overflow-hidden rounded-lg border bg-card px-4 py-3 text-card-foreground transition-colors hover:bg-accent/40">
      <button
        type="button"
        aria-label={t('settings.skills.viewDetail', { name: skill.name })}
        className="absolute inset-0 rounded-lg outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
        onClick={onOpen}
      />
      <span
        className={cn(
          'grid size-9 shrink-0 place-items-center rounded-lg border',
          skill.enabled
            ? 'border-primary/20 bg-primary/10 text-primary'
            : 'bg-muted text-muted-foreground'
        )}
      >
        <Sparkles className="size-4" aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-sm">{skill.name}</span>
          {!skill.enabled && <Badge variant="outline">{t('common.disabled')}</Badge>}
        </div>
        <p className="mt-0.5 truncate text-muted-foreground text-xs">
          {summary || t('settings.skills.noDescription')}
        </p>
      </div>
      {/* 叠在铺满卡片的 button 之上；阻止冒泡，开关和移除不触发打开详情 */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: 只拦截冒泡，不是交互元素 */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: 同上 */}
      <div
        className="relative z-10 flex shrink-0 items-center gap-1.5"
        onClick={(event) => event.stopPropagation()}
      >
        <Switch
          checked={skill.enabled}
          aria-label={t('common.enableItem', { name: skill.name })}
          onCheckedChange={async (enabled) => {
            const result = await toggle(skill.id, enabled);
            if (!result.ok) onError(result.error);
          }}
        />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t('common.removeItem', { name: skill.name })}
              />
            }
            onClick={async () => {
              const result = await remove(skill.id);
              if (!result.ok) onError(result.error);
            }}
          >
            <Trash2 />
          </TooltipTrigger>
          <TooltipContent>{t('settings.skills.removeHint')}</TooltipContent>
        </Tooltip>
      </div>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </li>
  );
}
