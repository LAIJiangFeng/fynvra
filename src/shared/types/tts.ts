import { asRecord } from '../guards';

/** Fish Audio 官方支持的语音合成模型列表 */
export const TTS_MODELS = ['s3-pro-free', 's2.1-pro-free', 's3-pro', 's2.1-pro'] as const;
export type TtsModelId = (typeof TTS_MODELS)[number];

/** 默认语音模型：免费档 s3-pro-free */
export const DEFAULT_TTS_MODEL: TtsModelId = 's3-pro-free';

/** 提取播报纯文本时的默认最大字符数 */
export const TTS_DEFAULT_MAX_CHARS = 1500;

/** API Key 最大允许长度 */
export const TTS_API_KEY_MAX_CHARS = 256;

/** 参考音色 ID 允许的字符规则 */
export const TTS_REFERENCE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

const UPDATE_KEYS = new Set(['enabled', 'model', 'referenceId', 'apiKey']);

/** Renderer 侧读取的语音播报脱敏设置视图（绝不含明文 API Key） */
export interface TtsSettingsView {
  enabled: boolean;
  model: TtsModelId;
  referenceId?: string;
  hasApiKey: boolean;
  apiKeyHint?: string;
}

/** 更新语音播报设置的 IPC 入参 */
export interface TtsUpdateInput {
  enabled?: boolean;
  model?: TtsModelId;
  referenceId?: string | null;
  apiKey?: string | null;
}

/** Main 推送给 Renderer 或试听返回的 MP3 音频载荷 */
export interface TtsAudioPayload {
  id: string;
  sessionId?: string;
  audio: Uint8Array;
  mimeType: 'audio/mpeg';
}

/** 判断值是否为受支持的 TTS 模型 ID */
export function isTtsModelId(value: unknown): value is TtsModelId {
  return typeof value === 'string' && (TTS_MODELS as readonly string[]).includes(value);
}

/** 检查字符串是否包含 ASCII 控制字符 */
export function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/**
 * 严格收窄 `tts:update` 入参：
 * - 只接受普通对象（空对象允许），拒绝多余键；
 * - `apiKey`：`undefined` 保留原值，`null` 或 `""` 清除，非空字符串 trim 后长度 1..256 且无控制字符；
 * - `referenceId`：`undefined` 保留，`null` 或 `""` 清除，非空时匹配 `/^[a-zA-Z0-9_-]{1,128}$/`；
 * - `model` 必须在 {@link TTS_MODELS} 中。
 */
export function parseTtsUpdateInput(raw: unknown): TtsUpdateInput | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (Object.keys(record).some((key) => !UPDATE_KEYS.has(key))) return null;

  const parsed: TtsUpdateInput = {};

  if (record.enabled !== undefined) {
    if (typeof record.enabled !== 'boolean') return null;
    parsed.enabled = record.enabled;
  }

  if (record.model !== undefined) {
    if (!isTtsModelId(record.model)) return null;
    parsed.model = record.model;
  }

  if (record.referenceId !== undefined) {
    if (record.referenceId === null || record.referenceId === '') {
      parsed.referenceId = null;
    } else if (typeof record.referenceId === 'string') {
      const trimmed = record.referenceId.trim();
      if (!TTS_REFERENCE_ID_PATTERN.test(trimmed)) return null;
      parsed.referenceId = trimmed;
    } else {
      return null;
    }
  }

  if (record.apiKey !== undefined) {
    if (record.apiKey === null || record.apiKey === '') {
      parsed.apiKey = null;
    } else if (typeof record.apiKey === 'string') {
      const trimmed = record.apiKey.trim();
      if (
        trimmed.length < 1 ||
        trimmed.length > TTS_API_KEY_MAX_CHARS ||
        hasControlChars(trimmed)
      ) {
        return null;
      }
      parsed.apiKey = trimmed;
    } else {
      return null;
    }
  }

  return parsed;
}

/** 逐行剥离 Markdown 围栏代码块（支持反引号与波浪线，含未闭合尾部围栏） */
function stripFencedCodeBlocks(text: string): string {
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (fenceChar === null) {
      const open = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open) {
        const marker = open[1] ?? '';
        const info = open[2] ?? '';
        const char = marker[0] as '`' | '~';
        // 避免把单行行内代码误判为多行围栏起始
        if (!info.includes(char)) {
          fenceChar = char;
          fenceLen = marker.length;
          continue;
        }
      }
      kept.push(line);
    } else {
      const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close) {
        const marker = close[1] ?? '';
        if (marker[0] === fenceChar && marker.length >= fenceLen) {
          fenceChar = null;
          fenceLen = 0;
        }
      }
    }
  }

  return kept.join('\n');
}

/** 剥离 Markdown 表格分隔行（例如 `| --- | :---: |`） */
function stripTableSeparators(text: string): string {
  const tableSeparatorLine =
    /^[ \t]*\|?(?:[ \t]*:?-{1,}:?[ \t]*\|)+[ \t]*(?::?-{1,}:?[ \t]*\|?)?[ \t]*$/;
  return text
    .split('\n')
    .filter((line) => !tableSeparatorLine.test(line))
    .join('\n');
}

/**
 * 从助手 Markdown 回复中清洗并提取适合语音播报的纯文本：
 * 移除围栏代码块、HTML 注释与标签、表格分隔行、裸 URL；
 * 提取图片/链接文字，去掉标题/引用/列表前缀与粗斜体/行内反引号标记；
 * 合并空白后按 Unicode 字符（Array.from）截断到 `maxChars`。
 */
export function extractSpeechText(markdown: string, maxChars = TTS_DEFAULT_MAX_CHARS): string {
  if (!markdown || !Number.isFinite(maxChars) || maxChars <= 0) return '';
  const limit = Math.floor(maxChars);

  let text = stripFencedCodeBlocks(markdown);
  // 先移除 HTML 注释与标签，避免残留尖括号干扰后续处理
  text = text.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<\/?[a-zA-Z][^>\n]*>/g, ' ');
  text = stripTableSeparators(text);
  // 先提取图片与链接文字，再清除剩余的裸 URL
  text = text
    .replace(/!\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/(?:https?:\/\/|file:\/\/\/)\S+/gi, ' ');
  // 去掉行首引用、标题与列表前缀
  text = text
    .replace(/^[ \t]*(?:>[ \t]*)+/gm, '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, '');
  // 去掉粗斜体标记与行内反引号，保留其中的词语和普通下划线标识符
  text = text.replace(/\*\*|__|[*`]/g, '');

  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const chars = Array.from(normalized);
  return chars.length > limit ? chars.slice(0, limit).join('').trimEnd() : normalized;
}
