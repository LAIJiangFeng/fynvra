import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_PRESETS,
  type Bot,
  type BotAvatar as BotAvatarValue,
  normalizeBotName,
  resolveBotAvatar,
} from '@fynvra/core';
import { ChevronLeft, ChevronRight, Pencil, Upload } from 'lucide-react';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { callBots, useBotsStore } from '@/stores/bots';
import { useRolesStore } from '@/stores/roles';
import { useWorkspacesStore } from '@/stores/workspaces';
import { readBotAvatarFile } from './avatarImage';
import { BotAvatar } from './BotAvatar';
import { BotRoleDialog } from './BotRoleDialog';
import { type BotForm, botFormValid, botUpdateInput, stepBotAvatarPreset } from './botView';

const DEFAULT_CREATE_AVATAR: BotAvatarValue = {
  kind: 'preset',
  id: BOT_AVATAR_PRESETS[0],
  color: BOT_AVATAR_COLORS[0],
};

/** 角色下拉末尾「＋ 新建角色…」的哨兵值：含冒号，不可能与合法角色 id 冲突 */
const NEW_ROLE_OPTION = ':new';

/** 新建（bot 为 null）或编辑 Bot：头像、名称、角色、工作区。新建时工作区必选，编辑时可清除 */
export function BotDialog({ bot, onClose }: { bot: Bot | null; onClose: () => void }) {
  const roles = useRolesStore((state) => state.roles);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const t = useT();
  const id = useId();
  const creating = bot === null;
  const initialAvatar = bot ? resolveBotAvatar(bot) : DEFAULT_CREATE_AVATAR;
  const initialPresetIndex =
    initialAvatar.kind === 'preset' ? BOT_AVATAR_PRESETS.indexOf(initialAvatar.id) : 0;
  const [form, setForm] = useState<BotForm>(() =>
    bot
      ? {
          name: bot.name,
          roleId: bot.roleId,
          workspaceId: bot.workspaceId ?? '',
          avatar: initialAvatar,
        }
      : {
          name: t('bots.defaultName'),
          roleId: roles[0]?.id ?? '',
          workspaceId: useWorkspacesStore.getState().selectedId ?? workspaces[0]?.id ?? '',
          avatar: initialAvatar,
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
  // 引用的角色 / 工作区已被删时仍列出来，免得下拉框显示空白
  if (form.roleId && !roles.some((role) => role.id === form.roleId))
    roleItems.push({ value: form.roleId, label: t('bots.form.missing', { id: form.roleId }) });
  const workspaceItems = workspaces.map((workspace) => ({
    value: workspace.id,
    label: workspace.name,
  }));
  if (form.workspaceId && !workspaces.some((workspace) => workspace.id === form.workspaceId))
    workspaceItems.push({
      value: form.workspaceId,
      label: t('bots.form.missing', { id: form.workspaceId }),
    });
  if (!creating) workspaceItems.unshift({ value: '', label: t('bots.form.noWorkspace') });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const name = normalizeBotName(form.name);
    if (busy || !name || !botFormValid(form, creating)) return;
    let result: { ok: boolean; error?: string };
    if (bot) {
      const input = botUpdateInput(bot, form);
      if (!input) {
        onClose();
        return;
      }
      setBusy(true);
      result = await callBots((api) => api.update(input));
    } else {
      setBusy(true);
      result = await callBots((api) =>
        api.create({
          name,
          roleId: form.roleId,
          workspaceId: form.workspaceId,
          ...(form.avatar ? { avatar: form.avatar } : {}),
        })
      );
    }
    setBusy(false);
    if (!result.ok) {
      setError(result.error ?? t('bots.actionFailed'));
      return;
    }
    void useBotsStore.getState().refresh();
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy && !roleDialogOpen) onClose();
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
            <Select
              items={workspaceItems}
              value={form.workspaceId}
              disabled={busy}
              onValueChange={(value) => {
                if (typeof value === 'string') {
                  setForm((prev) => ({ ...prev, workspaceId: value }));
                }
              }}
            >
              <SelectTrigger id={`${id}-workspace`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {workspaceItems.map((item) => (
                  <SelectItem key={item.value || 'none'} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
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
            <Button size="sm" type="submit" disabled={busy || !botFormValid(form, creating)}>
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
