import type { Bot, BotSchedule } from '@fynvra/core';
import { useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useT } from '@/i18n/I18nProvider';
import { useBotsStore } from '@/stores/bots';
import { BotSchedulesPanel } from './BotSchedulesPanel';

/** Bot 定时任务弹窗：用 Dialog 包住定时任务面板 */
export function BotSchedulesDialog({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const t = useT();
  const view = useBotsStore((state) => state.view);
  const currentBot = view?.bots.find((item) => item.id === bot.id) ?? bot;
  const [editing, setEditing] = useState<BotSchedule | null | undefined>(undefined);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="flex max-h-[calc(100vh-2rem)] flex-col sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {editing === undefined
              ? t('bots.schedules.title', { name: currentBot.name })
              : t(editing ? 'bots.schedules.form.editTitle' : 'bots.schedules.form.createTitle')}
          </DialogTitle>
        </DialogHeader>
        <BotSchedulesPanel bot={currentBot} onEditingChange={setEditing} onOpenSession={onClose} />
      </DialogContent>
    </Dialog>
  );
}
