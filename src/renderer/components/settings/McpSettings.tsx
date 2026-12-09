import type { McpServerEntryView } from '@shared/types/llm';
import { HardDriveDownload, MoreHorizontal, Pencil, Plug, Plus, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Switch } from '@/components/ui/switch';
import { useT } from '@/i18n/I18nProvider';
import { confirmDialog } from '@/lib/appDialog';
import { useMcpStore } from '@/stores/mcp';
import { EmptyState, InlineMessage, SettingsCard, SettingsSection } from './common';
import { McpBrandIcon } from './McpBrandIcon';
import { McpDialog, type McpEditing } from './McpDialog';
import { McpImportDialog } from './McpImportDialog';
import { detectMcpBrand, mcpConciseSubtitle } from './mcpBrand';
import { draftFromServer, emptyMcpDraft, type McpDraft } from './mcpForm';
import { maskSecrets } from './secretMask';

type Status = { tone: 'error' | 'success'; text: string };

export function McpSettings() {
  const servers = useMcpStore((state) => state.servers);
  const loaded = useMcpStore((state) => state.loaded);
  const error = useMcpStore((state) => state.error);
  const [editing, setEditing] = useState<McpEditing | null>(null);
  const [importSession, setImportSession] = useState<number | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const sessions = useRef(0);
  const t = useT();

  const edit = (draft: McpDraft) => {
    sessions.current += 1;
    setEditing({ key: sessions.current, draft });
  };

  const openImport = () => {
    sessions.current += 1;
    setStatus(null);
    setImportSession(sessions.current);
  };

  return (
    <SettingsSection
      title={t('settings.mcp.title')}
      actions={
        <>
          <Button size="sm" variant="outline" onClick={openImport}>
            <HardDriveDownload />
            {t('settings.import.fromLocal')}
          </Button>
          <Button size="sm" onClick={() => edit(emptyMcpDraft())}>
            <Plus />
            {t('settings.mcp.add')}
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

      {loaded && servers.length === 0 ? (
        <EmptyState icon={Plug} title={t('settings.mcp.empty')}>
          <Button size="sm" variant="outline" onClick={openImport}>
            <HardDriveDownload />
            {t('settings.import.fromLocalShort')}
          </Button>
        </EmptyState>
      ) : (
        <SettingsCard>
          <ul className="divide-y">
            {servers.map((server) => (
              <McpRow
                key={server.id}
                server={server}
                onEdit={() => edit(draftFromServer(server))}
                onError={(text) => setStatus({ tone: 'error', text })}
              />
            ))}
          </ul>
        </SettingsCard>
      )}

      <McpDialog editing={editing} onClose={() => setEditing(null)} />
      <McpImportDialog
        session={importSession}
        onClose={() => setImportSession(null)}
        onImported={setStatus}
      />
    </SettingsSection>
  );
}

function McpRow({
  server,
  onEdit,
  onError,
}: {
  server: McpServerEntryView;
  onEdit: () => void;
  onError: (message: string) => void;
}) {
  const toggle = useMcpStore((state) => state.toggle);
  const remove = useMcpStore((state) => state.remove);
  const t = useT();

  const fullSummary = maskSecrets(server.url ?? [server.command, ...(server.args ?? [])].join(' '));
  const subtitle = mcpConciseSubtitle(server) || t(`settings.mcp.transports.${server.transport}`);
  const brand = detectMcpBrand(server);

  const handleRemove = async () => {
    const confirmed = await confirmDialog({
      message: t('settings.mcp.removeConfirm', { name: server.name }),
      detail: t('settings.mcp.removeConsequence'),
      confirmLabel: t('common.delete'),
      destructive: true,
    });
    if (!confirmed) return;
    const result = await remove(server.id);
    if (!result.ok) onError(result.error);
  };

  return (
    <li className="relative flex items-center gap-3.5 px-4 py-3 transition-colors hover:bg-accent/40">
      <button
        type="button"
        aria-label={t('common.editItem', { name: server.name })}
        onClick={onEdit}
        className="absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset"
      />
      <McpBrandIcon brand={brand} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate font-medium text-sm">{server.name}</span>
          {!server.enabled && <Badge variant="outline">{t('common.disabled')}</Badge>}
        </div>
        <p className="mt-0.5 truncate text-muted-foreground text-xs" title={fullSummary}>
          {subtitle}
        </p>
      </div>
      {/* 叠在铺满行内的 button 之上；阻止冒泡，开关、删除和更多菜单不触发编辑弹层 */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: 只拦截冒泡，不是交互元素 */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: 同上 */}
      <div
        className="relative z-10 flex shrink-0 items-center gap-1.5"
        onClick={(event) => event.stopPropagation()}
      >
        <Switch
          checked={server.enabled}
          aria-label={t('common.enableItem', { name: server.name })}
          onCheckedChange={async (enabled) => {
            const result = await toggle(server.id, enabled);
            if (!result.ok) onError(result.error);
          }}
        />
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t('common.deleteItem', { name: server.name })}
          title={t('common.deleteItem', { name: server.name })}
          className="text-muted-foreground hover:text-destructive"
          onClick={() => void handleRemove()}
        >
          <Trash2 />
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t('settings.mcp.moreActions', { name: server.name })}
              />
            }
          >
            <MoreHorizontal className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={onEdit}>
              <Pencil />
              {t('common.edit')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={() => void handleRemove()}>
              <Trash2 />
              {t('common.delete')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </li>
  );
}
