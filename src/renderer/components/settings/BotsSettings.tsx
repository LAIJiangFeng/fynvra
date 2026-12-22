import type { Bot } from '@fynvra/core';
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
import { useEffect, useId, useRef, useState } from 'react';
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
import { useT } from '@/i18n/I18nProvider';
import { confirmDialog } from '@/lib/appDialog';
import { cn } from '@/lib/utils';
import { callBots, confirmRemoveBot, useBotsStore } from '@/stores/bots';
import { thinkingChoice } from '@/stores/sessions/modelChoice';
import { useWorkspacesStore } from '@/stores/workspaces';
import { BotConfigEditor } from './BotConfigEditor';
import { EmptyState, InlineMessage, SettingsCard, SettingsRow } from './common';
import { MemorySettings } from './MemorySettings';
import { useSettingsViewStore } from './settingsViewStore';

type BotTab = 'basic' | 'config' | 'groups' | 'schedules' | 'memory';

type BotModelState =
  | { botId: string; status: 'loading' }
  | { botId: string; status: 'ready'; info: BotModelInfo }
  | { botId: string; status: 'error'; error: string };

/** 计算 Bot 展示所需的可见项目信息与副标题（仅绑定项目时显示项目名） */
function resolveBotMeta(
  bot: Bot,
  workspaces: readonly { id: string; name: string; displayPath?: string; hidden?: boolean }[]
) {
  const workspace = bot.workspaceId
    ? workspaces.find((item) => item.id === bot.workspaceId)
    : undefined;
  const visibleProjectName = workspace && !workspace.hidden ? workspace.name : undefined;
  return { workspace, visibleProjectName };
}

