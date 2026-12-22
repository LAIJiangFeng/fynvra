import { CircleStop } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '@/i18n/I18nProvider';

/**
 * 只读会话的输入区（已停用的旧分诊 / 值班会话）：桌面端不能发消息或插话，只显示说明；
 * 会话忙时保留「停止」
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
  /** 只读说明文字 */
  message: string;
}) {
  const t = useT();
  return (
    <div className="shrink-0 px-4 pb-6">
      <div className="mx-auto flex max-w-3xl flex-col gap-2">
        <Textarea
          disabled
          rows={1}
          aria-label={t('chat.message')}
          placeholder={message}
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
