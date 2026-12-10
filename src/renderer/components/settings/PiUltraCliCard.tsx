import { errorMessage } from '@shared/guards';
import { PI_ULTRA_MODELS } from '@shared/piUltra/catalog';
import { PI_ULTRA_CLI_PROVIDER_ID, PI_ULTRA_MIN_VERSION } from '@shared/piUltra/constants';
import type { PiUltraAuthStatus, PiUltraStatusView } from '@shared/piUltra/types';
import { ChevronRight, FolderOpen, MoreHorizontal, RefreshCw, RotateCcw, X } from 'lucide-react';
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

function authBadgeLabel(status: PiUltraAuthStatus, t: ReturnType<typeof useT>): string {
  switch (status) {
    case 'signed-in':
      return t('settings.piUltra.badgeSignedIn');
    case 'signed-out':
      return t('settings.piUltra.badgeSignedOut');
    case 'too-old':
      return t('settings.piUltra.badgeTooOld');
    case 'not-installed':
      return t('settings.piUltra.badgeNotInstalled');
    case 'unknown':
      return t('settings.piUltra.badgeUnknown');
  }
}

/**
 * 「设置 → 模型服务」内的 Google AI Ultra (Pi CLI) 状态管理卡片：
 * 展示本机官方 `pi` CLI 版本与 `google-ai-ultra` 登录态、支持开关、手动刷新/展开自动弹出电脑默认外部浏览器授权与路径覆盖。
 */
