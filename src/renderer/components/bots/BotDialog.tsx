import { type Bot, normalizeBotName } from '@fynvra/core';
import { type FormEvent, useId, useState } from 'react';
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
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useT } from '@/i18n/I18nProvider';
import { callBots, useBotsStore } from '@/stores/bots';
import { useRolesStore } from '@/stores/roles';
import { useWorkspacesStore } from '@/stores/workspaces';
import { type BotForm, botFormValid, botUpdateInput } from './botView';

/** 新建（bot 为 null）或编辑 Bot：名称、角色、工作区。新建时工作区必选，编辑时可清除 */
export function BotDialog({ bot, onClose }: { bot: Bot | null; onClose: () => void }) {
  const roles = useRolesStore((state) => state.roles);
  const workspaces = useWorkspacesStore((state) => state.workspaces);
  const t = useT();
  const id = useId();
  const creating = bot === null;
  const [form, setForm] = useState<BotForm>(() =>
    bot
      ? { name: bot.name, roleId: bot.roleId, workspaceId: bot.workspaceId ?? '' }
      : {
          name: t('bots.defaultName'),
          roleId: roles[0]?.id ?? '',
          workspaceId: useWorkspacesStore.getState().selectedId ?? workspaces[0]?.id ?? '',
        }
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
        api.create({ name, roleId: form.roleId, workspaceId: form.workspaceId })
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
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t(creating ? 'bots.form.createTitle' : 'bots.form.editTitle')}</DialogTitle>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={(event) => void submit(event)}>
          <Field label={t('bots.form.name')} htmlFor={`${id}-name`} hint={t('bots.form.nameHint')}>
            <Input
              id={`${id}-name`}
              value={form.name}
              maxLength={40}
              disabled={busy}
              onChange={(event) => setForm({ ...form, name: event.target.value })}
            />
          </Field>
          <Field label={t('bots.form.role')} htmlFor={`${id}-role`}>
            <Select
              items={roleItems}
              value={form.roleId}
              disabled={busy}
              onValueChange={(value) => {
                if (typeof value === 'string' && value) setForm({ ...form, roleId: value });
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
                if (typeof value === 'string') setForm({ ...form, workspaceId: value });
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
    </Dialog>
  );
}
