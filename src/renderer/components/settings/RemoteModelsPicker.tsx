import { thinkingLevelName } from '@fynvra/core';
import type { ModelOption } from '@shared/types/chat';
import type { ModelEntry, RemoteModelEntry } from '@shared/types/llm';
import { Loader2, RefreshCw, Search, X } from 'lucide-react';
import { useEffect, useEffectEvent, useId, useMemo, useState } from 'react';
import { thinkingSourceNote } from '@/components/chat/ModelPicker';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import type { T } from '@/i18n';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { useProvidersStore } from '@/stores/providers';
import { InlineMessage, WarningList } from './common';
import {
  effortUpdates,
  filterRemoteModels,
  invertVisible,
  type MergeResult,
  markAdded,
  mergeSummary,
  pickedModels,
  type RemoteModelsRequest,
  savedModelOptions,
  selectAllVisible,
  toggleSelected,
} from './remoteModels';
import { maskSecrets } from './secretMask';

type LoadState =
  | { phase: 'loading' }
  | { phase: 'failed'; error: string }
  | { phase: 'done'; models: RemoteModelEntry[]; endpoint: string; warnings: string[] };

type Notice = { tone: 'success' | 'muted' | 'error'; text: string };

/**
 * 服务弹窗里的「拉取模型列表」面板。挂载时按 request 请求一次；「重新拉取 / 重试」交给父组件按表单当前的
 * 协议、地址与 key 重新算 request、换 key 重新挂载。勾选的模型经 onAdd 合并进表单，随「保存」提交。
 * 「推理」徽标优先用本次拉取的声明，未声明时看本服务已保存的档位，再退回内置目录。
 */
export function RemoteModelsPicker({
  request,
  current,
  onAdd,
  onReload,
  onClose,
  closeLabel,
}: {
  request: RemoteModelsRequest;
  /** 表单当前的模型列表：据此标「已添加」 */
  current: readonly ModelEntry[];
  onAdd: (picked: RemoteModelEntry[]) => MergeResult;
  onReload: () => void;
  onClose: () => void;
  /** 独立用于导入向导时，关闭当前选择器表示跳过该服务。 */
  closeLabel?: string;
}) {
  const listRemoteModels = useProvidersStore((state) => state.listRemoteModels);
  const described = useProvidersStore((state) => state.modelOptions);
  const [load, setLoad] = useState<LoadState>(() =>
    request.ok ? { phase: 'loading' } : { phase: 'failed', error: request.error }
  );
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const t = useT();

  // 拉取期间可能增删过模型；按响应到达时的草稿刷新，不重新请求。
  const refreshExisting = useEffectEvent((models: RemoteModelEntry[]) => {
    const updates = effortUpdates(models, current);
    if (!updates.length) return;
    onAdd(updates);
    setNotice({
      tone: 'success',
      text: t('settings.remoteModels.refreshed', { count: updates.length }),
    });
  });

  // request 每次挂载固定不变：只请求一次；关掉弹窗或重新拉取后，迟到的回答丢弃
  useEffect(() => {
    if (!request.ok) return;
    let active = true;
    void listRemoteModels(request.input).then((result) => {
      if (!active) return;
      if (result.ok) refreshExisting(result.models);
      setLoad(
        result.ok
          ? {
              phase: 'done',
              models: result.models,
              endpoint: result.endpoint,
              warnings: result.warnings,
            }
          : { phase: 'failed', error: result.error }
      );
    });
    return () => {
      active = false;
    };
  }, [request, listRemoteModels]);

  const models = useMemo(
    () => (load.phase === 'done' ? markAdded(load.models, current) : []),
    [load, current]
  );
  const visible = useMemo(() => filterRemoteModels(models, query), [models, query]);
  const checked = useMemo(() => new Set(selected), [selected]);
  const picked = pickedModels(models, selected);
  const visibleNew = visible.filter((model) => !model.alreadyAdded);
  const addedCount = models.filter((model) => model.alreadyAdded).length;
  const saved = savedModelOptions(request, described);

  const add = (entries: RemoteModelEntry[]) => {
    const result = onAdd(entries);
    setSelected([]);
    setNotice({
      tone: result.overLimit > 0 ? 'error' : result.added > 0 ? 'success' : 'muted',
      text: mergeSummary(result),
    });
  };

  return (
    <section
      aria-label={t('settings.remoteModels.region')}
      className="grid min-w-0 gap-2 rounded-md border bg-muted/30 p-3"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 font-medium text-sm">{t('settings.remoteModels.title')}</span>
        {load.phase === 'done' && (
          <span
            className="min-w-0 truncate font-mono text-muted-foreground text-xs"
            title={maskSecrets(load.endpoint)}
          >
            {maskSecrets(load.endpoint)}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t('settings.remoteModels.reload')}
            title={t('settings.remoteModels.reload')}
            disabled={load.phase === 'loading'}
            onClick={onReload}
          >
            <RefreshCw />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={closeLabel ?? t('settings.remoteModels.collapse')}
            onClick={onClose}
          >
            <X />
          </Button>
        </span>
      </div>

      {load.phase === 'loading' && (
        <p className="flex items-center justify-center gap-2 py-6 text-muted-foreground text-sm">
          <Loader2 className="size-4 animate-spin" />
          {t('settings.remoteModels.loading')}
        </p>
      )}

      {load.phase === 'failed' && (
        <div className="flex items-start gap-2">
          <InlineMessage tone="error" className="min-w-0 flex-1 break-all">
            {load.error}
          </InlineMessage>
          <Button variant="outline" size="sm" onClick={onReload}>
            {t('common.retry')}
          </Button>
        </div>
      )}

      {load.phase === 'done' && (
        <>
          <div className="flex items-center gap-1">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label={t('settings.remoteModels.search')}
                placeholder={t('settings.remoteModels.searchPlaceholder')}
                spellCheck={false}
                className="h-8 pl-8"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  // 在弹窗的表单里：回车不提交保存
                  if (event.key === 'Enter') event.preventDefault();
                }}
              />
            </div>
            <Button
              variant="ghost"
              size="sm"
              disabled={visibleNew.length === 0}
              onClick={() => setSelected((ids) => selectAllVisible(ids, visible))}
            >
              {t('common.selectAll')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={visibleNew.length === 0}
              onClick={() => setSelected((ids) => invertVisible(ids, visible))}
            >
              {t('common.invertSelection')}
            </Button>
          </div>

          <ul className="max-h-56 divide-y overflow-y-auto rounded-md border bg-background">
            {visible.map((model) => (
              <RemoteModelRow
                key={model.id}
                model={model}
                thinking={saved?.find((entry) => entry.id === model.id)}
                checked={checked.has(model.id)}
                onCheckedChange={(on) => setSelected((ids) => toggleSelected(ids, model.id, on))}
              />
            ))}
            {visible.length === 0 && (
              <li className="px-3 py-4 text-center text-muted-foreground text-xs">
                {t(models.length === 0 ? 'settings.remoteModels.none' : 'model.noMatch')}
              </li>
            )}
          </ul>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-muted-foreground text-xs">
              {t('settings.remoteModels.counts', {
                total: models.length,
                added: addedCount,
                selected: picked.length,
              })}
            </span>
            <span className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                title={t(
                  query.trim()
                    ? 'settings.remoteModels.addAllFilteredHint'
                    : 'settings.remoteModels.addAllHint'
                )}
                disabled={visibleNew.length === 0}
                onClick={() => add(visibleNew)}
              >
                {t('settings.remoteModels.addAll', { count: visibleNew.length })}
              </Button>
              <Button size="sm" disabled={picked.length === 0} onClick={() => add(picked)}>
                {t('settings.remoteModels.addPicked', { count: picked.length })}
              </Button>
            </span>
          </div>

          {notice && <InlineMessage tone={notice.tone}>{notice.text}</InlineMessage>}

          <WarningList warnings={load.warnings} />
        </>
      )}
    </section>
  );
}

