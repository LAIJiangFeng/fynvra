import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AGY_MCP_SERVER_NAME } from '@shared/agy/constants';
import type { HostMcpToolEntry } from '@shared/agy/hostTools';
import { asRecord, errorMessage } from '@shared/guards';

const MAX_BODY_BYTES = 1024 * 1024;
const MCP_PROTOCOL_VERSION = '2024-11-05';

export interface HostMcpCallResult {
  content: Array<Record<string, unknown>>;
  isError?: boolean;
}

export interface HostMcpRouteHandler {
  listTools(): HostMcpToolEntry[];
  callTool(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<HostMcpCallResult>;
}

export interface HostMcpRegistration {
  url: string;
  headers: Array<{ name: string; value: string }>;
  close(): void;
}

interface HostMcpServerState {
  server: Server;
  port: number;
  token: string;
  routes: Map<string, HostMcpRouteHandler>;
}

let serverPromise: Promise<HostMcpServerState> | undefined;
let activeState: HostMcpServerState | undefined;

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
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

async function handleMcpRequest(
  state: HostMcpServerState,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  if (req.headers.authorization !== `Bearer ${state.token}`) {
    writeJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const url = req.url?.split('?')[0] ?? '';
  const match = /^\/mcp\/([A-Za-z0-9-]+)$/.exec(url);
  const route = match?.[1] ? state.routes.get(match[1]) : undefined;
  if (!route) {
    writeJson(res, 404, { error: 'MCP route not found' });
    return;
  }

  if (req.method === 'DELETE') {
    res.writeHead(204).end();
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }

  let parsed: unknown;
  try {
    parsed = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: errorMessage(error) },
    });
    return;
  }

  const msg = asRecord(parsed);
  if (!msg || typeof msg.method !== 'string') {
    writeJson(res, 400, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid JSON-RPC request' },
    });
    return;
  }

  const { id, method, params } = msg;
  if (id === undefined) {
    res.writeHead(202).end();
    return;
  }

  const rpcId = id as string | number | null;
  if (method === 'initialize') {
    writeJson(res, 200, {
      jsonrpc: '2.0',
      id: rpcId,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: AGY_MCP_SERVER_NAME, version: '0.1.0' },
      },
    });
    return;
  }
  if (method === 'ping') {
    writeJson(res, 200, { jsonrpc: '2.0', id: rpcId, result: {} });
    return;
  }
  if (method === 'tools/list') {
    writeJson(res, 200, {
      jsonrpc: '2.0',
      id: rpcId,
      result: { tools: route.listTools() },
    });
    return;
  }
  if (method === 'tools/call') {
    const callParams = asRecord(params);
    const toolName = typeof callParams?.name === 'string' ? callParams.name : '';
    if (!toolName) {
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id: rpcId,
        error: { code: -32602, message: 'Missing tool name' },
      });
      return;
    }
    const args = asRecord(callParams?.arguments) ?? {};
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once('close', onClose);
    try {
      const result = await route.callTool(toolName, args, controller.signal);
      if (!res.writableEnded) {
        writeJson(res, 200, { jsonrpc: '2.0', id: rpcId, result });
      }
    } catch (error) {
      if (!res.writableEnded) {
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            content: [{ type: 'text', text: errorMessage(error) }],
            isError: true,
          },
        });
      }
    } finally {
      res.removeListener('close', onClose);
    }
    return;
  }

  writeJson(res, 200, {
    jsonrpc: '2.0',
    id: rpcId,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

async function ensureHostMcpServer(): Promise<HostMcpServerState> {
  if (activeState) return activeState;
  if (serverPromise) return serverPromise;

  serverPromise = new Promise<HostMcpServerState>((resolve, reject) => {
    const token = randomBytes(32).toString('hex');
    const routes = new Map<string, HostMcpRouteHandler>();
    const server = createServer((req, res) => {
      void handleMcpRequest(state, req, res);
    });
    const state: HostMcpServerState = { server, port: 0, token, routes };

    const onError = (error: Error) => {
      serverPromise = undefined;
      reject(error);
    };
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      const addr = server.address() as AddressInfo | null;
      if (!addr) {
        serverPromise = undefined;
        reject(new Error('Failed to bind Fynvra Host MCP loopback server'));
        return;
      }
      state.port = addr.port;
      activeState = state;
      resolve(state);
    });
  });

  return serverPromise;
}

/**
 * Expose a Bearer-authenticated loopback HTTP MCP route for one `agy` session inside the worker.
 */
export async function registerHostMcpRoute(
  handler: HostMcpRouteHandler
): Promise<HostMcpRegistration> {
  const state = await ensureHostMcpServer();
  const routeId = randomUUID();
  state.routes.set(routeId, handler);
  return {
    url: `http://127.0.0.1:${state.port}/mcp/${routeId}`,
    headers: [{ name: 'Authorization', value: `Bearer ${state.token}` }],
    close() {
      state.routes.delete(routeId);
    },
  };
}

export async function closeHostMcp(): Promise<void> {
  const pending = serverPromise;
  const current = activeState ?? (pending ? await pending.catch(() => undefined) : undefined);
  serverPromise = undefined;
  activeState = undefined;
  if (!current) return;
  current.routes.clear();
  await new Promise<void>((resolve) => {
    current.server.close(() => resolve());
  });
}
