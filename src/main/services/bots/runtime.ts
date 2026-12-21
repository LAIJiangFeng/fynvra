// Bot 共用的会话轮次等待与出站过滤逻辑（供 service 与 scheduler 复用）。
import { errorMessage } from '@shared/guards';
import type { ChatImage } from '@shared/types/chat';
import type { AgentHostService } from '../agentHost/agentHost';
import { type LocalInfoContext, sanitizeLocalInfo, scanSecrets } from '../secrets';

/** 等会话空闲时的定时重查间隔（兜底，正常靠事件唤醒） */
const IDLE_RECHECK_MS = 1000;

interface RoundResult {
  aborted: boolean;
  failed: boolean;
  text: string;
}

export interface BotRoundOptions {
  /** 单轮超时上限（毫秒）；超时后中止会话并按失败抛出 */
  timeoutMs?: number;
  /** 超时抛出时的错误消息 */
  timeoutError?: string;
}

export interface OutboundFilterDeps {
  localInfo(): Promise<LocalInfoContext>;
  knownSecrets(): Promise<readonly string[]>;
  log(message: string): void;
}

/** 含密钥返回 null；读不到本机信息时抛错（fail-closed：不发原文，由调用方决定回退或拦截） */
export async function filterBotOutbound(
  deps: OutboundFilterDeps,
  text: string
): Promise<string | null> {
  let info: LocalInfoContext;
  try {
    info = await deps.localInfo();
  } catch (error) {
    throw new Error(`读取本机信息失败，不发送回复：${errorMessage(error)}`);
  }
  const sanitized = sanitizeLocalInfo(text, info);
  let known: readonly string[] = [];
  try {
    known = await deps.knownSecrets();
  } catch (error) {
    // 读不到已知密钥时仍按通用模式扫描
    deps.log(`读取已知密钥失败：${errorMessage(error)}`);
  }
  return scanSecrets(sanitized, known).hit ? null : sanitized;
}

/**
 * 订阅一个会话的下一轮：记下最后一段助手文字，agent_settled 时结算（正常路径）。
 * 没有 agent_settled 也要能结束，结果为 null（按失败处理）：
 * - 会话被删除（get 为 undefined）、状态变成 error、收到 activity abort：立即结束；
 * - 状态回到 idle：只有 start() 之后观察到过 running / waiting-approval 才算结束，
 *   避免 prompt 刚返回、这一轮还没真正开始时把 idle 误判成「已结束」。
 */
export function watchBotRound(
  agentHost: Pick<AgentHostService, 'get' | 'observe'>,
  sessionId: string
) {
  let finish: (result: RoundResult | null) => void = () => undefined;
  const done = new Promise<RoundResult | null>((resolve) => {
    finish = resolve;
  });
  let started = false;
  let sawBusy = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let text = '';
  let failed = false;
  const check = () => {
    if (!started) return;
    const status = agentHost.get(sessionId)?.status;
    if (status === undefined || status === 'error') finish(null);
    else if (status === 'running' || status === 'waiting-approval') sawBusy = true;
    else if (sawBusy) finish(null);
  };
  const unsubscribe = agentHost.observe({
    event: ({ sessionId: id, event }) => {
      if (id !== sessionId) return;
      if (event.type === 'message_end' && event.role === 'assistant') {
        // 带 errorMessage 的是中途失败的那次请求，可能被同轮重试救回：只不取文字，失败只看 error 事件与 aborted
        if (!event.errorMessage && event.text.trim()) text = event.text;
      } else if (event.type === 'error' && event.source !== 'compaction') {
        failed = true;
      } else if (event.type === 'agent_settled') {
        finish({ aborted: event.aborted, failed, text });
      }
    },
    activity: (id, action) => {
      if (id !== sessionId) return;
      if (action === 'abort') finish(null);
      else if (action === 'idle') check();
    },
  });
  return {
    done,
    /** prompt 成功后调用：先按当前状态判一次，再开始兜底重查 */
    start() {
      started = true;
      check();
      timer = setInterval(check, IDLE_RECHECK_MS);
    },
    stop() {
      clearInterval(timer);
      unsubscribe();
    },
  };
}

function isBusy(agentHost: Pick<AgentHostService, 'get'>, sessionId: string): boolean {
  const status = agentHost.get(sessionId)?.status;
  return status === 'running' || status === 'waiting-approval';
}

/** 等会话不忙：agent_settled、activity idle/abort 任一到达后以实际状态为准重查 */
export async function waitBotSessionIdle(
  agentHost: Pick<AgentHostService, 'get' | 'observe'>,
  sessionId: string
): Promise<void> {
  while (isBusy(agentHost, sessionId)) {
    let stop: () => void = () => undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve) => {
      timer = setTimeout(resolve, IDLE_RECHECK_MS);
      stop = agentHost.observe({
        event: ({ sessionId: id, event }) => {
          if (id === sessionId && event.type === 'agent_settled') resolve();
        },
        activity: (id, action) => {
          if (id === sessionId && (action === 'idle' || action === 'abort')) resolve();
        },
      });
    });
    clearTimeout(timer);
    stop();
    // 让 settled 之后的状态更新先落地再重查
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** 等会话空闲后投递，再等这一轮结束，返回这一轮最后一段助手文字；失败抛错 */
export async function runBotRound(
  agentHost: Pick<AgentHostService, 'prompt' | 'get' | 'observe'> &
    Partial<Pick<AgentHostService, 'abort'>>,
  sessionId: string,
  text: string,
  images: ChatImage[],
  options: BotRoundOptions = {}
): Promise<string> {
  await waitBotSessionIdle(agentHost, sessionId);
  const round = watchBotRound(agentHost, sessionId);
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const sent = await agentHost.prompt(sessionId, text, images.length > 0 ? images : undefined);
    if (!sent.ok) throw new Error(sent.error);
    round.start();
    let result: RoundResult | null;
    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      result = await Promise.race([
        round.done,
        new Promise<null>((resolve) => {
          timeoutTimer = setTimeout(() => {
            timedOut = true;
            void Promise.resolve(agentHost.abort?.(sessionId)).catch(() => undefined);
            resolve(null);
          }, options.timeoutMs);
        }),
      ]);
    } else {
      result = await round.done;
    }
    if (timedOut) throw new Error(options.timeoutError ?? 'round timed out');
    if (!result) throw new Error('round ended without agent_settled');
    if (result.aborted) throw new Error('round aborted');
    if (result.failed) throw new Error('round failed');
    if (!result.text.trim()) throw new Error('round ended without a reply');
    return result.text;
  } finally {
    clearTimeout(timeoutTimer);
    round.stop();
  }
}
