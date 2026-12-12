import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type Api,
  formatUserAgent,
  type Model,
  type ModelsStore,
  type ThinkingLevelMap,
} from '@earendil-works/pi-ai';
import { getBuiltinModelDataGeneratedAt } from '@earendil-works/pi-ai/providers/all';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { isStandardThinkingLevel } from '@fynvra/core';
import { asRecord } from '@shared/guards';
import { DEFAULT_BASE_URLS } from '@shared/modelCatalog';

const SOURCES = {
  openai: 'openai-responses',
  anthropic: 'anthropic-messages',
  google: 'google-generative-ai',
} as const;
type Provider = keyof typeof SOURCES;
const REFRESH_MS = 4 * 60 * 60 * 1000;
const MAX_BYTES = 1024 * 1024;

interface Catalog {
  lastModified: number;
  checkedAt: number;
  models: Model<Api>[];
}

/** 网络和磁盘同样不可信。只提取能力，绝不展开目录中的配置、地址、请求头或路由。 */
function parseModels(runtime: ModelRuntime, provider: Provider, raw: unknown): Model<Api>[] {
  const api = SOURCES[provider];
  const object = asRecord(raw);
  const entries = Array.isArray(raw) ? raw : (object?.models ?? Object.values(object ?? {}));
  if (!Array.isArray(entries) || entries.length > 1024) return [];
  const models: Model<Api>[] = [];
  for (const entry of entries) {
    const item = asRecord(entry);
    if (!item || (item.type !== undefined && item.type !== 'chat')) continue;
    const { id, reasoning, contextWindow, maxTokens } = item;
    if (
      item.api !== api ||
      (item.provider !== undefined && item.provider !== provider) ||
      typeof id !== 'string' ||
      !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(id) ||
      typeof reasoning !== 'boolean' ||
      typeof contextWindow !== 'number' ||
      !Number.isSafeInteger(contextWindow) ||
      contextWindow < 1024 ||
      contextWindow > 100_000_000 ||
      typeof maxTokens !== 'number' ||
      !Number.isSafeInteger(maxTokens) ||
      maxTokens < 1 ||
      maxTokens > contextWindow
    )
      continue;
    const builtin = runtime.getModel(provider, id);
    const model: Model<Api> = {
      ...(builtin ?? {
        id,
        name: id,
        api,
        provider,
        baseUrl: DEFAULT_BASE_URLS[api],
        input:
          Array.isArray(item.input) && item.input.includes('image') ? ['text', 'image'] : ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }),
      reasoning,
      contextWindow,
      maxTokens,
    };
    if (item.thinkingLevelMap !== undefined) {
      const map = asRecord(item.thinkingLevelMap);
      if (!map) return [];
      const levels: ThinkingLevelMap = {};
      for (const [key, value] of Object.entries(map)) {
        if (!isStandardThinkingLevel(key)) continue;
        if (value !== null && typeof value !== 'string') return [];
        const effort = provider === 'google' ? (value?.toLowerCase() ?? null) : value;
        if (effort !== null && effort !== key && !(key === 'off' && effort === 'none')) return [];
        levels[key] = effort;
      }
      model.thinkingLevelMap = levels;
    }
    // 本地已知的旧 Claude 仍用预算；只有新模型才需要目录指明自适应协议。
    if (
      !builtin &&
      provider === 'anthropic' &&
      asRecord(item.compat)?.forceAdaptiveThinking === true
    ) {
      model.compat = { forceAdaptiveThinking: true };
    }
    models.push(model);
  }
  return models;
}

async function readCache(
  path: string,
  runtime: ModelRuntime,
  provider: Provider
): Promise<Catalog | undefined> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > MAX_BYTES) return;
  const raw = asRecord(JSON.parse(await readFile(path, 'utf8')));
  if (!raw) return;
  const { checkedAt, lastModified } = raw;
  if (
    typeof checkedAt !== 'number' ||
    checkedAt > Date.now() ||
    typeof lastModified !== 'number' ||
    lastModified <= 0 ||
    lastModified > checkedAt
  )
    return;
  const models = parseModels(runtime, provider, raw.models);
  return models.length ? { checkedAt, lastModified, models } : undefined;
}

async function writeCache(path: string, catalog: Catalog): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(catalog), { flag: 'wx' });
    await rename(temp, path);
  } catch {
    // 缓存写失败不影响本次使用，也不损坏上次成功的目录。
    await unlink(temp).catch(() => {});
  }
}

async function requestCatalog(provider: Provider, request: typeof fetch, signal: AbortSignal) {
  const url = new URL(`https://pi.dev/api/models/providers/${provider}`);
  url.searchParams.set('types', 'chat,image,classifier');
  const response = await request(url, {
    headers: { accept: 'application/json', 'User-Agent': formatUserAgent() },
    credentials: 'omit',
    redirect: 'error',
    signal,
  });
  const lastModified = Date.parse(response.headers.get('last-modified') ?? '');
  if (
    response.status !== 200 ||
    !response.body ||
    !Number.isFinite(lastModified) ||
    lastModified > Date.now()
  )
    return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) return;
    chunks.push(chunk);
  }
  return { lastModified, raw: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown };
}

/** Pi 的联网刷新要求官方凭证。独立取公共分片，只让 SDK 在指定静态服务上离线合并。 */
export async function refreshPiCatalog(
  agentDir: string,
  runtime: ModelRuntime,
  store: ModelsStore,
  request: typeof fetch
): Promise<void> {
  const generated = getBuiltinModelDataGeneratedAt();
  if (generated === undefined) return;
  const signal = AbortSignal.timeout(1500);
  const timeout = new Promise<undefined>((resolve) =>
    signal.addEventListener('abort', () => resolve(undefined))
  );
  const providers: string[] = [];
  await Promise.all(
    (Object.keys(SOURCES) as Provider[]).map(async (provider) => {
      const path = join(agentDir, `pi-catalog-${provider}.json`);
      let catalog = await readCache(path, runtime, provider).catch(() => undefined);
      if (
        process.env.PI_OFFLINE === undefined &&
        (!catalog || Date.now() - catalog.checkedAt >= REFRESH_MS)
      ) {
        const response = await Promise.race([
          requestCatalog(provider, request, signal),
          timeout,
        ]).catch(() => undefined);
        if (response && response.lastModified >= (catalog?.lastModified ?? 0)) {
          const models = parseModels(runtime, provider, response.raw);
          if (models.length) {
            catalog = { models, lastModified: response.lastModified, checkedAt: Date.now() };
            await writeCache(path, catalog);
          }
        }
      }
      if (catalog && catalog.lastModified > generated) {
        await store.write(provider, catalog);
        providers.push(provider);
      }
    })
  );
  if (providers.length) await runtime.refresh({ providers, allowNetwork: false });
}
