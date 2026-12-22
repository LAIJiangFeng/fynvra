import {
  type ApprovalMode,
  type BotConfig,
  isApprovalMode,
  isThinkingLevel,
  isToolPolicy,
  type Role,
  type ToolPolicy,
} from '@fynvra/core';
import type { ModelProviderOption } from '@shared/types/chat';
import { useEffect, useId } from 'react';
import { ThinkingSourceBadge } from '@/components/chat/ModelPicker';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import type { MessageId, T } from '@/i18n';
import { useT } from '@/i18n/I18nProvider';
import { useInstructionsStore } from '@/stores/instructions';
import { useMcpStore } from '@/stores/mcp';
import { usePluginsStore } from '@/stores/plugins';
import { useProvidersStore } from '@/stores/providers';
import { thinkingChoice } from '@/stores/sessions/modelChoice';
import { useSkillsStore } from '@/stores/skills';
import { Field } from './common';
import {
  type RoleThinking,
  roleModelProviders,
  roleThinking,
  thinkingOptions,
  withRoleModel,
} from './roleModel';
import { maskSecrets } from './secretMask';

/** 选项只留名称 */
const TOOL_POLICIES: readonly ToolPolicy[] = ['all', 'readonly', 'orchestrator'];
/** 与输入框的审批胶囊同名 */
const APPROVAL_MODES: readonly ApprovalMode[] = ['supervised', 'auto-edits', 'full'];
const toItems = <V extends string>(values: readonly V[], label: (value: V) => string) =>
  values.map((value) => ({ value, label: label(value) }));

/** 模型下拉的值：`<服务 id>:<模型 id>`（服务 id 是 slug，不含冒号）；空串表示不固定模型。 */
const modelValue = (model: Role['model']) => (model ? `${model.providerId}:${model.modelId}` : '');

export interface RoleConfigFieldsProps {
  idPrefix: string;
  value: BotConfig;
  disabled?: boolean;
  /** 未选模型时首项展示文案（角色为「跟随会话模型」，Bot 为「默认（X）」或「默认」） */
  emptyModelLabel: string;
  /** 未选模型时思考档位占位文案；缺省沿用 emptyModelLabel */
  emptyThinkingLabel?: string;
  /** sessions:model-options（已叠加 agy / pi-ultra 选项）；null 表示尚未加载 */
  options: readonly ModelProviderOption[] | null;
  modelOptionsError: string | null;
  onChange: (next: BotConfig) => void;
}

