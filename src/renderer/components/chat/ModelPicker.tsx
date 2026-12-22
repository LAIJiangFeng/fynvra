import { Slider } from '@base-ui/react/slider';
import type { ThinkingLevel } from '@fynvra/core';
import { supportsFastMode } from '@shared/modelFast';
import {
  describeThinkingSource,
  type ModelProviderOption,
  type SessionModelRef,
  type ThinkingSource,
} from '@shared/types/chat';
import { Check, ChevronDown, Search, Zap } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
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
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { T } from '@/i18n';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { useRolesStore } from '@/stores/roles';
import {
  isBusy,
  selectModelProviders,
  selectSessionOf,
  selectStatusOf,
  useSessionsStore,
} from '@/stores/sessions';
import {
  chooseModel,
  effectiveThinking,
  type FoundModel,
  filterModelOptions,
  findModel,
  modelKey,
  modelLabel,
  thinkingChoices,
  unavailableThinking,
} from '@/stores/sessions/modelChoice';

/**
 * 会话当前的模型：服务名、模型名与生效的思考档位（会话的 → 角色的 → 模型默认，与 worker 同序）。
 * 胶囊和状态栏共用；可选模型还没读到时名字退回 id。
 */
export function useSessionModel(sessionId: string) {
  const session = useSessionsStore(selectSessionOf(sessionId));
  const providers = useSessionsStore(selectModelProviders);
  const roleThinking = useRolesStore(
    (state) => state.roles.find((role) => role.id === session?.roleId)?.model?.thinking
  );
  const current = findModel(providers, session?.model);
  const thinking = effectiveThinking(current?.model, session?.model?.thinking, roleThinking);
  // 服务信息还没读到时按会话记录显示；读到了就只在协议支持时显示（切到别的协议后 Main 也会清）
  const fastMode =
    (current ? supportsFastMode(current.provider.api) : true) && session?.model?.fastMode === true;
  return {
    session,
    providers,
    current,
    thinking,
    fastMode,
    label: modelLabel(providers, session?.model, thinking),
  };
}

// 没有可用服务时只写一句（model.noProviders），怎么补放在悬停提示里（model.noProvidersHint）；新建会话弹层同用

/**
 * 输入框左下角的模型胶囊：「服务 · 模型 · 思考档位」，点开是可搜索的模型列表和当前模型自己的档位。
 * 状态栏上的模型名打开的是同一个（store 的 modelPickerFor）。选了就切（sessions:set-model），运行中不能切。
 */
