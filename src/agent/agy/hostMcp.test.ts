import { afterEach, describe, expect, it } from 'vitest';
import { closeHostMcp, registerHostMcpRoute } from './hostMcp';

afterEach(async () => {
  await closeHostMcp();
});

describe('Host MCP loopback server', () => {
  it('enforces Bearer auth, routes per session, and shuts down cleanly', async () => {
    const routeA = await registerHostMcpRoute({
      listTools: () => [
        { name: 'ping_tool', description: 'Ping', inputSchema: { type: 'object', properties: {} } },
      ],
      callTool: async (name, args) => ({
        content: [{ type: 'text', text: `${name}:${JSON.stringify(args)}` }],
      }),
    });

    const routeB = await registerHostMcpRoute({
      listTools: () => [],
      callTool: async () => ({ content: [{ type: 'text', text: 'fromB' }] }),
    });

    const unauth = await fetch(routeA.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(unauth.status).toBe(401);

    const authHeaders = {
      'content-type': 'application/json',
      authorization: routeA.headers[0]?.value ?? '',
    };

    const initResp = await fetch(routeA.url, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(initResp.status).toBe(200);
    expect(await initResp.json()).toMatchObject({
      result: { serverInfo: { name: 'fynvra' } },
    });

    const listA = await fetch(routeA.url, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    }).then((r) => r.json());
    expect(listA.result.tools).toHaveLength(1);

    const listB = await fetch(routeB.url, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    }).then((r) => r.json());
    expect(listB.result.tools).toEqual([]);

    const callRes = await fetch(routeA.url, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'ping_tool', arguments: { ok: true } },
      }),
    }).then((r) => r.json());
    expect(callRes.result.content[0].text).toBe('ping_tool:{"ok":true}');

    routeA.close();
    const afterClose = await fetch(routeA.url, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list' }),
    });
    expect(afterClose.status).toBe(404);
  });
});
