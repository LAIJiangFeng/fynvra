import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionSummary } from '@shared/types/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectKnownSecrets } from '../secrets';
import { createAutoAnnouncer } from './autoAnnouncer';
import { FISH_TTS_URL, type FishFetch, synthesizeFishSpeech } from './fishTtsClient';
import { createTtsStore, maskApiKeyHint, toTtsSettingsView } from './ttsStore';

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'fynvra-tts-test-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
  vi.useRealTimers();
});

describe('ttsStore', () => {
  it('文件缺失或损坏时使用默认配置，并正确生成脱敏提示', async () => {
    const filePath = join(tempDir, 'tts.json');
    const store = createTtsStore({ filePath });
    expect(store.read()).toEqual({ enabled: false, model: 's3-pro-free' });
    expect(store.toTtsSettingsView()).toEqual({
      enabled: false,
      model: 's3-pro-free',
      hasApiKey: false,
    });

    writeFileSync(filePath, '{bad json', 'utf8');
    const corruptStore = createTtsStore({ filePath });
    expect(corruptStore.read()).toEqual({ enabled: false, model: 's3-pro-free' });

    expect(maskApiKeyHint(undefined)).toBeUndefined();
    expect(maskApiKeyHint('short7')).toBe('…');
    expect(maskApiKeyHint('12345678')).toBe('123…78');
    expect(maskApiKeyHint('fish_secret_key_99')).toBe('fis…99');

    store.dispose();
    corruptStore.dispose();
  });

  it('原子持久化读写并注册到已知密钥集合', async () => {
    const filePath = join(tempDir, 'tts.json');
    const store = createTtsStore({ filePath });

    const saved = store.update({
      enabled: true,
      model: 's2.1-pro-free',
      referenceId: 'voice_01',
      apiKey: 'fish_key_abcdefgh',
    });
    expect(saved).toEqual({
      enabled: true,
      model: 's2.1-pro-free',
      referenceId: 'voice_01',
      apiKey: 'fish_key_abcdefgh',
    });

    const view = toTtsSettingsView(saved);
    expect(view).toEqual({
      enabled: true,
      model: 's2.1-pro-free',
      referenceId: 'voice_01',
      hasApiKey: true,
      apiKeyHint: 'fis…gh',
    });
    expect(JSON.stringify(view)).not.toContain('fish_key_abcdefgh');

    // 从磁盘重新加载仍然一致
    const disk = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    expect(disk.apiKey).toBe('fish_key_abcdefgh');

    const secrets = await collectKnownSecrets({});
    expect(secrets).toContain('fish_key_abcdefgh');

    // 清空密钥和参考音色
    store.update({ apiKey: null, referenceId: '' });
    expect(store.toTtsSettingsView()).toEqual({
      enabled: true,
      model: 's2.1-pro-free',
      hasApiKey: false,
    });
    expect(await collectKnownSecrets({})).not.toContain('fish_key_abcdefgh');
    store.dispose();
  });
});

describe('synthesizeFishSpeech', () => {
  it('按 Fish Audio 规范发 POST 请求并返回 MP3 字节', async () => {
    const expectedBytes = new Uint8Array([1, 2, 3, 4]);
    const fetchMock = vi.fn<FishFetch>(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => expectedBytes.buffer,
      text: async () => '',
    }));

    const result = await synthesizeFishSpeech({
      fetch: fetchMock,
      apiKey: 'fish-secret-1234',
      model: 's3-pro-free',
      text: '你好世界',
      referenceId: 'ref-42',
    });

    expect(result).toEqual({ ok: true, audio: expectedBytes });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(FISH_TTS_URL);
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    expect(init?.headers).toEqual({
      Authorization: 'Bearer fish-secret-1234',
      'Content-Type': 'application/json',
      model: 's3-pro-free',
    });
    expect(JSON.parse(init?.body ?? '{}')).toEqual({
      text: '你好世界',
      format: 'mp3',
      reference_id: 'ref-42',
    });
  });

  it('超过大小上限时中断读取并返回可读错误', async () => {
    const cancel = vi.fn(async () => undefined);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(60));
      },
      cancel,
    });
    const fetchMock: FishFetch = async () => ({
      ok: true,
      status: 200,
      body: stream,
      arrayBuffer: async () => new ArrayBuffer(0),
      text: async () => '',
    });

    const result = await synthesizeFishSpeech({
      fetch: fetchMock,
      apiKey: 'fish-secret-1234',
      model: 's3-pro-free',
      text: '测试上限',
      maxBytes: 100,
    });

    expect(result.ok).toBe(false);
    expect(cancel).toHaveBeenCalled();
  });

  it('对 HTTP 错误和异常中的 API Key 脱敏，并支持超时与外部 AbortSignal', async () => {
    const secret = 'fish-super-secret-9999';
    const failFetch: FishFetch = async () => ({
      ok: false,
      status: 401,
      arrayBuffer: async () => new ArrayBuffer(0),
      text: async () => JSON.stringify({ message: `bad token ${secret}` }),
    });

    const httpErr = await synthesizeFishSpeech({
      fetch: failFetch,
      apiKey: secret,
      model: 's3-pro',
      text: 'hello',
    });
    expect(httpErr.ok).toBe(false);
    if (!httpErr.ok) {
      expect(httpErr.error).not.toContain(secret);
      expect(httpErr.error).toContain('***');
    }

    const throwFetch: FishFetch = async () => {
      throw new Error(`network fail with ${secret}`);
    };
    const netErr = await synthesizeFishSpeech({
      fetch: throwFetch,
      apiKey: secret,
      model: 's3-pro',
      text: 'hello',
    });
    expect(netErr.ok).toBe(false);
    if (!netErr.ok) {
      expect(netErr.error).not.toContain(secret);
      expect(netErr.error).toContain('***');
    }

    // 外部中止
    const controller = new AbortController();
    const abortFetch: FishFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const pending = synthesizeFishSpeech({
      fetch: abortFetch,
      apiKey: secret,
      model: 's3-pro-free',
      text: 'hello',
      signal: controller.signal,
    });
    controller.abort();
    const aborted = await pending;
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) expect(aborted.aborted).toBe(true);

    // 超时
    vi.useFakeTimers();
    const timeoutPending = synthesizeFishSpeech({
      fetch: abortFetch,
      apiKey: secret,
      model: 's3-pro-free',
      text: 'hello',
      timeoutMs: 1000,
    });
    await vi.advanceTimersByTimeAsync(1000);
    const timedOut = await timeoutPending;
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) expect(timedOut.aborted).toBeUndefined();
  });
});

