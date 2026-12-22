import { type Bot, thinkingLevelName } from '@fynvra/core';
import type { BotModelInfo } from '@shared/types/bots';
import { botMemoryScopeId } from '@shared/types/memory';
import {
  Bot as BotIcon,
  Ellipsis,
  Folder,
  FolderOpen,
  Pencil,
  Plus,
  RotateCcw,
  Star,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { BotAvatar } from '@/components/bots/BotAvatar';
import { BotDialog } from '@/components/bots/BotDialog';
import { BotGroupsPanel, ConnectorStatusButton } from '@/components/bots/BotGroupsPanel';
import { BotSchedulesPanel } from '@/components/bots/BotSchedulesPanel';
import { notifyBot } from '@/components/bots/notify';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { T } from '@/i18n';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { callBots, confirmRemoveBot, useBotsStore } from '@/stores/bots';
import { useRolesStore } from '@/stores/roles';
import { useWorkspacesStore } from '@/stores/workspaces';
import { EmptyState, InlineMessage, SettingsCard, SettingsRow } from './common';
import { MemorySettings } from './MemorySettings';
import { useSettingsViewStore } from './settingsViewStore';

type BotTab = 'basic' | 'groups' | 'schedules' | 'memory';

type BotModelState =
  | { botId: string; status: 'loading' }
  | { botId: string; status: 'ready'; info: BotModelInfo }
  | { botId: string; status: 'error'; error: string };

/** 计算 Bot 展示所需的角色名、可见项目信息与左栏副标题 */
function resolveBotMeta(
  bot: Bot,
  roles: readonly { id: string; name: string }[],
  rolesLoaded: boolean,
  workspaces: readonly { id: string; name: string; displayPath?: string; hidden?: boolean }[],
  t: T
) {
  const roleName = roles.find((role) => role.id === bot.roleId)?.name;
  const roleLabel = roleName ?? (rolesLoaded ? t('bots.roleMissing') : bot.roleId);
  const workspace = bot.workspaceId
    ? workspaces.find((item) => item.id === bot.workspaceId)
    : undefined;
  const visibleProjectName = workspace && !workspace.hidden ? workspace.name : undefined;
  const subtitle = [roleLabel, visibleProjectName].filter(Boolean).join(' · ');
  return { roleLabel, workspace, subtitle };
}

/** 设置 → Bots：左侧 Bot 列表（含设为默认菜单）与右侧「头部 + 分页签」 */
export function BotsSettings() {
  const view = useBotsStore((state) => state.view);
  const error = useBotsStore((state) => state.error);
  const roles = useRolesStore((state) => state.roles);
  const rolesLoaded = useRolesStore((state) => state.loaded);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const openIn = useWorkspacesStore((state) => state.openIn);
  const t = useT();
  const groupsSwitchId = useId();

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<BotTab>('basic');
  const [dialog, setDialog] = useState<{ bot: Bot | null } | null>(null);
  const [workDirBusy, setWorkDirBusy] = useState(false);
  const [groupsBusy, setGroupsBusy] = useState(false);
  const [modelState, setModelState] = useState<BotModelState | null>(null);

  const bots = view?.bots ?? [];
  const selectedBot =
    (selectedId ? bots.find((bot) => bot.id === selectedId) : undefined) ?? bots[0];
  const hasGroupsTab = selectedBot?.groups === true;
  const activeTab: BotTab = tab === 'groups' && !hasGroupsTab ? 'basic' : tab;
  const workDirInfo = selectedBot ? view?.workDirs?.[selectedBot.id] : undefined;
  const selectedBotId = selectedBot?.id;
  const selectedRoleModel = selectedBot
    ? roles.find((role) => role.id === selectedBot.roleId)?.model
    : undefined;
  const modelRefreshKey = selectedBot
    ? `${selectedBot.id}:${selectedBot.roleId}:${selectedRoleModel?.providerId ?? ''}:${selectedRoleModel?.modelId ?? ''}:${selectedRoleModel?.thinking ?? ''}`
    : '';

  // 停在「群聊」页签时若关闭群聊开关或切到未开群聊的 Bot，自动退回「基本」页签
  useEffect(() => {
    if (tab === 'groups' && !hasGroupsTab) setTab('basic');
  }, [tab, hasGroupsTab]);

  // 每次打开「基本」页签、切换 Bot 或其角色模型变化时重新查询当前生效模型
  useEffect(() => {
    if (!selectedBotId || !modelRefreshKey || activeTab !== 'basic') return;
    let active = true;
    setModelState({ botId: selectedBotId, status: 'loading' });
    void callBots((api) => api.modelInfo(selectedBotId)).then((result) => {
      if (!active) return;
      if (result.ok) {
        const { ok: _ok, ...info } = result;
        setModelState({ botId: selectedBotId, status: 'ready', info });
      } else {
        setModelState({ botId: selectedBotId, status: 'error', error: result.error });
      }
    });
    return () => {
      active = false;
    };
  }, [selectedBotId, modelRefreshKey, activeTab]);

  const runWorkDirAction = async (
    action: (api: typeof window.fynvra.bots) => Promise<{ ok: true } | { ok: false; error: string }>
  ) => {
    setWorkDirBusy(true);
    try {
      const result = await callBots(action);
      if (!result.ok) {
        notifyBot('error', t('bots.actionFailed'), result.error);
      }
    } finally {
      setWorkDirBusy(false);
    }
  };

  const chooseWorkDir = (botId: string) => runWorkDirAction((api) => api.chooseWorkDir(botId));

  const resetWorkDir = (botId: string) => runWorkDirAction((api) => api.resetWorkDir(botId));

  const handleRemove = async (bot: Bot) => {
    const removed = await confirmRemoveBot(bot);
    if (removed && selectedId === bot.id) setSelectedId(null);
  };

  const toggleDefault = async (bot: Bot, isDefault: boolean) => {
    const result = await callBots((api) => api.setDefault(isDefault ? null : bot.id));
    if (!result.ok) notifyBot('error', t('bots.actionFailed'), result.error);
    void useBotsStore.getState().refresh();
  };

  const toggleGroups = async (bot: Bot, groups: boolean) => {
    setGroupsBusy(true);
    try {
      const result = await callBots((api) => api.update({ id: bot.id, groups }));
      if (!result.ok) notifyBot('error', t('bots.actionFailed'), result.error);
      void useBotsStore.getState().refresh();
    } finally {
      setGroupsBusy(false);
    }
  };

  if (view === null) {
    return error ? (
      <EmptyState icon={BotIcon} title={t('bots.loadFailed', { error })} />
    ) : (
      <InlineMessage>{t('common.loading')}</InlineMessage>
    );
  }

  const selectedMeta = selectedBot
    ? resolveBotMeta(selectedBot, roles, rolesLoaded, workspaces, t)
    : null;
  const isSelectedDefault =
    selectedBot !== undefined &&
    view.defaultBotId === selectedBot.id &&
    selectedBot.groups === true;
  const selectedWorkspace = selectedMeta?.workspace;
  const workDirPath = workDirInfo?.path ?? selectedWorkspace?.displayPath;
  const canResetWorkDir = workDirInfo
    ? workDirInfo.custom
    : selectedWorkspace
      ? !selectedWorkspace.hidden
      : Boolean(selectedBot?.workspaceId);

  return (
    <div className="grid gap-8">
      {bots.length === 0 ? (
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
      ) : (
        <div className="grid gap-6 md:grid-cols-[14rem_minmax(0,1fr)]">
          <aside className="grid content-start gap-3">
            <Button size="sm" className="w-full" onClick={() => setDialog({ bot: null })}>
              <Plus />
              {t('bots.add')}
            </Button>
            <ul className="grid gap-0.5">
              {bots.map((bot) => {
                const { subtitle } = resolveBotMeta(bot, roles, rolesLoaded, workspaces, t);
                const isDefault = view.defaultBotId === bot.id && bot.groups === true;
                return (
                  <li key={bot.id}>
                    <BotListItem
                      bot={bot}
                      subtitle={subtitle}
                      active={selectedBot?.id === bot.id}
                      isDefault={isDefault}
                      onSelect={() => setSelectedId(bot.id)}
                      onToggleDefault={() => void toggleDefault(bot, isDefault)}
                    />
                  </li>
                );
              })}
            </ul>
            {error && <InlineMessage tone="error">{t('bots.loadFailed', { error })}</InlineMessage>}
          </aside>

          {selectedBot && selectedMeta && (
            <div className="grid min-w-0 content-start gap-5">
              <div className="flex items-center justify-between gap-4 rounded-xl border bg-card px-4 py-3.5">
                <div className="flex min-w-0 items-center gap-3.5">
                  <BotAvatar bot={selectedBot} className="size-12 rounded-xl" />
                  <div className="min-w-0">
                    <div className="flex min-w-0 items-center gap-2">
                      <h3 className="truncate font-semibold text-base">{selectedBot.name}</h3>
                      {isSelectedDefault && (
                        <Badge
                          variant="outline"
                          className="shrink-0 px-1.5 py-0 font-normal text-[11px]"
                        >
                          {t('common.default')}
                        </Badge>
                      )}
                    </div>
                    <p className="truncate text-muted-foreground text-xs">
                      {selectedMeta.roleLabel}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setDialog({ bot: selectedBot })}
                  >
                    <Pencil />
                    {t('bots.edit')}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="hover:text-destructive"
                    onClick={() => void handleRemove(selectedBot)}
                  >
                    <Trash2 />
                    {t('bots.remove')}
                  </Button>
                </div>
              </div>

              <Tabs
                value={activeTab}
                onValueChange={(value) => {
                  if (
                    value === 'basic' ||
                    (value === 'groups' && hasGroupsTab) ||
                    value === 'schedules' ||
                    value === 'memory'
                  ) {
                    setTab(value);
                  }
                }}
                className="gap-5"
              >
                <TabsList>
                  <TabsTrigger value="basic" className="px-3">
                    {t('bots.settings.tabs.basic')}
                  </TabsTrigger>
                  {hasGroupsTab && (
                    <TabsTrigger value="groups" className="px-3">
                      {t('bots.settings.tabs.groups')}
                    </TabsTrigger>
                  )}
                  <TabsTrigger value="schedules" className="px-3">
                    {t('bots.settings.tabs.schedules')}
                  </TabsTrigger>
                  <TabsTrigger value="memory" className="px-3">
                    {t('bots.settings.tabs.memory')}
                  </TabsTrigger>
                </TabsList>

                <TabsContent value="basic">
                  <SettingsCard>
                    <SettingsRow
                      label={t('bots.form.role')}
                      control={<span className="text-sm">{selectedMeta.roleLabel}</span>}
                    />
                    <BotModelRow
                      botId={selectedBot.id}
                      roleId={selectedBot.roleId}
                      modelState={modelState}
                    />
                    <FolderSettingsRow
                      label={t('bots.form.workspace')}
                      path={workDirPath}
                      fallback={
                        selectedBot.workspaceId
                          ? t('bots.form.missing', { id: selectedBot.workspaceId })
                          : undefined
                      }
                      missing={workDirInfo ? !workDirInfo.exists : false}
                      missingText={t('bots.settings.workDirMissing')}
                      busy={workDirBusy}
                      onOpen={
                        selectedWorkspace
                          ? () => void openIn(selectedWorkspace.id, 'explorer')
                          : undefined
                      }
                      onChange={() => void chooseWorkDir(selectedBot.id)}
                      onReset={
                        canResetWorkDir ? () => void resetWorkDir(selectedBot.id) : undefined
                      }
                    />
                    <SettingsRow
                      label={t('bots.settings.groupsMentionLabel')}
                      htmlFor={groupsSwitchId}
                      control={
                        <Switch
                          id={groupsSwitchId}
                          checked={selectedBot.groups === true}
                          disabled={groupsBusy}
                          onCheckedChange={(checked) => void toggleGroups(selectedBot, checked)}
                        />
                      }
                    />
                  </SettingsCard>
                </TabsContent>

                {hasGroupsTab && (
                  <TabsContent value="groups">
                    <div className="grid gap-4">
                      <div className="flex items-center justify-end">
                        <ConnectorStatusButton connectors={view.connectors} />
                      </div>
                      <BotGroupsPanel key={selectedBot.id} bot={selectedBot} />
                    </div>
                  </TabsContent>
                )}

                <TabsContent value="schedules">
                  <BotSchedulesPanel
                    key={selectedBot.id}
                    bot={selectedBot}
                    embedded
                    onOpenSession={() => useSettingsViewStore.getState().close()}
                  />
                </TabsContent>

                <TabsContent value="memory">
                  <MemorySettings scopeId={botMemoryScopeId(selectedBot.id)} />
                </TabsContent>
              </Tabs>
            </div>
          )}
        </div>
      )}

      {dialog && <BotDialog bot={dialog.bot} onClose={() => setDialog(null)} />}
    </div>
  );
}

