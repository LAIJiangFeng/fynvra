import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * 注入给官方 `pi --mode rpc` 子进程的轻量 ESM 桥接扩展源码。
 * 说明：使用 `node:http` 直连回环地址，规避代理环境变量干扰；
 * 将当前 `AgentSession` 的全部角色工具、MCP 工具与实时 `systemPrompt` 动态挂载进 `pi` 会话。
 */
const BRIDGE_EXTENSION_SOURCE = `import http from 'node:http';
import { URL } from 'node:url';

function requestJson(method, urlStr, token, body, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const parsed = new URL(urlStr);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method,
        headers: {
          authorization: 'Bearer ' + token,
          ...(payload !== undefined
            ? {
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(payload)),
              }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = text.trim() ? JSON.parse(text) : {};
          } catch (err) {
            reject(new Error('Invalid JSON response from Fynvra bridge: ' + (err && err.message ? err.message : String(err))));
            return;
          }
          if ((res.statusCode || 500) >= 400) {
            reject(new Error((json && json.error) || 'Fynvra bridge HTTP ' + String(res.statusCode)));
            return;
          }
          resolve(json);
        });
      }
    );

    const onAbort = () => {
      req.destroy(new Error('Aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.on('close', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    });
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export default async function fynvraPiUltraHostBridge(pi) {
  const bridgeUrl = process.env.FYNVRA_PI_ULTRA_BRIDGE_URL;
  const bridgeToken = process.env.FYNVRA_PI_ULTRA_BRIDGE_TOKEN;
  if (!bridgeUrl || !bridgeToken) {
    throw new Error('Missing FYNVRA_PI_ULTRA_BRIDGE_URL or FYNVRA_PI_ULTRA_BRIDGE_TOKEN');
  }

  const registered = new Map();

  const registerHostTool = (def) => {
    const signature = JSON.stringify({
      label: def.label,
      description: def.description,
      parameters: def.parameters,
    });
    if (registered.get(def.name) === signature) return;
    registered.set(def.name, signature);
    pi.registerTool({
      name: def.name,
      label: def.label || def.name,
      description: def.description || '',
      parameters: def.parameters,
      async execute(toolCallId, params, signal) {
        const res = await requestJson(
          'POST',
          bridgeUrl + '/tool-call',
          bridgeToken,
          { toolCallId, name: def.name, args: params || {} },
          signal
        );
        return {
          content: Array.isArray(res && res.content) ? res.content : [{ type: 'text', text: '' }],
          details: (res && res.details) || {},
          ...(res && res.isError ? { isError: true } : {}),
        };
      },
    });
  };

  const syncBootstrap = async (signal) => {
    const data = await requestJson('GET', bridgeUrl + '/bootstrap', bridgeToken, undefined, signal);
    if (Array.isArray(data && data.tools)) {
      for (const def of data.tools) {
        if (def && typeof def.name === 'string') registerHostTool(def);
      }
    }
    return typeof (data && data.systemPrompt) === 'string' ? data.systemPrompt : undefined;
  };

  await syncBootstrap();

  pi.on('before_agent_start', async () => {
    const systemPrompt = await syncBootstrap();
    if (systemPrompt !== undefined) {
      return { systemPrompt };
    }
    return undefined;
  });
}
`;

const EXTENSION_FILENAME = 'pi-ultra-host-bridge.mjs';

/**
 * 在 Fynvra `agentDir` 下确保回环桥接扩展文件存在且内容最新，返回其绝对路径。
 * 使用同目录临时文件原子重命名，避免多个并发 Worker 会话同时写入冲突。
 */
export function ensurePiUltraBridgeExtension(agentDir: string): string {
  const destPath = join(agentDir, EXTENSION_FILENAME);
  try {
    if (readFileSync(destPath, 'utf8') === BRIDGE_EXTENSION_SOURCE) {
      return destPath;
    }
  } catch {
    // 文件不存在或不可读时继续写入
  }

  mkdirSync(dirname(destPath), { recursive: true });
  const tmpPath = join(
    dirname(destPath),
    `.${EXTENSION_FILENAME}.${process.pid}.${Date.now()}.tmp`
  );
  writeFileSync(tmpPath, BRIDGE_EXTENSION_SOURCE, 'utf8');
  renameSync(tmpPath, destPath);
  return destPath;
}
