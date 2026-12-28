import {
  isJsonRpcNotification,
  isJsonRpcRequest,
  isJsonRpcResponse,
  type JsonRpcMessage,
  McpConnectionClosedError,
  type McpTransport,
  type McpTransportSendOptions,
  StdioTransport,
} from '@earendil-works/pi-mcp';

export const DEFAULT_MCP_IDLE_UNUSED_MS = 30_000;
export const DEFAULT_MCP_IDLE_USED_MS = 30 * 60 * 1_000;

const PASSIVE_METHODS = new Set([
  'initialize',
  'server/discover',
  'tools/list',
  'ping',
  'subscriptions/listen',
]);
const SUBSCRIPTION_METHOD = 'subscriptions/listen';
const CANCELLED_NOTIFICATION = 'notifications/cancelled';

export interface StdioIdleOptions {
  /** 从没被调用过时，最后一个请求完成后的空闲停止时限（毫秒），默认 30 秒 */
  unusedMs?: number;
  /** 被调用过时，最后一个请求完成后的空闲停止时限（毫秒），默认 30 分钟 */
  usedMs?: number;
}

interface TransportInternals {
  started?: boolean;
  closed?: boolean;
  emitClose(): void;
}

interface IdleController {
  markStarted(): void;
  configure(options: StdioIdleOptions): void;
  dispose(): void;
}

const controllers = new WeakMap<StdioTransport, IdleController>();

let defaultIdleOptions: Required<StdioIdleOptions> = {
  unusedMs: DEFAULT_MCP_IDLE_UNUSED_MS,
  usedMs: DEFAULT_MCP_IDLE_USED_MS,
};
let patched = false;

function isJsonRpcId(value: unknown): value is string | number {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function getCancelledRequestId(message: JsonRpcMessage): string | undefined {
  if (!isJsonRpcNotification(message) || message.method !== CANCELLED_NOTIFICATION) {
    return undefined;
  }
  const params = message.params;
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    return undefined;
  }
  const requestId = (params as { requestId?: unknown }).requestId;
  return isJsonRpcId(requestId) ? String(requestId) : undefined;
}

