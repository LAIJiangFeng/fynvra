import type { Role } from '@fynvra/core';
import { useState } from 'react';
import { RoleEditor } from '@/components/settings/RoleEditor';
import { newRole } from '@/components/settings/roleTransfer';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useT } from '@/i18n/I18nProvider';
import { useRolesStore } from '@/stores/roles';

/** 在 Bot 对话框内新建角色：复用设置页的角色编辑器，保存后交由父级选中并关闭 */
export function BotRoleDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (role: Role) => void;
}) {
  const roles = useRolesStore((state) => state.roles);
  const t = useT();
  const takenIds = roles.map((role) => role.id);
  // 照搬设置页新建草稿的做法：打开弹窗时固定一份初始草稿，避免保存刷新列表后重置表单
  const [initial] = useState(() => newRole(takenIds));

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t('bots.form.newRoleTitle')}</DialogTitle>
        </DialogHeader>
        <RoleEditor
          initial={initial}
          isNew
          takenIds={takenIds}
          onSaved={(role) => {
            // useRolesStore.save 已刷新角色列表，这里回传新角色并关闭弹窗
            onCreated(role);
            onClose();
          }}
          onCancel={onClose}
        />
      </DialogContent>
    </Dialog>
  );
}
