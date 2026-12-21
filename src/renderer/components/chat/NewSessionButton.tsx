import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '@base-ui/react/radio-group';
import { ORCHESTRATOR_ROLE_ID, type Role } from '@fynvra/core';
import { supportsFastMode } from '@shared/modelFast';
import type { SessionModelRef } from '@shared/types/chat';
import { Crown, Plus, Zap } from 'lucide-react';
import { type ReactNode, useId, useRef, useState } from 'react';
import { botIdOfSession } from '@/components/bots/botView';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { useT } from '@/i18n/I18nProvider';
import { useActionHandler } from '@/lib/keybindings';
import { startBotSession, useBotsStore } from '@/stores/bots';
import { useRolesStore } from '@/stores/roles';
import { findSession, selectModelProviders, useSessionsStore } from '@/stores/sessions';
import { chooseModel, defaultModelChoice, findModel } from '@/stores/sessions/modelChoice';
import { useWorkspacesStore } from '@/stores/workspaces';
import { ModelSelect, ThinkingLevelPicker, ThinkingSourceBadge } from './ModelPicker';
import { pickRole } from './roleChoices';
import { isOrchestratorRole, roleDescription, useRoles } from './roles';

/**
 * 「新建会话」：弹层里从角色库（设置 → 角色，含自定义角色）选角色，再选模型与思考档位，在当前工作区创建并选中。
 * 每次打开默认选 orchestrator 并重读角色库与可选模型。模型默认依次取角色的模型、该工作区上一次用过的、
 * 列表第一个；档位只列这个模型自己的。`compact` 用于侧栏的小图标按钮。
 */
