import { errorMessage } from '@shared/guards';
import type { IpcResult } from '@shared/types/ipc';
import {
  botMemoryScopeId,
  isMemoryCategory,
  MEMORY_CATEGORIES,
  MEMORY_CONTENT_MAX,
  MEMORY_EXPIRE_DAYS_MAX,
  MEMORY_EXPIRE_DAYS_MIN,
  type MemoryCategory,
  type MemoryListView,
  type MemoryView,
  parseBotMemoryScopeId,
} from '@shared/types/memory';
import type { MemoryPreferences } from '@shared/types/settings';
import {
  Brain,
  ChevronLeft,
  ChevronRight,
  Pencil,
  Plus,
  Power,
  PowerOff,
  RotateCcw,
  Save,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { formatRelativeTime } from '@/components/chat/format';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import type { T } from '@/i18n';
import { useT } from '@/i18n/I18nProvider';
import { confirmDialog } from '@/lib/appDialog';
import { cn } from '@/lib/utils';
import { useBotsStore } from '@/stores/bots';
import { useGeneralPreferencesStore } from '@/stores/settings';
import { useWorkspacesStore } from '@/stores/workspaces';
import {
  EmptyState,
  Field,
  InlineMessage,
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from './common';
import { groupMemories } from './memoryView';

const memoryApi = window.fynvra.memory;

/** IPC 调用本身抛错也折成 { ok: false } */
async function safely<R extends object>(call: () => Promise<IpcResult<R>>): Promise<IpcResult<R>> {
  try {
    return await call();
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

/** 记忆：开关类设置 + 按工作区管理记忆列表（docs/ARCHITECTURE.md §7.15）；传入 scopeId 时仅内嵌该作用域的记忆列表并隐藏范围选择 */
export function MemorySettings({ scopeId }: { scopeId?: string } = {}) {
  return (
    <div className="grid gap-8">
      {scopeId === undefined && <PreferencesSection />}
      <ListSection scopeId={scopeId} />
    </div>
  );
}

// --- 设置 ---
function PreferencesSection() {
  const memory = useGeneralPreferencesStore((state) => state.memory);
  const update = useGeneralPreferencesStore((state) => state.update);
  const error = useGeneralPreferencesStore((state) => state.error);
  const t = useT();
  const id = useId();
  // 整块写回：Main 对 memory 整块严格校验
  const save = (patch: Partial<MemoryPreferences>) => update({ memory: { ...memory, ...patch } });
  return (
    <SettingsSection title={t('settings.memory.settingsTitle')}>
      <SettingsCard>
        <SettingsRow
          label={t('settings.memory.enabled')}
          description={t('settings.memory.enabledHint')}
          htmlFor={`${id}-enabled`}
          control={
            <Switch
              id={`${id}-enabled`}
              checked={memory.enabled}
              onCheckedChange={(checked) => void save({ enabled: checked })}
            />
          }
        />
        <ExpireDaysRow value={memory.expireDays} onSave={(expireDays) => save({ expireDays })} />
      </SettingsCard>
      {error && (
        <InlineMessage tone="error" className="mt-2">
          {error}
        </InlineMessage>
      )}
    </SettingsSection>
  );
}

function ExpireDaysRow({
  value: saved,
  onSave,
}: {
  value: number;
  onSave: (days: number) => Promise<void>;
}) {
  const [value, setValue] = useState(String(saved));
  const [saving, setSaving] = useState(false);
  const t = useT();
  const id = useId();
  useEffect(() => setValue(String(saved)), [saved]);
  const days = Number(value);
  const valid =
    value.trim() !== '' &&
    Number.isInteger(days) &&
    days >= MEMORY_EXPIRE_DAYS_MIN &&
    days <= MEMORY_EXPIRE_DAYS_MAX;
  return (
    <SettingsRow
      label={t('settings.memory.expireDays')}
      description={t('settings.memory.expireDaysHint')}
      htmlFor={id}
      control={
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!valid || saving) return;
            setSaving(true);
            void onSave(days).finally(() => setSaving(false));
          }}
        >
          <Input
            id={id}
            className="w-28"
            type="number"
            min={MEMORY_EXPIRE_DAYS_MIN}
            max={MEMORY_EXPIRE_DAYS_MAX}
            step="1"
            required
            aria-invalid={!valid}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            disabled={saving}
          />
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={!valid || saving || days === saved}
          >
            <Save />
            {t('common.save')}
          </Button>
        </form>
      }
    />
  );
}

// --- 记忆列表 ---
const MEMORY_PAGE_SIZE = 10;

type Editing = { kind: 'add' } | { kind: 'edit'; memory: MemoryView } | null;

const EMPTY_BOTS: readonly { id: string; name: string }[] = [];

function ListSection({ scopeId }: { scopeId?: string }) {
  const allWorkspaces = useWorkspacesStore((state) => state.workspaces);
  const workspaces = useMemo(
    () => allWorkspaces.filter((workspace) => !workspace.hidden),
    [allWorkspaces]
  );
  const bots = useBotsStore((state) => state.view?.bots) ?? EMPTY_BOTS;
  const selectedId = useWorkspacesStore((state) => state.selectedId);
  const enabled = useGeneralPreferencesStore((state) => state.memory.enabled);
  const t = useT();
  const id = useId();
  const [picked, setPicked] = useState<string | null>(null);
  const [list, setList] = useState<MemoryListView | null>(null);
  const [page, setPage] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const activeWorkspace = useRef<string | null>(null);
  const request = useRef(0);
  const scopeItems = useMemo(
    () => [
      ...workspaces.map((workspace) => ({ value: workspace.id, label: workspace.name })),
      ...bots.map((bot) => ({
        value: botMemoryScopeId(bot.id),
        label: t('settings.memory.botScope', { name: bot.name }),
      })),
    ],
    [workspaces, bots, t]
  );
  // 传入固定作用域时直接使用；否则默认选当前可见工作区，再退回首个作用域
  const workspaceId =
    scopeId ??
    (picked && scopeItems.some((item) => item.value === picked) ? picked : null) ??
    (selectedId && workspaces.some((workspace) => workspace.id === selectedId)
      ? selectedId
      : null) ??
    scopeItems[0]?.value ??
    null;
  const nameOf = useCallback(
    (wid: string) => {
      const botId = parseBotMemoryScopeId(wid);
      if (botId) {
        const bot = bots.find((item) => item.id === botId);
        return bot ? t('settings.memory.botScope', { name: bot.name }) : wid;
      }
      return allWorkspaces.find((workspace) => workspace.id === wid)?.name ?? wid;
    },
    [allWorkspaces, bots, t]
  );

  const load = useCallback(async (wid: string) => {
    // 旧工作区的写操作完成时，不应抢占当前工作区的刷新。
    if (activeWorkspace.current !== wid) return;
    const current = ++request.current;
    const result = await safely(() => memoryApi.list(wid));
    if (current !== request.current) return;
    if (result.ok) {
      setList({ memories: result.memories, sharedWithWorkspaceIds: result.sharedWithWorkspaceIds });
      setError(null);
    } else setError(result.error);
  }, []);

  useLayoutEffect(() => {
    activeWorkspace.current = workspaceId;
    setList(null);
    setPage(1);
    setError(null);
    setEditing(null);
    if (!workspaceId) return;
    void load(workspaceId);
    const unsubscribe = memoryApi.onChanged(({ workspaceIds }) => {
      if (workspaceIds.includes(workspaceId)) void load(workspaceId);
    });
    return () => {
      activeWorkspace.current = null;
      request.current += 1;
      unsubscribe();
    };
  }, [workspaceId, load]);

  /** 写操作：失败显示错误；成功后列表靠 onChanged 刷新，这里也主动重读一次 */
  const run = async (call: () => Promise<IpcResult<object>>): Promise<boolean> => {
    const result = await safely(call);
    if (!result.ok) {
      if (activeWorkspace.current === workspaceId) setError(result.error);
      return false;
    }
    if (workspaceId) void load(workspaceId);
    return true;
  };

  const sharedNames = (list?.sharedWithWorkspaceIds ?? [])
    .map(nameOf)
    .join(t('settings.memory.namesSeparator'));

  const clear = async () => {
    if (!workspaceId) return;
    const ok = await confirmDialog({
      message: t('settings.memory.confirmClear', { name: nameOf(workspaceId) }),
      detail: sharedNames
        ? t('settings.memory.confirmClearShared', { names: sharedNames })
        : t('settings.memory.confirmClearDetail'),
      confirmLabel: t('settings.memory.clear'),
      destructive: true,
    });
    if (ok) await run(() => memoryApi.clear(workspaceId));
  };

  const remove = async (memory: MemoryView) => {
    if (!workspaceId) return;
    const ok = await confirmDialog({
      message: t('settings.memory.confirmDelete'),
      detail: memory.content,
      confirmLabel: t('common.confirmDelete'),
      destructive: true,
    });
    if (ok) await run(() => memoryApi.remove({ workspaceId, id: memory.id }));
  };

  const ordered = groupMemories(list?.memories ?? []).flatMap(({ items }) => items);
  const pages = Math.max(1, Math.ceil(ordered.length / MEMORY_PAGE_SIZE));
  const currentPage = Math.min(page, pages);
  if (page !== currentPage) setPage(currentPage);
  const groups = groupMemories(
    ordered.slice((currentPage - 1) * MEMORY_PAGE_SIZE, currentPage * MEMORY_PAGE_SIZE)
  );

  return (
    <SettingsSection
      title={t('settings.memory.listTitle')}
      actions={
        <>
          {scopeId === undefined && (
            <Select
              items={scopeItems}
              value={workspaceId}
              onValueChange={(next) => {
                if (typeof next === 'string') setPicked(next);
              }}
            >
              <SelectTrigger
                id={`${id}-workspace`}
                aria-label={t('settings.memory.scope')}
                size="sm"
                className="w-48"
              >
                <SelectValue placeholder={t('settings.memory.noWorkspace')} />
              </SelectTrigger>
              <SelectContent>
                {scopeItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={!workspaceId}
            onClick={() => setEditing({ kind: 'add' })}
          >
            <Plus />
            {t('common.add')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!workspaceId || !list || list.memories.length === 0}
            onClick={() => void clear()}
          >
            <Trash2 />
            {t('settings.memory.clear')}
          </Button>
        </>
      }
    >
      <div className="grid gap-3">
        {!enabled && <InlineMessage>{t('settings.memory.disabledNotice')}</InlineMessage>}
        {sharedNames && (
          <InlineMessage>{t('settings.memory.sharedWith', { names: sharedNames })}</InlineMessage>
        )}
        {error && <InlineMessage tone="error">{error}</InlineMessage>}
        {!workspaceId ? (
          <EmptyState icon={Brain} title={t('settings.memory.noWorkspace')} />
        ) : list === null ? (
          !error && <InlineMessage>{t('common.loading')}</InlineMessage>
        ) : groups.length === 0 ? (
          <EmptyState
            icon={Brain}
            title={t('settings.memory.empty')}
            description={t('settings.memory.emptyHint')}
          />
        ) : (
          groups.map(({ category, items }) => (
            <section key={category} aria-label={t(`settings.memory.categories.${category}`)}>
              <h4 className="mb-1.5 font-medium text-muted-foreground text-xs">
                {t(`settings.memory.categories.${category}`)}
              </h4>
              <SettingsCard>
                {items.map((memory) => (
                  <MemoryRow
                    key={memory.id}
                    memory={memory}
                    onEdit={() => setEditing({ kind: 'edit', memory })}
                    onToggle={() =>
                      void run(() =>
                        memoryApi.update({
                          workspaceId: workspaceId,
                          id: memory.id,
                          status: memory.status === 'active' ? 'disabled' : 'active',
                        })
                      )
                    }
                    onRemove={() => void remove(memory)}
                  />
                ))}
              </SettingsCard>
            </section>
          ))
        )}
        {groups.length > 0 && (
          <nav
            className="flex flex-wrap items-center justify-end gap-2"
            aria-label={t('settings.memory.pagination')}
          >
            <Button
              size="icon-sm"
              variant="outline"
              aria-label={t('settings.memory.previousPage')}
              title={t('settings.memory.previousPage')}
              disabled={currentPage === 1}
              onClick={() => setPage(currentPage - 1)}
            >
              <ChevronLeft />
            </Button>
            <span role="status" className="text-muted-foreground text-xs tabular-nums">
              {t('settings.memory.page', { page: currentPage, pages })}
            </span>
            <Button
              size="icon-sm"
              variant="outline"
              aria-label={t('settings.memory.nextPage')}
              title={t('settings.memory.nextPage')}
              disabled={currentPage === pages}
              onClick={() => setPage(currentPage + 1)}
            >
              <ChevronRight />
            </Button>
          </nav>
        )}
      </div>
      {editing && workspaceId && (
        <MemoryDialog
          memory={editing.kind === 'edit' ? editing.memory : null}
          onClose={() => setEditing(null)}
          onSubmit={async (draft) => {
            const result = await safely<object>(() =>
              editing.kind === 'edit'
                ? memoryApi.update({ workspaceId, id: editing.memory.id, ...draft })
                : memoryApi.create({
                    workspaceId,
                    category: draft.category,
                    content: draft.content,
                  })
            );
            if (result.ok) {
              setEditing((current) => (current === editing ? null : current));
              void load(workspaceId);
              return null;
            }
            return result.error;
          }}
        />
      )}
    </SettingsSection>
  );
}

function MemoryRow({
  memory,
  onEdit,
  onToggle,
  onRemove,
}: {
  memory: MemoryView;
  onEdit: () => void;
  onToggle: () => void;
  onRemove: () => void;
}) {
  const t = useT();
  const now = Date.now();
  const origin = [
    memory.sourceTitle && t('settings.memory.origin', { title: memory.sourceTitle }),
    memory.evidence && t('settings.memory.evidence', { text: memory.evidence }),
    memory.files.length > 0 &&
      t('settings.memory.files', { files: memory.files.join(t('settings.memory.namesSeparator')) }),
  ].filter((part): part is string => Boolean(part));
  const times = [
    t('settings.memory.createdAt', { time: formatRelativeTime(memory.createdAt, now, t) }),
    t('settings.memory.updatedAt', { time: formatRelativeTime(memory.updatedAt, now, t) }),
    memory.lastUsedAt !== undefined &&
      t('settings.memory.lastUsedAt', { time: formatRelativeTime(memory.lastUsedAt, now, t) }),
  ].filter((part): part is string => Boolean(part));
  const toggle = toggleAction(memory, t);
  return (
    <div className="flex items-start gap-3 px-4 py-3">
      <div className="grid min-w-0 flex-1 gap-1">
        <details className="group min-w-0">
          <summary
            className="flex cursor-pointer items-start gap-1.5 rounded-sm focus-visible:ring-[3px] focus-visible:ring-ring/50"
            title={t('settings.memory.details')}
          >
            <ChevronRight
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0 text-muted-foreground group-open:rotate-90"
            />
            <span
              className={cn(
                'line-clamp-2 min-w-0 wrap-anywhere whitespace-pre-line text-sm group-open:line-clamp-none group-open:whitespace-pre-wrap',
                memory.status !== 'active' && 'text-muted-foreground'
              )}
            >
              {memory.content}
            </span>
          </summary>
          {origin.length > 0 && (
            <p className="mt-1 wrap-anywhere whitespace-pre-wrap text-muted-foreground text-xs">
              {origin.join('\n')}
            </p>
          )}
          <p className="mt-1 text-muted-foreground text-xs">{times.join(' · ')}</p>
        </details>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Badge variant="outline">{t(`settings.memory.sources.${memory.sourceKind}`)}</Badge>
          {memory.pinned && <Badge variant="outline">{t('settings.memory.pinned')}</Badge>}
          {memory.status === 'disabled' && (
            <Badge variant="secondary" title={memory.disabledReason}>
              {t('settings.memory.statusDisabled')}
            </Badge>
          )}
          {memory.status === 'expired' && (
            <Badge variant="secondary">{t('settings.memory.statusExpired')}</Badge>
          )}
          {memory.flaggedAt !== undefined && (
            <Badge variant="destructive" title={memory.flagNote}>
              {t('settings.memory.flagged')}
            </Badge>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t('common.edit')}
          title={t('common.edit')}
          onClick={onEdit}
        >
          <Pencil />
        </Button>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={toggle.label}
          title={toggle.label}
          onClick={onToggle}
        >
          <toggle.Icon />
        </Button>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t('common.delete')}
          title={t('common.delete')}
          onClick={onRemove}
        >
          <Trash2 />
        </Button>
      </div>
    </div>
  );
}

/** 生效的显示「停用」，停用的显示「启用」，过期的显示「恢复」（都改 status） */
function toggleAction(memory: MemoryView, t: T) {
  if (memory.status === 'active') return { label: t('settings.memory.disable'), Icon: PowerOff };
  if (memory.status === 'expired') return { label: t('settings.memory.restore'), Icon: RotateCcw };
  return { label: t('settings.memory.enable'), Icon: Power };
}

interface MemoryDraft {
  category: MemoryCategory;
  content: string;
  pinned?: boolean;
}

/** 新增（类别 + 内容）或编辑（另有「不过期」）；onSubmit 返回错误文案，null 表示成功 */
function MemoryDialog({
  memory,
  onClose,
  onSubmit,
}: {
  memory: MemoryView | null;
  onClose: () => void;
  onSubmit: (draft: MemoryDraft) => Promise<string | null>;
}) {
  const t = useT();
  const id = useId();
  const [category, setCategory] = useState<MemoryCategory>(memory?.category ?? 'rule');
  const [content, setContent] = useState(memory?.content ?? '');
  const [pinned, setPinned] = useState(memory?.pinned ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const length = content.trim().length;
  const valid = length > 0 && length <= MEMORY_CONTENT_MAX;
  const categoryItems = MEMORY_CATEGORIES.map((value) => ({
    value,
    label: t(`settings.memory.categories.${value}`),
  }));
  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    const failure = await onSubmit({ category, content, ...(memory ? { pinned } : {}) });
    setBusy(false);
    if (failure) setError(failure);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {t(memory ? 'settings.memory.editTitle' : 'settings.memory.addTitle')}
          </DialogTitle>
        </DialogHeader>
        <Field label={t('settings.memory.category')} htmlFor={`${id}-category`}>
          <Select
            items={categoryItems}
            value={category}
            disabled={busy}
            onValueChange={(next) => {
              if (isMemoryCategory(next)) setCategory(next);
            }}
          >
            <SelectTrigger id={`${id}-category`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {categoryItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field
          label={t('settings.memory.content')}
          htmlFor={`${id}-content`}
          hint={t('settings.memory.chars', { count: length, max: MEMORY_CONTENT_MAX })}
        >
          <Textarea
            id={`${id}-content`}
            value={content}
            rows={5}
            maxLength={MEMORY_CONTENT_MAX}
            aria-invalid={length > MEMORY_CONTENT_MAX}
            disabled={busy}
            onChange={(event) => setContent(event.target.value)}
          />
        </Field>
        {memory && (
          <div className="flex items-center justify-between gap-4">
            <label htmlFor={`${id}-pinned`} className="font-medium text-sm">
              {t('settings.memory.pinned')}
            </label>
            <Switch
              id={`${id}-pinned`}
              checked={pinned}
              disabled={busy}
              onCheckedChange={setPinned}
            />
          </div>
        )}
        {error && <InlineMessage tone="error">{error}</InlineMessage>}
        <DialogFooter>
          <Button size="sm" variant="outline" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button size="sm" disabled={!valid || busy} onClick={() => void submit()}>
            {t(busy ? 'common.saving' : 'common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
