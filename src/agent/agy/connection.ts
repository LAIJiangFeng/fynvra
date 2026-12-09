import type { Readable, Writable } from 'node:stream';
import {
  AGY_PROTOCOL_ERROR_MESSAGE,
  AGY_SIGNED_OUT_MESSAGE,
  SIGNED_OUT_NO_BROWSER,
} from '@shared/agy/constants';
import { asRecord, errorMessage } from '@shared/guards';

const SIGNED_OUT_TEXT = /not (?:logged|signed) in|sign in/i;

export class AgyRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'AgyRpcError';
    this.code = code;
    this.data = data;
  }
}

export interface AgyRpcConnection {
  request<T = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<T>;
  requestInOrder<T = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<T>;
  notify(method: string, params?: unknown): void;
  setRequestHandler(handler: (method: string, params: unknown) => Promise<unknown>): void;
  setNotificationHandler(handler: (method: string, params: unknown) => void): void;
  close(reason?: Error): void;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  cleanup?: () => void;
}

function classifyNonJsonLine(line: string): Error {
  if (line.includes(SIGNED_OUT_NO_BROWSER) || SIGNED_OUT_TEXT.test(line)) {
    return new AgyRpcError(-32000, AGY_SIGNED_OUT_MESSAGE, { output: line });
  }
  return new Error(`${AGY_PROTOCOL_ERROR_MESSAGE}: ${line.slice(0, 200)}`);
}

/**
 * Newline-delimited JSON-RPC 2.0 transport over ACP stdio streams.
 */
export function createAgyRpcConnection(stdout: Readable, stdin: Writable): AgyRpcConnection {
  let nextId = 1;
  let closedError: Error | undefined;
  let buffer = '';
  let writeChain = Promise.resolve();
  let requestHandler: ((method: string, params: unknown) => Promise<unknown>) | undefined;
  let notificationHandler: ((method: string, params: unknown) => void) | undefined;
  const pending = new Map<number, PendingRequest>();

  const rejectAll = (reason: Error) => {
    if (closedError) return;
    closedError = reason;
    for (const entry of pending.values()) {
      entry.cleanup?.();
      entry.reject(reason);
    }
    pending.clear();
  };

  const writeLine = (payload: Record<string, unknown>): void => {
    if (closedError || stdin.destroyed || stdin.writableEnded) return;
    stdin.write(`${JSON.stringify(payload)}\n`);
  };

  const handleIncomingRequest = async (id: unknown, method: string, params: unknown) => {
    if (!requestHandler) {
      writeLine({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
      return;
    }
    try {
      const result = await requestHandler(method, params);
      writeLine({ jsonrpc: '2.0', id, result: result ?? null });
    } catch (error) {
      if (error instanceof AgyRpcError) {
        writeLine({
          jsonrpc: '2.0',
          id,
          error: {
            code: error.code,
            message: error.message,
            ...(error.data !== undefined ? { data: error.data } : {}),
          },
        });
        return;
      }
      writeLine({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: errorMessage(error) },
      });
    }
  };

  const handleLine = (rawLine: string) => {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      rejectAll(classifyNonJsonLine(line));
      return;
    }
    const msg = asRecord(parsed);
    if (!msg) return;

    if (typeof msg.method === 'string') {
      if (msg.id !== undefined) {
        void handleIncomingRequest(msg.id, msg.method, msg.params);
      } else {
        notificationHandler?.(msg.method, msg.params);
      }
      return;
    }

    const id = typeof msg.id === 'number' ? msg.id : undefined;
    if (id === undefined) return;
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    entry.cleanup?.();

    const err = asRecord(msg.error);
    if (err) {
      const code = typeof err.code === 'number' ? err.code : -32603;
      const message = typeof err.message === 'string' ? err.message : 'ACP request failed';
      entry.reject(new AgyRpcError(code, message, err.data));
      return;
    }
    entry.resolve(msg.result);
  };

  const sendRequest = <T>(
    method: string,
    params: unknown,
    signal: AbortSignal | undefined,
    ordered: boolean
  ): Promise<T> => {
    if (closedError) return Promise.reject(closedError);
    if (signal?.aborted) return Promise.reject(new Error('Aborted'));

    return new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const onAbort = () => {
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        entry.cleanup?.();
        reject(new Error('Aborted'));
      };
      const cleanup = signal
        ? () => {
            signal.removeEventListener('abort', onAbort);
          }
        : undefined;
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        cleanup,
      });

      const sendNow = () => {
        if (!pending.has(id)) return;
        if (closedError) {
          pending.delete(id);
          cleanup?.();
          reject(closedError);
          return;
        }
        try {
          writeLine({
            jsonrpc: '2.0',
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          });
        } catch (error) {
          pending.delete(id);
          cleanup?.();
          reject(error instanceof Error ? error : new Error(errorMessage(error)));
        }
      };

      if (ordered) {
        writeChain = writeChain.then(sendNow);
      } else {
        sendNow();
      }
    });
  };

  stdout.setEncoding('utf8');
  stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      handleLine(line);
      newlineIndex = buffer.indexOf('\n');
    }
  });
  stdout.on('end', () => {
    if (buffer.trim()) {
      handleLine(buffer);
      buffer = '';
    }
    rejectAll(new Error('agy ACP connection closed'));
  });
  stdout.on('error', (error) => rejectAll(error));
  stdin.on('error', (error) => rejectAll(error));

  return {
    request: (method, params, signal) => sendRequest(method, params, signal, false),
    requestInOrder: (method, params, signal) => sendRequest(method, params, signal, true),
    notify: (method, params) => {
      writeLine({
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {}),
      });
    },
    setRequestHandler: (handler) => {
      requestHandler = handler;
    },
    setNotificationHandler: (handler) => {
      notificationHandler = handler;
    },
    close: (reason) => rejectAll(reason ?? new Error('agy ACP connection closed')),
  };
}
