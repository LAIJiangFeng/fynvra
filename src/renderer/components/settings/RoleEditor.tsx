import {
  type BotConfig,
  getBuiltinRole,
  isBuiltinRoleId,
  isValidRoleId,
  parseRole,
  type Role,
} from '@fynvra/core';
import { Copy, Download, RotateCcw, Save, Trash2, Upload } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { roleDescription } from '@/components/chat/roles';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useT } from '@/i18n/I18nProvider';
import { useProvidersStore } from '@/stores/providers';
import { useRolesStore } from '@/stores/roles';
import { Field, InlineMessage } from './common';
import { RoleConfigFields } from './RoleConfigFields';
import { normalizeRoleThinking, withAgyModelOptions, withPiUltraModelOptions } from './roleModel';
import { roleToJson } from './roleTransfer';

export function RoleEditor({
  initial,
  isNew,
  takenIds,
  onDirtyChange,
  onSaved,
  onCopy,
  onRemoved,
  onPublish,
}: {
  initial: Role;
  isNew: boolean;
  /** 已有角色 id（新建时校验重名） */
  takenIds: readonly string[];
  onDirtyChange?: (dirty: boolean) => void;
  onSaved: (role: Role) => void;
  onCopy?: (role: Role) => void;
  onRemoved?: () => void;
  /** 打开发布对话框；对话框在 RolesSettings 里，不随编辑器重建而卸载 */
  onPublish?: (roleId: string) => void;
}) {
  const save = useRolesStore((state) => state.save);
  const remove = useRolesStore((state) => state.remove);
  const modelOptions = useProvidersStore((state) => state.modelOptions);
  const agy = useProvidersStore((state) => state.agy);
  const piUltra = useProvidersStore((state) => state.piUltra);
  const modelOptionsError = useProvidersStore((state) => state.modelOptionsError);
  const loadModelOptions = useProvidersStore((state) => state.loadModelOptions);
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const id = useId();
  const t = useT();
  const builtin = isBuiltinRoleId(initial.id);
  const dirty = isNew || JSON.stringify(draft) !== JSON.stringify(initial);
  const options = withPiUltraModelOptions(
    withAgyModelOptions(modelOptions?.options ?? null, agy),
    piUltra
  );

  // 每个模型可选的思考档位：与新建会话、模型选择器同一份（sessions:model-options）
  useEffect(() => {
    void loadModelOptions();
  }, [loadModelOptions]);

  const update = (next: Role) => {
    setDraft(next);
    setError(null);
    onDirtyChange?.(isNew || JSON.stringify(next) !== JSON.stringify(initial));
  };
  const setText = (key: 'description' | 'systemPrompt', value: string) => {
    const { [key]: _omit, ...rest } = draft;
    update(value === '' ? rest : { ...rest, [key]: value });
  };
  const setConfig = (config: BotConfig) => {
    const {
      systemPrompt: _s,
      model: _m,
      skillIds: _sk,
      instructionFileId: _i,
      mcpServerIds: _mc,
      pluginIds: _pl,
      tools: _t,
      approvalMode: _a,
      ...meta
    } = draft;
    update({ ...meta, ...config });
  };

  const submit = async () => {
    if (saving) return;
    if (isNew && !isValidRoleId(draft.id)) {
      setError(t('settings.roles.idInvalid'));
      return;
    }
    if (isNew && takenIds.includes(draft.id)) {
      setError(t('settings.roles.idTaken', { id: draft.id }));
      return;
    }
    const parsed = parseRole(normalizeRoleThinking(normalize(draft), options));
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setSaving(true);
    const result = await save(parsed.role);
    setSaving(false);
    if (result.ok) onSaved(result.role);
    else setError(result.error);
  };

  const confirmRemove = async () => {
    const result = await remove(initial.id);
    if (result.ok) onRemoved?.();
    else {
      setConfirmingRemove(false);
      setError(result.error);
    }
  };

  return (
    <form
      className="grid min-w-0 gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {builtin && (
        <InlineMessage className="rounded-md border bg-muted/50 px-3 py-2">
          {t('settings.roles.builtinEditable')}
        </InlineMessage>
      )}

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t('settings.roles.name')} htmlFor={`${id}-name`}>
          <Input
            id={`${id}-name`}
            value={draft.name}
            disabled={saving}
            onChange={(event) => update({ ...draft, name: event.target.value })}
          />
        </Field>
        <Field
          label="ID"
          htmlFor={`${id}-role-id`}
          hint={isNew ? t('settings.roles.idHint') : undefined}
        >
          <Input
            id={`${id}-role-id`}
            value={draft.id}
            disabled={!isNew || saving}
            spellCheck={false}
            className="font-mono"
            onChange={(event) => update({ ...draft, id: event.target.value.trim().toLowerCase() })}
          />
        </Field>
      </div>

      <Field label={t('settings.roles.description')} htmlFor={`${id}-description`}>
        <Input
          id={`${id}-description`}
          value={roleDescription(draft, t) ?? ''}
          disabled={saving}
          placeholder={t('settings.roles.descriptionPlaceholder')}
          onChange={(event) => setText('description', event.target.value)}
        />
      </Field>

      <RoleConfigFields
        idPrefix={id}
        value={draft}
        disabled={saving}
        emptyModelLabel={t('settings.roles.followSession')}
        options={options}
        modelOptionsError={modelOptionsError}
        onChange={setConfig}
      />

      {error && <InlineMessage tone="error">{error}</InlineMessage>}

      <div className="flex flex-wrap items-center gap-2 border-t pt-4">
        <Button type="submit" disabled={saving || !dirty}>
          <Save />
          {t(saving ? 'common.saving' : 'common.save')}
        </Button>
        {builtin && (
          <Button
            type="button"
            variant="outline"
            disabled={saving}
            onClick={() => setConfirmingReset(true)}
          >
            <RotateCcw />
            {t('settings.roles.resetDefaults')}
          </Button>
        )}
        {!isNew && (
          <>
            {onCopy && (
              <Button type="button" variant="outline" onClick={() => onCopy(initial)}>
                <Copy />
                {t('settings.roles.copyAsNew')}
              </Button>
            )}
            <Button type="button" variant="outline" onClick={() => downloadRole(initial)}>
              <Download />
              {t('settings.roles.exportJson')}
            </Button>
          </>
        )}
        {!builtin && !isNew && onPublish && (
          <Button
            type="button"
            variant="outline"
            disabled={saving}
            onClick={() => {
              // 发布的是已保存的角色：有未保存的改动时先提示保存
              if (dirty) setError(t('settings.roles.publish.saveFirst'));
              else onPublish?.(initial.id);
            }}
          >
            <Upload />
            {t('settings.roles.publish.action')}
          </Button>
        )}
        {!builtin && !isNew && (
          <div className="ml-auto flex items-center gap-2">
            {confirmingRemove ? (
              <>
                <span className="text-muted-foreground text-xs">
                  {t('settings.roles.confirmDeleteFile', { id: initial.id })}
                </span>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => void confirmRemove()}
                >
                  {t('common.confirmDelete')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setConfirmingRemove(false)}
                >
                  {t('common.cancel')}
                </Button>
              </>
            ) : (
              <Button
                type="button"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={() => setConfirmingRemove(true)}
              >
                <Trash2 />
                {t('common.delete')}
              </Button>
            )}
          </div>
        )}
      </div>
      <Dialog open={confirmingReset} onOpenChange={setConfirmingReset}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('settings.roles.resetTitle')}</DialogTitle>
            <DialogDescription>{t('settings.roles.resetHint')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              size="sm"
              type="button"
              variant="outline"
              onClick={() => setConfirmingReset(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              size="sm"
              type="button"
              onClick={() => {
                const defaults = getBuiltinRole(initial.id);
                if (defaults) update(defaults);
                setConfirmingReset(false);
              }}
            >
              {t('settings.roles.resetDefaults')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </form>
  );
}

/** 保存前去掉只有空白的可选文本，角色文件里不留空字段。 */
function normalize(role: Role): Role {
  const { description, systemPrompt, ...rest } = role;
  return {
    ...rest,
    ...(description?.trim() ? { description } : {}),
    ...(systemPrompt?.trim() ? { systemPrompt } : {}),
  };
}

/** 导出：浏览器下载（Electron 弹出另存为对话框），文件名即角色 id。 */
function downloadRole(role: Role): void {
  const url = URL.createObjectURL(new Blob([roleToJson(role)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${role.id}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