/** 模型展示行：显示当前解析到的模型及来源标记（或警告），行尾提供跳转到角色页修改 */
function BotModelRow({
  botId,
  roleId,
  modelState,
}: {
  botId: string;
  roleId: string;
  modelState: BotModelState | null;
}) {
  const t = useT();
  const current = modelState?.botId === botId ? modelState : null;

  let valueNode: React.ReactNode;
  if (!current || current.status === 'loading') {
    valueNode = <span className="text-muted-foreground text-xs">{t('common.loading')}</span>;
  } else if (current.status === 'error') {
    valueNode = (
      <span
        className="flex min-w-0 max-w-xs items-center gap-1 text-amber-600 text-xs dark:text-amber-400"
        title={current.error}
      >
        <TriangleAlert className="size-3.5 shrink-0" />
        <span className="truncate">{current.error}</span>
      </span>
    );
  } else {
    const { info } = current;
    const displayName = info.model.modelName?.trim() || info.model.modelId;
    valueNode = (
      <span className="flex min-w-0 items-center gap-1.5">
        <span
          className="max-w-xs truncate text-sm"
          title={`${info.model.providerId}/${info.model.modelId}`}
        >
          {displayName}
        </span>
        {info.model.thinking && (
          <span className="shrink-0 text-muted-foreground text-xs">
            {thinkingLevelName(info.model.thinking)}
          </span>
        )}
        <Badge
          variant="outline"
          title={info.source === 'default' ? t('bots.settings.modelDefaultHint') : undefined}
          className="shrink-0 px-1.5 py-0 font-normal text-[11px]"
        >
          {t(info.source === 'role' ? 'bots.settings.modelFromRole' : 'bots.settings.modelDefault')}
        </Badge>
      </span>
    );
  }

  return (
    <SettingsRow
      label={t('bots.settings.model')}
      control={
        <div className="flex min-w-0 items-center justify-end gap-2">
          {valueNode}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 shrink-0 px-2.5 text-xs"
            onClick={() => useSettingsViewStore.getState().showRole(roleId)}
          >
            {t('bots.settings.editModel')}
          </Button>
        </div>
      }
    />
  );
}

