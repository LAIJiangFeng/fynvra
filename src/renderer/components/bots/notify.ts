import { translate } from '@/i18n';
import { messageBox } from '@/lib/appDialog';

/** Bot 操作的结果提示（应用内提示框，纯文本） */
export function notifyBot(type: 'info' | 'error', title: string, message: string): void {
  void messageBox({ type, title, message, buttons: [translate('common.close')] });
}
