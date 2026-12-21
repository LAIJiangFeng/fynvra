import { isValidRoleId } from '@fynvra/core';
import type {
  RoleInstallPreview,
  RoleInstallStep,
  RoleMarketMcpPreview,
  RoleMarketRoleView,
} from '@shared/types/roleMarket';
import { BookOpen, Loader2, PackagePlus, RefreshCw, Store } from 'lucide-react';
import { type ReactNode, useEffect, useId, useState } from 'react';
import { UseForBotMenu } from '@/components/bots/UseForBotMenu';
import { Markdown } from '@/components/chat/Markdown';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useLocale, useT } from '@/i18n/I18nProvider';
import { useRolesStore } from '@/stores/roles';
import { EmptyState, Field, InlineMessage, SectionHeader } from './common';
import {
  buildRoleInstallInput,
  defaultLocalRoleId,
  mcpDisplayLine,
  roleMarketAction,
  roleMarketNeedsRefresh,
  secretKeysOf,
} from './roleMarketView';

type Status = { tone: 'error' | 'success'; text: string; roleId?: string };
/** 要安装 / 更新的市场角色与版本 */
type Target = { marketId: string; version: string };
/** 要查看说明的市场角色与版本 */
type ReadmeTarget = { marketId: string; name: string; author: string; version: string };

/** 「设置 → 角色 → 市场」：列表、刷新、README、安装 / 更新 */
export function RoleMarketTab() {
  const market = useRolesStore((state) => state.market);
  const marketError = useRolesStore((state) => state.marketError);
  const refreshing = useRolesStore((state) => state.marketRefreshing);
  const loadMarket = useRolesStore((state) => state.loadMarket);
  const refreshMarket = useRolesStore((state) => state.refreshMarket);
  const [readme, setReadme] = useState<ReadmeTarget | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const t = useT();
  const locale = useLocale();

  // 首次进入：先读缓存；已开放且没拉过或超过 5 分钟再刷新（未开放时不发请求）
  useEffect(() => {
    let active = true;
    void (async () => {
      await loadMarket();
      const state = useRolesStore.getState().market;
      if (active && state && roleMarketNeedsRefresh(state, Date.now())) await refreshMarket(false);
    })();
    return () => {
      active = false;
    };
  }, [loadMarket, refreshMarket]);

  return (
    <section>
      <SectionHeader title={t('settings.roles.market.title')}>
        {market?.configured && (
          <span className="text-muted-foreground text-xs">
            {market.fetchedAt
              ? t('settings.roles.market.lastUpdated', {
                  time: new Date(market.fetchedAt).toLocaleString(locale),
                })
              : t('settings.roles.market.neverUpdated')}
          </span>
        )}
        <Button
          size="sm"
          variant="outline"
          disabled={refreshing || market?.configured !== true}
          onClick={() => void refreshMarket(true)}
        >
          {refreshing ? <Loader2 className="animate-spin" /> : <RefreshCw />}
          {t('settings.roles.market.refresh')}
        </Button>
      </SectionHeader>

      {marketError && (
        <InlineMessage tone="error" className="mb-3 break-all">
          {marketError}
        </InlineMessage>
      )}
      {market?.configured && market.error && (
        <InlineMessage tone="error" className="mb-3 break-all">
          {t('settings.roles.market.refreshFailed', { error: market.error })}
        </InlineMessage>
      )}
      {status && (
        <InlineMessage tone={status.tone} className="mb-3 break-all">
          {status.text}
        </InlineMessage>
      )}
      {status?.roleId && <UseForBotMenu roleId={status.roleId} className="mb-3" />}

      {market === null ? (
        !marketError && (
          <p className="flex items-center justify-center gap-2 py-8 text-muted-foreground text-sm">
            <Loader2 className="size-4 animate-spin" />
            {t('common.loading')}
          </p>
        )
      ) : !market.configured ? (
        <EmptyState
          icon={Store}
          title={t('settings.roles.market.notConfigured')}
          description={t('settings.roles.market.notConfiguredHint')}
        />
      ) : market.roles.length === 0 ? (
        <EmptyState icon={Store} title={t('settings.roles.market.empty')} />
      ) : (
        <ul className="grid gap-3">
          {market.roles.map((role) => (
            <MarketRoleItem
              key={role.id}
              role={role}
              onOpenReadme={(version) =>
                setReadme({ marketId: role.id, name: role.name, author: role.author, version })
              }
              onInstall={(version) => {
                setStatus(null);
                setTarget({ marketId: role.id, version });
              }}
            />
          ))}
        </ul>
      )}

      <RoleReadmeDialog target={readme} onClose={() => setReadme(null)} />
      <RoleInstallDialog target={target} onClose={() => setTarget(null)} onDone={setStatus} />
    </section>
  );
}

