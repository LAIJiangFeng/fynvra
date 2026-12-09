import { AGY_MIN_VERSION } from '@shared/agy/constants';
import type { AgyStatusView } from '@shared/agy/types';
import { errorMessage } from '@shared/guards';
import { ChevronRight, FolderOpen, MoreHorizontal, RefreshCw, RotateCcw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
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
import { InlineMessage } from './common';
import { ProviderBrandIcon } from './ProviderBrandIcon';

const MAX_MODEL_BADGES = 8;

function authBadgeLabel(
  status: AgyStatusView['auth']['status'],
  t: ReturnType<typeof useT>
): string {
  switch (status) {
    case 'signed-in':
      return t('settings.agy.badgeSignedIn');
    case 'signed-out':
      return t('settings.agy.badgeSignedOut');
    case 'too-old':
      return t('settings.agy.badgeTooOld');
    case 'not-installed':
      return t('settings.agy.badgeNotInstalled');
    case 'unknown':
      return t('settings.agy.badgeUnknown');
  }
}

export function AgyCliCard() {
  const t = useT();
  const [view, setView] = useState<AgyStatusView | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(async (refresh = false) => {
    if (refresh) setDetecting(true);
    setError(null);
    try {
      const result = await window.fynvra.agy.status(refresh ? { refresh: true } : undefined);
      if (result.ok) {
        setView(result.status);
      } else {
        setError(result.error);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      if (refresh) setDetecting(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus(false);
    return window.fynvra.agy.onChanged(() => {
      void loadStatus(false);
    });
  }, [loadStatus]);

  const setEnabled = async (enabled: boolean) => {
    setError(null);
    try {
      const result = await window.fynvra.settings.update({ agyEnabled: enabled });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      await loadStatus(false);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const pickBinary = async (reset = false) => {
    setPicking(true);
    setError(null);
    try {
      const result = await window.fynvra.agy.pickBinary(reset ? { reset: true } : undefined);
      if (result.ok) {
        setView(result.status);
      } else if (result.code !== 'canceled') {
        setError(result.error);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPicking(false);
    }
  };

  const auth = view?.auth;
  const models = auth?.status === 'signed-in' ? auth.models : (view?.cachedModels ?? []);
  const extraModels = models.length - MAX_MODEL_BADGES;
  const version =
    auth?.status === 'signed-in' || auth?.status === 'signed-out' || auth?.status === 'too-old'
      ? auth.version
      : undefined;

  const statusTag =
    auth?.status === 'signed-in' && auth.tier
      ? auth.tier
      : auth
        ? authBadgeLabel(auth.status, t)
        : null;

  return (
    <div className="mb-2.5 rounded-lg border bg-card text-card-foreground">
      <div className="flex items-center gap-3 px-4 py-3">
        <ProviderBrandIcon brand="antigravity" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-sm">{t('settings.agy.cardTitle')}</span>
            {statusTag && (
              <Badge variant={auth?.status === 'signed-in' ? 'secondary' : 'outline'}>
                {statusTag}
              </Badge>
            )}
            {view && !view.enabled && <Badge variant="outline">{t('common.disabled')}</Badge>}
          </div>
          <p className="mt-0.5 truncate font-mono text-muted-foreground text-xs">agy acp</p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {detecting && (
            <RefreshCw aria-hidden="true" className="size-3.5 animate-spin text-muted-foreground" />
          )}
          <Switch
            checked={view?.enabled ?? true}
            disabled={!view}
            aria-label={t('common.enableItem', { name: t('settings.agy.cardTitle') })}
            onCheckedChange={(checked) => void setEnabled(checked)}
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
                disabled={detecting || picking}
                onClick={() => void loadStatus(true)}
              >
                <RefreshCw />
                {detecting ? t('settings.agy.detecting') : t('settings.agy.detect')}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={detecting || picking}
                onClick={() => void pickBinary(false)}
              >
                <FolderOpen />
                {t('settings.agy.pickBinary')}
              </DropdownMenuItem>
              {view?.binarySource === 'custom' && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={detecting || picking}
                    onClick={() => void pickBinary(true)}
                  >
                    <RotateCcw />
                    {t('settings.agy.resetBinary')}
                  </DropdownMenuItem>
                </>
              )}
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
        <div className="space-y-2.5 border-t bg-muted/20 px-4 py-3 text-xs">
          {view && (
            <div className="flex items-center gap-2 text-muted-foreground">
              {version && (
                <span className="min-w-0 truncate">
                  {t('settings.agy.versionOnly', { version })}
                </span>
              )}
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto h-6 shrink-0 px-2 text-xs"
                disabled={detecting || picking}
                onClick={() => void loadStatus(true)}
              >
                <RefreshCw className={detecting ? 'animate-spin' : undefined} />
                {detecting ? t('settings.agy.detecting') : t('settings.agy.detect')}
              </Button>
            </div>
          )}

          {auth?.status === 'signed-out' && (
            <InlineMessage tone="muted">{t('settings.agy.loginHint')}</InlineMessage>
          )}
          {auth?.status === 'too-old' && (
            <InlineMessage tone="error">
              {t('settings.agy.tooOldHint', { min: AGY_MIN_VERSION })}
            </InlineMessage>
          )}
          {auth?.status === 'not-installed' && (
            <InlineMessage tone="muted">{t('settings.agy.notInstalledHint')}</InlineMessage>
          )}
          {auth?.status === 'unknown' && auth.error && (
            <InlineMessage tone="error">{auth.error}</InlineMessage>
          )}

          <div className="flex flex-wrap gap-1.5">
            {models.length === 0 ? (
              <span className="text-muted-foreground">{t('settings.agy.noModelsYet')}</span>
            ) : (
              models.slice(0, MAX_MODEL_BADGES).map((model) => (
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

      {error && (
        <div className="border-t px-4 py-2">
          <InlineMessage tone="error" className="break-all">
            {error}
          </InlineMessage>
        </div>
      )}
    </div>
  );
}
