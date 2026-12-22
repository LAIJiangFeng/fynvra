import type { Role } from '@fynvra/core';
import { errorMessage } from '@shared/guards';
import { FileUp, Plus, UserCog } from 'lucide-react';
import { type ChangeEvent, useEffect, useRef, useState } from 'react';
import { roleDescription } from '@/components/chat/roles';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT } from '@/i18n/I18nProvider';
import { confirmDialog } from '@/lib/appDialog';
import { cn } from '@/lib/utils';
import { useRolesStore } from '@/stores/roles';
import { EmptyState, InlineMessage } from './common';
import { RoleEditor } from './RoleEditor';
import { RoleMarketTab } from './RoleMarket';
import { RolePublishDialog } from './RolePublishDialog';
import { publishDialogRoleId } from './roleMarketView';
import { copyRole, newRole, parseRoleImport } from './roleTransfer';
import { useSettingsViewStore } from './settingsViewStore';

type Status = { tone: 'error' | 'success'; text: string };

/** 编辑目标：已有角色按 id；新建 / 复制出来的草稿还没落盘。key 变化时编辑器重置。 */
type Editing = { kind: 'existing'; id: string } | { kind: 'draft'; key: number; role: Role };

export function RolesSettings() {
  const roles = useRolesStore((state) => state.roles);
  const loaded = useRolesStore((state) => state.loaded);
  const error = useRolesStore((state) => state.error);
  const save = useRolesStore((state) => state.save);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [tab, setTab] = useState<'roles' | 'market'>('roles');
  // 发布对话框放在这里：编辑器的 key 含角色内容，发布后写回 market 会让编辑器重建
  const [publishingId, setPublishingId] = useState<string | null>(null);
  const publishRoleId = publishDialogRoleId(publishingId, roles);
  const fileInput = useRef<HTMLInputElement>(null);
  const drafts = useRef(0);
  const confirming = useRef(false);
  const pendingRoleId = useSettingsViewStore((state) => state.pendingRoleId);
  const clearPendingRoleId = useSettingsViewStore((state) => state.clearPendingRoleId);
  const t = useT();

  // 从「设置 → Bots」等入口跳转过来时，切到角色列表并选中对应角色
  useEffect(() => {
    if (!pendingRoleId || !loaded) return;
    setTab('roles');
    if (roles.some((role) => role.id === pendingRoleId)) {
      setDirty(false);
      setStatus(null);
      setEditing({ kind: 'existing', id: pendingRoleId });
    }
    clearPendingRoleId();
  }, [pendingRoleId, loaded, roles, clearPendingRoleId]);

  const takenIds = roles.map((role) => role.id);
  const fallback = roles[0];
  const target: Editing | null =
    editing ?? (fallback ? { kind: 'existing', id: fallback.id } : null);
  const selectedRole =
    target?.kind === 'existing' ? roles.find((role) => role.id === target.id) : undefined;

  /** 切换编辑目标前确认放弃未保存的修改。 */
  const go = async (next: Editing) => {
    if (confirming.current) return;
    if (dirty) {
      confirming.current = true;
      try {
        const discard = await confirmDialog({
          message: t('settings.roles.discardConfirm'),
          confirmLabel: t('files.discard'),
          destructive: true,
        });
        if (!discard) return;
      } finally {
        confirming.current = false;
      }
    }
    setDirty(false);
    setStatus(null);
    setEditing(next);
  };
  const openDraft = (role: Role) => {
    drafts.current += 1;
    void go({ kind: 'draft', key: drafts.current, role });
  };

  const importFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    let text: string;
    try {
      text = await file.text();
    } catch (readError) {
      setStatus({
        tone: 'error',
        text: t('settings.roles.readFileFailed', { error: errorMessage(readError) }),
      });
      return;
    }
    const parsed = parseRoleImport(text, takenIds);
    if (!parsed.ok) {
      setStatus({ tone: 'error', text: parsed.error });
      return;
    }
    const failures: string[] = [];
    for (const role of parsed.roles) {
      const result = await save(role);
      if (!result.ok) failures.push(t('common.labeled', { label: role.id, text: result.error }));
    }
    const imported = parsed.roles.length - failures.length;
    setStatus(
      failures.length > 0
        ? {
            tone: 'error',
            text: t('settings.roles.importPartly', {
              imported,
              failed: failures.length,
              failures: failures.join(t('common.listSeparator')),
            }),
          }
        : {
            tone: 'success',
            text:
              parsed.renamed > 0
                ? t('settings.roles.importedRenamed', { count: imported, renamed: parsed.renamed })
                : t('settings.roles.imported', { count: imported }),
          }
    );
    const first = parsed.roles[0];
    if (imported > 0 && first && !dirty) setEditing({ kind: 'existing', id: first.id });
  };

  if (loaded && roles.length === 0) {
    return (
      <EmptyState
        icon={UserCog}
        title={t('settings.roles.loadFailed')}
        description={error ?? undefined}
      />
    );
  }

  return (
    <Tabs
      value={tab}
      onValueChange={(value) => {
        if (value === 'roles' || value === 'market') setTab(value);
      }}
      className="gap-6"
    >
      <TabsList>
        <TabsTrigger value="roles" className="px-3">
          {t('settings.roles.tabs.roles')}
        </TabsTrigger>
        <TabsTrigger value="market" className="px-3">
          {t('settings.roles.tabs.market')}
        </TabsTrigger>
      </TabsList>
      <TabsContent value="market">
        <RoleMarketTab />
      </TabsContent>
      {/* 切到市场时保留编辑中的草稿 */}
      <TabsContent value="roles" keepMounted>
        <div className="grid gap-6 md:grid-cols-[14rem_minmax(0,1fr)]">
          <aside className="grid content-start gap-3">
            <div className="flex gap-2">
              <Button size="sm" className="flex-1" onClick={() => openDraft(newRole(takenIds))}>
                <Plus />
                {t('settings.roles.new')}
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="flex-1"
                onClick={() => fileInput.current?.click()}
              >
                <FileUp />
                {t('settings.roles.import')}
              </Button>
              <input
                ref={fileInput}
                type="file"
                accept=".json,application/json"
                className="hidden"
                aria-hidden="true"
                tabIndex={-1}
                onChange={(event) => void importFile(event)}
              />
            </div>
            <ul className="grid gap-0.5">
              {target?.kind === 'draft' && (
                <li>
                  <RoleListItem
                    title={target.role.name || t('settings.roles.newRole')}
                    subtitle={t('settings.roles.unsaved')}
                    active
                  />
                </li>
              )}
              {roles.map((role) => (
                <li key={role.id}>
                  <RoleListItem
                    title={role.name}
                    subtitle={role.id}
                    builtin={role.builtin}
                    active={target?.kind === 'existing' && target.id === role.id}
                    onSelect={() => void go({ kind: 'existing', id: role.id })}
                  />
                </li>
              ))}
            </ul>
            {error && <InlineMessage tone="error">{error}</InlineMessage>}
          </aside>

          <div className="min-w-0">
            {status && (
              <InlineMessage tone={status.tone} className="mb-4 break-all">
                {status.text}
              </InlineMessage>
            )}
            {target?.kind === 'draft' && (
              <RoleEditor
                key={`draft-${target.key}`}
                initial={target.role}
                isNew
                takenIds={takenIds}
                onDirtyChange={setDirty}
                onSaved={(role) => {
                  setDirty(false);
                  setStatus({
                    tone: 'success',
                    text: t('settings.roles.savedTo', { id: role.id }),
                  });
                  setEditing({ kind: 'existing', id: role.id });
                }}
                onCopy={openDraft}
                onRemoved={() => setEditing(null)}
              />
            )}
            {selectedRole && (
              <RoleEditor
                key={`role-${selectedRole.id}-${JSON.stringify(selectedRole)}`}
                initial={selectedRole}
                isNew={false}
                takenIds={takenIds}
                onDirtyChange={setDirty}
                onSaved={() => {
                  setDirty(false);
                  setStatus({
                    tone: 'success',
                    text: t('settings.roles.savedTo', { id: selectedRole.id }),
                  });
                }}
                // 副本带上界面上看到的描述（内置角色的描述按界面语言）
                onCopy={(role) =>
                  openDraft(copyRole({ ...role, description: roleDescription(role, t) }, takenIds))
                }
                onRemoved={() => {
                  setDirty(false);
                  setStatus({
                    tone: 'success',
                    text: t('settings.roles.removed', { name: selectedRole.name }),
                  });
                  setEditing(null);
                }}
                onPublish={setPublishingId}
              />
            )}
            {publishRoleId !== null && (
              <RolePublishDialog
                key={publishRoleId}
                roleId={publishRoleId}
                open
                onClose={() => setPublishingId(null)}
              />
            )}
          </div>
        </div>
      </TabsContent>
    </Tabs>
  );
}

function RoleListItem({
  title,
  subtitle,
  builtin,
  active,
  onSelect,
}: {
  title: string;
  subtitle: string;
  builtin?: boolean;
  active: boolean;
  onSelect?: () => void;
}) {
  const t = useT();
  return (
    <button
      type="button"
      aria-current={active ? 'true' : undefined}
      onClick={onSelect}
      className={cn(
        'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left outline-none transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50',
        active && 'bg-accent text-accent-foreground'
      )}
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-sm">{title}</span>
        <span className="block truncate font-mono text-muted-foreground text-xs">{subtitle}</span>
      </span>
      {builtin && <Badge variant="outline">{t('sessions.builtin')}</Badge>}
    </button>
  );
}
