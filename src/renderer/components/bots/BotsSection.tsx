import type { Bot, BotChat } from '@fynvra/core';
import type { SessionSummary } from '@shared/types/chat';
import {
  Archive,
  ChevronRight,
  Clock,
  Ellipsis,
  MessageSquarePlus,
  Pencil,
  Plus,
  Settings,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArchivedToggle, BulkRemoveDialog, SessionRow } from '@/components/chat/SessionList';
import { useSettingsViewStore } from '@/components/settings/settingsViewStore';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { confirmRemoveBot, startBotSession, useBotsStore } from '@/stores/bots';
import { useSessionsStore } from '@/stores/sessions';
import { useWorkspacesStore } from '@/stores/workspaces';
import { BotAvatar } from './BotAvatar';
import { BotDialog } from './BotDialog';
import { BotSchedulesDialog } from './BotSchedulesDialog';
import { groupChatTitle, ownedByBot, sessionsOfBot, unloadedWorkspaceIds } from './botView';
import { useBotIds } from './useBotIds';

/** 各工作区的会话列表是否已为 Bot 分区补加载过（整个应用只做一次） */
let loadedAllWorkspaces = false;

/** 左栏顶部的「Bot」分区：新建 / 编辑 / 删除 Bot，展开看会话 */
export function BotsSection() {
  const view = useBotsStore((state) => state.view);
  const error = useBotsStore((state) => state.error);
  const sectionOpen = useBotsStore((state) => state.sectionOpen);
  const toggleSection = useBotsStore((state) => state.toggleSection);
  const [dialog, setDialog] = useState<{ bot: Bot | null } | null>(null);
  const [schedulesBot, setSchedulesBot] = useState<Bot | null>(null);
  const t = useT();
  const anyExpanded = useBotsStore((state) => Object.values(state.expanded).some(Boolean));
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const botIds = useBotIds();
  const lists = useSessionsStore((state) => state.sessionsByWorkspace);
  const archivedLists = useSessionsStore((state) => state.archivedByWorkspace);
  // Bot 分区里的会话（含已归档）点删除时，由这里的确认框接管（工作区列表里的不包含它们）
  const owns = useCallback(
    (sessionId: string) =>
      [lists, archivedLists].some((byWorkspace) =>
        Object.values(byWorkspace).some((list) =>
          list.some((session) => session.id === sessionId && ownedByBot(session, botIds))
        )
      ),
    [lists, archivedLists, botIds]
  );

  // 首次展开任意 Bot 时把没加载过的工作区都加载一遍：Bot 换过工作区，旧工作区里的会话也要显示
  useEffect(() => {
    if (!anyExpanded || loadedAllWorkspaces || workspaces.length === 0) return;
    loadedAllWorkspaces = true;
    const sessions = useSessionsStore.getState();
    for (const id of unloadedWorkspaceIds(
      workspaces.map((workspace) => workspace.id),
      sessions.sessionsByWorkspace
    ))
      void sessions.loadSessions(id);
  }, [anyExpanded, workspaces]);

  return (
    <section className={cn(sectionOpen && 'pb-2')}>
      <div className="flex h-10 items-center justify-between gap-1 px-2">
        <button
          type="button"
          aria-expanded={sectionOpen}
          aria-label={t(sectionOpen ? 'bots.collapseSection' : 'bots.expandSection')}
          onClick={() => toggleSection()}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1 text-left font-medium text-muted-foreground text-xs outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <ChevronRight
            aria-hidden
            className={cn('size-3.5 shrink-0 transition-transform', sectionOpen && 'rotate-90')}
          />
          <span className="truncate">{t('bots.title')}</span>
        </button>
        <Tooltip>
          <TooltipTrigger
            render={<Button variant="ghost" size="icon-xs" aria-label={t('bots.add')} />}
            onClick={() => {
              // 收起状态下点「+」，先把分区展开
              if (!sectionOpen) toggleSection(true);
              setDialog({ bot: null });
            }}
          >
            <Plus />
          </TooltipTrigger>
          <TooltipContent>{t('bots.add')}</TooltipContent>
        </Tooltip>
      </div>
      {sectionOpen && (
        <>
          {error && (
            <p className="break-all px-4 py-1 text-destructive text-xs">
              {t('bots.loadFailed', { error })}
            </p>
          )}
          {view && view.bots.length === 0 && (
            <p className="px-4 py-1 text-muted-foreground text-xs">{t('bots.empty')}</p>
          )}
          <ul className="flex flex-col gap-0.5 px-2">
            {view?.bots.map((bot) => (
              <BotItem
                key={bot.id}
                bot={bot}
                chats={view.chats}
                onEdit={() => setDialog({ bot })}
                onSchedules={() => setSchedulesBot(bot)}
              />
            ))}
          </ul>
        </>
      )}
      {dialog && <BotDialog bot={dialog.bot} onClose={() => setDialog(null)} />}
      {schedulesBot && (
        <BotSchedulesDialog bot={schedulesBot} onClose={() => setSchedulesBot(null)} />
      )}
      <BulkRemoveDialog owns={owns} />
    </section>
  );
}