/** 路径展示行：左栏标题 + 等宽路径与缺失警告，右栏依次放打开 / 更改… / 恢复默认 */
function FolderSettingsRow({
  label,
  path,
  fallback,
  missing,
  missingText,
  busy,
  onOpen,
  onChange,
  onReset,
}: {
  label: string;
  path?: string;
  fallback?: string;
  missing: boolean;
  missingText: string;
  busy: boolean;
  onOpen?: () => void;
  onChange: () => void;
  onReset?: () => void;
}) {
  const t = useT();
  return (
    <SettingsRow
      label={label}
      description={
        path || fallback || missing ? (
          <>
            {path ? (
              <span className="block truncate font-mono" title={path}>
                {path}
              </span>
            ) : fallback ? (
              <span>{fallback}</span>
            ) : null}
            {missing && (
              <span className="mt-1 flex items-center gap-1 text-amber-600 dark:text-amber-400">
                <TriangleAlert className="size-3.5 shrink-0" />
                {missingText}
              </span>
            )}
          </>
        ) : undefined
      }
      control={
        <div className="flex flex-wrap items-center gap-1.5">
          {onOpen && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2.5 text-xs"
              disabled={busy}
              onClick={onOpen}
            >
              <FolderOpen />
              {t('bots.settings.open')}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 px-2.5 text-xs"
            disabled={busy}
            onClick={onChange}
          >
            <Folder />
            {t('bots.settings.change')}
          </Button>
          {onReset && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2.5 text-xs"
              disabled={busy}
              onClick={onReset}
            >
              <RotateCcw />
              {t('bots.settings.resetDefault')}
            </Button>
          )}
        </div>
      }
    />
  );
}

