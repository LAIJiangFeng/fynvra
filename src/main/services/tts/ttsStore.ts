import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { asRecord } from '@shared/guards';
import {
  DEFAULT_TTS_MODEL,
  hasControlChars,
  isTtsModelId,
  TTS_API_KEY_MAX_CHARS,
  TTS_REFERENCE_ID_PATTERN,
  type TtsModelId,
  type TtsSettingsView,
  type TtsUpdateInput,
} from '@shared/types/tts';
import { registerSecretSource } from '../secrets';

/** 磁盘文件版本 */
export const TTS_SETTINGS_VERSION = 1;

/** 长度达到此值时展示前 3 + 后 2 脱敏提示，否则仅展示省略号 */
const MIN_KEY_LENGTH_FOR_HINT = 8;

/** 仅存在于 Main 进程内存与 userData/tts.json 的完整配置（含明文 apiKey） */
export interface StoredTtsSettings {
  enabled: boolean;
  model: TtsModelId;
  referenceId?: string;
  apiKey?: string;
}

export interface TtsStore {
  /** 读取当前配置（首次从磁盘加载并缓存） */
  read(): StoredTtsSettings;
  /** 合并更新并原子写盘 */
  update(input: TtsUpdateInput): StoredTtsSettings;
  /** 生成可安全发往 Renderer 的脱敏视图 */
  toTtsSettingsView(): TtsSettingsView;
  /** 注销已知密钥来源（主要用于测试清理） */
  dispose(): void;
}

export interface TtsStoreOptions {
  filePath: string;
  register?: typeof registerSecretSource;
}

/** 对 API Key 进行脱敏提示：长度 ≥ 8 时前 3 + `…` + 后 2，更短则 `…` */
export function maskApiKeyHint(apiKey: string | undefined): string | undefined {
  if (!apiKey) return undefined;
  return apiKey.length >= MIN_KEY_LENGTH_FOR_HINT
    ? `${apiKey.slice(0, 3)}…${apiKey.slice(-2)}`
    : '…';
}

/** 构造发往 Renderer 的脱敏配置视图，绝不携带明文 apiKey */
export function toTtsSettingsView(settings: StoredTtsSettings): TtsSettingsView {
  const hint = maskApiKeyHint(settings.apiKey);
  return {
    enabled: settings.enabled,
    model: settings.model,
    ...(settings.referenceId ? { referenceId: settings.referenceId } : {}),
    hasApiKey: Boolean(settings.apiKey),
    ...(hint ? { apiKeyHint: hint } : {}),
  };
}

/**
 * 语音播报配置存储（`userData/tts.json`）：
 * 默认关闭、默认模型 `s3-pro-free`；原子写盘（0600 权限），并把已存密钥登记进已知密钥集。
 */
export function createTtsStore({
  filePath,
  register = registerSecretSource,
}: TtsStoreOptions): TtsStore {
  let cache: StoredTtsSettings | null = null;

  const read = (): StoredTtsSettings => {
    cache ??= parseStoredTtsSettings(readJson(filePath));
    return { ...cache };
  };

  // 将当前已存 API Key 注册为已知密钥来源，避免日志或出站内容泄露
  const unregister = register('tts', () => {
    const key = (cache ?? read()).apiKey;
    return key ? [key] : [];
  });

  return {
    read,
    update(input) {
      const current = read();
      const next: StoredTtsSettings = {
        enabled: input.enabled ?? current.enabled,
        model: input.model ?? current.model,
      };

      const nextRef =
        input.referenceId === undefined
          ? current.referenceId
          : input.referenceId === null || input.referenceId === ''
            ? undefined
            : input.referenceId;
      if (nextRef) next.referenceId = nextRef;

      const nextKey =
        input.apiKey === undefined
          ? current.apiKey
          : input.apiKey === null || input.apiKey === ''
            ? undefined
            : input.apiKey;
      if (nextKey) next.apiKey = nextKey;

      if (JSON.stringify(next) !== JSON.stringify(current)) {
        writeJsonAtomicSync(filePath, {
          version: TTS_SETTINGS_VERSION,
          enabled: next.enabled,
          model: next.model,
          ...(next.referenceId ? { referenceId: next.referenceId } : {}),
          ...(next.apiKey ? { apiKey: next.apiKey } : {}),
        });
        cache = { ...next };
      }
      return { ...next };
    },
    toTtsSettingsView: () => toTtsSettingsView(read()),
    dispose: () => unregister(),
  };
}

/** 宽松收窄磁盘 JSON：损坏或非法字段按安全默认值兜底 */
export function parseStoredTtsSettings(raw: unknown): StoredTtsSettings {
  const record = asRecord(raw);
  if (!record) return { enabled: false, model: DEFAULT_TTS_MODEL };

  const enabled = record.enabled === true;
  const model = isTtsModelId(record.model) ? record.model : DEFAULT_TTS_MODEL;

  let referenceId: string | undefined;
  if (typeof record.referenceId === 'string') {
    const trimmed = record.referenceId.trim();
    if (TTS_REFERENCE_ID_PATTERN.test(trimmed)) referenceId = trimmed;
  }

  let apiKey: string | undefined;
  if (typeof record.apiKey === 'string') {
    const trimmed = record.apiKey.trim();
    if (
      trimmed.length >= 1 &&
      trimmed.length <= TTS_API_KEY_MAX_CHARS &&
      !hasControlChars(trimmed)
    ) {
      apiKey = trimmed;
    }
  }

  return {
    enabled,
    model,
    ...(referenceId ? { referenceId } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

function readJson(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return undefined;
  }
}

/** 原子写盘（0o600 权限保护 API Key），避免中途退出留下半截文件 */
function writeJsonAtomicSync(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    renameSync(tempPath, filePath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}
