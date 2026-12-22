import { type Bot, type BotConfig, botConfigFromRole, parseBotConfig } from '@fynvra/core';
import { Save } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useT } from '@/i18n/I18nProvider';
import { callBots, useBotsStore } from '@/stores/bots';
import { useProvidersStore } from '@/stores/providers';
import { useRolesStore } from '@/stores/roles';
import { InlineMessage } from './common';
import { RoleConfigFields } from './RoleConfigFields';
import { normalizeRoleThinking, withAgyModelOptions, withPiUltraModelOptions } from './roleModel';

/** 规范化一份 BotConfig：确保三个列表都有、去掉仅含空白的 systemPrompt，便于脏检查和保存一致。 */
function cleanConfig(config: BotConfig): BotConfig {
  const {
    systemPrompt,
    model,
    skillIds,
    instructionFileId,
    mcpServerIds,
    pluginIds,
    tools,
    approvalMode,
  } = config;
  return {
    ...(systemPrompt?.trim() ? { systemPrompt } : {}),
    ...(model
      ? {
          model: {
            providerId: model.providerId,
            modelId: model.modelId,
            ...(model.thinking ? { thinking: model.thinking } : {}),
          },
        }
      : {}),
    skillIds: [...(skillIds ?? [])],
    ...(instructionFileId !== undefined ? { instructionFileId } : {}),
    mcpServerIds: [...(mcpServerIds ?? [])],
    pluginIds: [...(pluginIds ?? [])],
    tools,
    approvalMode,
  };
}

/** 「设置 → Bots → 配置」页签：独立编辑 Bot 的提示词、模型、工具、审批、指令与扩展 */
export function BotConfigEditor({
  bot,
  defaultModelName,
  onDirtyChange,
}: {
  bot: Bot;
  /** `bots:model-info` 在来源为默认时给出的默认模型名；取不到时未选模型只展示「默认」 */
  defaultModelName?: string;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const roles = useRolesStore((state) => state.roles);
  const modelOptions = useProvidersStore((state) => state.modelOptions);
  const agy = useProvidersStore((state) => state.agy);
  const piUltra = useProvidersStore((state) => state.piUltra);
  const modelOptionsError = useProvidersStore((state) => state.modelOptionsError);
  const loadModelOptions = useProvidersStore((state) => state.loadModelOptions);
  const t = useT();
  const idPrefix = useId();

  const initial = cleanConfig(bot.config);
  const initialJson = JSON.stringify(initial);
  const [draft, setDraft] = useState<BotConfig>(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prevInitialJson = useRef(initialJson);

  const options = withPiUltraModelOptions(
    withAgyModelOptions(modelOptions?.options ?? null, agy),
    piUltra
  );
  const dirty = JSON.stringify(cleanConfig(draft)) !== initialJson;

  useEffect(() => {
    void loadModelOptions();
  }, [loadModelOptions]);

  useEffect(() => {
    if (prevInitialJson.current === initialJson) return;
    const wasClean = JSON.stringify(cleanConfig(draft)) === prevInitialJson.current;
    prevInitialJson.current = initialJson;
    if (wasClean) {
      setDraft(initial);
      onDirtyChange?.(false);
    }
  }, [initialJson, initial, draft, onDirtyChange]);

  const updateDraft = (next: BotConfig) => {
    setDraft(next);
    setError(null);
    onDirtyChange?.(JSON.stringify(cleanConfig(next)) !== initialJson);
  };

  const submit = async () => {
    if (saving) return;
    const parsed = parseBotConfig(normalizeRoleThinking(cleanConfig(draft), options), true);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setSaving(true);
    const result = await callBots((api) => api.update({ id: bot.id, config: parsed.config }));
    setSaving(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setDraft(cleanConfig(result.bot.config));
    setError(null);
    onDirtyChange?.(false);
    await useBotsStore.getState().refresh();
  };

  const roleItems = roles.map((role) => ({ value: role.id, label: role.name }));
  const emptyModelLabel = defaultModelName
    ? t('bots.settings.modelDefaultOption', { model: defaultModelName })
    : t('common.default');

  return (
    <form
      className="grid min-w-0 gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="flex items-center justify-end">
        <Select
          items={roleItems}
          value={null}
          disabled={saving || roleItems.length === 0}
          onValueChange={(roleId) => {
            const picked = roles.find((role) => role.id === roleId);
            if (!picked) return;
            updateDraft(cleanConfig(botConfigFromRole(picked)));
          }}
        >
          <SelectTrigger className="w-52" aria-label={t('bots.settings.copyFromRole')}>
            <SelectValue placeholder={t('bots.settings.copyFromRole')} />
          </SelectTrigger>
          <SelectContent>
            {roles.map((role) => (
              <SelectItem key={role.id} value={role.id}>
                {role.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <RoleConfigFields
        idPrefix={idPrefix}
        value={draft}
        disabled={saving}
        emptyModelLabel={emptyModelLabel}
        emptyThinkingLabel={t('common.default')}
        options={options}
        modelOptionsError={modelOptionsError}
        onChange={updateDraft}
      />

      {error && <InlineMessage tone="error">{error}</InlineMessage>}

      <div className="flex flex-wrap items-center gap-2 border-t pt-4">
        <Button type="submit" disabled={saving || !dirty}>
          <Save />
          {t(saving ? 'common.saving' : 'common.save')}
        </Button>
      </div>
    </form>
  );
}
