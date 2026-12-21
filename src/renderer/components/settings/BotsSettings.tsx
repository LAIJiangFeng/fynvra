import type { Bot } from '@fynvra/core';
import { botMemoryScopeId } from '@shared/types/memory';
import {
  Bot as BotIcon,
  Folder,
  FolderOpen,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  TriangleAlert,
  Users,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { BotAvatar } from '@/components/bots/BotAvatar';
import { BotDialog } from '@/components/bots/BotDialog';
import { BotGroupsDialog } from '@/components/bots/BotGroupsDialog';
import { BotSchedulesPanel } from '@/components/bots/BotSchedulesPanel';
import { canRemoveBot } from '@/components/bots/botView';
import { notifyBot } from '@/components/bots/notify';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { T } from '@/i18n';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { callBots, confirmRemoveBot, useBotsStore } from '@/stores/bots';
import { useRolesStore } from '@/stores/roles';
import { useWorkspacesStore } from '@/stores/workspaces';
import { EmptyState, InlineMessage, SettingsCard, SettingsRow, SettingsSection } from './common';
import { MemorySettings } from './MemorySettings';
import { useSettingsViewStore } from './settingsViewStore';

/** 将内置小助理排到首位，其余保持原有顺序 */
function sortBots(bots: readonly Bot[]): Bot[] {
  return [...bots].sort((a, b) => Number(Boolean(b.builtin)) - Number(Boolean(a.builtin)));
}

/** 计算 Bot 展示所需的角色名、工作区标签与列表副标题 */
function resolveBotMeta(
  bot: Bot,
  roles: readonly { id: string; name: string }[],
  rolesLoaded: boolean,
  workspaces: readonly { id: string; name: string; hidden?: boolean }[],
  t: T
) {
  const roleName = roles.find((role) => role.id === bot.roleId)?.name;
  const roleLabel = roleName ?? (rolesLoaded ? t('bots.roleMissing') : bot.roleId);
  const workspace = bot.workspaceId
    ? workspaces.find((item) => item.id === bot.workspaceId)
    : undefined;
  const workspaceLabel = workspace
    ? workspace.hidden
      ? t('bots.standalone')
      : workspace.name
    : !bot.builtin && !bot.workspaceId
      ? t('bots.standalone')
      : undefined;
  const subtitle = [roleLabel, workspaceLabel].filter(Boolean).join(' · ');
  return { roleLabel, workspaceLabel, subtitle };
}

/** 设置 → Bot：集中查看和管理每个 Bot 的基本信息、群聊、定时任务、资料文件夹与记忆 */
export function BotsSettings() {
  const view = useBotsStore((state) => state.view);
  const error = useBotsStore((state) => state.error);
  const roles = useRolesStore((state) => state.roles);
  const rolesLoaded = useRolesStore((state) => state.loaded);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const t = useT();

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ bot: Bot | null } | null>(null);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [knowledgeBusy, setKnowledgeBusy] = useState(false);

  const bots = useMemo(() => sortBots(view?.bots ?? []), [view?.bots]);
  const selectedBot =
    (selectedId ? bots.find((bot) => bot.id === selectedId) : undefined) ?? bots[0];
  const knowledgeInfo = selectedBot ? view?.knowledgeDirs?.[selectedBot.id] : undefined;

  const runKnowledgeAction = async (
    action: (
      api: typeof window.fynvra.bots
    ) => Promise<{ ok: true } | { ok: false; error: string }>,
    onError?: () => void
  ) => {
    setKnowledgeBusy(true);
    try {
      const result = await callBots(action);
      if (!result.ok) {
        notifyBot('error', t('bots.actionFailed'), result.error);
        onError?.();
      }
    } finally {
      setKnowledgeBusy(false);
    }
  };

  const openKnowledge = (botId: string) =>
    runKnowledgeAction(
      (api) => api.openKnowledge(botId),
      () => {
        const store = useBotsStore.getState();
        if (typeof store.refresh === 'function') void store.refresh();
      }
    );

  const chooseKnowledgeDir = (botId: string) =>
    runKnowledgeAction((api) => api.chooseKnowledgeDir(botId));

  const resetKnowledgeDir = (botId: string) =>
    runKnowledgeAction((api) => api.resetKnowledgeDir(botId));

  const handleRemove = async (bot: Bot) => {
    const removed = await confirmRemoveBot(bot);
    if (removed && selectedId === bot.id) setSelectedId(null);
  };

  if (view === null) {
    return error ? (
      <EmptyState icon={BotIcon} title={t('bots.loadFailed', { error })} />
    ) : (
      <InlineMessage>{t('common.loading')}</InlineMessage>
    );
  }

  if (bots.length === 0) {
    return (
      <>
        <EmptyState
          icon={BotIcon}
          title={t('bots.empty')}
          description={t('bots.settings.emptyHint')}
        >
          <Button size="sm" onClick={() => setDialog({ bot: null })}>
            <Plus />
            {t('bots.add')}
          </Button>
        </EmptyState>
        {dialog && <BotDialog bot={dialog.bot} onClose={() => setDialog(null)} />}
      </>
    );
  }

  const selectedMeta = selectedBot
    ? resolveBotMeta(selectedBot, roles, rolesLoaded, workspaces, t)
    : null;

  return (
    <div className="grid gap-6 md:grid-cols-[14rem_minmax(0,1fr)]">
      <aside className="grid content-start gap-3">
        <Button size="sm" className="w-full" onClick={() => setDialog({ bot: null })}>
          <Plus />
          {t('bots.add')}
        </Button>
        <ul className="grid gap-0.5">
          {bots.map((bot) => {
            const { subtitle } = resolveBotMeta(bot, roles, rolesLoaded, workspaces, t);
            return (
              <li key={bot.id}>
                <BotListItem
                  bot={bot}
                  subtitle={subtitle}
                  active={selectedBot?.id === bot.id}
                  onSelect={() => setSelectedId(bot.id)}
                />
              </li>
            );
          })}
        </ul>
        {error && <InlineMessage tone="error">{t('bots.loadFailed', { error })}</InlineMessage>}
      </aside>

      {selectedBot && selectedMeta && (
        <div className="grid min-w-0 content-start gap-8">
          <SettingsSection
            title={t('bots.settings.basicTitle')}
            actions={
              <>
                <Button size="sm" variant="outline" onClick={() => setDialog({ bot: selectedBot })}>
                  <Pencil />
                  {t('bots.edit')}
                </Button>
                {canRemoveBot(selectedBot) && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="hover:text-destructive"
                    onClick={() => void handleRemove(selectedBot)}
                  >
                    <Trash2 />
                    {t('bots.remove')}
                  </Button>
                )}
              </>
            }
          >
            <SettingsCard>
              <div className="flex items-center gap-3.5 px-4 py-3.5">
                <BotAvatar bot={selectedBot} className="size-12 rounded-xl" />
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="truncate font-semibold text-base">{selectedBot.name}</span>
                  {selectedBot.builtin && (
                    <Badge variant="outline" className="shrink-0">
                      {t('bots.builtin')}
                    </Badge>
                  )}
                </div>
              </div>
              <SettingsRow
                label={t('bots.form.role')}
                control={<span className="text-sm">{selectedMeta.roleLabel}</span>}
              />
              <SettingsRow
                label={t('bots.form.workspace')}
                control={
                  selectedMeta.workspaceLabel ? (
                    <span className="text-sm">{selectedMeta.workspaceLabel}</span>
                  ) : selectedBot.builtin && !selectedBot.workspaceId ? (
                    <span className="flex items-center gap-1 text-amber-600 text-sm dark:text-amber-400">
                      <TriangleAlert className="size-3.5 shrink-0" />
                      {t('bots.noWorkspace')}
                    </span>
                  ) : (
                    <span className="text-muted-foreground text-sm">
                      {t('bots.form.missing', { id: selectedBot.workspaceId ?? '' })}
                    </span>
                  )
                }
              />
              {!selectedBot.builtin && (
                <SettingsRow
                  label={t('bots.settings.groupsMentionLabel')}
                  control={
                    <span className="text-sm">
                      {t(selectedBot.groups ? 'bots.settings.enabled' : 'bots.settings.disabled')}
                    </span>
                  }
                />
              )}
            </SettingsCard>
          </SettingsSection>

          {selectedBot.builtin && (
            <SettingsSection title={t('bots.settings.groupsTitle')}>
              <SettingsCard>
                <div className="flex items-center justify-between gap-6 px-4 py-3.5">
                  <p className="min-w-0 text-muted-foreground text-xs leading-relaxed">
                    {t('bots.settings.groupsHint')}
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    className="shrink-0"
                    onClick={() => setGroupsOpen(true)}
                  >
                    <Users />
                    {t('bots.settings.manageGroups')}
                  </Button>
                </div>
              </SettingsCard>
            </SettingsSection>
          )}

          <SettingsSection title={t('bots.settings.schedulesTitle')}>
            <BotSchedulesPanel
              key={selectedBot.id}
              bot={selectedBot}
              embedded
              onOpenSession={() => useSettingsViewStore.getState().close()}
            />
          </SettingsSection>

          <SettingsSection title={t('bots.settings.knowledgeTitle')}>
            <SettingsCard>
              <div className="grid gap-3 px-4 py-3.5">
                <p className="text-muted-foreground text-xs leading-relaxed">
                  {t('bots.settings.knowledgeHint')}
                </p>
                {knowledgeInfo && (
                  <div className="grid gap-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className="min-w-0 truncate font-mono text-xs"
                        title={knowledgeInfo.path}
                      >
                        {knowledgeInfo.path}
                      </span>
                      <Badge variant="outline" className="shrink-0 font-normal text-[11px]">
                        {t(
                          knowledgeInfo.custom
                            ? 'bots.settings.knowledgeCustom'
                            : 'bots.settings.knowledgeDefault'
                        )}
                      </Badge>
                    </div>
                    {!knowledgeInfo.exists && (
                      <p className="flex items-center gap-1 text-amber-600 text-xs dark:text-amber-400">
                        <TriangleAlert className="size-3.5 shrink-0" />
                        {t('bots.settings.knowledgeMissing')}
                      </p>
                    )}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={knowledgeBusy}
                    onClick={() => void openKnowledge(selectedBot.id)}
                  >
                    <FolderOpen />
                    {t('bots.settings.openFolder')}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={knowledgeBusy}
                    onClick={() => void chooseKnowledgeDir(selectedBot.id)}
                  >
                    <Folder />
                    {t('bots.settings.changeLocation')}
                  </Button>
                  {knowledgeInfo?.custom && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={knowledgeBusy}
                      onClick={() => void resetKnowledgeDir(selectedBot.id)}
                    >
                      <RotateCcw />
                      {t('bots.settings.resetDefault')}
                    </Button>
                  )}
                </div>
              </div>
            </SettingsCard>
          </SettingsSection>

          <SettingsSection title={t('bots.settings.memoryTitle')}>
            <div className="grid gap-4">
              <p className="text-muted-foreground text-xs leading-relaxed">
                {t('bots.settings.memoryHint')}
              </p>
              <MemorySettings scopeId={botMemoryScopeId(selectedBot.id)} />
            </div>
          </SettingsSection>
        </div>
      )}

      {dialog && <BotDialog bot={dialog.bot} onClose={() => setDialog(null)} />}
      {groupsOpen && <BotGroupsDialog onClose={() => setGroupsOpen(false)} />}
    </div>
  );
}

function BotListItem({
  bot,
  subtitle,
  active,
  onSelect,
}: {
  bot: Bot;
  subtitle: string;
  active: boolean;
  onSelect: () => void;
}) {
  const t = useT();
  return (
    <button
      type="button"
      aria-current={active ? 'true' : undefined}
      onClick={onSelect}
      className={cn(
        'flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50',
        active && 'bg-accent text-accent-foreground'
      )}
    >
      <BotAvatar bot={bot} className="size-8 rounded-lg" />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-medium text-sm">{bot.name}</span>
          {bot.builtin && (
            <Badge
              variant="outline"
              className="shrink-0 px-1 py-0 font-normal text-[10px] leading-4"
            >
              {t('bots.builtin')}
            </Badge>
          )}
        </span>
        <span className="block truncate text-muted-foreground text-xs" title={subtitle}>
          {subtitle}
        </span>
      </span>
    </button>
  );
}