function BotListItem({
  bot,
  subtitle,
  active,
  isDefault,
  onSelect,
  onToggleDefault,
}: {
  bot: Bot;
  subtitle: string;
  active: boolean;
  isDefault: boolean;
  onSelect: () => void;
  onToggleDefault: () => void;
}) {
  const t = useT();
  const canSetDefault = bot.groups === true;

  return (
    <div className="group relative">
      <button
        type="button"
        aria-current={active ? 'true' : undefined}
        onClick={onSelect}
        className={cn(
          'flex w-full items-center gap-2.5 rounded-md py-1.5 pr-8 pl-2 text-left outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50',
          active && 'bg-accent text-accent-foreground'
        )}
      >
        <BotAvatar bot={bot} className="size-8 rounded-lg" />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-medium text-sm">{bot.name}</span>
            {isDefault && (
              <Badge
                variant="outline"
                className="shrink-0 px-1 py-0 font-normal text-[10px] leading-4"
              >
                {t('common.default')}
              </Badge>
            )}
          </span>
          <span className="block truncate text-muted-foreground text-xs" title={subtitle}>
            {subtitle}
          </span>
        </span>
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t('bots.moreActions', { name: bot.name })}
              className={cn(
                'absolute top-1/2 right-1 -translate-y-1/2 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 data-[popup-open]:opacity-100',
                active ? 'opacity-100' : 'opacity-0'
              )}
            />
          }
        >
          <Ellipsis />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem disabled={!canSetDefault && !isDefault} onClick={onToggleDefault}>
            <Star />
            {t(isDefault ? 'bots.settings.unsetDefault' : 'bots.settings.setDefault')}
          </DropdownMenuItem>
          {!canSetDefault && !isDefault && (
            <p className="px-2 pb-1 text-muted-foreground text-xs">
              {t('bots.settings.defaultRequiresGroupsHint')}
            </p>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
