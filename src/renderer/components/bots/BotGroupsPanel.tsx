import type { Bot } from '@fynvra/core';
import type { BotChatRefInput, BotConnectorView } from '@shared/types/bots';
import { TriangleAlert } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { formatRelativeTime } from '@/components/chat/format';
import { InlineMessage, SettingsCard, SettingsRow } from '@/components/settings/common';
import { useSettingsViewStore } from '@/components/settings/settingsViewStore';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useNow } from '@/hooks/useNow';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { callBots, useBotsStore } from '@/stores/bots';
import { joinedChatsOfBot } from './botView';

/** 群聊小节标题行右侧的连接器状态按钮：展示总体连接情况，点开查看详情并支持跳转插件页 */
export function ConnectorStatusButton({ connectors }: { connectors: readonly BotConnectorView[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const showPluginsMarket = useSettingsViewStore((state) => state.showPluginsMarket);
  const showPluginConfig = useSettingsViewStore((state) => state.showPluginConfig);

  const disconnected = connectors.filter((item) => !item.connected);
  const statusKind =
    connectors.length === 0 ? 'none' : disconnected.length > 0 ? 'disconnected' : 'connected';

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={cn(
              'h-7 gap-1.5 px-2.5 text-xs',
              statusKind === 'disconnected' &&
                'border-amber-500/40 text-amber-600 hover:text-amber-700 dark:text-amber-400 dark:hover:text-amber-300'
            )}
          />
        }
      >
        {statusKind === 'connected' && (
          <span className="size-2 shrink-0 rounded-full bg-emerald-500" aria-hidden />
        )}
        {statusKind === 'disconnected' && <TriangleAlert className="size-3.5 shrink-0" />}
        <span>
          {statusKind === 'none'
            ? t('bots.settings.connectorsNone')
            : statusKind === 'disconnected'
              ? t('bots.settings.connectorsDisconnected', { count: disconnected.length })
              : t('bots.settings.connectorConnected')}
        </span>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-3">
        {statusKind === 'none' ? (
          <div className="grid gap-2.5">
            <p className="text-muted-foreground text-xs leading-relaxed">
              {t('bots.settings.connectorsEmptyDesc')}
            </p>
            <Button
              type="button"
              size="sm"
              className="w-full"
              onClick={() => {
                setOpen(false);
                showPluginsMarket();
              }}
            >
              {t('bots.settings.goToPluginMarket')}
            </Button>
          </div>
        ) : (
          <ul className="grid gap-2.5">
            {connectors.map((connector) => (
              <li key={connector.pluginId} className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    {connector.connected && (
                      <span className="size-2 shrink-0 rounded-full bg-emerald-500" aria-hidden />
                    )}
                    <span className="truncate font-medium text-sm">{connector.name}</span>
                  </div>
                  {connector.connected ? (
                    <p className="mt-0.5 text-muted-foreground text-xs">
                      {t('bots.settings.connectorConnected')}
                    </p>
                  ) : (
                    <p className="mt-0.5 break-all text-amber-600 text-xs dark:text-amber-400">
                      {connector.error || t('bots.settings.connectorNotConnected')}
                    </p>
                  )}
                </div>
                {!connector.connected && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 shrink-0 px-2 text-xs"
                    onClick={() => {
                      setOpen(false);
                      showPluginConfig(connector.pluginId);
                    }}
                  >
                    {t('bots.settings.goToConfigure')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** 单个 Bot 的群聊管理面板：未开启群聊提示、已加入的群（移除）与可加入的群（加入 / 忽略） */
export function BotGroupsPanel({ bot }: { bot: Bot }) {
  const view = useBotsStore((state) => state.view);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = useNow();
  const t = useT();

  const connectors = view?.connectors ?? [];
  const candidates = view?.candidates ?? [];
  const chats = view?.chats ?? [];

  const joinedChats = joinedChatsOfBot(chats, bot.id);
  const otherChats = chats.filter((chat) => !chat.botIds.includes(bot.id));
  const hasAvailable = candidates.length > 0 || otherChats.length > 0;

  const pluginName = (pluginId: string) =>
    connectors.find((connector) => connector.pluginId === pluginId)?.name ?? pluginId;
  const typeLabel = (type: 'group' | 'p2p') =>
    t(type === 'group' ? 'bots.groupPanel.typeGroup' : 'bots.groupPanel.typeP2p');

  const run = async (
    call: (api: typeof window.fynvra.bots) => Promise<{ ok: boolean; error?: string }>
  ) => {
    setBusy(true);
    setError(null);
    const result = await callBots(call);
    setBusy(false);
    if (!result.ok) setError(result.error ?? t('bots.actionFailed'));
    void useBotsStore.getState().refresh();
  };

  const ref = (item: BotChatRefInput): BotChatRefInput => ({
    pluginId: item.pluginId,
    chatId: item.chatId,
  });

  return (
    <div className="grid gap-4">
      {error && (
        <InlineMessage tone="error" className="break-all">
          {error}
        </InlineMessage>
      )}

      {!bot.groups && (
        <SettingsCard>
          <SettingsRow
            label={t('bots.settings.groupsEnableHint')}
            control={
              <Button
                type="button"
                size="sm"
                disabled={busy}
                onClick={() => void run((api) => api.update({ id: bot.id, groups: true }))}
              >
                {t('bots.settings.groupsEnable')}
              </Button>
            }
          />
        </SettingsCard>
      )}

      <SubSection title={t('bots.groupPanel.joined')}>
        <SettingsCard>
          {joinedChats.length === 0 ? (
            <Empty>{t('bots.groupPanel.noJoined')}</Empty>
          ) : (
            joinedChats.map((chat) => (
              <Row key={`${chat.pluginId}:${chat.chatId}`}>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm" title={chat.title}>
                    {chat.title}
                  </span>
                  <span className="block truncate text-muted-foreground text-xs">
                    {typeLabel(chat.type)} · {pluginName(chat.pluginId)}
                  </span>
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  className="hover:text-destructive"
                  onClick={() =>
                    void run((api) =>
                      api.setChatBot({ ...ref(chat), botId: bot.id, joined: false })
                    )
                  }
                >
                  {t('bots.groupPanel.removeChat')}
                </Button>
              </Row>
            ))
          )}
        </SettingsCard>
      </SubSection>

      <SubSection title={t('bots.groupPanel.available')}>
        <SettingsCard>
          {!hasAvailable ? (
            <Empty>{t('bots.groupPanel.noAvailable')}</Empty>
          ) : (
            <>
              {candidates.map((candidate) => (
                <Row key={`candidate:${candidate.pluginId}:${candidate.chatId}`}>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm" title={candidate.title}>
                      {candidate.title}
                    </span>
                    <span className="block truncate text-muted-foreground text-xs">
                      {typeLabel(candidate.type)} · {pluginName(candidate.pluginId)} ·{' '}
                      {t('bots.groupPanel.lastSeen', {
                        time: formatRelativeTime(candidate.lastSeenAt, now, t),
                      })}
                    </span>
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void run((api) => api.allowCandidate({ ...ref(candidate), botId: bot.id }))
                    }
                  >
                    {t('bots.groupPanel.join')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void run((api) => api.ignoreCandidate(ref(candidate)))}
                  >
                    {t('bots.groupPanel.ignore')}
                  </Button>
                </Row>
              ))}
              {otherChats.map((chat) => (
                <Row key={`chat:${chat.pluginId}:${chat.chatId}`}>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm" title={chat.title}>
                      {chat.title}
                    </span>
                    <span className="block truncate text-muted-foreground text-xs">
                      {typeLabel(chat.type)} · {pluginName(chat.pluginId)}
                    </span>
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void run((api) =>
                        api.setChatBot({ ...ref(chat), botId: bot.id, joined: true })
                      )
                    }
                  >
                    {t('bots.groupPanel.join')}
                  </Button>
                  {chat.botIds.length === 0 && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void run((api) => api.removeChat(ref(chat)))}
                    >
                      {t('bots.groupPanel.ignore')}
                    </Button>
                  )}
                </Row>
              ))}
            </>
          )}
        </SettingsCard>
      </SubSection>
    </div>
  );
}

function SubSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-1.5">
      <h4 className="font-medium text-muted-foreground text-xs">{title}</h4>
      {children}
    </section>
  );
}

function Row({ children }: { children: ReactNode }) {
  return <div className="flex items-center gap-2 px-4 py-2.5">{children}</div>;
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="px-4 py-3 text-muted-foreground text-sm">{children}</p>;
}
