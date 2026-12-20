import { useMemo } from 'react';
import { useBotsStore } from '@/stores/bots';
import { knownBotIds } from './botView';

const NO_BOTS: never[] = [];

/** 仍存在的 Bot 的 id；还没读到为 null，读取失败按没有 Bot 处理（会话回到工作区列表） */
export function useBotIds(): ReadonlySet<string> | null {
  const bots = useBotsStore((state) => state.view?.bots ?? (state.error ? NO_BOTS : null));
  return useMemo(() => knownBotIds(bots), [bots]);
}
