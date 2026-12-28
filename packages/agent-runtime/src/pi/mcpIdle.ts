import {
  isJsonRpcNotification,
  isJsonRpcRequest,
  isJsonRpcResponse,
  StdioTransport,
} from '@earendil-works/pi-mcp';

/** 没被调用过的服务器没有会话状态，读完工具列表就能停；用过的可能留着浏览器页面、REPL 变量，多留一会儿 */
export const mcpIdleLimits = { unusedMs: 30_000, usedMs: 30 * 60_000 };

/** 连接和读取工具列表用的请求，不算用过 */
const SETUP_METHODS = new Set(['initialize', 'server/discover', 'tools/list', 'ping']);

function stopWhenIdle(transport: StdioTransport): void {
  const pending = new Set<string>();
  let used = false;
  let timer: NodeJS.Timeout | undefined;

  // 有的服务器把数字 id 以字符串返回，统一按字符串比较
  const settle = (id: unknown) => {
    if (!pending.delete(String(id)) || pending.size > 0) return;
    timer = setTimeout(
      () => {
        // 先报告断开再关进程：关进程要几百毫秒到几秒，这期间的调用必须走 pi 的重连
        (transport as unknown as { emitClose(): void }).emitClose();
        void transport.close().catch(() => undefined);
      },
      used ? mcpIdleLimits.usedMs : mcpIdleLimits.unusedMs
    );
    timer.unref();
  };

  const send = transport.send.bind(transport);
  transport.send = (message) => {
    // subscriptions/listen 会一直挂着，不计入未完成的请求
    if (isJsonRpcRequest(message) && message.method !== 'subscriptions/listen') {
      used ||= !SETUP_METHODS.has(message.method);
      pending.add(String(message.id));
      clearTimeout(timer);
    } else if (
      isJsonRpcNotification(message) &&
      message.method === 'notifications/cancelled' &&
      message.params !== null &&
      typeof message.params === 'object'
    ) {
      // 被取消的请求不会再有响应
      settle((message.params as { requestId?: unknown }).requestId);
    }
    return send(message);
  };
  transport.onMessage((message) => {
    if (isJsonRpcResponse(message)) settle(message.id);
  });
  transport.onClose(() => clearTimeout(timer));
}

const start = StdioTransport.prototype.start;
StdioTransport.prototype.start = function startWithIdleStop(this: StdioTransport) {
  stopWhenIdle(this);
  return start.call(this);
};