export function NewSessionButton({
  compact = false,
  workspaceId: groupWorkspaceId,
  children,
}: {
  compact?: boolean;
  workspaceId?: string;
  children?: (open: () => void) => ReactNode;
}) {
  const id = useId();
  const roles = useRoles();
  // 角色库是空的又读取失败时，列表里只有退回的内置角色：告诉用户原因
  const loadError = useRolesStore((state) => (state.roles.length === 0 ? state.error : null));
  const refreshRoles = useRolesStore((state) => state.refresh);
  const createSession = useSessionsStore((state) => state.createSession);
  const loadModelOptions = useSessionsStore((state) => state.loadModelOptions);
  const providers = useSessionsStore(selectModelProviders);
  const optionsLoaded = useSessionsStore((state) => state.modelProviders !== null);
  const optionsError = useSessionsStore((state) => state.modelOptionsError);
  const selectedWorkspaceId = useWorkspacesStore((state) => state.selectedId);
  const workspaceId = groupWorkspaceId ?? selectedWorkspaceId;
  // 当前打开着 Bot 会话时，全局新建入口直接为该 Bot 开新对话；侧栏工作区分组内的点击仍走普通会话弹窗
  const activeSessionBot = useSessionsStore((state) => {
    if (!state.activeSessionId) return undefined;
    return findSession(state, state.activeSessionId)?.bot;
  });
  const bots = useBotsStore((state) => state.view?.bots ?? null);
  const currentBotId = botIdOfSession(
    activeSessionBot ? { bot: activeSessionBot } : undefined,
    bots
  );
  const botId = groupWorkspaceId === undefined ? currentBotId : undefined;
  const lastUsed = useSessionsStore((state) =>
    workspaceId ? state.lastModelByWorkspace[workspaceId] : undefined
  );
  const [open, setOpen] = useState(false);
  const [roleId, setRoleId] = useState<string>(ORCHESTRATOR_ROLE_ID);
  // 用户自己选过模型或档位之后就不再跟着角色变
  const [picked, setPicked] = useState<SessionModelRef | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const t = useT();
  // 只有当前工作区的小按钮登记全局快捷键（当前是 Bot 会话时让位给 Bot 新建，不抢快捷键）
  useActionHandler(
    'new-session',
    () => trigger.current?.click(),
    compact &&
      workspaceId !== null &&
      workspaceId === selectedWorkspaceId &&
      currentBotId === undefined
  );

  const selected = pickRole(roles, roleId);
  const model = picked ?? defaultModelChoice({ providers, roleModel: selected?.model, lastUsed });
  const found = findModel(providers, model);
  const fastAvailable = found !== undefined && supportsFastMode(found.provider.api);

  const submit = async () => {
    if (!selected || !workspaceId) return;
    setCreating(true);
    setError(null);
    const result = await createSession(selected.id, model, workspaceId);
    setCreating(false);
    if (result.ok) setOpen(false);
    else setError(result.error);
  };

  const changeOpen = (next: boolean) => {
    if (next && botId) {
      if (creating) return;
      setCreating(true);
      void startBotSession(botId, { fresh: true }).finally(() => setCreating(false));
      return;
    }
    setOpen(next);
    if (!next) return;
    setError(null);
    setRoleId(ORCHESTRATOR_ROLE_ID);
    setPicked(null);
    void refreshRoles();
    void loadModelOptions(workspaceId);
  };

  return (
    <Dialog open={open && botId === undefined} onOpenChange={changeOpen}>
      {children ? (
        children(() => changeOpen(true))
      ) : (
        <DialogTrigger
          ref={trigger}
          render={
            compact ? (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t('sessions.new')}
                title={t('sessions.new')}
              />
            ) : (
              <Button size="sm" />
            )
          }
        >
          <Plus />
          {!compact && t('sessions.new')}
        </DialogTrigger>
      )}
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('sessions.new')}</DialogTitle>
        </DialogHeader>
        <div className="min-w-0 space-y-2">
          <RadioGroup
            aria-label={t('sessions.role')}
            value={selected?.id ?? ''}
            onValueChange={(value) => {
              if (typeof value === 'string') setRoleId(value);
            }}
            className="-mx-1 grid max-h-[min(22rem,55vh)] gap-1.5 overflow-y-auto px-1 py-1"
          >
            {roles.map((role) => (
              <RoleOption
                key={role.id}
                role={role}
                orchestrator={isOrchestratorRole(role.id, roles)}
              />
            ))}
          </RadioGroup>
          {loadError && (
            <p className="text-muted-foreground text-xs">
              {t('sessions.rolesLoadFailed', { error: loadError })}
            </p>
          )}
          <div className="grid gap-1.5 pt-1">
            <label htmlFor={`${id}-model`} className="font-medium text-sm">
              {t('sessions.model')}
            </label>
            <ModelSelect
              id={`${id}-model`}
              providers={providers}
              value={model}
              onChange={(next) => setPicked(chooseModel(next, model?.thinking, model?.fastMode))}
            />
            {optionsError ? (
              <p className="text-muted-foreground text-xs">
                {t('model.loadFailed', { error: optionsError })}
              </p>
            ) : (
              optionsLoaded &&
              providers.length === 0 && (
                <p title={t('model.noProvidersHint')} className="text-muted-foreground text-xs">
                  {t('model.noProviders')}
                </p>
              )
            )}
          </div>
          {found && found.model.thinkingLevels.length > 0 && (
            <div className="flex items-center gap-2">
              <ThinkingLevelPicker
                levels={found.model.thinkingLevels}
                value={model?.thinking}
                onChange={(level) => setPicked(chooseModel(found, level, model?.fastMode))}
              />
              <ThinkingSourceBadge source={found.model.source} />
            </div>
          )}
          {found && fastAvailable && (
            <div className="flex items-center gap-2">
              <Zap aria-hidden className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="min-w-0 flex-1 font-medium text-sm">{t('model.fast')}</span>
              <Switch
                aria-label={t('model.fast')}
                checked={model?.fastMode === true}
                disabled={creating}
                onCheckedChange={(next) => setPicked(chooseModel(found, model?.thinking, next))}
              />
            </div>
          )}
          {error && (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}
        </div>
        <DialogFooter>
          <DialogClose render={<Button size="sm" variant="outline" />}>
            {t('common.cancel')}
          </DialogClose>
          <Button size="sm" disabled={creating || !selected} onClick={() => void submit()}>
            {t('sessions.create')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 一个可选角色：名称（主 agent 带皇冠）、内置徽标、描述（有才显示）。 */
function RoleOption({ role, orchestrator }: { role: Role; orchestrator: boolean }) {
  const t = useT();
  const description = roleDescription(role, t);
  return (
    <Radio.Root
      value={role.id}
      className="group flex cursor-default select-none items-start gap-3 rounded-md border px-3 py-2.5 outline-none transition-colors hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/50 data-[checked]:border-primary/60 data-[checked]:bg-accent"
    >
      <span
        aria-hidden
        className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border border-input group-data-[checked]:border-primary"
      >
        <Radio.Indicator className="size-2 rounded-full bg-primary" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          {orchestrator && (
            <Crown aria-hidden className="size-3.5 shrink-0 text-violet-600 dark:text-violet-300" />
          )}
          <span className="truncate font-medium text-sm">{role.name}</span>
          {role.builtin && <Badge variant="outline">{t('sessions.builtin')}</Badge>}
        </span>
        {description && (
          <span className="mt-0.5 line-clamp-2 text-muted-foreground text-xs">{description}</span>
        )}
      </span>
    </Radio.Root>
  );
}