/** 设置 → Bots：左侧 Bot 列表（含设为默认菜单）与右侧「头部 + 分页签」 */
export function BotsSettings() {
  const view = useBotsStore((state) => state.view);
  const error = useBotsStore((state) => state.error);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const openIn = useWorkspacesStore((state) => state.openIn);
  const pendingBotTarget = useSettingsViewStore((state) => state.pendingBotTarget);
  const clearPendingBotTarget = useSettingsViewStore((state) => state.clearPendingBotTarget);
  const t = useT();
  const groupsSwitchId = useId();

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<BotTab>('basic');
  const [dialog, setDialog] = useState<{ bot: Bot | null } | null>(null);
  const [workDirBusy, setWorkDirBusy] = useState(false);
  const [groupsBusy, setGroupsBusy] = useState(false);
  const [modelState, setModelState] = useState<BotModelState | null>(null);
  const [configDirty, setConfigDirty] = useState(false);
  const confirmingDiscard = useRef(false);

  const bots = view?.bots ?? [];
  const selectedBot =
    (selectedId ? bots.find((bot) => bot.id === selectedId) : undefined) ?? bots[0];
  const hasGroupsTab = selectedBot?.groups === true;
  const activeTab: BotTab = tab === 'groups' && !hasGroupsTab ? 'basic' : tab;
  const workDirInfo = selectedBot ? view?.workDirs?.[selectedBot.id] : undefined;
  const selectedBotId = selectedBot?.id;
  const modelRefreshKey = selectedBot
    ? `${selectedBot.id}:${selectedBot.groups === true}:${selectedBot.config.model?.providerId ?? ''}:${selectedBot.config.model?.modelId ?? ''}:${selectedBot.config.model?.thinking ?? ''}`
    : '';

  // 消费「新建空白 Bot 后」或「侧栏配置…」传入的定位目标
  useEffect(() => {
    if (!pendingBotTarget || !view) return;
    if (view.bots.some((bot) => bot.id === pendingBotTarget.botId)) {
      setSelectedId(pendingBotTarget.botId);
      setTab(pendingBotTarget.tab);
      setConfigDirty(false);
    }
    clearPendingBotTarget();
  }, [pendingBotTarget, view, clearPendingBotTarget]);

  // 停在「群聊」页签时若关闭群聊开关或切到未开群聊的 Bot，自动退回「基本」页签
  useEffect(() => {
    if (tab === 'groups' && !hasGroupsTab) setTab('basic');
  }, [tab, hasGroupsTab]);

  // 停在「基本」或「配置」页签时查询当前生效模型与默认模型信息
  useEffect(() => {
    if (!selectedBotId || !modelRefreshKey || (activeTab !== 'basic' && activeTab !== 'config')) {
      return;
    }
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

  /** 切换 Bot 或页签前，如「配置」有未保存改动则先确认是否放弃。 */
  const confirmDiscardIfDirty = async (): Promise<boolean> => {
    if (!configDirty) return true;
    if (confirmingDiscard.current) return false;
    confirmingDiscard.current = true;
    try {
      return await confirmDialog({
        message: t('bots.settings.discardConfirm'),
        confirmLabel: t('files.discard'),
        destructive: true,
      });
    } finally {
      confirmingDiscard.current = false;
    }
  };

  const selectBot = (botId: string) => {
    if (botId === selectedBot?.id) return;
    if (!configDirty) {
      setSelectedId(botId);
      return;
    }
    void confirmDiscardIfDirty().then((discard) => {
      if (!discard) return;
      setConfigDirty(false);
      setSelectedId(botId);
    });
  };

  const selectTab = (nextTab: BotTab) => {
    if (nextTab === activeTab) return;
    if (!configDirty) {
      setTab(nextTab);
      return;
    }
    void confirmDiscardIfDirty().then((discard) => {
      if (!discard) return;
      setConfigDirty(false);
      setTab(nextTab);
    });
  };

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
    if (removed) {
      if (selectedId === bot.id) setSelectedId(null);
      setConfigDirty(false);
    }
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

  const selectedMeta = selectedBot ? resolveBotMeta(selectedBot, workspaces) : null;
  const currentModelInfo = selectedBot && modelState?.botId === selectedBot.id ? modelState : null;
  const defaultModelName =
    currentModelInfo?.status === 'ready' && currentModelInfo.info.source === 'default'
      ? currentModelInfo.info.model.modelName?.trim() || currentModelInfo.info.model.modelId
      : undefined;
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
                const { visibleProjectName } = resolveBotMeta(bot, workspaces);
                const isDefault = view.defaultBotId === bot.id && bot.groups === true;
                return (
                  <li key={bot.id}>
                    <BotListItem
                      bot={bot}
                      subtitle={visibleProjectName}
                      active={selectedBot?.id === bot.id}
                      isDefault={isDefault}
                      onSelect={() => selectBot(bot.id)}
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
                    {selectedMeta.visibleProjectName && (
                      <p className="truncate text-muted-foreground text-xs">
                        {selectedMeta.visibleProjectName}
                      </p>
                    )}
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
                    value === 'config' ||
                    (value === 'groups' && hasGroupsTab) ||
                    value === 'schedules' ||
                    value === 'memory'
                  ) {
                    selectTab(value);
                  }
                }}
                className="gap-5"
              >
                <TabsList>
                  <TabsTrigger value="basic" className="px-3">
                    {t('bots.settings.tabs.basic')}
                  </TabsTrigger>
                  <TabsTrigger value="config" className="px-3">
                    {t('bots.settings.tabs.config')}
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
                    <BotModelRow bot={selectedBot} modelState={currentModelInfo} />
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

                <TabsContent value="config">
                  {activeTab === 'config' && (
                    <BotConfigEditor
                      key={selectedBot.id}
                      bot={selectedBot}
                      defaultModelName={defaultModelName}
                      onDirtyChange={setConfigDirty}
                    />
                  )}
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

/** 只读模型信息行：显示当前模型名、思考档位与「默认」标记，保留不可用警告与群回退提示 */
function BotModelRow({ bot, modelState }: { bot: Bot; modelState: BotModelState | null }) {
  const t = useT();
  const current = modelState?.botId === bot.id ? modelState : null;

  const warningText =
    current?.status === 'error'
      ? current.error
      : current?.status === 'ready'
        ? current.info.warning
        : undefined;
  const groupFallbackText =
    bot.groups === true &&
    current?.status === 'ready' &&
    current.info.groupFallback &&
    current.info.groupModel
      ? t('bots.settings.groupModelFallback', {
          model: current.info.groupModel.modelName?.trim() || current.info.groupModel.modelId,
        })
      : undefined;

  const modelName =
    current?.status === 'ready'
      ? current.info.model.modelName?.trim() || current.info.model.modelId
      : bot.config.model?.modelId;
  const thinking =
    current?.status === 'ready' ? current.info.model.thinking : bot.config.model?.thinking;
  const thinkingLabel = thinking ? thinkingChoice(thinking, t).label : undefined;

  return (
    <SettingsRow
      label={t('bots.settings.model')}
      control={
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-2 text-sm">
          {!current || current.status === 'loading' ? (
            <span className="text-muted-foreground">{modelName ?? t('common.loading')}</span>
          ) : current.status === 'error' ? (
            <span className="text-muted-foreground">{modelName ?? '-'}</span>
          ) : (
            <>
              <span>{modelName}</span>
              {thinkingLabel && (
                <span className="text-muted-foreground text-xs">{thinkingLabel}</span>
              )}
              {current.info.source === 'default' && (
                <Badge variant="outline" className="px-1.5 py-0 font-normal text-[11px]">
                  {t('common.default')}
                </Badge>
              )}
            </>
          )}
        </div>
      }
    >
      {(warningText || groupFallbackText) && (
        <>
          {warningText && (
            <p className="flex items-center gap-1.5 text-amber-600 text-xs dark:text-amber-400">
              <TriangleAlert className="size-3.5 shrink-0" />
              <span>{warningText}</span>
            </p>
          )}
          {groupFallbackText && (
            <p className="text-muted-foreground text-xs">{groupFallbackText}</p>
          )}
        </>
      )}
    </SettingsRow>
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
  subtitle?: string;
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