function servedTitle(t: T, levels: string, fallback?: string) {
  return fallback
    ? t('settings.remoteModels.servedDefault', { levels, fallback })
    : t('settings.remoteModels.servedLevels', { levels });
}

/** 不支持调节强度不等于不能推理。 */
export function EffortBadge({ efforts, fallback }: { efforts: string[]; fallback?: string }) {
  const t = useT();
  if (!efforts.length)
    return <Badge variant="outline">{t('settings.remoteModels.noEfforts')}</Badge>;
  const title = servedTitle(t, efforts.join(' / '), fallback);
  return (
    <Badge variant="outline" title={title}>
      {t('settings.remoteModels.reasoning')}
    </Badge>
  );
}

/** 服务未声明档位时的悬停提示；null 表示不显示徽标。 */
function reasoningBadgeTitle(
  model: RemoteModelEntry,
  thinking: ModelOption | undefined,
  t: T
): string | null {
  if (thinking) {
    if (thinking.thinkingLevels.length === 0) return null;
    const levels = thinking.thinkingLevels.map(thinkingLevelName).join(' / ');
    if (thinking.source === 'remote') {
      const fallback = thinking.defaultThinking;
      return servedTitle(t, levels, fallback && thinkingLevelName(fallback));
    }
    const from = thinkingSourceNote(thinking.source, t) ?? t('settings.remoteModels.catalog');
    return t('settings.remoteModels.levels', { from, levels });
  }
  return model.reasoning ? t('settings.remoteModels.catalogReasoning') : null;
}

function RemoteModelRow({
  model,
  thinking,
  checked,
  onCheckedChange,
}: {
  model: RemoteModelEntry;
  /** sessions:model-options 描述过的档位；没描述过时为 undefined */
  thinking: ModelOption | undefined;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const id = useId();
  const t = useT();
  const named = model.name !== model.id;
  const reasoningTitle = reasoningBadgeTitle(model, thinking, t);
  return (
    <li>
      {/* 整行都是标签：点哪里都能勾选；Checkbox 的 onClick 会 preventDefault，不会被标签再触发一次 */}
      <label
        htmlFor={id}
        title={named ? t('common.withNote', { text: model.id, note: model.name }) : model.id}
        className={cn(
          'flex items-center gap-2.5 px-3 py-1.5',
          model.alreadyAdded ? 'cursor-default opacity-60' : 'cursor-pointer hover:bg-accent/50'
        )}
      >
        <Checkbox
          id={id}
          checked={model.alreadyAdded || checked}
          disabled={model.alreadyAdded}
          onCheckedChange={onCheckedChange}
        />
        <span className="min-w-0 flex-1 truncate text-sm">
          <span className="font-mono text-xs">{model.id}</span>
          {named && <span className="ml-2 text-muted-foreground text-xs">{model.name}</span>}
        </span>
        {model.reasoningEfforts ? (
          <EffortBadge efforts={model.reasoningEfforts} fallback={model.defaultReasoningEffort} />
        ) : (
          reasoningTitle && (
            <Badge variant="outline" title={reasoningTitle}>
              {t('settings.remoteModels.reasoning')}
            </Badge>
          )
        )}
        {model.alreadyAdded && <Badge>{t('common.added')}</Badge>}
      </label>
    </li>
  );
}
