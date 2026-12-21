import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '@base-ui/react/radio-group';
import {
  nextRoleVersion,
  type RolePublishCheck,
  type RolePublishIssue,
  type RolePublishPreview,
  type RolePublishStep,
  rolePublishVersionError,
} from '@shared/types/roleMarket';
import { GitPullRequest, Loader2 } from 'lucide-react';
import { type ReactNode, useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import type { T } from '@/i18n';
import { useT } from '@/i18n/I18nProvider';
import { useRolesStore } from '@/stores/roles';
import { Field, InlineMessage } from './common';
import { formatPublishSize, mcpDisplayLine } from './roleMarketView';

/** 发布对话框：先做可发布检查，通过后填版本与更新说明、确认上传内容，再提交 PR */
export function RolePublishDialog({
  roleId,
  open,
  onClose,
}: {
  roleId: string;
  open: boolean;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        {open && <PublishLoader roleId={roleId} onBusyChange={setBusy} />}
      </DialogContent>
    </Dialog>
  );
}

function PublishLoader({
  roleId,
  onBusyChange,
}: {
  roleId: string;
  onBusyChange: (busy: boolean) => void;
}) {
  const marketPublishCheck = useRolesStore((state) => state.marketPublishCheck);
  const [result, setResult] = useState<{ check: RolePublishCheck } | { error: string } | null>(
    null
  );
  const t = useT();

  useEffect(() => {
    let active = true;
    void marketPublishCheck(roleId).then((next) => {
      if (active) setResult(next.ok ? { check: next.check } : { error: next.error });
    });
    return () => {
      active = false;
    };
  }, [marketPublishCheck, roleId]);

  const check = result && 'check' in result ? result.check : null;
  if (check?.preview && check.digest && check.issues.length === 0) {
    return (
      <PublishForm
        roleId={roleId}
        check={check}
        preview={check.preview}
        digest={check.digest}
        onBusyChange={onBusyChange}
      />
    );
  }
  return (
    <div className="grid min-w-0 gap-4">
      <DialogHeader>
        <DialogTitle>
          {t('settings.roles.publish.title', { name: check?.name ?? roleId })}
        </DialogTitle>
      </DialogHeader>
      {result === null ? (
        <p className="flex items-center gap-2 text-muted-foreground text-sm">
          <Loader2 className="size-4 animate-spin" />
          {t('settings.roles.publish.checking')}
        </p>
      ) : 'error' in result ? (
        <InlineMessage tone="error" className="break-all">
          {result.error}
        </InlineMessage>
      ) : (
        <IssueList issues={result.check.issues} />
      )}
      <DialogFooter>
        <DialogClose render={<Button size="sm" variant="outline" />}>
          {t('common.close')}
        </DialogClose>
      </DialogFooter>
    </div>
  );
}

/** 一条失败项的本地化文案：按错误码选文案，ref / detail 填进去 */
export function publishIssueText(issue: RolePublishIssue, t: T): string {
  return t(`settings.roles.publish.issues.${issue.code}`, {
    ref: issue.ref ?? '',
    detail: issue.detail ?? '',
  });
}

function IssueList({ issues }: { issues: readonly RolePublishIssue[] }) {
  const t = useT();
  return (
    <div className="grid gap-2" role="alert">
      <p className="font-medium text-destructive text-sm">
        {t('settings.roles.publish.notPublishable', { count: issues.length })}
      </p>
      <ul className="list-disc space-y-1 pl-5 text-sm">
        {issues.map((issue, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 失败项没有稳定 id，列表只读
          <li key={index} className="break-all">
            {publishIssueText(issue, t)}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 单选「作为新角色发布」的值；市场 id 不会以双下划线开头，不会冲突 */
const NEW_ROLE_CHOICE = '__new__';

function PublishForm({
  roleId,
  check,
  preview,
  digest,
  onBusyChange,
}: {
  roleId: string;
  check: RolePublishCheck;
  preview: RolePublishPreview;
  /** 可发布检查的摘要，原样传回 Main 比对 */
  digest: string;
  onBusyChange: (busy: boolean) => void;
}) {
  const marketPublish = useRolesStore((state) => state.marketPublish);
  const market = check.market;
  const matches = !market ? (check.sameNameMarket ?? []) : [];
  const hasSameName = matches.length > 0;
  const [asNew, setAsNew] = useState(false);
  // 本机未关联但市场已有同名角色时默认选中第一个同名条目
  const [selectedLink, setSelectedLink] = useState<string>(() => matches[0]?.id ?? NEW_ROLE_CHOICE);
  const linked = hasSameName ? matches.find((item) => item.id === selectedLink) : undefined;
  const previous = market ? (!asNew ? market.version : undefined) : linked?.version;
  const [version, setVersion] = useState(() =>
    nextRoleVersion(market?.version ?? matches[0]?.version)
  );
  const [changelog, setChangelog] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; issues: RolePublishIssue[] } | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const t = useT();
  const id = useId();

  const trimmed = version.trim();
  const versionError = rolePublishVersionError(trimmed, previous);
  const versionHint =
    versionError === 'invalid'
      ? t('settings.roles.publish.versionInvalid')
      : versionError === 'notNewer'
        ? t('settings.roles.publish.versionNotNewer', { version: previous ?? '' })
        : undefined;
  const stepLabel = (step: RolePublishStep) => t(`settings.roles.publish.steps.${step}`);
  const effectiveMarketId = market ? (!asNew ? market.id : undefined) : linked?.id;

  const submit = async () => {
    setBusy(true);
    onBusyChange(true);
    setError(null);
    const result = await marketPublish({
      roleId,
      version: trimmed,
      changelog,
      asNew: market ? asNew : hasSameName ? linked === undefined : false,
      ...(linked ? { linkMarketId: linked.id } : {}),
      digest,
    });
    setBusy(false);
    onBusyChange(false);
    if (result.ok) {
      setUrl(result.url);
      setWarning(result.warning ?? null);
      return;
    }
    setError({
      text: result.step
        ? t('settings.roles.publish.failedAt', {
            step: stepLabel(result.step),
            error: result.error,
          })
        : t('settings.roles.publish.failed', { error: result.error }),
      issues: result.issues ?? [],
    });
  };

  if (url) {
    return (
      <div className="grid min-w-0 gap-4">
        <DialogHeader>
          <DialogTitle>{t('settings.roles.publish.doneTitle')}</DialogTitle>
          <DialogDescription>{t('settings.roles.publish.doneHint')}</DialogDescription>
        </DialogHeader>
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1.5 break-all text-sky-700 text-sm hover:underline dark:text-sky-300"
        >
          <GitPullRequest className="size-4 shrink-0" />
          {url}
        </a>
        {warning && <InlineMessage tone="error">{warning}</InlineMessage>}
        <DialogFooter>
          <DialogClose render={<Button size="sm" />}>{t('common.close')}</DialogClose>
        </DialogFooter>
      </div>
    );
  }

  return (
    <div className="grid min-w-0 gap-4">
      <DialogHeader>
        <DialogTitle>{t('settings.roles.publish.title', { name: check.name })}</DialogTitle>
        <DialogDescription>{t('settings.roles.publish.hint')}</DialogDescription>
      </DialogHeader>

      {!check.repositoryConfigured && (
        <InlineMessage tone="error">{t('settings.roles.publish.notConfigured')}</InlineMessage>
      )}

      {hasSameName && (
        <div className="grid gap-1.5 text-sm">
          <span className="font-medium">{t('settings.roles.publish.targetLabel')}</span>
          <RadioGroup
            aria-label={t('settings.roles.publish.targetLabel')}
            value={selectedLink}
            disabled={busy}
            onValueChange={(value) => {
              if (typeof value !== 'string') return;
              setSelectedLink(value);
              const nextMatch = matches.find((item) => item.id === value);
              setVersion(nextRoleVersion(nextMatch?.version));
            }}
            className="grid gap-1.5"
          >
            {matches.map((item) => (
              <PublishTargetOption
                key={item.id}
                value={item.id}
                label={t('settings.roles.publish.asLinkOption', {
                  name: item.name,
                  id: item.id,
                  version: item.version,
                })}
              />
            ))}
            <PublishTargetOption
              value={NEW_ROLE_CHOICE}
              label={t('settings.roles.publish.asNewOption')}
            />
          </RadioGroup>
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label={t('settings.roles.publish.version')}
          htmlFor={`${id}-version`}
          hint={versionHint}
        >
          <Input
            id={`${id}-version`}
            value={version}
            disabled={busy}
            spellCheck={false}
            className="font-mono"
            onChange={(event) => setVersion(event.target.value)}
          />
        </Field>
        <div className="grid content-start gap-1.5 text-sm">
          <span className="font-medium">{t('settings.roles.publish.marketId')}</span>
          <span className="break-all font-mono text-xs">
            {effectiveMarketId ?? t('settings.roles.publish.newId')}
          </span>
          {market && (
            <label htmlFor={`${id}-as-new`} className="flex items-center gap-2 text-sm">
              <Checkbox
                id={`${id}-as-new`}
                checked={asNew}
                disabled={busy}
                onCheckedChange={(checked) => {
                  setAsNew(checked);
                  setVersion(nextRoleVersion(checked ? undefined : market.version));
                }}
              />
              {t('settings.roles.publish.asNew')}
            </label>
          )}
        </div>
      </div>

      <Field label={t('settings.roles.publish.changelog')} htmlFor={`${id}-changelog`}>
        <Textarea
          id={`${id}-changelog`}
          rows={3}
          maxLength={2000}
          value={changelog}
          disabled={busy}
          placeholder={t('settings.roles.publish.changelogPlaceholder')}
          onChange={(event) => setChangelog(event.target.value)}
        />
      </Field>

      <PublishPreview preview={preview} />

      <label htmlFor={`${id}-confirm`} className="flex items-start gap-2 text-sm">
        <Checkbox
          id={`${id}-confirm`}
          className="mt-0.5"
          checked={confirmed}
          disabled={busy}
          onCheckedChange={(checked) => setConfirmed(checked)}
        />
        {t('settings.roles.publish.confirm')}
      </label>

      {error && (
        <InlineMessage tone="error" className="break-all">
          {error.text}
        </InlineMessage>
      )}
      {error && error.issues.length > 0 && <IssueList issues={error.issues} />}
      {busy && (
        <p className="flex items-center gap-2 text-muted-foreground text-sm" role="status">
          <Loader2 className="size-4 animate-spin" />
          {t('settings.roles.publish.submitting')}
        </p>
      )}

      <DialogFooter>
        <DialogClose disabled={busy} render={<Button size="sm" variant="outline" />}>
          {t('common.cancel')}
        </DialogClose>
        <Button
          size="sm"
          disabled={busy || !confirmed || versionError !== null || !check.repositoryConfigured}
          onClick={() => void submit()}
        >
          <GitPullRequest />
          {t('settings.roles.publish.submit')}
        </Button>
      </DialogFooter>
    </div>
  );
}

function PublishTargetOption({ value, label }: { value: string; label: string }) {
  return (
    <Radio.Root
      value={value}
      className="group flex cursor-pointer select-none items-start gap-2.5 rounded-md border px-3 py-2 text-left text-sm outline-none transition-colors hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-[checked]:border-primary/60 data-[checked]:bg-accent"
    >
      <span
        aria-hidden
        className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border border-input group-data-[checked]:border-primary"
      >
        <Radio.Indicator className="size-2 rounded-full bg-primary" />
      </span>
      <span className="min-w-0 flex-1 break-all leading-snug">{label}</span>
    </Radio.Root>
  );
}

/** 即将上传的内容：文件与总大小、每个 MCP 的完整命令或地址、插件来源、工具策略与审批档位 */
function PublishPreview({ preview }: { preview: RolePublishPreview }) {
  const t = useT();
  return (
    <div className="grid gap-4">
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-sm">
        <dt className="text-muted-foreground">{t('settings.roles.approvalMode')}</dt>
        <dd>{t(`approval.modes.${preview.approvalMode}`)}</dd>
        <dt className="text-muted-foreground">{t('settings.roles.toolPolicy')}</dt>
        <dd>{t(`settings.roles.toolPolicies.${preview.tools}`)}</dd>
        <dt className="text-muted-foreground">{t('settings.roles.model')}</dt>
        <dd className="min-w-0 break-all">
          {preview.model ? (
            <span className="font-mono">
              {preview.model.modelId}
              {preview.model.thinking ? ` · ${preview.model.thinking}` : ''}
            </span>
          ) : (
            t('settings.roles.followSession')
          )}
        </dd>
      </dl>
      {preview.instructionFileDropped && (
        <InlineMessage>{t('settings.roles.publish.instructionDropped')}</InlineMessage>
      )}

      <Section title={t('settings.roles.market.mcpServers')}>
        {preview.mcpServers.length === 0 ? (
          <None />
        ) : (
          <ul className="grid gap-1.5">
            {preview.mcpServers.map((server) => {
              const keys = server.transport === 'stdio' ? server.envKeys : server.headerKeys;
              return (
                <li key={server.name} className="text-sm">
                  <span className="font-medium">{server.name}</span>
                  <code className="mt-0.5 block whitespace-pre-wrap break-all rounded-md border bg-muted/40 px-2 py-1 font-mono text-xs">
                    {mcpDisplayLine({ ...server, reuse: false })}
                  </code>
                  {keys.length > 0 && (
                    <span className="text-muted-foreground text-xs">
                      {t('settings.roles.publish.keysOnly', { keys: keys.join(', ') })}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      <Section title={t('settings.roles.market.plugins')}>
        {preview.plugins.length === 0 ? (
          <None />
        ) : (
          <ul className="list-disc space-y-0.5 pl-5 font-mono text-xs">
            {preview.plugins.map((source) => (
              <li key={source} className="break-all">
                {source}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section
        title={t('settings.roles.publish.files', {
          count: preview.files.length,
          size: formatPublishSize(preview.totalSize),
        })}
      >
        <p className="mb-1.5 font-medium text-amber-700 text-xs dark:text-amber-300">
          {t('settings.roles.publish.filesWarning')}
        </p>
        <ul className="max-h-48 overflow-y-auto rounded-md border px-3 py-1.5 font-mono text-xs">
          {preview.files.map((file) => (
            <li key={file.path} className="flex justify-between gap-3">
              <span className="break-all">{file.path}</span>
              <span className="shrink-0 text-muted-foreground">{formatPublishSize(file.size)}</span>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h4 className="mb-1.5 font-medium text-sm">{title}</h4>
      {children}
    </section>
  );
}

function None() {
  const t = useT();
  return <p className="text-muted-foreground text-sm">{t('settings.roles.market.none')}</p>;
}
