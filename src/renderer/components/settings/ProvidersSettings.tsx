import { MODEL_CATALOG, providerApiLabel, resolveBaseUrl } from '@shared/modelCatalog';
import type { ModelProviderView } from '@shared/types/llm';
import {
  Boxes,
  ChevronDown,
  ChevronRight,
  HardDriveDownload,
  Loader2,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
  Zap,
} from 'lucide-react';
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
import { cn } from '@/lib/utils';
import { useProvidersStore } from '@/stores/providers';
import { AgyCliCard } from './AgyCliCard';
import { EmptyState, InlineMessage, SettingsSection } from './common';
import { PiUltraCliCard } from './PiUltraCliCard';
import { ProviderBrandIcon } from './ProviderBrandIcon';
import { ProviderDialog, type ProviderEditing } from './ProviderDialog';
import { type ImportStatus, ProviderImportDialog } from './ProviderImportDialog';
import { detectProviderBrand } from './providerBrand';
import {
  catalogName,
  draftFromCatalog,
  draftFromProvider,
  type ProviderDraft,
} from './providerForm';
import { maskSecrets } from './secretMask';

const MAX_MODEL_BADGES = 8;

export function ProvidersSettings() {
  const providers = useProvidersStore((state) => state.providers);
  const loaded = useProvidersStore((state) => state.loaded);
  const error = useProvidersStore((state) => state.error);
  const [editing, setEditing] = useState<ProviderEditing | null>(null);
  const [importSession, setImportSession] = useState<number | null>(null);
  const [importStatus, setImportStatus] = useState<ImportStatus | null>(null);
  const sessions = useRef(0);
  const t = useT();

  const edit = (draft: ProviderDraft) => {
    sessions.current += 1;
    setEditing({ key: sessions.current, draft });
  };

  const openImport = () => {
    sessions.current += 1;
    setImportStatus(null);
    setImportSession(sessions.current);
  };

  return (
    <SettingsSection
      title={t('settings.providers.title')}
      actions={
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button size="sm" />}>
            <Plus />
            {t('settings.providers.add')}
            <ChevronDown />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {MODEL_CATALOG.map((entry) => (
              <DropdownMenuItem key={entry.id} onClick={() => edit(draftFromCatalog(entry))}>
                {catalogName(entry, t)}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={openImport}>
              <HardDriveDownload />
              {t('settings.import.fromLocal')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      }
    >
      {importStatus && (
        <InlineMessage tone={importStatus.tone} className="mb-3 break-all">
          {importStatus.text}
        </InlineMessage>
      )}
      {error && <InlineMessage tone="error">{error}</InlineMessage>}

      <AgyCliCard />
      <PiUltraCliCard />

      {loaded && providers.length === 0 ? (
        <EmptyState icon={Boxes} title={t('settings.providers.empty')}>
          <Button size="sm" onClick={openImport}>
            <HardDriveDownload />
            {t('settings.import.fromLocalShort')}
          </Button>
          {MODEL_CATALOG.map((entry) => (
            <Button
              key={entry.id}
              size="sm"
              variant="outline"
              onClick={() => edit(draftFromCatalog(entry))}
            >
              {catalogName(entry, t)}
            </Button>
          ))}
        </EmptyState>
      ) : (
        <ul className="grid gap-2.5">
          {providers.map((provider) => (
            <ProviderCard
              key={provider.id}
              provider={provider}
              onEdit={() => edit(draftFromProvider(provider))}
            />
          ))}
        </ul>
      )}

      <ProviderDialog editing={editing} onClose={() => setEditing(null)} />
      <ProviderImportDialog
        session={importSession}
        onClose={() => setImportSession(null)}
        onImported={setImportStatus}
      />
    </SettingsSection>
  );
}

type Status = { tone: 'error' | 'success' | 'muted'; text: string };

function ProviderCard({ provider, onEdit }: { provider: ModelProviderView; onEdit: () => void }) {
  const upsert = useProvidersStore((state) => state.upsert);
  const remove = useProvidersStore((state) => state.remove);
  const test = useProvidersStore((state) => state.test);
  const [expanded, setExpanded] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [testing, setTesting] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const t = useT();

  const setEnabled = async (enabled: boolean) => {
    // 不带 apiKey：Main 保留已保存的 key
    const result = await upsert({
      id: provider.id,
      name: provider.name,
      api: provider.api,
      ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
      enabled,
      models: provider.models,
    });
    if (!result.ok) setStatus({ tone: 'error', text: result.error });
  };

  const runTest = async () => {
    setTesting(true);
    setStatus({ tone: 'muted', text: t('settings.providers.connecting') });
    const result = await test(provider.id);
    setTesting(false);
    if (!result.ok) {
      setStatus({ tone: 'error', text: result.error });
      return;
    }
    setStatus({
      tone: 'success',
      text:
        result.modelCount === undefined
          ? t('settings.providers.connected', { ms: result.latencyMs })
          : t('settings.providers.connectedModels', {
              ms: result.latencyMs,
              count: result.modelCount,
            }),
    });
  };

  const confirmRemove = async () => {
    const result = await remove(provider.id);
    if (!result.ok) {
      setConfirmingRemove(false);
      setStatus({ tone: 'error', text: result.error });
    }
  };

  const extraModels = provider.models.length - MAX_MODEL_BADGES;
  const brand = detectProviderBrand(provider);

  return (
    <li className="rounded-lg border bg-card text-card-foreground">
      <div className="flex items-center gap-3 px-4 py-3">
        <ProviderBrandIcon brand={brand} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-sm">{provider.name}</span>
            <Badge variant="outline">{providerApiLabel(provider.api)}</Badge>
            {!provider.enabled && <Badge variant="outline">{t('common.disabled')}</Badge>}
            {!provider.hasApiKey && (
              <Badge variant="destructive">{t('settings.providers.noApiKey')}</Badge>
            )}
          </div>
          <p className="mt-0.5 truncate font-mono text-muted-foreground text-xs">
            {maskSecrets(resolveBaseUrl(provider.api, provider.baseUrl))}
            {provider.hasApiKey ? ` · ••••${provider.apiKeyHint ?? ''}` : ''}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {testing && (
            <Loader2 aria-hidden="true" className="size-3.5 animate-spin text-muted-foreground" />
          )}
          <Switch
            checked={provider.enabled}
            aria-label={t('common.enableItem', { name: provider.name })}
            onCheckedChange={(enabled) => void setEnabled(enabled)}
          />
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button variant="ghost" size="icon-xs" aria-label={t('settings.agy.moreActions')} />
              }
            >
              <MoreHorizontal className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                disabled={testing || !provider.hasApiKey}
                onClick={() => void runTest()}
              >
                <Zap />
                {testing ? t('settings.providers.connecting') : t('settings.providers.test')}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={onEdit}>
                <Pencil />
                {t('common.edit')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onClick={() => setConfirmingRemove(true)}>
                <Trash2 />
                {t('common.delete')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-expanded={expanded}
            aria-label={t('settings.agy.toggleDetails')}
            onClick={() => setExpanded((current) => !current)}
          >
            <ChevronRight className={cn('size-4 transition-transform', expanded && 'rotate-90')} />
          </Button>
        </div>
      </div>

      {expanded && (
        <div className="border-t bg-muted/20 px-4 py-3 text-xs">
          <div className="flex flex-wrap gap-1.5">
            {provider.models.length === 0 ? (
              <span className="text-muted-foreground">{t('settings.providers.noModels')}</span>
            ) : (
              provider.models.slice(0, MAX_MODEL_BADGES).map((model) => (
                <Badge
                  key={model.id}
                  variant="outline"
                  className="max-w-full"
                  title={model.name === model.id ? model.id : `${model.name} · ${model.id}`}
                >
                  <span className="truncate">{model.name}</span>
                </Badge>
              ))
            )}
            {extraModels > 0 && <Badge variant="outline">+{extraModels}</Badge>}
          </div>
        </div>
      )}

      {confirmingRemove && (
        <div className="flex flex-wrap items-center gap-2 border-t bg-destructive/5 px-4 py-2.5 text-xs">
          <span className="min-w-0 flex-1 text-muted-foreground">
            {t('settings.providers.removeConsequence')}
          </span>
          <Button size="sm" variant="destructive" onClick={() => void confirmRemove()}>
            {t('common.confirmDelete')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirmingRemove(false)}>
            {t('common.cancel')}
          </Button>
        </div>
      )}

      {status && (
        <div className="border-t px-4 py-2">
          <InlineMessage tone={status.tone} className="break-all">
            {status.text}
          </InlineMessage>
        </div>
      )}
    </li>
  );
}