function MarketRoleItem({
  role,
  onOpenReadme,
  onInstall,
}: {
  role: RoleMarketRoleView;
  onOpenReadme: (version: string) => void;
  onInstall: (version: string) => void;
}) {
  const t = useT();
  const action = roleMarketAction(role);
  const latest = role.latest;
  return (
    <li className="rounded-lg border px-4 py-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-medium text-sm">{role.name}</h3>
            {role.installed && (
              <Badge variant="outline">{t('settings.roles.market.installed')}</Badge>
            )}
            {role.updateAvailable && <Badge>{t('settings.roles.market.updateAvailable')}</Badge>}
            {role.revoked && (
              <Badge variant="destructive">{t('settings.roles.market.revokedBadge')}</Badge>
            )}
          </div>
          <p className="text-muted-foreground text-xs">
            {t('settings.roles.market.by', { author: role.author })}
            {latest && ` · ${t('settings.roles.market.latest', { version: latest.version })}`}
            {role.installed &&
              ` · ${t('settings.roles.market.installedAs', {
                version: role.installed.version,
                id: role.installed.roleId,
              })}`}
          </p>
          {role.description && <p className="mt-1 text-sm">{role.description}</p>}
          {role.revoked && (
            <InlineMessage tone="error" className="mt-1 break-all">
              {t('settings.roles.market.revoked', { reason: role.revoked.reason })}
            </InlineMessage>
          )}
        </div>
        <div className="flex shrink-0 gap-2">
          {latest?.hasReadme && (
            <Button size="sm" variant="ghost" onClick={() => onOpenReadme(latest.version)}>
              <BookOpen />
              {t('settings.roles.market.readme')}
            </Button>
          )}
          {(action === 'install' || action === 'update') && latest ? (
            <Button size="sm" onClick={() => onInstall(latest.version)}>
              {action === 'install' ? <PackagePlus /> : <RefreshCw />}
              {t(`settings.roles.market.${action}`)}
            </Button>
          ) : (
            <Button size="sm" variant="outline" disabled>
              {t(
                action === 'unavailable'
                  ? 'settings.roles.market.unavailable'
                  : action === 'revoked'
                    ? 'settings.roles.market.revokedBadge'
                    : 'settings.roles.market.installed'
              )}
            </Button>
          )}
        </div>
      </div>
    </li>
  );
}

/** README 只按 Markdown 文本渲染（不放行内嵌 HTML，不加载图片之外的东西） */
function MarketRoleReadme({ marketId, version }: { marketId: string; version: string }) {
  const marketReadme = useRolesStore((state) => state.marketReadme);
  const [result, setResult] = useState<{ text: string } | { error: string } | null>(null);
  const t = useT();

  useEffect(() => {
    let active = true;
    void marketReadme(marketId, version).then((next) => {
      if (active) setResult(next.ok ? { text: next.text } : { error: next.error });
    });
    return () => {
      active = false;
    };
  }, [marketReadme, marketId, version]);

  if (!result) {
    return (
      <p className="flex items-center gap-2 text-muted-foreground text-sm">
        <Loader2 className="size-4 animate-spin" />
        {t('settings.roles.market.readmeLoading')}
      </p>
    );
  }
  if ('error' in result) {
    return (
      <InlineMessage tone="error" className="break-all">
        {result.error}
      </InlineMessage>
    );
  }
  return (
    <div className="rounded-lg border px-4 py-3">
      <Markdown text={result.text} />
    </div>
  );
}

