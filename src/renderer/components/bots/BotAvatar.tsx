import {
  type Bot,
  type BotAvatarPresetId,
  type BotAvatar as BotAvatarValue,
  defaultBotAvatar,
  resolveBotAvatar,
} from '@fynvra/core';
import assistant from '@/assets/bot-avatars/assistant.webp';
import builder from '@/assets/bot-avatars/builder.webp';
import conductor from '@/assets/bot-avatars/conductor.webp';
import guardian from '@/assets/bot-avatars/guardian.webp';
import reviewer from '@/assets/bot-avatars/reviewer.webp';
import tester from '@/assets/bot-avatars/tester.webp';
import { cn } from '@/lib/utils';

/** Fynvra 预设小精灵头像资源表 */
export const BOT_AVATAR_IMAGES: Record<BotAvatarPresetId, string> = {
  assistant,
  conductor,
  builder,
  reviewer,
  tester,
  guardian,
};

export interface BotAvatarProps {
  /** 直接传入头像配置（优先于 bot） */
  avatar?: BotAvatarValue;
  /** 所属 Bot；未传 avatar 且未保存头像时用 defaultBotAvatar */
  bot?: Pick<Bot, 'id' | 'builtin' | 'avatar'>;
  className?: string;
  imageClassName?: string;
  alt?: string;
}

/** Bot 头像：圆角方块背景、居中留边，按 kind 显示预设小精灵或上传图 */
export function BotAvatar({ avatar, bot, className, imageClassName, alt = '' }: BotAvatarProps) {
  const resolved =
    avatar ?? (bot ? resolveBotAvatar(bot) : defaultBotAvatar({ id: 'assistant', builtin: true }));
  const src = resolved.kind === 'preset' ? BOT_AVATAR_IMAGES[resolved.id] : resolved.dataUrl;

  return (
    <span
      className={cn(
        'inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-lg ring-1 ring-black/5 ring-inset dark:ring-white/10',
        className
      )}
      style={{ backgroundColor: resolved.color }}
    >
      {/* 百分比 padding 按包含块宽度算，小尺寸头像会被挤没；改由图片自身占 86% 留边 */}
      <img
        src={src}
        alt={alt}
        aria-hidden={alt === ''}
        draggable={false}
        className={cn('size-[86%] select-none object-contain', imageClassName)}
      />
    </span>
  );
}
