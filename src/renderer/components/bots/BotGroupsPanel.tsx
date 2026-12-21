import type { BotChatRefInput } from '@shared/types/bots';
import { type ReactNode, useId, useState } from 'react';
import { formatRelativeTime } from '@/components/chat/format';
import { InlineMessage, SettingsCard, SettingsRow } from '@/components/settings/common';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useNow } from '@/hooks/useNow';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { callBots, useBotsStore } from '@/stores/bots';

/** 「默认 Bot」下拉的「不设置」哨兵值：含冒号，不与合法 Bot id 冲突 */
const NONE_BOT_OPTION = ':none';

/** 全局群聊管理面板：默认 Bot、连接器状态、待允许的新群/私聊、允许的群和私聊 */
export function BotGroupsPanel() {
  const view = useBotsStore((state) => state.view);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const defaultSelectId = useId();
  const now = useNow();
  const t = useT();

  const bots = view?.bots ?? [];
  const groupBots = bots.filter((bot) => bot.groups === true);
  const connectors = view?.connectors ?? [];
  const candidates = view?.candidates ?? [];
  const chats = view?.chats ?? [];

  const defaultOptions = [
    { value: NONE_BOT_OPTION, label: t('bots.groupPanel.defaultBotNone') },
    ...groupBots.map((bot) => ({ value: bot.id, label: bot.name })),
  ];
  const currentDefault =
    view?.defaultBotId && groupBots.some((bot) => bot.id === view.defaultBotId)
      ? view.defaultBotId
      : NONE_BOT_OPTION;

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
      <SettingsCard>
        <SettingsRow
          label={t('bots.groupPanel.defaultBot')}
          htmlFor={defaultSelectId}
          control={
            <Select
              items={defaultOptions}
              value={currentDefault}
              disabled={busy}
              onValueChange={(next) => {
                if (next === null || next === currentDefault) return;
                void run((api) => api.setDefault(next === NONE_BOT_OPTION ? null : next));
              }}
            >
              <SelectTrigger id={defaultSelectId} className="w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {defaultOptions.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
      </SettingsCard>

      <SubSection title={t('bots.groupPanel.connectors')}>
        <SettingsCard>
          {connectors.length === 0 ? (
            <Empty>{t('bots.groupPanel.noConnectors')}</Empty>
          ) : (
            connectors.map((connector) => (
              <Row key={connector.pluginId}>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{connector.name}</span>
                  {connector.error && (
                    <span className="block break-all text-destructive text-xs">
                      {connector.error}
                    </span>
                  )}
                </span>
                <Badge variant="outline" className={cn(connector.connected && 'text-emerald-600')}>
                  {t(
                    connector.connected
                      ? 'bots.groupPanel.connected'
                      : 'bots.groupPanel.disconnected'
                  )}
                </Badge>
              </Row>
            ))
          )}
        </SettingsCard>
      </SubSection>

      <SubSection title={t('bots.groupPanel.candidates')}>
        <SettingsCard>
          {candidates.length === 0 ? (
            <Empty>{t('bots.groupPanel.noCandidates')}</Empty>
          ) : (
            candidates.map((candidate) => (
              <Row key={`${candidate.pluginId}:${candidate.chatId}`}>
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
                  size="sm"
                  disabled={busy}
                  onClick={() => void run((api) => api.allowCandidate(ref(candidate)))}
                >
                  {t('bots.groupPanel.allow')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void run((api) => api.ignoreCandidate(ref(candidate)))}
                >
                  {t('bots.groupPanel.ignore')}
                </Button>
              </Row>
            ))
          )}
        </SettingsCard>
      </SubSection>

      <SubSection title={t('bots.groupPanel.allowed')}>
        <SettingsCard>
          {chats.length === 0 ? (
            <Empty>{t('bots.groupPanel.noAllowed')}</Empty>
          ) : (
            chats.map((chat) => (
              <Row key={`${chat.pluginId}:${chat.chatId}`}>
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-1.5 text-sm">
                    <span className="truncate" title={chat.title}>
                      {chat.title}
                    </span>
                    {!chat.active && (
                      <Badge variant="outline">{t('bots.groupPanel.inactive')}</Badge>
                    )}
                  </span>
                  <span className="block truncate text-muted-foreground text-xs">
                    {typeLabel(chat.type)} · {pluginName(chat.pluginId)}
                  </span>
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void run((api) => api.setChatActive({ ...ref(chat), active: !chat.active }))
                  }
                >
                  {t(chat.active ? 'bots.groupPanel.deactivate' : 'bots.groupPanel.activate')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  className="hover:text-destructive"
                  onClick={() => void run((api) => api.removeChat(ref(chat)))}
                >
                  {t('bots.groupPanel.removeChat')}
                </Button>
              </Row>
            ))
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
