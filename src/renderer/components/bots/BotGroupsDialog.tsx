import type { BotChatRefInput } from '@shared/types/bots';
import { type ReactNode, useState } from 'react';
import { formatRelativeTime } from '@/components/chat/format';
import { InlineMessage } from '@/components/settings/common';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useNow } from '@/hooks/useNow';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { callBots, useBotsStore } from '@/stores/bots';

/** 小助理的「群」面板：连接器状态、候选群（允许 / 忽略）、已允许的群（停用 / 启用、移除） */
export function BotGroupsDialog({ onClose }: { onClose: () => void }) {
  const view = useBotsStore((state) => state.view);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = useNow();
  const t = useT();
  const connectors = view?.connectors ?? [];
  const candidates = view?.candidates ?? [];
  const chats = view?.chats ?? [];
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
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('bots.groupPanel.title')}</DialogTitle>
        </DialogHeader>
        <InlineMessage>{t('bots.dedicatedWorkspace')}</InlineMessage>
        {error && (
          <InlineMessage tone="error" className="break-all">
            {error}
          </InlineMessage>
        )}
        <div className="grid max-h-[60vh] gap-4 overflow-y-auto">
          <Section title={t('bots.groupPanel.connectors')}>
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
                  <Badge
                    variant="outline"
                    className={cn(connector.connected && 'text-emerald-600')}
                  >
                    {t(
                      connector.connected
                        ? 'bots.groupPanel.connected'
                        : 'bots.groupPanel.disconnected'
                    )}
                  </Badge>
                </Row>
              ))
            )}
          </Section>
          <Section title={t('bots.groupPanel.candidates')}>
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
          </Section>
          <Section title={t('bots.groupPanel.allowed')}>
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
          </Section>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-1.5">
      <h3 className="font-medium text-muted-foreground text-xs">{title}</h3>
      <div className="grid gap-1">{children}</div>
    </section>
  );
}

function Row({ children }: { children: ReactNode }) {
  return <div className="flex items-center gap-2 rounded-md border px-3 py-2">{children}</div>;
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground text-sm">{children}</p>;
}