/** 角色与 Bot 独立配置共用的能力表单（系统提示词、模型与思考档位、工具/审批、指令文件、技能/MCP/插件） */
export function RoleConfigFields({
  idPrefix,
  value,
  disabled = false,
  emptyModelLabel,
  emptyThinkingLabel,
  options,
  modelOptionsError,
  onChange,
}: RoleConfigFieldsProps) {
  const t = useT();
  const toolPolicyItems = toItems(TOOL_POLICIES, (policy) =>
    t(`settings.roles.toolPolicies.${policy}`)
  );
  const approvalItems = toItems(APPROVAL_MODES, (mode) => t(`approval.modes.${mode}`));
  const thinking = roleThinking(value.model, options, modelOptionsError !== null);

  const setSystemPrompt = (prompt: string) => {
    const { systemPrompt: _omit, ...rest } = value;
    onChange(prompt === '' ? rest : { ...rest, systemPrompt: prompt });
  };

  return (
    <>
      <Field
        label={t('settings.roles.systemPrompt')}
        htmlFor={`${idPrefix}-prompt`}
        hint={t('settings.roles.systemPromptHint')}
      >
        <Textarea
          id={`${idPrefix}-prompt`}
          rows={10}
          value={value.systemPrompt ?? ''}
          disabled={disabled}
          spellCheck={false}
          className="max-h-[50vh] min-h-40 font-mono text-xs md:text-xs"
          onChange={(event) => setSystemPrompt(event.target.value)}
        />
      </Field>

      <div className="grid gap-4 sm:grid-cols-2">
        <ModelField
          id={`${idPrefix}-model`}
          config={value}
          emptyModelLabel={emptyModelLabel}
          options={options}
          unsupported={thinking.kind === 'unsupported'}
          disabled={disabled}
          onChange={onChange}
        />
        {thinking.kind !== 'unsupported' && (
          <ThinkingField
            id={`${idPrefix}-thinking`}
            config={value}
            emptyThinkingLabel={emptyThinkingLabel ?? emptyModelLabel}
            state={thinking}
            error={modelOptionsError}
            disabled={disabled}
            onChange={onChange}
          />
        )}
        <Field label={t('settings.roles.toolPolicy')} htmlFor={`${idPrefix}-tools`}>
          <Select
            items={toolPolicyItems}
            value={value.tools}
            disabled={disabled}
            onValueChange={(selected) => {
              if (isToolPolicy(selected)) onChange({ ...value, tools: selected });
            }}
          >
            <SelectTrigger id={`${idPrefix}-tools`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {toolPolicyItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label={t('settings.roles.approvalMode')} htmlFor={`${idPrefix}-approval`}>
          <Select
            items={approvalItems}
            value={value.approvalMode}
            disabled={disabled}
            onValueChange={(selected) => {
              if (isApprovalMode(selected)) onChange({ ...value, approvalMode: selected });
            }}
          >
            <SelectTrigger id={`${idPrefix}-approval`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {approvalItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </div>

      <InstructionField config={value} disabled={disabled} onChange={onChange} />

      <div className="grid gap-4 lg:grid-cols-2">
        <SkillToggles
          selected={value.skillIds ?? []}
          disabled={disabled}
          onChange={(skillIds) => onChange({ ...value, skillIds })}
        />
        <McpToggles
          selected={value.mcpServerIds ?? []}
          disabled={disabled}
          onChange={(mcpServerIds) => onChange({ ...value, mcpServerIds })}
        />
        <PluginToggles
          selected={value.pluginIds ?? []}
          disabled={disabled}
          onChange={(pluginIds) => onChange({ ...value, pluginIds })}
        />
      </div>
    </>
  );
}

/**
 * 模型下拉：列出全部服务的模型（停用的服务也列，标「已停用」）。换模型时思考档位按新模型落定，
 * 规则同新建会话（{@link withRoleModel}）。
 */
function ModelField({
  id,
  config,
  emptyModelLabel,
  options,
  unsupported,
  disabled,
  onChange,
}: {
  id: string;
  config: BotConfig;
  emptyModelLabel: string;
  /** sessions:model-options 的服务与模型（每个模型带它的思考档位）；null 表示还没读到 */
  options: readonly ModelProviderOption[] | null;
  /** 选中的模型不支持推理 */
  unsupported: boolean;
  disabled: boolean;
  onChange: (next: BotConfig) => void;
}) {
  const providers = useProvidersStore((state) => state.providers);
  const agy = useProvidersStore((state) => state.agy);
  const piUltra = useProvidersStore((state) => state.piUltra);
  const t = useT();
  const current = modelValue(config.model);
  const groups = roleModelProviders(providers, agy, options, piUltra);
  const choices = groups.flatMap((provider) =>
    provider.models.map((model) => ({
      value: `${provider.id}:${model.id}`,
      label: `${provider.name} / ${model.name}`,
    }))
  );
  // 引用的服务或模型已被删除：保留为一个「不可用」选项，避免下拉显示成空白
  const missing =
    config.model && !choices.some((choice) => choice.value === current)
      ? {
          value: current,
          label: t('settings.roles.unavailableModel', {
            model: `${config.model.providerId} / ${config.model.modelId}`,
          }),
        }
      : null;
  const items = [{ value: '', label: emptyModelLabel }, ...(missing ? [missing] : []), ...choices];

  return (
    <Field
      label={t('settings.roles.model')}
      htmlFor={id}
      hint={
        groups.length === 0
          ? t('settings.roles.addProviderFirst')
          : unsupported
            ? t('settings.roles.noReasoning')
            : undefined
      }
    >
      <Select
        items={items}
        value={current}
        disabled={disabled}
        onValueChange={(selected) => {
          if (typeof selected !== 'string' || selected === '') {
            onChange(withRoleModel(config, undefined, options));
            return;
          }
          const separator = selected.indexOf(':');
          const ref = {
            providerId: selected.slice(0, separator),
            modelId: selected.slice(separator + 1),
          };
          onChange(withRoleModel(config, ref, options));
        }}
      >
        <SelectTrigger id={id}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="">{emptyModelLabel}</SelectItem>
          {missing && <SelectItem value={missing.value}>{missing.label}</SelectItem>}
          {groups.map((provider) => (
            <SelectGroup key={provider.id}>
              <SelectGroupLabel>
                {provider.enabled
                  ? provider.name
                  : t('settings.roles.providerDisabled', { name: provider.name })}
              </SelectGroupLabel>
              {provider.models.map((model) => (
                <SelectItem key={model.id} value={`${provider.id}:${model.id}`}>
                  {model.name}
                </SelectItem>
              ))}
            </SelectGroup>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

/**
 * 思考档位：只列所选模型自己的档位（官方等级名，悬停显示中文叫法），推断 / 兜底来的在标签旁标徽标；
 * 没选模型时显示缺省占位，读不到档位时只显示不能选
 */
function ThinkingField({
  id,
  config,
  emptyThinkingLabel,
  state,
  error,
  disabled,
  onChange,
}: {
  id: string;
  config: BotConfig;
  emptyThinkingLabel: string;
  state: Exclude<RoleThinking, { kind: 'unsupported' }>;
  /** 最近一次读档位失败的原因 */
  error: string | null;
  disabled: boolean;
  onChange: (next: BotConfig) => void;
}) {
  const t = useT();
  if (state.kind !== 'levels') {
    const current = config.model?.thinking;
    const shown =
      state.kind === 'follow-session'
        ? emptyThinkingLabel
        : current
          ? thinkingChoice(current, t).label
          : t('common.default');
    return (
      <Field label={t('thinking.title')} htmlFor={id} hint={unknownThinkingHint(state, error, t)}>
        <Select value={null} disabled>
          <SelectTrigger id={id}>
            <SelectValue placeholder={shown} />
          </SelectTrigger>
        </Select>
      </Field>
    );
  }

  const items = thinkingOptions(state.levels, state.defaultThinking, t);
  return (
    <Field
      label={
        <span className="inline-flex items-center gap-1.5">
          {t('thinking.title')}
          <ThinkingSourceBadge source={state.source} />
        </span>
      }
      htmlFor={id}
    >
      <Select
        items={items}
        value={state.value}
        disabled={disabled}
        onValueChange={(level) => {
          if (config.model && isThinkingLevel(level) && state.levels.includes(level)) {
            onChange({ ...config, model: { ...config.model, thinking: level } });
          }
        }}
      >
        <SelectTrigger id={id} title={items.find((item) => item.value === state.value)?.hint}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value} title={item.hint}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

/** 读不到档位时下拉下方的提示：读取中、读取失败（带原因）、读不到（原因悬停） */
function unknownThinkingHint(
  state: Exclude<RoleThinking, { kind: 'unsupported' | 'levels' }>,
  error: string | null,
  t: T
) {
  if (state.kind === 'follow-session') return undefined;
  if (state.reason === 'failed') return t('settings.roles.levelsFailed', { error: error ?? '' });
  if (state.reason === 'loading') return t('common.loading');
  return (
    <span title={t('settings.roles.levelsUnavailableHint')}>
      {t('settings.roles.levelsUnavailable')}
    </span>
  );
}

function InstructionField({
  config,
  disabled,
  onChange,
}: {
  config: BotConfig;
  disabled: boolean;
  onChange(next: BotConfig): void;
}) {
  const t = useT();
  const id = useId();
  const entries = useInstructionsStore((state) => state.entries);
  const refresh = useInstructionsStore((state) => state.refresh);
  const error = useInstructionsStore((state) => state.error);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  // Sentinel values contain ':' so they cannot collide with registry IDs.
  const current =
    config.instructionFileId === undefined
      ? ':global'
      : config.instructionFileId === null
        ? ':none'
        : config.instructionFileId;
  const items = [
    { value: ':global', label: t('settings.instructions.followGlobal') },
    { value: ':none', label: t('settings.instructions.noInstructions') },
    ...entries.map((entry) => ({ value: entry.id, label: entry.name })),
  ];
  if (config.instructionFileId && !entries.some((entry) => entry.id === config.instructionFileId)) {
    items.push({
      value: config.instructionFileId,
      label: `${config.instructionFileId} (${t('settings.roles.removedEntry')})`,
    });
  }
  return (
    <Field
      label={t('settings.instructions.title')}
      htmlFor={id}
      hint={error ?? t('settings.instructions.roleHint')}
    >
      <Select
        items={items}
        value={current}
        disabled={disabled}
        onValueChange={(selected) => {
          if (typeof selected !== 'string') return;
          const { instructionFileId: _old, ...rest } = config;
          onChange(
            selected === ':global'
              ? rest
              : { ...rest, instructionFileId: selected === ':none' ? null : selected }
          );
        }}
      >
        <SelectTrigger id={id}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

interface ToggleItem {
  id: string;
  name: string;
  description?: string;
  /** 注册表里已停用 */
  inactive?: boolean;
  /** 配置引用了、但注册表里已经没有 */
  missing?: boolean;
}

function SkillToggles(props: {
  selected: string[];
  disabled: boolean;
  onChange: (ids: string[]) => void;
}) {
  const skills = useSkillsStore((state) => state.skills);
  const items = skills.map((skill) => ({
    id: skill.id,
    name: skill.name,
    ...(skill.description ? { description: skill.description } : {}),
    inactive: !skill.enabled,
  }));
  return (
    <ToggleList
      label="settings.roles.skills"
      emptyHint="settings.roles.noSkills"
      items={items}
      {...props}
    />
  );
}

function McpToggles(props: {
  selected: string[];
  disabled: boolean;
  onChange: (ids: string[]) => void;
}) {
  const servers = useMcpStore((state) => state.servers);
  const items = servers.map((server) => ({
    id: server.id,
    name: server.name,
    description: maskSecrets(server.url ?? [server.command, ...(server.args ?? [])].join(' ')),
    inactive: !server.enabled,
  }));
  return (
    <ToggleList
      label="settings.roles.mcpServers"
      emptyHint="settings.roles.noMcpServers"
      items={items}
      {...props}
    />
  );
}

function PluginToggles(props: {
  selected: string[];
  disabled: boolean;
  onChange: (ids: string[]) => void;
}) {
  const plugins = usePluginsStore((state) => state.plugins);
  const items = plugins.map((plugin) => ({
    id: plugin.id,
    name: plugin.name,
    description: plugin.source,
    inactive: !plugin.enabled,
  }));
  return (
    <ToggleList
      label="settings.roles.plugins"
      emptyHint="settings.roles.noPlugins"
      items={items}
      {...props}
    />
  );
}

/** 多选列表：每项一个开关。配置引用了但注册表里已没有的 id 也列出来（标「已移除」），方便取消。 */
function ToggleList({
  label,
  emptyHint,
  items,
  selected,
  disabled,
  onChange,
}: {
  label: MessageId;
  emptyHint: MessageId;
  items: ToggleItem[];
  selected: string[];
  disabled: boolean;
  onChange: (ids: string[]) => void;
}) {
  const t = useT();
  const known = new Set(items.map((item) => item.id));
  const rows: ToggleItem[] = [
    ...items,
    ...selected.filter((id) => !known.has(id)).map((id) => ({ id, name: id, missing: true })),
  ];
  const toggle = (id: string, on: boolean) =>
    onChange(on ? [...selected, id] : selected.filter((existing) => existing !== id));

  return (
    <div className="grid min-w-0 content-start gap-2">
      <div className="flex items-center justify-between">
        <span className="font-medium text-sm">{t(label)}</span>
        <span className="text-muted-foreground text-xs">
          {t('settings.roles.selected', { count: selected.length })}
        </span>
      </div>
      <ul className="max-h-56 divide-y overflow-y-auto rounded-md border">
        {rows.length === 0 && (
          <li className="px-3 py-4 text-center text-muted-foreground text-xs">{t(emptyHint)}</li>
        )}
        {rows.map((item) => (
          <li key={item.id} className="flex items-center gap-3 px-3 py-2">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-sm">
                <span className="truncate">{item.name}</span>
                {item.inactive && <Badge variant="outline">{t('common.disabled')}</Badge>}
                {item.missing && (
                  <Badge variant="destructive">{t('settings.roles.removedEntry')}</Badge>
                )}
              </div>
              {item.description && (
                <p className="truncate text-muted-foreground text-xs" title={item.description}>
                  {item.description}
                </p>
              )}
            </div>
            <Switch
              checked={selected.includes(item.id)}
              disabled={disabled}
              aria-label={t('common.labeled', { label: t(label), text: item.name })}
              onCheckedChange={(on) => toggle(item.id, on)}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}
