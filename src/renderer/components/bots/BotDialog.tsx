import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_PRESETS,
  type Bot,
  type BotAvatar as BotAvatarValue,
  normalizeBotName,
  resolveBotAvatar,
} from '@fynvra/core';
import type { WorkspaceSummary } from '@shared/types/workspace';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Folder,
  FolderGit2,
  Pencil,
  Plus,
  Search,
  Upload,
} from 'lucide-react';
import {
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
  useId,
  useRef,
  useState,
} from 'react';
import { Field, InlineMessage } from '@/components/settings/common';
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
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { callBots, useBotsStore } from '@/stores/bots';
import { useRolesStore } from '@/stores/roles';
import { useWorkspacesStore } from '@/stores/workspaces';
import { readBotAvatarFile } from './avatarImage';
import { BotAvatar } from './BotAvatar';
import { BotRoleDialog } from './BotRoleDialog';
import {
  type BotForm,
  botFormValid,
  botUpdateInput,
  filterVisibleWorkspaces,
  initialBotWorkspaceId,
  stepBotAvatarPreset,
} from './botView';

const DEFAULT_CREATE_AVATAR: BotAvatarValue = {
  kind: 'preset',
  id: BOT_AVATAR_PRESETS[0],
  color: BOT_AVATAR_COLORS[0],
};

/** 角色下拉末尾「＋ 新建角色…」的哨兵值：含冒号，不可能与合法角色 id 冲突 */
const NEW_ROLE_OPTION = ':new';