/** 说明弹窗：展示角色最新版本的 README */
function RoleReadmeDialog({
  target,
  onClose,
}: {
  target: ReadmeTarget | null;
  onClose: () => void;
}) {
  // 关闭动画期间沿用上一次的内容，避免弹窗闪成空白
  const [shown, setShown] = useState(target);
  if (target !== null && target !== shown) setShown(target);
  const t = useT();

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-3xl">
        {shown && (
          <div className="grid min-w-0 gap-4">
            <DialogHeader>
              <DialogTitle className="pr-6">{shown.name}</DialogTitle>
              <p className="text-muted-foreground text-xs">
                {t('settings.roles.market.by', { author: shown.author })}
                {` · ${t('settings.roles.market.latest', { version: shown.version })}`}
              </p>
            </DialogHeader>
            <div className="max-h-[70vh] min-w-0 overflow-y-auto pr-1">
              <MarketRoleReadme
                key={`${shown.marketId}@${shown.version}`}
                marketId={shown.marketId}
                version={shown.version}
              />
            </div>
            <DialogFooter>
              <DialogClose render={<Button size="sm" variant="outline" />}>
                {t('common.close')}
              </DialogClose>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** 安装 / 更新对话框：打开后先让 Main 下载并校验，再完整展示角色内容 */
function RoleInstallDialog({
  target,
  onClose,
  onDone,
}: {
  target: Target | null;
  onClose: () => void;
  onDone: (status: Status) => void;
}) {
  // 关闭动画期间沿用上一次的内容，避免弹窗闪成空白
  const [shown, setShown] = useState(target);
  if (target !== null && target !== shown) setShown(target);
  const [busy, setBusy] = useState(false);

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        {shown && (
          <InstallLoader
            key={`${shown.marketId}@${shown.version}`}
            target={shown}
            onBusyChange={setBusy}
            onDone={(status) => {
              onDone(status);
              onClose();
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function InstallLoader({
  target,
  onBusyChange,
  onDone,
}: {
  target: Target;
  onBusyChange: (busy: boolean) => void;
  onDone: (status: Status) => void;
}) {
  const marketPrepare = useRolesStore((state) => state.marketPrepare);
  const [result, setResult] = useState<{ preview: RoleInstallPreview } | { error: string } | null>(
    null
  );
  const t = useT();

  // 下载校验期间允许取消：结果回来时对话框已关就丢弃
  useEffect(() => {
    let active = true;
    void marketPrepare(target.marketId, target.version).then((next) => {
      if (active) setResult(next.ok ? { preview: next.preview } : { error: next.error });
    });
    return () => {
      active = false;
    };
  }, [marketPrepare, target]);

  if (result && 'preview' in result) {
    return <InstallForm preview={result.preview} onBusyChange={onBusyChange} onDone={onDone} />;
  }
  return (
    <div className="grid min-w-0 gap-4">
      <DialogHeader>
        <DialogTitle>
          {t('settings.roles.market.installTitle', {
            name: target.marketId,
            version: target.version,
          })}
        </DialogTitle>
      </DialogHeader>
      {result ? (
        <InlineMessage tone="error" className="break-all">
          {t('settings.roles.market.prepareFailed', { error: result.error })}
        </InlineMessage>
      ) : (
        <p className="flex items-center gap-2 text-muted-foreground text-sm">
          <Loader2 className="size-4 animate-spin" />
          {t('settings.roles.market.preparing')}
        </p>
      )}
      <DialogFooter>
        <DialogClose render={<Button size="sm" variant="outline" />}>
          {t('common.cancel')}
        </DialogClose>
      </DialogFooter>
    </div>
  );
}

function InstallForm({
  preview,
  onBusyChange,
  onDone,
}: {
  preview: RoleInstallPreview;
  onBusyChange: (busy: boolean) => void;
  onDone: (status: Status) => void;
}) {
  const roles = useRolesStore((state) => state.roles);
  const marketInstall = useRolesStore((state) => state.marketInstall);
  const [roleId, setRoleId] = useState(() =>
    defaultLocalRoleId(
      preview,
      roles.map((role) => role.id)
    )
  );
  const [secrets, setSecrets] = useState<Record<string, Record<string, string>>>({});
  const [showPrompt, setShowPrompt] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const t = useT();
  const id = useId();
  const update = preview.update;

  const localId = roleId.trim();
  const idError = update
    ? null
    : !isValidRoleId(localId)
      ? t('settings.roles.idInvalid')
      : roles.some((role) => role.id === localId)
        ? t('settings.roles.idTaken', { id: localId })
        : null;

  const stepLabel = (step: RoleInstallStep) => t(`settings.roles.market.steps.${step}`);

  const run = async () => {
    setBusy(true);
    onBusyChange(true);
    setError(null);
    const result = await marketInstall(buildRoleInstallInput(preview, localId, secrets));
    setBusy(false);
    onBusyChange(false);
    if (!result.ok) {
      setError(
        result.step
          ? t('settings.roles.market.failedAt', {
              step: stepLabel(result.step),
              error: result.error,
            })
          : t('settings.roles.market.failed', { error: result.error })
      );
      return;
    }
    onDone({
      tone: 'success',
      roleId: result.role.id,
      text: update
        ? t('settings.roles.market.updatedDone', { name: preview.name, version: preview.version })
        : t('settings.roles.market.installedDone', { name: preview.name, id: result.role.id }),
    });
  };

  const prompt = preview.systemPrompt;
  const longPrompt = prompt.length > 600 || prompt.split('\n').length > 12;

  return (
    <div className="grid min-w-0 gap-4">
      <DialogHeader>
        <DialogTitle>
          {update
            ? t('settings.roles.market.updateTitle', {
                name: preview.name,
                from: update.fromVersion,
                version: preview.version,
              })
            : t('settings.roles.market.installTitle', {
                name: preview.name,
                version: preview.version,
              })}
        </DialogTitle>
      </DialogHeader>

      <p
        role="alert"
        className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 font-medium text-destructive text-sm"
      >
        {update
          ? t('settings.roles.market.overwrite', { id: update.roleId })
          : t('settings.roles.market.risk')}
      </p>

      <div className="grid gap-1 text-sm">
        <p className="text-muted-foreground text-xs">
          {t('settings.roles.market.by', { author: preview.author })}
        </p>
        {preview.description && <p>{preview.description}</p>}
      </div>

      {preview.changelog && (
        <Block title={t('settings.roles.market.changelog')}>
          <p className="whitespace-pre-wrap text-sm">{preview.changelog}</p>
        </Block>
      )}

      <Block title={t('settings.roles.market.systemPrompt')}>
        {prompt ? (
          <>
            <pre
              className={`whitespace-pre-wrap break-words rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs ${
                longPrompt && !showPrompt ? 'max-h-40 overflow-hidden' : ''
              }`}
            >
              {prompt}
            </pre>
            {longPrompt && (
              <Button
                size="sm"
                variant="ghost"
                className="mt-1"
                aria-expanded={showPrompt}
                onClick={() => setShowPrompt((value) => !value)}
              >
                {t(
                  showPrompt
                    ? 'settings.roles.market.hidePrompt'
                    : 'settings.roles.market.showPrompt'
                )}
              </Button>
            )}
          </>
        ) : (
          <p className="text-muted-foreground text-sm">
            {t('settings.roles.market.noSystemPrompt')}
          </p>
        )}
      </Block>

      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-sm">
        <dt className="text-muted-foreground">{t('settings.roles.toolPolicy')}</dt>
        <dd>{t(`settings.roles.toolPolicies.${preview.tools}`)}</dd>
        <dt className="text-muted-foreground">{t('settings.roles.approvalMode')}</dt>
        <dd>{t(`approval.modes.${preview.approvalMode}`)}</dd>
        <dt className="text-muted-foreground">{t('settings.roles.market.model')}</dt>
        <dd className="min-w-0">
          {preview.model ? (
            <>
              <span className="font-mono">{preview.model.modelId}</span>
              {preview.model.thinking && (
                <span className="ml-2 text-muted-foreground">
                  {t('settings.roles.market.thinking', { level: preview.model.thinking })}
                </span>
              )}
              <p className="text-muted-foreground text-xs">
                {t(
                  preview.model.matched
                    ? 'settings.roles.market.modelMatched'
                    : 'settings.roles.market.modelMissing'
                )}
              </p>
            </>
          ) : (
            t('settings.roles.market.noModel')
          )}
        </dd>
      </dl>

      <Block title={t('settings.roles.market.skills')}>
        <PlainList
          items={preview.skills.map((skill) => ({ key: skill.name, content: skill.name }))}
        />
      </Block>

      <Block title={t('settings.roles.market.mcpServers')}>
        {preview.mcpServers.length === 0 ? (
          <p className="text-muted-foreground text-sm">{t('settings.roles.market.none')}</p>
        ) : (
          <ul className="grid gap-2">
            {preview.mcpServers.map((server) => (
              <McpItem
                key={server.name}
                server={server}
                idPrefix={`${id}-${server.name}`}
                values={secrets[server.name] ?? {}}
                disabled={busy}
                onChange={(key, value) =>
                  setSecrets((current) => ({
                    ...current,
                    [server.name]: { ...current[server.name], [key]: value },
                  }))
                }
              />
            ))}
          </ul>
        )}
      </Block>

      <Block title={t('settings.roles.market.plugins')}>
        <PlainList
          items={preview.plugins.map((plugin) => ({
            key: plugin.source,
            content: (
              <>
                <span className="break-all font-mono text-xs">{plugin.source}</span>
                {plugin.reuse && (
                  <span className="ml-2 text-muted-foreground text-xs">
                    {t('settings.roles.market.reuse')}
                  </span>
                )}
              </>
            ),
          }))}
        />
      </Block>

      <Field
        label={t('settings.roles.market.localId')}
        htmlFor={`${id}-role-id`}
        hint={update ? t('settings.roles.market.localIdFixed') : idError}
      >
        <Input
          id={`${id}-role-id`}
          value={update ? update.roleId : roleId}
          readOnly={Boolean(update)}
          disabled={busy || Boolean(update)}
          maxLength={64}
          aria-invalid={idError ? true : undefined}
          className="font-mono"
          onChange={(event) => setRoleId(event.target.value.trim().toLowerCase())}
        />
      </Field>

      {error && (
        <InlineMessage tone="error" className="break-all">
          {error}
        </InlineMessage>
      )}

      <DialogFooter>
        <DialogClose disabled={busy} render={<Button size="sm" variant="outline" />}>
          {t('common.cancel')}
        </DialogClose>
        <Button size="sm" disabled={busy || idError !== null} onClick={() => void run()}>
          {busy && <Loader2 className="animate-spin" />}
          {t(
            busy
              ? update
                ? 'settings.roles.market.updating'
                : 'settings.roles.market.installing'
              : update
                ? 'settings.roles.market.update'
                : 'settings.roles.market.install'
          )}
        </Button>
      </DialogFooter>
    </div>
  );
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h4 className="mb-1.5 font-medium text-sm">{title}</h4>
      {children}
    </section>
  );
}

function PlainList({ items }: { items: { key: string; content: ReactNode }[] }) {
  const t = useT();
  if (items.length === 0) {
    return <p className="text-muted-foreground text-sm">{t('settings.roles.market.none')}</p>;
  }
  return (
    <ul className="list-disc space-y-0.5 pl-5 text-sm">
      {items.map((item) => (
        <li key={item.key}>{item.content}</li>
      ))}
    </ul>
  );
}

/** 一个 MCP：完整命令（或地址）；要新建的逐个键名给密码框，复用的只提示 */
function McpItem({
  server,
  idPrefix,
  values,
  disabled,
  onChange,
}: {
  server: RoleMarketMcpPreview;
  idPrefix: string;
  values: Record<string, string>;
  disabled: boolean;
  onChange: (key: string, value: string) => void;
}) {
  const t = useT();
  const keys = secretKeysOf(server);
  return (
    <li className="grid gap-2 rounded-md border px-3 py-2">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">{server.name}</span>
        <Badge variant="outline">{server.transport}</Badge>
        {server.reuse && (
          <span className="text-muted-foreground text-xs">{t('settings.roles.market.reuse')}</span>
        )}
      </div>
      <code className="break-all rounded bg-muted/40 px-2 py-1 font-mono text-xs">
        {mcpDisplayLine(server)}
      </code>
      {keys.length > 0 && (
        <div className="grid gap-2">
          <span className="text-muted-foreground text-xs">
            {t(
              server.transport === 'stdio'
                ? 'settings.roles.market.envValues'
                : 'settings.roles.market.headerValues'
            )}
          </span>
          {keys.map((key) => (
            <Field
              key={key}
              label={<span className="font-mono">{key}</span>}
              htmlFor={`${idPrefix}-${key}`}
            >
              <Input
                id={`${idPrefix}-${key}`}
                type="password"
                autoComplete="off"
                value={values[key] ?? ''}
                disabled={disabled}
                placeholder={t('settings.roles.market.secretPlaceholder')}
                onChange={(event) => onChange(key, event.target.value)}
              />
            </Field>
          ))}
        </div>
      )}
    </li>
  );
}