export function PiUltraCliCard() {
  const t = useT();
  const [view, setView] = useState<PiUltraStatusView | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [loggingIn, setLoggingIn] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(
    async (
      options: { refresh?: boolean; clearError?: boolean; autoLogin?: boolean } = {}
    ): Promise<PiUltraStatusView | null> => {
      const { refresh = false, clearError = refresh, autoLogin = false } = options;
      if (refresh) setDetecting(true);
      if (clearError) setError(null);
      try {
        const result = await window.fynvra.piUltra.status(
          refresh ? { refresh: true, ...(autoLogin ? { autoLogin: true } : {}) } : undefined
        );
        if (result.ok) {
          setView(result.status);
          if (result.status.status === 'signed-in') {
            setError(null);
          }
          return result.status;
        }
        setError(result.error);
        if (refresh && autoLogin) {
          // 自动拉起外部浏览器失败时回读缓存状态，确保界面同步展示 Main 记录的 loginError
          const fallback = await window.fynvra.piUltra.status();
          if (fallback.ok) setView(fallback.status);
        }
        return null;
      } catch (err) {
        setError(errorMessage(err));
        return null;
      } finally {
        if (refresh) setDetecting(false);
      }
    },
    []
  );

  useEffect(() => {
    void loadStatus();
    return window.fynvra.piUltra.onChanged(() => {
      void loadStatus();
    });
  }, [loadStatus]);

  const startLogin = async () => {
    if (loggingIn) return;
    setLoggingIn(true);
    setError(null);
    try {
      const result = await window.fynvra.piUltra.login();
      if (result.ok) {
        setView(result.status);
      } else {
        setError(result.error);
        await loadStatus();
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoggingIn(false);
    }
  };

  const cancelLogin = async () => {
    setCanceling(true);
    setError(null);
    try {
      const result = await window.fynvra.piUltra.cancelLogin();
      if (result.ok) {
        setView(result.status);
      } else {
        setError(result.error);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setCanceling(false);
    }
  };

  const setEnabled = async (enabled: boolean) => {
    setError(null);
    try {
      const result = await window.fynvra.settings.update({ piUltraEnabled: enabled });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      const latest = await loadStatus({ clearError: true });
      const nextStatus = latest?.status ?? view?.status;
      // 用户主动开启未登录卡片开关时直接弹出电脑默认外部浏览器完成授权
      if (enabled && nextStatus === 'signed-out' && !latest?.loginInProgress) {
        void startLogin();
      }
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const pickBinary = async (reset = false) => {
    setPicking(true);
    setError(null);
    try {
      const result = await window.fynvra.piUltra.pickBinary(reset ? { reset: true } : undefined);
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

  const status = view?.status;
  const loginInProgress = view?.loginInProgress === true;
  const displayModels = view?.models.length ? view.models : PI_ULTRA_MODELS;
  const footerError =
    error && error !== view?.loginError ? error : !expanded ? view?.loginError : undefined;

  const toggleExpanded = () => {
    const nextExpanded = !expanded;
    setExpanded(nextExpanded);
    // 展开已启用且未登录的卡片时，自动弹出电脑默认外部浏览器完成授权
    if (
      nextExpanded &&
      view?.enabled !== false &&
      status === 'signed-out' &&
      !loginInProgress &&
      !loggingIn
    ) {
      void startLogin();
    }
  };

  return (
    <div className="mb-2.5 rounded-lg border bg-card text-card-foreground">
      <div className="flex items-center gap-3 px-4 py-3">
        <ProviderBrandIcon brand="gemini" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-sm">{t('settings.piUltra.cardTitle')}</span>
            {status && (
              <Badge variant={status === 'signed-in' ? 'secondary' : 'outline'}>
                {authBadgeLabel(status, t)}
              </Badge>
            )}
            {view && !view.enabled && <Badge variant="outline">{t('common.disabled')}</Badge>}
          </div>
          <p className="mt-0.5 truncate font-mono text-muted-foreground text-xs">
            pi --mode rpc · {PI_ULTRA_CLI_PROVIDER_ID}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {(detecting || loggingIn || loginInProgress) && (
            <RefreshCw aria-hidden="true" className="size-3.5 animate-spin text-muted-foreground" />
          )}
          <Switch
            checked={view?.enabled ?? true}
            disabled={!view}
            aria-label={t('common.enableItem', { name: t('settings.piUltra.cardTitle') })}
            onCheckedChange={(checked) => void setEnabled(checked)}
          />
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t('settings.piUltra.moreActions')}
                />
              }
            >
              <MoreHorizontal className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                disabled={detecting || picking || loggingIn}
                onClick={() =>
                  void loadStatus({ refresh: true, clearError: true, autoLogin: true })
                }
              >
                <RefreshCw />
                {detecting ? t('settings.piUltra.detecting') : t('settings.piUltra.detect')}
              </DropdownMenuItem>
              {loginInProgress && (
                <DropdownMenuItem disabled={canceling} onClick={() => void cancelLogin()}>
                  <X />
                  {t('settings.piUltra.cancelLoginAction')}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                disabled={detecting || picking || loginInProgress || loggingIn}
                onClick={() => void pickBinary(false)}
              >
                <FolderOpen />
                {t('settings.piUltra.pickBinary')}
              </DropdownMenuItem>
              {view?.binarySource === 'custom' && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={detecting || picking || loginInProgress || loggingIn}
                    onClick={() => void pickBinary(true)}
                  >
                    <RotateCcw />
                    {t('settings.piUltra.resetBinary')}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-expanded={expanded}
            aria-label={t('settings.piUltra.toggleDetails')}
            onClick={toggleExpanded}
          >
            <ChevronRight className={cn('size-4 transition-transform', expanded && 'rotate-90')} />
          </Button>
        </div>
      </div>

      {expanded && (
        <div className="space-y-2.5 border-t bg-muted/20 px-4 py-3 text-xs">
          {view && (
            <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
              {view.version && (
                <span className="min-w-0 truncate font-mono">
                  {t('settings.piUltra.versionOnly', { version: view.version })}
                </span>
              )}
              {view.resolvedBinaryPath && (
                <span className="min-w-0 truncate text-[11px]" title={view.resolvedBinaryPath}>
                  {view.resolvedBinaryPath}
                </span>
              )}
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto h-6 shrink-0 px-2 text-xs"
                disabled={detecting || picking || loggingIn}
                onClick={() =>
                  void loadStatus({ refresh: true, clearError: true, autoLogin: true })
                }
              >
                <RefreshCw className={detecting ? 'animate-spin' : undefined} />
                {detecting ? t('settings.piUltra.detecting') : t('settings.piUltra.detect')}
              </Button>
            </div>
          )}

          {loginInProgress ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background/60 px-2.5 py-2">
              <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                <RefreshCw aria-hidden="true" className="size-3 shrink-0 animate-spin" />
                <span>{t('settings.piUltra.loginWaitingHint')}</span>
              </span>
              <Button
                size="sm"
                variant="ghost"
                className="h-6 shrink-0 px-2 text-xs"
                disabled={canceling}
                onClick={() => void cancelLogin()}
              >
                {t('settings.piUltra.cancelLogin')}
              </Button>
            </div>
          ) : (
            status === 'signed-out' && (
              <InlineMessage tone="muted">{t('settings.piUltra.loginHint')}</InlineMessage>
            )
          )}
          {view?.loginError && (
            <InlineMessage tone="error" className="break-all">
              {view.loginError}
            </InlineMessage>
          )}
          {status === 'too-old' && (
            <InlineMessage tone="error">
              {t('settings.piUltra.tooOldHint', { min: PI_ULTRA_MIN_VERSION })}
            </InlineMessage>
          )}
          {status === 'not-installed' && (
            <InlineMessage tone="muted">
              {t('settings.piUltra.notInstalledHint', { min: PI_ULTRA_MIN_VERSION })}
            </InlineMessage>
          )}
          {status === 'unknown' && view?.error && (
            <InlineMessage tone="error" className="break-all">
              {view.error}
            </InlineMessage>
          )}

          <div className="flex flex-wrap gap-1.5">
            {displayModels.map((model) => (
              <Badge
                key={model.id}
                variant="outline"
                className="max-w-full"
                title={`${model.name} · ${model.id} (${model.thinkingLevels.join(' / ')})`}
              >
                <span className="truncate">{model.name}</span>
              </Badge>
            ))}
          </div>

          <p className="text-muted-foreground leading-relaxed">
            {t('settings.piUltra.quotaNotice')}
          </p>
        </div>
      )}

      {footerError && (
        <div className="border-t px-4 py-2">
          <InlineMessage tone="error" className="break-all">
            {footerError}
          </InlineMessage>
        </div>
      )}
    </div>
  );
}