/** 新建（bot 为 null）或编辑 Bot：头像、名称、角色、关联项目。新建默认「无（独立）」，内置小助理须绑定真实工作区 */
export function BotDialog({ bot, onClose }: { bot: Bot | null; onClose: () => void }) {
  const roles = useRolesStore((state) => state.roles);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const addingWorkspace = useWorkspacesStore((state) => state.adding);
  const t = useT();
  const id = useId();
  const creating = bot === null;
  const requiresWorkspace = bot?.builtin === true;
  const initialAvatar = bot ? resolveBotAvatar(bot) : DEFAULT_CREATE_AVATAR;
  const initialPresetIndex =
    initialAvatar.kind === 'preset' ? BOT_AVATAR_PRESETS.indexOf(initialAvatar.id) : 0;
  const [form, setForm] = useState<BotForm>(() =>
    bot
      ? {
          name: bot.name,
          roleId: bot.roleId,
          workspaceId: initialBotWorkspaceId(bot, workspaces),
          avatar: initialAvatar,
          groups: bot.groups === true,
        }
      : {
          name: t('bots.defaultName'),
          roleId: roles[0]?.id ?? '',
          workspaceId: '',
          avatar: initialAvatar,
          groups: false,
        }
  );
  const [presetIndex, setPresetIndex] = useState(Math.max(initialPresetIndex, 0));
  const [pickerOpen, setPickerOpen] = useState(false);
  const [roleDialogOpen, setRoleDialogOpen] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const currentAvatar = form.avatar ?? initialAvatar;
  const prevPresetId = BOT_AVATAR_PRESETS[stepBotAvatarPreset(presetIndex, -1)] ?? 'guardian';
  const nextPresetId = BOT_AVATAR_PRESETS[stepBotAvatarPreset(presetIndex, 1)] ?? 'conductor';

  const stepPreset = (delta: -1 | 1) => {
    const nextIndex = stepBotAvatarPreset(presetIndex, delta);
    const nextId = BOT_AVATAR_PRESETS[nextIndex] ?? BOT_AVATAR_PRESETS[0];
    setPresetIndex(nextIndex);
    setAvatarError(null);
    setForm((prev) => ({
      ...prev,
      avatar: { kind: 'preset', id: nextId, color: (prev.avatar ?? initialAvatar).color },
    }));
  };

  const onArrowKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      stepPreset(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      stepPreset(1);
    }
  };

  const selectColor = (color: string) => {
    setForm((prev) => ({
      ...prev,
      avatar: { ...(prev.avatar ?? initialAvatar), color },
    }));
  };

  const onFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    setAvatarError(null);
    const result = await readBotAvatarFile(file);
    if (!result.ok) {
      setAvatarError(
        t(result.reason === 'too-large' ? 'bots.avatar.tooLarge' : 'bots.avatar.readFailed')
      );
      return;
    }
    setForm((prev) => ({
      ...prev,
      avatar: {
        kind: 'image',
        dataUrl: result.dataUrl,
        color: (prev.avatar ?? initialAvatar).color,
      },
    }));
  };

  const roleItems = roles.map((role) => ({ value: role.id, label: role.name }));
  // 引用的角色已被删时仍列出来，免得下拉框显示空白
  if (form.roleId && !roles.some((role) => role.id === form.roleId))
    roleItems.push({ value: form.roleId, label: t('bots.form.missing', { id: form.roleId }) });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const name = normalizeBotName(form.name);
    if (busy || addingWorkspace || !name || !botFormValid(form, requiresWorkspace)) return;
    let result: { ok: boolean; error?: string };
    if (bot) {
      const input = botUpdateInput(bot, form, workspaces);
      if (!input) {
        onClose();
        return;
      }
      setError(null);
      setBusy(true);
      result = await callBots((api) => api.update(input));
    } else {
      setError(null);
      setBusy(true);
      result = await callBots((api) =>
        api.create({
          name,
          roleId: form.roleId,
          workspaceId: form.workspaceId || null,
          ...(form.avatar ? { avatar: form.avatar } : {}),
          ...(form.groups ? { groups: true } : {}),
        })
      );
    }
    setBusy(false);
    if (!result.ok) {
      setError(result.error ?? t('bots.actionFailed'));
      return;
    }
    if (!form.workspaceId) void useWorkspacesStore.getState().refresh();
    void useBotsStore.getState().refresh();
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy && !addingWorkspace && !roleDialogOpen) onClose();
      }}
    >
      <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t(creating ? 'bots.form.createTitle' : 'bots.form.editTitle')}</DialogTitle>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={(event) => void submit(event)}>
          <div className="flex items-start gap-3.5">
            <div className="relative mt-0.5 shrink-0">
              <BotAvatar avatar={currentAvatar} className="size-14 rounded-xl" />
              <button
                type="button"
                disabled={busy}
                aria-label={t('bots.avatar.change')}
                aria-expanded={pickerOpen}
                title={t('bots.avatar.change')}
                onClick={() => setPickerOpen((open) => !open)}
                className="absolute -right-1 -bottom-1 flex size-6 items-center justify-center rounded-full border bg-background text-foreground shadow-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
              >
                <Pencil className="size-3" aria-hidden />
              </button>
            </div>
            <Field
              label={t('bots.form.name')}
              htmlFor={`${id}-name`}
              hint={t('bots.form.nameHint')}
              className="flex-1"
            >
              <Input
                id={`${id}-name`}
                value={form.name}
                maxLength={40}
                disabled={busy}
                onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
              />
            </Field>
          </div>

          {pickerOpen && (
            <section
              aria-label={t('bots.avatar.label')}
              className="grid gap-3 rounded-lg border bg-muted/25 p-3"
            >
              <div className="flex items-center justify-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={busy}
                  aria-label={t('bots.avatar.prev')}
                  onClick={() => stepPreset(-1)}
                  onKeyDown={onArrowKeyDown}
                >
                  <ChevronLeft className="size-4" />
                </Button>
                <button
                  type="button"
                  tabIndex={-1}
                  disabled={busy}
                  aria-label={t('bots.avatar.prev')}
                  onClick={() => stepPreset(-1)}
                  className="rounded-xl outline-none transition-opacity hover:opacity-80 disabled:pointer-events-none"
                >
                  <BotAvatar
                    avatar={{ kind: 'preset', id: prevPresetId, color: currentAvatar.color }}
                    className="size-16 rounded-xl opacity-45"
                  />
                </button>
                <BotAvatar avatar={currentAvatar} className="size-28 rounded-2xl shadow-sm" />
                <button
                  type="button"
                  tabIndex={-1}
                  disabled={busy}
                  aria-label={t('bots.avatar.next')}
                  onClick={() => stepPreset(1)}
                  className="rounded-xl outline-none transition-opacity hover:opacity-80 disabled:pointer-events-none"
                >
                  <BotAvatar
                    avatar={{ kind: 'preset', id: nextPresetId, color: currentAvatar.color }}
                    className="size-16 rounded-xl opacity-45"
                  />
                </button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={busy}
                  aria-label={t('bots.avatar.next')}
                  onClick={() => stepPreset(1)}
                  onKeyDown={onArrowKeyDown}
                >
                  <ChevronRight className="size-4" />
                </Button>
              </div>

              <fieldset className="m-0 min-w-0 border-0 p-0">
                <legend className="sr-only">{t('bots.avatar.color')}</legend>
                <div className="flex flex-wrap items-center justify-center gap-1.5">
                  {BOT_AVATAR_COLORS.map((color) => {
                    const selected = currentAvatar.color.toLowerCase() === color.toLowerCase();
                    return (
                      <button
                        key={color}
                        type="button"
                        disabled={busy}
                        aria-label={t('bots.avatar.colorOption', { color })}
                        aria-pressed={selected}
                        onClick={() => selectColor(color)}
                        className={cn(
                          'size-6 rounded-full transition-transform focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50',
                          selected
                            ? 'ring-2 ring-foreground ring-offset-2 ring-offset-background'
                            : 'border border-black/10 hover:scale-110 dark:border-white/15'
                        )}
                        style={{ backgroundColor: color }}
                      />
                    );
                  })}
                </div>
              </fieldset>

              <div className="grid gap-1.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  className="hidden"
                  onChange={(event) => void onFileChange(event)}
                />
                <div className="flex justify-center">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload />
                    {t('bots.avatar.upload')}
                  </Button>
                </div>
                {avatarError && (
                  <InlineMessage tone="error" className="text-center">
                    {avatarError}
                  </InlineMessage>
                )}
              </div>
            </section>
          )}

          <Field label={t('bots.form.role')} htmlFor={`${id}-role`}>
            <Select
              items={roleItems}
              value={form.roleId}
              disabled={busy}
              onValueChange={(value) => {
                if (value === NEW_ROLE_OPTION) {
                  setRoleDialogOpen(true);
                  return;
                }
                if (typeof value === 'string' && value) {
                  setForm((prev) => ({ ...prev, roleId: value }));
                }
              }}
            >
              <SelectTrigger id={`${id}-role`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {roleItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
                {roleItems.length > 0 && <SelectSeparator />}
                <SelectItem value={NEW_ROLE_OPTION}>{t('bots.form.newRoleOption')}</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field
            label={t('bots.form.workspace')}
            htmlFor={`${id}-workspace`}
            hint={bot?.builtin ? t('bots.dedicatedWorkspace') : undefined}
          >
            <BotWorkspacePicker
              id={`${id}-workspace`}
              workspaces={workspaces}
              value={form.workspaceId}
              builtin={requiresWorkspace}
              disabled={busy}
              adding={addingWorkspace}
              onChange={(workspaceId) => setForm((prev) => ({ ...prev, workspaceId }))}
              onAdd={async () => {
                // 只把新项目填进表单，不在侧栏选中或展开它
                const added = await useWorkspacesStore.getState().add({ select: false });
                if (added) setForm((prev) => ({ ...prev, workspaceId: added.id }));
              }}
            />
          </Field>
          {!bot?.builtin && (
            <div className="grid gap-1.5">
              <div className="flex items-center justify-between gap-3">
                <label htmlFor={`${id}-groups`} className="font-medium text-sm">
                  {t('bots.groupsMention')}
                </label>
                <Switch
                  id={`${id}-groups`}
                  checked={form.groups === true}
                  disabled={busy}
                  onCheckedChange={(groups) => setForm((prev) => ({ ...prev, groups }))}
                />
              </div>
              <p className="text-muted-foreground text-xs">{t('bots.groupsMentionHint')}</p>
            </div>
          )}
          {error && (
            <InlineMessage tone="error" className="break-all">
              {error}
            </InlineMessage>
          )}
          <DialogFooter>
            <DialogClose
              disabled={busy || addingWorkspace}
              render={<Button size="sm" variant="outline" />}
            >
              {t('common.cancel')}
            </DialogClose>
            <Button
              size="sm"
              type="submit"
              disabled={busy || addingWorkspace || !botFormValid(form, requiresWorkspace)}
            >
              {t(creating ? 'bots.form.create' : 'bots.form.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
      {roleDialogOpen && (
        <BotRoleDialog
          onClose={() => setRoleDialogOpen(false)}
          onCreated={(role) => {
            setForm((prev) => ({ ...prev, roleId: role.id }));
          }}
        />
      )}
    </Dialog>
  );
}

/** 关联项目的可搜索下拉：自建 Bot 第一项为「无（独立）」，底部固定「添加项目…」 */
function BotWorkspacePicker({
  id,
  workspaces,
  value,
  builtin,
  disabled,
  adding,
  onChange,
  onAdd,
}: {
  id: string;
  workspaces: readonly WorkspaceSummary[];
  value: string;
  builtin: boolean;
  disabled: boolean;
  adding: boolean;
  onChange: (workspaceId: string) => void;
  onAdd: () => Promise<void>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);

  const visible = filterVisibleWorkspaces(workspaces, query);
  const selected = value ? workspaces.find((item) => !item.hidden && item.id === value) : undefined;
  const missing = value !== '' && !selected;
  const needle = query.trim().toLowerCase();
  const standaloneLabel = t('bots.form.workspaceNone');
  const showStandalone = !builtin && (!needle || standaloneLabel.toLowerCase().includes(needle));
  const showMissing = missing && (!needle || value.toLowerCase().includes(needle));

  const pick = (next: string) => {
    onChange(next);
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setQuery('');
        setOpen(next);
      }}
    >
      <PopoverTrigger
        id={id}
        disabled={disabled || adding}
        render={
          <button
            type="button"
            className="flex h-9 w-full min-w-0 items-center justify-between gap-2 whitespace-nowrap rounded-md border border-input bg-transparent px-3 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30 dark:hover:bg-input/50"
          />
        }
      >
        <span className="min-w-0 truncate text-left">
          {value === '' ? (
            builtin ? (
              <span className="text-muted-foreground">{t('bots.form.workspacePlaceholder')}</span>
            ) : (
              standaloneLabel
            )
          ) : selected ? (
            selected.name
          ) : (
            t('bots.form.missing', { id: value })
          )}
        </span>
        <ChevronDown aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent
        sideOffset={4}
        className="flex w-(--anchor-width) flex-col p-0"
        initialFocus={search}
      >
        <div className="flex shrink-0 items-center gap-2 border-b px-3">
          <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={search}
            value={query}
            aria-label={t('bots.form.workspaceSearch')}
            placeholder={t('bots.form.workspaceSearchPlaceholder')}
            spellCheck={false}
            className="h-9 w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              // 阻止提交外层表单，改为选中第一条匹配项
              event.preventDefault();
              if (showStandalone) pick('');
              else if (visible[0]) pick(visible[0].id);
              else if (showMissing) pick(value);
            }}
          />
        </div>
        <div className="max-h-60 min-h-0 flex-1 overflow-y-auto p-1">
          {showStandalone && (
            <button
              type="button"
              aria-current={value === '' ? 'true' : undefined}
              onClick={() => pick('')}
              className="flex w-full min-w-0 items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent"
            >
              <span className="min-w-0 flex-1 truncate">{standaloneLabel}</span>
              <Check
                aria-hidden
                className={cn('size-4 shrink-0', value === '' ? 'opacity-100' : 'opacity-0')}
              />
            </button>
          )}
          {visible.map((workspace) => {
            const Icon = workspace.vcs === 'none' ? Folder : FolderGit2;
            const active = value === workspace.id;
            return (
              <button
                key={workspace.id}
                type="button"
                title={workspace.displayPath}
                aria-current={active ? 'true' : undefined}
                onClick={() => pick(workspace.id)}
                className="flex w-full min-w-0 items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent"
              >
                <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{workspace.name}</span>
                <Check
                  aria-hidden
                  className={cn('size-4 shrink-0', active ? 'opacity-100' : 'opacity-0')}
                />
              </button>
            );
          })}
          {showMissing && (
            <button
              type="button"
              aria-current="true"
              onClick={() => pick(value)}
              className="flex w-full min-w-0 items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent"
            >
              <span className="min-w-0 flex-1 truncate">
                {t('bots.form.missing', { id: value })}
              </span>
              <Check aria-hidden className="size-4 shrink-0 opacity-100" />
            </button>
          )}
          {!showStandalone && visible.length === 0 && !showMissing && (
            <p className="px-2 py-4 text-center text-muted-foreground text-xs">
              {t('bots.form.workspaceNoMatch')}
            </p>
          )}
        </div>
        <div className="shrink-0 border-t p-1">
          <button
            type="button"
            disabled={disabled || adding}
            onClick={() => {
              setOpen(false);
              void onAdd();
            }}
            className="flex w-full min-w-0 items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-50"
          >
            <Plus aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{t('bots.form.workspaceAdd')}</span>
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
