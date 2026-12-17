import { randomUUID } from 'node:crypto';
import { errorMessage } from '@shared/guards';
import type { SessionEventEnvelope, SessionSummary } from '@shared/types/chat';
import { extractSpeechText, type TtsAudioPayload, type TtsModelId } from '@shared/types/tts';
import type { SynthesizeFishSpeechResult } from './fishTtsClient';
import type { StoredTtsSettings } from './ttsStore';

export interface AutoAnnouncerDeps {
  /** 读取当前生效的 TTS 配置 */
  settings(): StoredTtsSettings;
  /** 按会话 ID 获取会话摘要 */
  session(sessionId: string): Pick<SessionSummary, 'id' | 'dispatchId' | 'profile'> | undefined;
  /** 发起 Fish Audio 语音合成 */
  synthesize(input: {
    apiKey: string;
    model: TtsModelId;
    referenceId?: string;
    text: string;
    signal: AbortSignal;
  }): Promise<SynthesizeFishSpeechResult>;
  /** 合成成功后推送音频给单窗口 */
  onAudio(payload: TtsAudioPayload): void;
  /** 非取消类合成失败或异常时推送脱敏错误给单窗口 */
  onError?(error: string): void;
  /** 生成唯一载荷 ID */
  createId?: () => string;
  /** 记录非致命合成告警 */
  log?(message: string): void;
}

export interface AutoAnnouncer {
  /** 处理 agentHost 推来的会话事件 */
  sessionEvent(envelope: SessionEventEnvelope): void;
  /** 占用最新优先槽位并中止上一个在途请求（供试听复用同一抢占通道） */
  acquireSignal(): AbortSignal;
  /** 中止当前在途合成请求 */
  stop(): void;
  /** 停止在途请求并清空轮次缓存（退出时调用） */
  dispose(): void;
}

interface TurnState {
  text: string;
  failed: boolean;
}

/** 判断是否为允许自动播报的普通直接对话会话 */
function isDirectConversation(
  session: Pick<SessionSummary, 'id' | 'dispatchId' | 'profile'> | undefined
): session is Pick<SessionSummary, 'id' | 'dispatchId' | 'profile'> {
  return Boolean(session && session.dispatchId === undefined && session.profile === undefined);
}

/** 替换错误文本中可能出现的 API Key 明文 */
function redactApiKey(text: string, apiKey: string): string {
  const candidates = [...new Set([apiKey, apiKey.trim()])]
    .filter((item) => item.length > 0)
    .sort((a, b) => b.length - a.length);
  let output = text;
  for (const secret of candidates) {
    output = output.split(secret).join('***');
  }
  return output;
}

/**
 * 自动语音播报协调器：
 * 跟踪每会话当前轮次的最后一条非空 assistant 正文与错误标记；
 * 仅当普通直接对话一轮正常结束且总开关与 API Key 均就绪时合成语音，采用最新优先（latest-wins）策略。
 */
export function createAutoAnnouncer(deps: AutoAnnouncerDeps): AutoAnnouncer {
  const createId = deps.createId ?? randomUUID;
  const log = deps.log ?? ((message: string) => console.warn(`[tts] ${message}`));
  const turns = new Map<string, TurnState>();
  let activeController: AbortController | null = null;
  let generation = 0;

  const turnOf = (sessionId: string): TurnState => {
    let turn = turns.get(sessionId);
    if (!turn) {
      turn = { text: '', failed: false };
      turns.set(sessionId, turn);
    }
    return turn;
  };

  const stop = (): void => {
    generation += 1;
    activeController?.abort();
    activeController = null;
  };

  const acquireSlot = (): { controller: AbortController; gen: number } => {
    generation += 1;
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;
    return { controller, gen: generation };
  };

  const startSynthesis = (sessionId: string, text: string, settings: StoredTtsSettings): void => {
    const apiKey = settings.apiKey;
    if (!settings.enabled || !apiKey) return;
    const { controller, gen } = acquireSlot();

    void deps
      .synthesize({
        apiKey,
        model: settings.model,
        ...(settings.referenceId ? { referenceId: settings.referenceId } : {}),
        text,
        signal: controller.signal,
      })
      .then((result) => {
        if (activeController === controller) activeController = null;
        if (gen !== generation || controller.signal.aborted) return;

        // 合成完成时再次确认开关与密钥仍然有效，避免关掉后迟到播放
        const latest = deps.settings();
        if (!latest.enabled || !latest.apiKey) return;

        if (result.ok) {
          deps.onAudio({
            id: createId(),
            sessionId,
            audio: result.audio,
            mimeType: 'audio/mpeg',
          });
        } else if (!result.aborted) {
          const message = redactApiKey(result.error, apiKey);
          log(`自动播报合成失败：${message}`);
          if (message) deps.onError?.(message);
        }
      })
      .catch((error: unknown) => {
        if (activeController === controller) activeController = null;
        if (gen !== generation || controller.signal.aborted) return;

        // 异常推送前再次确认开关与密钥仍有效，避免关闭后误报错误
        const latest = deps.settings();
        if (!latest.enabled || !latest.apiKey) return;

        const message = redactApiKey(errorMessage(error), apiKey);
        log(`自动播报异常：${message}`);
        if (message) deps.onError?.(message);
      });
  };

  return {
    sessionEvent({ sessionId, event }) {
      switch (event.type) {
        case 'message_end':
          if (event.role === 'user') {
            turns.delete(sessionId);
          } else if (event.text.trim()) {
            turnOf(sessionId).text = event.text;
          }
          return;
        case 'error':
          turnOf(sessionId).failed = true;
          return;
        case 'agent_settled': {
          const turn = turns.get(sessionId);
          turns.delete(sessionId);
          if (event.aborted || turn?.failed) return;
          if (!isDirectConversation(deps.session(sessionId))) return;

          const settings = deps.settings();
          if (!settings.enabled || !settings.apiKey) return;

          const speechText = extractSpeechText(turn?.text ?? '');
          if (!speechText) return;
          startSynthesis(sessionId, speechText, settings);
          return;
        }
        default:
          return;
      }
    },
    acquireSignal() {
      return acquireSlot().controller.signal;
    },
    stop,
    dispose() {
      stop();
      turns.clear();
    },
  };
}