describe('createAutoAnnouncer', () => {
  const directSession = { id: 's-direct' } as SessionSummary;
  const workerSession = { id: 's-worker', dispatchId: 'd-1' } as SessionSummary;
  const triageSession = { id: 's-triage', profile: 'triage' } as SessionSummary;

  it('仅普通直接会话正常结算时提取清洗文本并合成播报', async () => {
    const onAudio = vi.fn();
    const synthesize = vi.fn(async () => ({
      ok: true as const,
      audio: new Uint8Array([9, 8]),
    }));
    const sessions = new Map([
      [directSession.id, directSession],
      [workerSession.id, workerSession],
      [triageSession.id, triageSession],
    ]);

    const announcer = createAutoAnnouncer({
      settings: () => ({ enabled: true, model: 's3-pro-free', apiKey: 'key-12345678' }),
      session: (id) => sessions.get(id),
      synthesize,
      onAudio,
      createId: () => 'audio-1',
    });

    // 普通直接会话：本轮多条 assistant 消息只播最后一条非空且清洗代码块
    announcer.sessionEvent({
      sessionId: directSession.id,
      event: { type: 'message_end', role: 'user', text: '帮我改下', seq: 1 },
    });
    announcer.sessionEvent({
      sessionId: directSession.id,
      event: { type: 'message_end', role: 'assistant', text: '先检查一下', seq: 2 },
    });
    announcer.sessionEvent({
      sessionId: directSession.id,
      event: {
        type: 'message_end',
        role: 'assistant',
        text: '## 已完成\n```ts\nconst x = 1;\n```\n一切正常',
        seq: 3,
      },
    });
    announcer.sessionEvent({
      sessionId: directSession.id,
      event: { type: 'agent_settled', aborted: false, seq: 4 },
    });

    await vi.waitFor(() => expect(onAudio).toHaveBeenCalledTimes(1));
    expect(synthesize).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '已完成 一切正常',
        model: 's3-pro-free',
      })
    );
    expect(onAudio).toHaveBeenCalledWith({
      id: 'audio-1',
      sessionId: directSession.id,
      audio: new Uint8Array([9, 8]),
      mimeType: 'audio/mpeg',
    });

    // worker / 渠道会话 / aborted / 出错回合不播报
    for (const target of [workerSession, triageSession]) {
      announcer.sessionEvent({
        sessionId: target.id,
        event: { type: 'message_end', role: 'assistant', text: '忽略我', seq: 10 },
      });
      announcer.sessionEvent({
        sessionId: target.id,
        event: { type: 'agent_settled', aborted: false, seq: 11 },
      });
    }

    announcer.sessionEvent({
      sessionId: directSession.id,
      event: { type: 'message_end', role: 'assistant', text: '中途停了', seq: 12 },
    });
    announcer.sessionEvent({
      sessionId: directSession.id,
      event: { type: 'agent_settled', aborted: true, seq: 13 },
    });

    announcer.sessionEvent({
      sessionId: directSession.id,
      event: { type: 'message_end', role: 'assistant', text: '局部输出', seq: 14 },
    });
    announcer.sessionEvent({
      sessionId: directSession.id,
      event: { type: 'error', message: 'boom', source: 'model', seq: 15 },
    });
    announcer.sessionEvent({
      sessionId: directSession.id,
      event: { type: 'agent_settled', aborted: false, seq: 16 },
    });

    // 纯代码回复不合成
    announcer.sessionEvent({
      sessionId: directSession.id,
      event: { type: 'message_end', role: 'assistant', text: '```js\n1+1\n```', seq: 17 },
    });
    announcer.sessionEvent({
      sessionId: directSession.id,
      event: { type: 'agent_settled', aborted: false, seq: 18 },
    });

    await Promise.resolve();
    expect(synthesize).toHaveBeenCalledTimes(1);
    announcer.dispose();
  });

  it('采用最新优先策略：新合成或 stop 会立即中止上一在途请求', async () => {
    const onAudio = vi.fn();
    const signals: AbortSignal[] = [];
    const resolvers: ((value: { ok: true; audio: Uint8Array }) => void)[] = [];

    const announcer = createAutoAnnouncer({
      settings: () => ({ enabled: true, model: 's3-pro-free', apiKey: 'key-12345678' }),
      session: () => directSession,
      synthesize: ({ signal }) => {
        signals.push(signal);
        return new Promise((resolve) => resolvers.push(resolve));
      },
      onAudio,
      createId: () => `id-${signals.length}`,
    });

    const triggerTurn = (text: string, seqBase: number) => {
      announcer.sessionEvent({
        sessionId: directSession.id,
        event: { type: 'message_end', role: 'assistant', text, seq: seqBase },
      });
      announcer.sessionEvent({
        sessionId: directSession.id,
        event: { type: 'agent_settled', aborted: false, seq: seqBase + 1 },
      });
    };

    triggerTurn('第一条', 1);
    expect(signals[0]?.aborted).toBe(false);

    triggerTurn('第二条', 10);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);

    // 第一个请求即使晚到返回也不得推送
    resolvers[0]?.({ ok: true, audio: new Uint8Array([1]) });
    await Promise.resolve();
    expect(onAudio).not.toHaveBeenCalled();

    // stop 中止第二个请求
    announcer.stop();
    expect(signals[1]?.aborted).toBe(true);
    resolvers[1]?.({ ok: true, audio: new Uint8Array([2]) });
    await Promise.resolve();
    expect(onAudio).not.toHaveBeenCalled();

    announcer.dispose();
  });

  it('非取消类合成失败或异常时记录告警并脱敏回调 onError，中止与关闭后不误报', async () => {
    const onAudio = vi.fn();
    const onError = vi.fn();
    const log = vi.fn();
    let enabled = true;
    const secret = 'key-secret-123456';
    const synthesize = vi.fn();

    const announcer = createAutoAnnouncer({
      settings: () => ({ enabled, model: 's3-pro-free', apiKey: secret }),
      session: () => directSession,
      synthesize,
      onAudio,
      onError,
      log,
    });

    const triggerTurn = (text: string, seqBase: number) => {
      announcer.sessionEvent({
        sessionId: directSession.id,
        event: { type: 'message_end', role: 'assistant', text, seq: seqBase },
      });
      announcer.sessionEvent({
        sessionId: directSession.id,
        event: { type: 'agent_settled', aborted: false, seq: seqBase + 1 },
      });
    };

    // 非取消类失败：记录日志并脱敏后触发 onError
    synthesize.mockResolvedValueOnce({
      ok: false,
      error: `HTTP 401 bad ${secret}`,
    });
    triggerTurn('第一轮', 1);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError).toHaveBeenLastCalledWith('HTTP 401 bad ***');
    expect(log).toHaveBeenCalledWith('自动播报合成失败：HTTP 401 bad ***');

    // aborted 失败不得触发 onError
    synthesize.mockResolvedValueOnce({
      ok: false,
      aborted: true,
      error: '语音合成已取消',
    });
    triggerTurn('第二轮', 10);
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(1);

    // 合成抛异常：脱敏 API Key 后回调 onError
    synthesize.mockRejectedValueOnce(new Error(`network fail with ${secret}`));
    triggerTurn('第三轮', 20);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    expect(onError).toHaveBeenLastCalledWith('network fail with ***');
    expect(log).toHaveBeenCalledWith('自动播报异常：network fail with ***');

    // stop 后才 reject 的迟到异常不得触发 onError
    let rejectPending!: (err: Error) => void;
    synthesize.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPending = reject;
        })
    );
    triggerTurn('第四轮', 30);
    announcer.stop();
    rejectPending(new Error('late error'));
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(2);

    // 已关闭播报开关后才到达的异常不得触发 onError
    let rejectDisabled!: (err: Error) => void;
    synthesize.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectDisabled = reject;
        })
    );
    triggerTurn('第五轮', 40);
    enabled = false;
    rejectDisabled(new Error('after disabled'));
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(2);

    expect(onAudio).not.toHaveBeenCalled();
    announcer.dispose();
  });
});