function createController(transport: StdioTransport, options: StdioIdleOptions): IdleController {
  if ((transport as unknown as TransportInternals).closed) {
    const noop = () => {};
    const closedController: IdleController = {
      markStarted: noop,
      configure: noop,
      dispose: noop,
    };
    controllers.set(transport, closedController);
    return closedController;
  }

  let unusedMs = options.unusedMs ?? defaultIdleOptions.unusedMs;
  let usedMs = options.usedMs ?? defaultIdleOptions.usedMs;
  let used = false;
  let started = Boolean((transport as unknown as TransportInternals).started);
  let stopped = false;
  const inFlight = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const dispose = () => {
    if (stopped) return;
    stopped = true;
    clearTimer();
    offMessage();
    offClose();
  };

  const stopByIdle = () => {
    if (stopped) return;
    dispose();
    // 先触发 close 让 McpClient / pi 立刻把连接置为 disconnected，再关进程；
    // 终止进程树可能耗时数百毫秒到数秒，期间的新调用必须走重连而不是打向退出中的管道。
    (transport as unknown as TransportInternals).emitClose();
    void transport.close().catch(() => {});
  };

  const armTimer = () => {
    clearTimer();
    if (!started || stopped || inFlight.size > 0) return;
    const delay = used ? usedMs : unusedMs;
    if (!Number.isFinite(delay) || delay < 0) return;
    timer = setTimeout(stopByIdle, delay);
    // 不让空闲看门狗定时器阻止宿主进程退出
    timer.unref();
  };

  const offMessage = transport.onMessage((message) => {
    if (stopped || !isJsonRpcResponse(message)) return;
    // 部分服务器会把数字请求 id 以字符串回传，统一转字符串比较
    if (inFlight.delete(String(message.id)) && inFlight.size === 0) {
      armTimer();
    }
  });

  const offClose = transport.onClose(() => {
    dispose();
  });

  const origSend = transport.send.bind(transport) as McpTransport['send'];
  transport.send = async (message: JsonRpcMessage, sendOptions?: McpTransportSendOptions) => {
    if (stopped) {
      // 空闲停止已开始但旧进程可能仍在退出，拒绝继续向其管道发送
      throw new McpConnectionClosedError();
    }
    if (isJsonRpcRequest(message)) {
      if (!PASSIVE_METHODS.has(message.method)) {
        used = true;
      }
      // subscriptions/listen 会一直挂着等待通知，不计入未完成请求，也不刷新空闲倒计时
      if (message.method !== SUBSCRIPTION_METHOD) {
        const id = String(message.id);
        inFlight.add(id);
        clearTimer();
        try {
          return await origSend(message, sendOptions);
        } catch (error) {
          inFlight.delete(id);
          if (inFlight.size === 0) {
            armTimer();
          }
          throw error;
        }
      }
      return origSend(message, sendOptions);
    }
    const cancelledId = getCancelledRequestId(message);
    if (cancelledId !== undefined) {
      // 被客户端取消的请求不会再有响应，立即移除以免把进程一直挂住
      if (inFlight.delete(cancelledId) && inFlight.size === 0) {
        armTimer();
      }
    }
    return origSend(message, sendOptions);
  };

  const origClose = transport.close.bind(transport);
  transport.close = () => {
    dispose();
    return origClose();
  };

  if (started && inFlight.size === 0) {
    armTimer();
  }

  const controller: IdleController = {
    markStarted() {
      if (stopped || (transport as unknown as TransportInternals).closed) {
        dispose();
        return;
      }
      started = true;
      if (inFlight.size === 0 && timer === undefined) {
        armTimer();
      }
    },
    configure(next) {
      if (next.unusedMs !== undefined) unusedMs = next.unusedMs;
      if (next.usedMs !== undefined) usedMs = next.usedMs;
      if (started && !stopped && inFlight.size === 0) {
        armTimer();
      }
    },
    dispose,
  };

  controllers.set(transport, controller);
  return controller;
}

/**
 * 为单个 `StdioTransport` 实例挂载空闲自动停止逻辑；对同一实例幂等，重复调用只更新时限。
 */
export function attachStdioIdleStop(
  transport: StdioTransport,
  options?: StdioIdleOptions
): StdioTransport {
  const existing = controllers.get(transport);
  if (existing) {
    if (options) existing.configure(options);
    return transport;
  }
  createController(transport, options ?? {});
  return transport;
}

/**
 * 包装 `StdioTransport.prototype.start`，让经 pi 创建的每个 stdio MCP 传输自动具备空闲停止能力。
 * 传入 `options` 可覆盖原型包装使用的默认时限（供测试缩短），返回恢复先前默认值的函数。
 */
export function installStdioIdleStop(options?: StdioIdleOptions): () => void {
  const previous = defaultIdleOptions;
  if (options) {
    defaultIdleOptions = {
      unusedMs: options.unusedMs ?? previous.unusedMs,
      usedMs: options.usedMs ?? previous.usedMs,
    };
  }
  if (!patched) {
    patched = true;
    const origStart = StdioTransport.prototype.start;
    StdioTransport.prototype.start = async function startWithIdleStop(this: StdioTransport) {
      const wasStarted = Boolean((this as unknown as TransportInternals).started);
      const controller = controllers.get(this) ?? createController(this, defaultIdleOptions);
      try {
        await origStart.call(this);
      } catch (error) {
        // 二次 start() 抛出 already started 时不能销毁初次启动的空闲跟踪
        if (!wasStarted) {
          controller.dispose();
        }
        throw error;
      }
      controller.markStarted();
    };
  }
  return () => {
    defaultIdleOptions = previous;
  };
}

// 模块加载时立即启用，使所有后续经 pi 启动的 stdio MCP 都自动带上空闲停止
installStdioIdleStop();