function BotItem({
  bot,
  chats,
  onEdit,
  onSchedules,
}: {
  bot: Bot;
  chats: BotChat[];
  onEdit: () => void;
  onSchedules: () => void;
}) {
  const t = useT();
  const expanded = useBotsStore((state) => state.expanded[bot.id] === true);
  const toggle = useBotsStore((state) => state.toggle);
  const workspace = useWorkspacesStore((state) =>
    bot.workspaceId ? state.workspaces.find((item) => item.id === bot.workspaceId) : undefined
  );
  const workspaceLabel = workspace && !workspace.hidden ? workspace.name : undefined;
  const lists = useSessionsStore((state) => state.sessionsByWorkspace);
  const archivedLists = useSessionsStore((state) => state.archivedByWorkspace);
  const bulkByWorkspace = useSessionsStore((state) => state.bulkByWorkspace);
  const archiveIdle = useSessionsStore((state) => state.archiveIdleSessions);
  const requestRemove = useSessionsStore((state) => state.requestRemoveSessions);
  const sessions = useMemo(
    () => (expanded ? sessionsOfBot(lists, bot.id) : []),
    [expanded, lists, bot.id]
  );
  const archived = useMemo(
    () => (expanded ? sessionsOfBot(archivedLists, bot.id) : []),
    [expanded, archivedLists, bot.id]
  );
  const bulkBusy = useMemo(
    () =>
      sessions.some((session) => Object.hasOwn(bulkByWorkspace, session.workspaceId)) ||
      archived.some((session) => Object.hasOwn(bulkByWorkspace, session.workspaceId)),
    [sessions, archived, bulkByWorkspace]
  );
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  // 展开时拉一次 Bot 所在工作区的会话（Bot 数据变了也重拉，群会话可能刚建出来）
  useEffect(() => {
    if (expanded && bot.workspaceId) void useSessionsStore.getState().loadSessions(bot.workspaceId);
  }, [expanded, bot]);

  const open = async (fresh: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      await startBotSession(bot.id, { fresh });
    } finally {
      setBusy(false);
    }
  };

  const remove = () => confirmRemoveBot(bot);

  // Bot 换过工作文件夹时会话可能分布在多个工作区里，按工作区分组逐组归档闲置会话
  const archiveAllIdle = () => {
    const byWorkspace = new Map<string, string[]>();
    for (const session of sessions) {
      const ids = byWorkspace.get(session.workspaceId);
      if (ids) ids.push(session.id);
      else byWorkspace.set(session.workspaceId, [session.id]);
    }
    for (const [workspaceId, ids] of byWorkspace) void archiveIdle(workspaceId, ids);
  };

  // removeSession 按会话自己的工作区删除，跨工作区的归档会话 id 可以放一起走确认框
  const removeAllArchived = () => {
    const first = archived[0];
    if (!first) return;
    requestRemove(
      first.workspaceId,
      archived.map((session) => session.id)
    );
  };

  const renderSessionRow = (session: SessionSummary) => (
    <SessionRow
      key={session.id}
      session={session}
      // 群会话按群名显示；群已移除时退回会话标题
      title={groupChatTitle(session, chats) ?? session.title}
    />
  );

  const subtitle = [workspaceLabel, bot.groups ? t('bots.groupsMentionBadge') : undefined]
    .filter(Boolean)
    .join(' · ');

  return (
    <>
      <li className="group relative">
        <button
          type="button"
          aria-label={t(expanded ? 'bots.collapseSessions' : 'bots.expandSessions', {
            name: bot.name,
          })}
          aria-expanded={expanded}
          onClick={() => toggle(bot.id)}
          className="absolute top-1/2 left-0 z-10 flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground outline-none hover:bg-sidebar-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <ChevronRight
            aria-hidden
            className={cn('size-3.5 transition-transform', expanded && 'rotate-90')}
          />
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void open(false)}
          className="flex w-full items-center gap-2.5 rounded-md py-1.5 pr-2 pl-6 text-left text-sm outline-none transition-colors hover:bg-sidebar-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <BotAvatar bot={bot} className="size-8 rounded-lg" />
          <span className="min-w-0 flex-1 pr-6">
            <span className="block truncate font-medium">{bot.name}</span>
            {subtitle && (
              <span className="block truncate text-muted-foreground text-xs" title={subtitle}>
                {subtitle}
              </span>
            )}
          </span>
        </button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t('bots.moreActions', { name: bot.name })}
                className="absolute top-1/2 right-1 -translate-y-1/2 opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-[popup-open]:opacity-100"
              />
            }
          >
            <Ellipsis />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={onEdit}>
              <Pencil />
              {t('bots.edit')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => useSettingsViewStore.getState().showBotConfig(bot.id)}>
              <Settings />
              {t('bots.configure')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onSchedules}>
              <Clock />
              {t('bots.schedules.menu')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={() => void remove()}>
              <Trash2 />
              {t('bots.remove')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </li>
      {expanded && (
        <li className="pb-1 pl-6">
          <div className="flex h-7 items-center justify-between gap-1 pr-1">
            <button
              type="button"
              disabled={busy}
              onClick={() => void open(true)}
              className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 text-left text-muted-foreground text-xs outline-none transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
            >
              <MessageSquarePlus className="size-3.5 shrink-0" />
              <span className="truncate">{t('bots.newSession')}</span>
            </button>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t('sessions.bulk.archiveIdle')}
              title={t('sessions.bulk.archiveIdle')}
              disabled={bulkBusy || sessions.length === 0}
              onClick={archiveAllIdle}
            >
              <Archive />
            </Button>
          </div>
          {sessions.length === 0 && archived.length === 0 && (
            <p className="px-2 py-1 text-muted-foreground text-xs">{t('bots.noSessions')}</p>
          )}
          {sessions.map(renderSessionRow)}
          {archived.length > 0 && (
            <ArchivedToggle
              count={archived.length}
              open={archivedOpen}
              onToggle={() => setArchivedOpen((value) => !value)}
              onRemoveAll={bulkBusy ? undefined : removeAllArchived}
            />
          )}
          {archivedOpen && archived.map(renderSessionRow)}
        </li>
      )}
    </>
  );
}
