import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { asRecord, errorMessage } from '@shared/guards';

const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** 序列化后通过 `/bootstrap` 暴露给官方 `pi` 子进程的工具定义 */
export interface PiUltraBridgedToolDef {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** `/bootstrap` 返回给子进程扩展的宿主快照 */
export interface PiUltraBootstrapPayload {
  systemPrompt: string;
  tools: PiUltraBridgedToolDef[];
}

/** `/tool-call` 返回给子进程扩展的工具执行结果 */
export interface PiUltraBridgeToolResult {
  content: Array<Record<string, unknown>>;
  details?: Record<string, unknown>;
  isError?: boolean;
}

/** 单个会话注册到回环 HTTP 桥的路由处理器 */
export interface PiUltraBridgeRouteHandler {
  getBootstrap(): PiUltraBootstrapPayload;
  callTool(
    request: {
      toolCallId?: string;
      name: string;
      args: Record<string, unknown>;
    },
    signal: AbortSignal
  ): Promise<PiUltraBridgeToolResult>;
}

/** 注册成功后的回环桥路由句柄 */
export interface PiUltraBridgeRegistration {
  bridgeUrl: string;
  bridgeToken: string;
  close(): void;
}

interface BridgeServerState {
  server: Server;
  port: number;
  token: string;
  routes: Map<string, PiUltraBridgeRouteHandler>;
}

let serverPromise: Promise<BridgeServerState> | undefined;
let activeState: BridgeServerState | undefined;

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text.trim() ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

async function handleBridgeRequest(
  state: BridgeServerState,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  if (req.headers.authorization !== `Bearer ${state.token}`) {
    writeJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const pathname = req.url?.split('?')[0] ?? '';
  const match = /^\/session\/([A-Za-z0-9-]+)\/(bootstrap|tool-call)$/.exec(pathname);
  const routeId = match?.[1];
  const endpoint = match?.[2];
  const route = routeId ? state.routes.get(routeId) : undefined;
  if (!route || !endpoint) {
    writeJson(res, 404, { error: 'Pi Ultra bridge route not found' });
    return;
  }

  if (endpoint === 'bootstrap') {
    if (req.method !== 'GET') {
      res.writeHead(405).end();
      return;
    }
    try {
      writeJson(res, 200, route.getBootstrap());
    } catch (err) {
      writeJson(res, 500, { error: errorMessage(err) });
    }
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }

  let parsed: unknown;
  try {
    parsed = await readJsonBody(req);
  } catch (err) {
    writeJson(res, 400, { error: errorMessage(err) });
    return;
  }

  const record = asRecord(parsed);
  const name = typeof record?.name === 'string' ? record.name.trim() : '';
  if (!name) {
    writeJson(res, 400, { error: 'Missing tool name' });
    return;
  }
  const toolCallId =
    typeof record?.toolCallId === 'string' && record.toolCallId.trim().length > 0
      ? record.toolCallId.trim()
      : undefined;
  const args = asRecord(record?.args) ?? {};

  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', onClose);
  try {
    const result = await route.callTool({ toolCallId, name, args }, controller.signal);
    if (!res.writableEnded) {
      writeJson(res, 200, result);
    }
  } catch (err) {
    if (!res.writableEnded) {
      writeJson(res, 200, {
        content: [{ type: 'text', text: errorMessage(err) }],
        details: {},
        isError: true,
      });
    }
  } finally {
    res.off('close', onClose);
  }
}

async function ensureBridgeServer(): Promise<BridgeServerState> {
  if (serverPromise) return serverPromise;
  serverPromise = new Promise<BridgeServerState>((resolve, reject) => {
    const routes = new Map<string, PiUltraBridgeRouteHandler>();
    const token = randomBytes(32).toString('hex');
    const server = createServer((req, res) => {
      if (!activeState) {
        writeJson(res, 503, { error: 'Pi Ultra bridge server is closing' });
        return;
      }
      void handleBridgeRequest(activeState, req, res);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr) {
        reject(new Error('Failed to bind Pi Ultra bridge server'));
        return;
      }
      const state: BridgeServerState = { server, port: addr.port, token, routes };
      activeState = state;
      resolve(state);
    });
  }).catch((err) => {
    serverPromise = undefined;
    throw err;
  });
  return serverPromise;
}

/** 为当前 Fynvra 会话在共享回环服务上注册独立的工具与上下文路由 */
export async function registerPiUltraBridgeRoute(
  handler: PiUltraBridgeRouteHandler
): Promise<PiUltraBridgeRegistration> {
  const state = await ensureBridgeServer();
  const routeId = randomUUID();
  state.routes.set(routeId, handler);
  return {
    bridgeUrl: `http://127.0.0.1:${state.port}/session/${routeId}`,
    bridgeToken: state.token,
    close: () => {
      state.routes.delete(routeId);
    },
  };
}

/** 关闭整个 Worker 共享的 Pi Ultra 回环桥接服务 */
export async function closePiUltraBridgeServer(): Promise<void> {
  const current = serverPromise;
  serverPromise = undefined;
  activeState = undefined;
  if (!current) return;
  try {
    const state = await current;
    state.routes.clear();
    await new Promise<void>((resolve) => state.server.close(() => resolve()));
  } catch {
    // 服务本身启动失败或已关闭时忽略
  }
}