export function ModelPicker({ sessionId }: { sessionId: string }) {
  const { session, providers, current, thinking, fastMode, label } = useSessionModel(sessionId);
  const status = useSessionsStore(selectStatusOf(sessionId));
  const loaded = useSessionsStore((state) => state.modelProviders !== null);
  const optionsError = useSessionsStore((state) => state.modelOptionsError);
  const open = useSessionsStore((state) => state.modelPickerFor === sessionId);
  const openPicker = useSessionsStore((state) => state.openModelPicker);
  const closePicker = useSessionsStore((state) => state.closeModelPicker);
  const loadModelOptions = useSessionsStore((state) => state.loadModelOptions);
  const setSessionModel = useSessionsStore((state) => state.setSessionModel);
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const t = useT();

  const busy = isBusy(status);
  const shown = filterModelOptions(providers, query);
  const workspaceId = session?.workspaceId;

  // 第一次挂载先读一次（胶囊显示服务名与模型名）；之后每次打开都重读：设置页可能刚停用或加了服务
  useEffect(() => {
    if (open || !loaded) void loadModelOptions(workspaceId);
  }, [open, loaded, workspaceId, loadModelOptions]);

  const pick = (choice: SessionModelRef) => {
    void setSessionModel(sessionId, choice);
  };
  const pickModel = (found: FoundModel) => {
    // 当前档位不在新模型的集合里就回落到它的默认档位；Fast 只在支持的新服务上保留
    pick(chooseModel(found, thinking, fastMode));
    closePicker();
  };
  const fastAvailable = current !== undefined && supportsFastMode(current.provider.api);
  const unavailable = unavailableThinking(current?.model, thinking);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          closePicker();
          return;
        }
        setQuery('');
        openPicker(sessionId);
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <button
                  type="button"
                  className="inline-flex h-8 min-w-0 max-w-full items-center gap-1 rounded-md px-2 text-[13px] text-muted-foreground leading-normal outline-none transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 data-[popup-open]:text-foreground"
                />
              }
            />
          }
        >
          <span className="min-w-0 truncate py-0.5">
            {label ? (
              <>
                <span className="font-medium text-foreground/90">{label.model}</span>
                {label.thinking && <span className="ml-1.5">{label.thinking}</span>}
              </>
            ) : (
              t('model.pick')
            )}
          </span>
          {fastMode && (
            <span className="flex shrink-0 items-center gap-0.5 font-medium text-amber-700 dark:text-amber-300">
              <Zap aria-hidden className="size-3" />
              {t('model.fast')}
            </span>
          )}
          <ChevronDown aria-hidden className="size-3.5 shrink-0 translate-y-[0.5px] opacity-70" />
        </TooltipTrigger>
        <TooltipContent>{t(busy ? 'model.busy' : 'model.switch')}</TooltipContent>
      </Tooltip>
      <PopoverContent side="top" className="flex w-80 flex-col" initialFocus={search}>
        <div className="flex shrink-0 items-center gap-2 border-b px-3">
          <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <input
            ref={search}
            value={query}
            aria-label={t('model.search')}
            placeholder={t('model.searchPlaceholder')}
            spellCheck={false}
            className="h-9 w-full min-w-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              // Enter 选中搜索结果的第一项
              if (event.key !== 'Enter' || event.nativeEvent.isComposing || busy) return;
              const provider = shown[0];
              const model = provider?.models[0];
              if (!provider || !model) return;
              event.preventDefault();
              pickModel({ provider, model });
            }}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-1">
          {shown.map((provider) => (
            <div key={provider.providerId} className="py-0.5">
              <p className="px-2 py-1 font-medium text-muted-foreground text-xs">{provider.name}</p>
              {provider.models.map((model) => {
                const selected =
                  session?.model?.providerId === provider.providerId &&
                  session.model.modelId === model.id;
                return (
                  <button
                    key={model.id}
                    type="button"
                    disabled={busy}
                    aria-current={selected ? 'true' : undefined}
                    className="flex w-full min-w-0 items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-50"
                    onClick={() => pickModel({ provider, model })}
                  >
                    <span className="min-w-0 flex-1 truncate">{model.name}</span>
                    {model.name !== model.id && (
                      <span className="max-w-[45%] truncate font-mono text-muted-foreground text-xs">
                        {model.id}
                      </span>
                    )}
                    <Check
                      aria-hidden
                      className={cn('size-4 shrink-0', selected ? 'opacity-100' : 'opacity-0')}
                    />
                  </button>
                );
              })}
            </div>
          ))}
          {shown.length === 0 &&
            (providers.length === 0 ? (
              <p
                title={t('model.noProvidersHint')}
                className="px-2 py-6 text-center text-muted-foreground text-xs"
              >
                {t('model.noProviders')}
              </p>
            ) : (
              <p className="px-2 py-6 text-center text-muted-foreground text-xs">
                {t('model.noMatch')}
              </p>
            ))}
        </div>
        {current && unavailable && (
          <div className="shrink-0 border-t px-3 py-2">
            <p className="break-all text-destructive text-xs">
              {t('thinking.unavailable', { level: label?.thinking ?? '' })}
            </p>
            <div className="flex max-h-32 flex-wrap gap-1 overflow-y-auto">
              {thinkingChoices(current.model.thinkingLevels, t).map((choice) => (
                <button
                  key={choice.value}
                  type="button"
                  disabled={busy}
                  className="max-w-full truncate rounded-sm px-2 py-1 text-xs hover:bg-accent disabled:opacity-50"
                  title={choice.hint}
                  onClick={() => pick(chooseModel(current, choice.value, fastMode))}
                >
                  {choice.label}
                </button>
              ))}
            </div>
          </div>
        )}
        {current && !unavailable && current.model.thinkingLevels.length > 0 && (
          <div className="flex shrink-0 items-center gap-2 border-t px-3 py-2">
            <ThinkingLevelPicker
              levels={current.model.thinkingLevels}
              value={thinking}
              disabled={busy}
              onChange={(level) => pick(chooseModel(current, level, fastMode))}
            />
            <ThinkingSourceBadge source={current.model.source} />
          </div>
        )}
        {fastAvailable && (
          <div className="flex shrink-0 items-center gap-2 border-t px-3 py-2">
            <Zap aria-hidden className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="min-w-0 flex-1 font-medium text-xs">{t('model.fast')}</span>
            <Switch
              aria-label={t('model.fast')}
              checked={fastMode}
              disabled={busy || unavailable}
              onCheckedChange={(next) => {
                if (current && !unavailable) pick(chooseModel(current, thinking, next));
              }}
            />
          </div>
        )}
        {(busy || optionsError) && (
          <p className="shrink-0 border-t px-3 py-2 text-muted-foreground text-xs">
            {busy ? t('model.busy') : t('model.loadFailed', { error: optionsError ?? '' })}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** 档位来源的悬停说明：推断来的写明按哪个目录模型推断，兜底的说明目录里没有；目录里有的没有 */
export function thinkingSourceNote(source: ThinkingSource | undefined, t: T): string | undefined {
  const info = describeThinkingSource(source);
  if (!info) return undefined;
  return info.kind === 'inferred'
    ? t('thinking.sourceNote.inferred', { model: info.model })
    : t('thinking.sourceNote.fallback');
}

/** 档位旁的徽标：推断来的标「推断」、兜底的标「兜底」，悬停写明按什么得来；目录里有的不显示 */
export function ThinkingSourceBadge({ source }: { source: ThinkingSource | undefined }) {
  const t = useT();
  const info = describeThinkingSource(source);
  return info ? (
    <Badge variant="outline" title={thinkingSourceNote(source, t)}>
      {t(`thinking.source.${info.kind}`)}
    </Badge>
  ) : null;
}

/**
 * 思考档位：只含这个模型自己的可选档位（sessions:model-options 给的 thinkingLevels）的拖动条，
 * 左侧只显示当前（拖动中）档位的名字，松手才提交；悬停名字显示几个字的说明。
 */
export function ThinkingLevelPicker({
  levels,
  value,
  disabled = false,
  onChange,
}: {
  levels: readonly ThinkingLevel[];
  value: ThinkingLevel | undefined;
  disabled?: boolean;
  onChange: (level: ThinkingLevel) => void;
}) {
  const t = useT();
  const choices = thinkingChoices(levels, t);
  const committed = Math.max(
    0,
    choices.findIndex((choice) => choice.value === value)
  );
  const last = choices.length - 1;
  // 拖动中的连续位置（0..last，可带小数，填充跟手）；松手吸附到整档，提交生效前用 pending 撑住，避免回弹
  const [dragPos, setDragPos] = useState<number | null>(null);
  const [pending, setPending] = useState<number | null>(null);
  const position = dragPos ?? pending ?? committed;
  const index = Math.min(last, Math.max(0, Math.round(position)));
  const shown = choices[index];

  useEffect(() => {
    if (pending === null) return;
    if (pending === committed) {
      setPending(null);
      return;
    }
    // 提交失败时 value 不会变：过一会儿回到真实档位
    const timer = setTimeout(() => setPending(null), 1500);
    return () => clearTimeout(timer);
  }, [pending, committed]);

  const commit = (target: number) => {
    const next = Math.min(last, Math.max(0, target));
    setDragPos(null);
    setPending(next);
    const choice = choices[next];
    if (choice && next !== committed) onChange(choice.value);
  };
  const ratio = last > 0 ? position / last : 0;

  return (
    <div className="flex min-w-0 flex-1 items-center gap-3">
      <span
        title={shown?.hint}
        className="min-w-12 max-w-1/2 shrink-0 truncate select-none font-medium text-xs"
      >
        {shown?.label}
      </span>
      {last > 0 && (
        <Slider.Root
          min={0}
          max={last}
          step={0.01}
          value={position}
          disabled={disabled}
          thumbAlignment="center"
          onValueChange={(next, details) => {
            // 方向键一次走一档；拖动和点击则连续跟手
            if (details.reason === 'keyboard') {
              commit(Math.round(position) + (next > position ? 1 : -1));
              return;
            }
            setDragPos(next);
          }}
          onValueCommitted={(next, details) => {
            if (details.reason === 'keyboard') return;
            commit(Math.round(next));
          }}
          className="min-w-0 flex-1"
        >
          <Slider.Control className="relative flex h-8 w-full cursor-pointer touch-none items-center px-3 select-none data-[disabled]:cursor-default data-[disabled]:opacity-50">
            <span
              aria-hidden
              className="absolute inset-x-0 top-1/2 h-4 -translate-y-1/2 overflow-hidden rounded-full bg-muted"
            >
              <span
                className={cn(
                  'absolute inset-y-0 left-0 rounded-full bg-foreground/80',
                  dragPos === null && 'transition-[width] duration-200 ease-out'
                )}
                style={{ width: `calc(12px + (100% - 24px) * ${ratio})` }}
              />
            </span>
            <Slider.Track className="relative h-full w-full">
              {choices.map((choice, at) => (
                <span
                  key={choice.value}
                  aria-hidden
                  style={{ left: `${(at / last) * 100}%` }}
                  className={cn(
                    'absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2 rounded-full',
                    at <= position ? 'bg-background/50' : 'bg-muted-foreground/50'
                  )}
                />
              ))}
              <Slider.Thumb
                aria-label={t('thinking.title')}
                aria-valuetext={shown?.label}
                className={cn(
                  'size-6 min-h-6 min-w-6 shrink-0 rounded-full border-2 border-foreground/70 bg-background shadow-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
                  dragPos === null && 'transition-[inset-inline-start,left] duration-200 ease-out'
                )}
              />
            </Slider.Track>
          </Slider.Control>
        </Slider.Root>
      )}
    </div>
  );
}

const FOLLOW_ROLE_SELECT_VALUE = '__follow_role__';

/** 模型下拉：按服务分组；可选前置首项（如「跟随角色」），以及选中已失效模型时的占位显示 */
export function ModelSelect({
  id,
  providers,
  value,
  followOption,
  unavailableLabel,
  disabled,
  triggerClassName,
  onChange,
}: {
  id: string;
  providers: readonly ModelProviderOption[];
  value: SessionModelRef | undefined;
  followOption?: { label: string; onSelect: () => void };
  unavailableLabel?: string;
  disabled?: boolean;
  triggerClassName?: string;
  onChange: (found: FoundModel) => void;
}) {
  const t = useT();
  const providerItems = providers.flatMap((provider) =>
    provider.models.map((model) => ({
      value: modelKey({ providerId: provider.providerId, modelId: model.id }),
      label: `${provider.name} · ${model.name}`,
    }))
  );
  const selectedKey = value ? modelKey(value) : undefined;
  const inProviders =
    selectedKey !== undefined && providerItems.some((item) => item.value === selectedKey);
  const items = [
    ...(followOption ? [{ value: FOLLOW_ROLE_SELECT_VALUE, label: followOption.label }] : []),
    ...providerItems,
    ...(selectedKey && !inProviders && unavailableLabel
      ? [{ value: selectedKey, label: unavailableLabel }]
      : []),
  ];
  const selectValue = selectedKey ?? (followOption ? FOLLOW_ROLE_SELECT_VALUE : null);
  return (
    <Select
      items={items}
      value={selectValue}
      disabled={disabled}
      onValueChange={(next) => {
        if (followOption && next === FOLLOW_ROLE_SELECT_VALUE) {
          followOption.onSelect();
          return;
        }
        for (const provider of providers) {
          const model = provider.models.find(
            (candidate) =>
              modelKey({ providerId: provider.providerId, modelId: candidate.id }) === next
          );
          if (model) {
            onChange({ provider, model });
            return;
          }
        }
      }}
    >
      <SelectTrigger id={id} className={triggerClassName}>
        <SelectValue placeholder={t('model.pick')} />
      </SelectTrigger>
      <SelectContent>
        {followOption && (
          <SelectItem value={FOLLOW_ROLE_SELECT_VALUE}>{followOption.label}</SelectItem>
        )}
        {providers.map((provider) => (
          <SelectGroup key={provider.providerId}>
            <SelectGroupLabel>{provider.name}</SelectGroupLabel>
            {provider.models.map((model) => (
              <SelectItem
                key={model.id}
                value={modelKey({ providerId: provider.providerId, modelId: model.id })}
              >
                {model.name}
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );
}
