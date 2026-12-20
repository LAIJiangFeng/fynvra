import { Bot as BotIcon } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useT } from '@/i18n/I18nProvider';
import { callBots, useBotsStore } from '@/stores/bots';
import { useRolesStore } from '@/stores/roles';
import { canApplyRole } from './botView';
import { notifyBot } from './notify';

/** 「用于 Bot」：选小助理或某个自建 Bot，把它的角色换成 roleId；成功或失败都提示 */
export function UseForBotMenu({ roleId, className }: { roleId: string; className?: string }) {
  const bots = useBotsStore((state) => state.view?.bots ?? null);
  const t = useT();

  const apply = async (botId: string, botName: string) => {
    const result = await callBots((api) => api.update({ id: botId, roleId }));
    if (!result.ok) {
      notifyBot('error', t('bots.useFor.failed'), result.error);
      return;
    }
    void useBotsStore.getState().refresh();
    const role = useRolesStore.getState().roles.find((item) => item.id === roleId);
    notifyBot(
      'info',
      t('bots.useFor.button'),
      t('bots.useFor.done', { bot: botName, role: role?.name ?? roleId })
    );
  };

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (open) void useBotsStore.getState().refresh();
      }}
    >
      <DropdownMenuTrigger render={<Button size="sm" variant="outline" className={className} />}>
        <BotIcon />
        {t('bots.useFor.button')}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-72">
        {!bots || bots.length === 0 ? (
          <DropdownMenuItem disabled>
            {bots ? t('bots.useFor.noBots') : t('common.loading')}
          </DropdownMenuItem>
        ) : (
          bots.map((bot) => (
            <DropdownMenuItem
              key={bot.id}
              disabled={!canApplyRole(bot, roleId)}
              onClick={() => void apply(bot.id, bot.name)}
            >
              <BotIcon />
              <span className="min-w-0 flex-1 truncate">{bot.name}</span>
              {bot.builtin && <Badge variant="outline">{t('bots.builtin')}</Badge>}
              {!canApplyRole(bot, roleId) && (
                <span className="text-muted-foreground text-xs">{t('bots.useFor.current')}</span>
              )}
            </DropdownMenuItem>
          ))
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
