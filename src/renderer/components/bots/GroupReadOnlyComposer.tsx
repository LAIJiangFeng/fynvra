import { CircleStop } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '@/i18n/I18nProvider';

/**
 * 只读会话的输入区（Bot 群会话、已停用的旧分诊 / 值班会话）：桌面端不能发消息或插话，只显示说明；
 * 会话忙时保留「停止」，本机主人必须能中止群会话（Main 允许 abort，Bot 服务按失败回复群）
 */
export function GroupReadOnlyComposer({
  busy,
  stopping,
  onStop,
  message,
}: {
  busy: boolean;
  stopping: boolean;
  onStop: () => void;
  /** 说明文字，缺省为群会话的 */
  message?: string;
}) {
  const t = useT();
  return (
    <div className="shrink-0 px-4 pb-6">
      <div className="mx-auto flex max-w-3xl flex-col gap-2">
        <Textarea
          disabled
          rows={1}
          aria-label={t('chat.message')}
          placeholder={message ?? t('bots.groupReadOnly')}
          className="min-h-21 resize-none px-4 py-3"
        />
        {busy && (
          <Button
            size="sm"
            variant="secondary"
            disabled={stopping}
            onClick={onStop}
            className="self-end"
          >
            <CircleStop />
            {t(stopping ? 'chat.stopping' : 'chat.stop')}
          </Button>
        )}
      </div>
    </div>
  );
}
