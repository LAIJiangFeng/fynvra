import { asRecord, errorMessage } from '@shared/guards';
import type { TtsModelId } from '@shared/types/tts';
import { translate } from '../../i18n';

/** Fish Audio 官方 TTS 接口地址（固定在 Main，不接受外部传入 URL） */
export const FISH_TTS_URL = 'https://api.fish.audio/v1/tts';

/** 默认请求超时：30 秒 */
export const FISH_TTS_TIMEOUT_MS = 30_000;

/** 响应音频体积上限：25 MiB */
export const MAX_FISH_TTS_AUDIO_BYTES = 25 * 1024 * 1024;

const MAX_ERROR_DETAIL_CHARS = 300;

/** 最小 Fetch 响应子集，便于注入 Electron net.fetch 与单测假实现 */
export interface FishFetchResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

export type FishFetch = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
    redirect: 'error';
  }
) => Promise<FishFetchResponse>;

export interface SynthesizeFishSpeechOptions {
  fetch: FishFetch;
  apiKey: string;
  model: TtsModelId;
  text: string;
  referenceId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
}

export type SynthesizeFishSpeechResult =
  | { ok: true; audio: Uint8Array }
  | { ok: false; error: string; aborted?: boolean };

/** 替换文本中可能出现的 API Key 明文 */
function redactApiKey(text: string, apiKey: string): string {
  const candidates = [apiKey, apiKey.trim()].filter((item) => item.length > 0);
  let output = text;
  for (const secret of candidates) {
    output = output.split(secret).join('***');
  }
  return output;
}

/** 从非 2xx 响应正文中提取简短错误详情 */
function extractServerDetail(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = undefined;
  }
  const data = asRecord(parsed);
  const errorField = data?.error;
  const rawMessage =
    asRecord(errorField)?.message ??
    (typeof errorField === 'string' ? errorField : undefined) ??
    data?.message ??
    data?.detail;
  const plain = data || /^\s*</.test(body) ? '' : body;
  const text = typeof rawMessage === 'string' ? rawMessage : plain;
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > MAX_ERROR_DETAIL_CHARS
    ? `${normalized.slice(0, MAX_ERROR_DETAIL_CHARS)}…`
    : normalized;
}

function describeFishHttpError(status: number, body: string): string {
  let hint: string;
  if (status === 401) hint = translate('tts.unauthorized');
  else if (status === 402 || status === 403) hint = translate('tts.forbidden');
  else if (status === 429) hint = translate('tts.rateLimited');
  else if (status >= 500) hint = translate('tts.serverError');
  else hint = translate('test.failed');

  const detail = extractServerDetail(body);
  return detail
    ? translate('tts.httpErrorDetail', { hint, status, detail })
    : translate('tts.httpError', { hint, status });
}

/** 按字节上限读取响应音频流，防止超大响应撑爆内存 */
async function readBoundedAudio(
  response: FishFetchResponse,
  maxBytes: number
): Promise<Uint8Array | 'too-large'> {
  const contentLengthRaw = response.headers?.get('content-length');
  if (contentLengthRaw) {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return 'too-large';
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return 'too-large';
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  const audio = new Uint8Array(await response.arrayBuffer());
  return audio.byteLength > maxBytes ? 'too-large' : audio;
}

/**
 * 调用 Fish Audio TTS 接口合成 MP3 语音：
 * 固定地址、禁止重定向、默认 30 秒超时与 25 MiB 上限，所有错误消息脱敏 API Key 并永不抛异常。
 */
export async function synthesizeFishSpeech(
  options: SynthesizeFishSpeechOptions
): Promise<SynthesizeFishSpeechResult> {
  const {
    fetch,
    apiKey,
    model,
    text,
    referenceId,
    signal,
    timeoutMs = FISH_TTS_TIMEOUT_MS,
    maxBytes = MAX_FISH_TTS_AUDIO_BYTES,
  } = options;

  if (!apiKey.trim()) return { ok: false, error: translate('tts.noApiKey') };
  if (!text.trim()) return { ok: false, error: translate('tts.emptyText') };
  if (signal?.aborted) return { ok: false, aborted: true, error: translate('tts.aborted') };

  const controller = new AbortController();
  let timedOut = false;
  let externalAborted = false;

  const onExternalAbort = () => {
    externalAborted = true;
    controller.abort();
  };
  if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(FISH_TTS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        model,
      },
      body: JSON.stringify({
        text,
        format: 'mp3',
        ...(referenceId ? { reference_id: referenceId } : {}),
      }),
      signal: controller.signal,
      redirect: 'error',
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      return {
        ok: false,
        error: redactApiKey(describeFishHttpError(response.status, body), apiKey),
      };
    }

    const audio = await readBoundedAudio(response, maxBytes);
    if (audio === 'too-large') {
      const maxMb = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
      return { ok: false, error: translate('tts.audioTooLarge', { maxMb }) };
    }
    if (audio.byteLength === 0) {
      return { ok: false, error: translate('tts.emptyAudio') };
    }
    return { ok: true, audio };
  } catch (error) {
    if (externalAborted || signal?.aborted) {
      return { ok: false, aborted: true, error: translate('tts.aborted') };
    }
    if (timedOut) {
      return {
        ok: false,
        error: translate('tts.timeout', { seconds: Math.ceil(timeoutMs / 1000) }),
      };
    }
    return {
      ok: false,
      error: redactApiKey(translate('tts.requestFailed', { error: errorMessage(error) }), apiKey),
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}
