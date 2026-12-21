import type { Bot, BotChat } from '@fynvra/core';
import {
  ChevronRight,
  Clock,
  Ellipsis,
  FolderOpen,
  MessageSquarePlus,
  Pencil,
  Plus,
  Trash2,
  TriangleAlert,
  Users,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { BulkRemoveDialog, SessionRow } from '@/components/chat/SessionList';
import { Badge } from '@/components/ui/badge';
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
import { confirmDialog } from '@/lib/appDialog';
import { cn } from '@/lib/utils';
import { callBots, startBotSession, useBotsStore } from '@/stores/bots';
import { useRolesStore } from '@/stores/roles';
import { useSessionsStore } from '@/stores/sessions';
import { useWorkspacesStore } from '@/stores/workspaces';
import { BotAvatar } from './BotAvatar';
import { BotDialog } from './BotDialog';
import { BotGroupsDialog } from './BotGroupsDialog';
import { BotSchedulesDialog } from './BotSchedulesDialog';
import {
  canRemoveBot,
  groupChatTitle,
  ownedByBot,
  sessionsOfBot,
  unloadedWorkspaceIds,
} from './botView';
import { notifyBot } from './notify';
import { useBotIds } from './useBotIds';

/** 各工作区的会话列表是否已为 Bot 分区补加载过（整个应用只做一次） */
let loadedAllWorkspaces = false;

/** 左栏顶部的「Bot」分区：新建 / 编辑 / 删除 Bot，展开看会话，小助理管理群 */
export function BotsSection() {
  const view = useBotsStore((state) => state.view);
  const error = useBotsStore((state) => state.error);
  const sectionOpen = useBotsStore((state) => state.sectionOpen);
  const toggleSection = useBotsStore((state) => state.toggleSection);
  const [dialog, setDialog] = useState<{ bot: Bot | null } | null>(null);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [schedulesBot, setSchedulesBot] = useState<Bot | null>(null);
  const t = useT();
  const anyExpanded = useBotsStore((state) => Object.values(state.expanded).some(Boolean));
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const botIds = useBotIds();
  const lists = useSessionsStore((state) => state.sessionsByWorkspace);
  // Bot 分区里的会话点删除时，由这里的确认框接管（工作区列表里的不包含它们）
  const owns = useCallback(
    (sessionId: string) =>
      Object.values(lists).some((list) =>
        list.some((session) => session.id === sessionId && ownedByBot(session, botIds))
      ),
    [lists, botIds]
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
                onGroups={() => setGroupsOpen(true)}
              />
            ))}
          </ul>
        </>
      )}
      {dialog && <BotDialog bot={dialog.bot} onClose={() => setDialog(null)} />}
      {groupsOpen && <BotGroupsDialog onClose={() => setGroupsOpen(false)} />}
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
  onGroups,
}: {
  bot: Bot;
  chats: BotChat[];
  onEdit: () => void;
  onSchedules: () => void;
  onGroups: () => void;
}) {
  const t = useT();
  const expanded = useBotsStore((state) => state.expanded[bot.id] === true);
  const toggle = useBotsStore((state) => state.toggle);
  const roleName = useRolesStore(
    (state) => state.roles.find((role) => role.id === bot.roleId)?.name
  );
  const rolesLoaded = useRolesStore((state) => state.loaded);
  const workspace = useWorkspacesStore((state) =>
    bot.workspaceId ? state.workspaces.find((item) => item.id === bot.workspaceId) : undefined
  );
  const workspaceLabel = workspace
    ? workspace.hidden
      ? t('bots.standalone')
      : workspace.name
    : !bot.builtin && !bot.workspaceId
      ? t('bots.standalone')
      : undefined;
  const lists = useSessionsStore((state) => state.sessionsByWorkspace);
  const sessions = useMemo(
    () => (expanded ? sessionsOfBot(lists, bot.id) : []),
    [expanded, lists, bot.id]
  );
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

  const remove = async () => {
    const confirmed = await confirmDialog({
      message: t('bots.removeConfirm', { name: bot.name }),
      detail: workspace?.hidden ? t('bots.removeStandaloneDetail') : t('bots.removeDetail'),
      confirmLabel: t('bots.remove'),
      destructive: true,
    });
    if (!confirmed) return;
    const result = await callBots((api) => api.remove(bot.id));
    if (!result.ok) notifyBot('error', t('bots.actionFailed'), result.error);
    void useBotsStore.getState().refresh();
  };

  // 打开当前 Bot 的资料文件夹（不存在时由主进程自动创建）
  const openKnowledge = async () => {
    const result = await callBots((api) => api.openKnowledge(bot.id));
    if (!result.ok) notifyBot('error', t('bots.actionFailed'), result.error);
  };

  const subtitle = [
    roleName ?? (rolesLoaded ? t('bots.roleMissing') : bot.roleId),
    workspaceLabel,
    !bot.builtin && bot.groups ? t('bots.groupsMentionBadge') : undefined,
  ]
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
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-medium">{bot.name}</span>
              {bot.builtin && (
                <Badge variant="outline" className="px-1 py-0 font-normal text-[10px] leading-4">
                  {t('bots.builtin')}
                </Badge>
              )}
            </span>
            <span className="block truncate text-muted-foreground text-xs" title={subtitle}>
              {subtitle}
            </span>
            {bot.builtin && !bot.workspaceId && (
              <span className="flex items-center gap-1 text-amber-600 text-xs dark:text-amber-400">
                <TriangleAlert className="size-3 shrink-0" />
                <span className="truncate">{t('bots.noWorkspace')}</span>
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
            <DropdownMenuItem onClick={() => void openKnowledge()}>
              <FolderOpen />
              {t('bots.knowledgeFolder')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onSchedules}>
              <Clock />
              {t('bots.schedules.menu')}
            </DropdownMenuItem>
            {bot.builtin && (
              <DropdownMenuItem onClick={onGroups}>
                <Users />
                {t('bots.groups')}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              disabled={!canRemoveBot(bot)}
              title={canRemoveBot(bot) ? undefined : t('bots.removeBuiltin')}
              onClick={() => void remove()}
            >
              <Trash2 />
              {t('bots.remove')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </li>
      {expanded && (
        <li className="pb-1 pl-6">
          <button
            type="button"
            disabled={busy}
            onClick={() => void open(true)}
            className="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-muted-foreground text-xs outline-none transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <MessageSquarePlus className="size-3.5" />
            {t('bots.newSession')}
          </button>
          {sessions.length === 0 && (
            <p className="px-2 py-1 text-muted-foreground text-xs">{t('bots.noSessions')}</p>
          )}
          {sessions.map((session) => (
            <SessionRow
              key={session.id}
              session={session}
              // 群会话按群名显示；群已移除时退回会话标题
              title={groupChatTitle(session, chats) ?? session.title}
            />
          ))}
        </li>
      )}
    </>
  );
}
