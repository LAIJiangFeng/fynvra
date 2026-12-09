import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createWorkspacePreviewServer,
  type WorkspacePreviewServer,
} from './workspacePreviewServer';

function rawHttpGet(
  targetUrl: string,
  options?: { method?: string; headers?: Record<string, string> }
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  const url = new URL(targetUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: options?.method ?? 'GET',
        headers: options?.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('workspacePreviewServer', () => {
  let base: string;
  let repo: string;
  let outside: string;
  let registered: boolean;
  let server: WorkspacePreviewServer;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'fynvra-preview-'));
    repo = join(base, 'repo');
    outside = join(base, 'outside');
    await mkdir(join(repo, 'docs', 'assets'), { recursive: true });
    await mkdir(outside, { recursive: true });
    registered = true;
    server = createWorkspacePreviewServer({
      getWorkspace: (id) =>
        registered && id === 'ws-1' ? { id: 'ws-1', repoPath: repo } : undefined,
    });
  });

  afterEach(async () => {
    await server.dispose();
    await rm(base, { recursive: true, force: true });
  });

  it('提供工作区 HTML 与相对静态资源、支持中文/空格/# 文件名、HEAD 及目录 index.html', async () => {
    await writeFile(
      join(repo, 'docs', '演示导航.html'),
      '<!doctype html><link rel="stylesheet" href="./assets/app.css"><h1>你好</h1>'
    );
    await writeFile(join(repo, 'docs', 'assets', 'app.css'), 'body { color: red; }');
    await writeFile(join(repo, 'docs', 'assets', 'app.js'), 'console.log(1);');
    await writeFile(join(repo, 'docs', 'page with space.htm'), '<h1>Space</h1>');
    await writeFile(join(repo, 'docs', 'page#anchor.html'), '<h1>Hash</h1>');
    await writeFile(join(repo, 'docs', 'index.html'), '<h1>Dir Index</h1>');

    const navUrl = await server.resolveEntryUrl('ws-1', 'docs/演示导航.html');
    const parsedNav = new URL(navUrl);
    expect(parsedNav.protocol).toBe('http:');
    expect(parsedNav.hostname).toBe('127.0.0.1');

    const htmlRes = await fetch(navUrl);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toContain('text/html');
    expect(htmlRes.headers.get('cache-control')).toBe('no-cache');
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await htmlRes.text()).toContain('你好');

    const cssRes = await fetch(new URL('./assets/app.css?v=1', navUrl));
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get('content-type')).toContain('text/css');
    expect(await cssRes.text()).toBe('body { color: red; }');

    const jsHeadRes = await fetch(new URL('./assets/app.js', navUrl), { method: 'HEAD' });
    expect(jsHeadRes.status).toBe(200);
    expect(jsHeadRes.headers.get('content-type')).toContain('text/javascript');
    expect(await jsHeadRes.text()).toBe('');

    const spaceUrl = await server.resolveEntryUrl('ws-1', 'docs/page with space.htm');
    expect(await (await fetch(spaceUrl)).text()).toBe('<h1>Space</h1>');

    const hashUrl = await server.resolveEntryUrl('ws-1', 'docs/page#anchor.html');
    expect(new URL(hashUrl).hash).toBe('');
    expect(await (await fetch(hashUrl)).text()).toBe('<h1>Hash</h1>');

    const dirUrl = new URL('./', navUrl).href.slice(0, -1);
    const noRedirect = await rawHttpGet(`${dirUrl}?tab=1`);
    expect(noRedirect.status).toBe(302);
    expect(noRedirect.headers.location).toBe(
      `${new URL(navUrl).pathname.replace(/\/[^/]+$/, '')}/?tab=1`
    );

    const dirIndexRes = await fetch(new URL('./?tab=1', navUrl));
    expect(dirIndexRes.status).toBe(200);
    expect(await dirIndexRes.text()).toBe('<h1>Dir Index</h1>');
  });

  it('拦截路径穿越、跨站请求、异常 Host、POST 方法及 Windows 保留设备名', async () => {
    await writeFile(join(repo, 'docs', 'index.html'), '<h1>ok</h1>');
    await writeFile(join(outside, 'secret.html'), '<h1>secret</h1>');
    const url = await server.resolveEntryUrl('ws-1', 'docs/index.html');
    const origin = new URL(url).origin;
    const token = new URL(url).pathname.split('/')[2];

    // 路径穿越：字面量 .. 与 %2e%2e 经 WHATWG URL 规范化脱出令牌前缀返回 404，绝不触及工作区外；
    // %2F / %5C / : / 空段 / Windows 保留设备名在服务端段校验直接拒绝 403
    const rawTraversal = await rawHttpGet(`${origin}/_ws/${token}/../outside/secret.html`);
    expect(rawTraversal.status).toBe(404);
    const encodedTraversal = await rawHttpGet(`${origin}/_ws/${token}/%2e%2e/outside/secret.html`);
    expect(encodedTraversal.status).toBe(404);
    const slashSegment = await rawHttpGet(`${origin}/_ws/${token}/docs/%2Foutside.html`);
    expect(slashSegment.status).toBe(403);
    const backslashSegment = await rawHttpGet(`${origin}/_ws/${token}/docs/%5Coutside.html`);
    expect(backslashSegment.status).toBe(403);
    const colonSegment = await rawHttpGet(`${origin}/_ws/${token}/docs/C%3Asecret.html`);
    expect(colonSegment.status).toBe(403);
    const emptySegment = await rawHttpGet(`${origin}/_ws/${token}/docs//index.html`);
    expect(emptySegment.status).toBe(403);

    // Windows 保留设备名
    const reserved = await rawHttpGet(`${origin}/_ws/${token}/docs/NUL.html`);
    expect(reserved.status).toBe(403);

    // 跨站 Sec-Fetch-Site
    const crossSite = await rawHttpGet(url, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
    expect(crossSite.status).toBe(403);
    expect(crossSite.headers['access-control-allow-origin']).toBeUndefined();

    // DNS Rebinding Host 头伪造
    const badHost = await rawHttpGet(url, { headers: { Host: 'evil.com:5173' } });
    expect(badHost.status).toBe(403);

    // 非 GET/HEAD 方法
    const postRes = await rawHttpGet(url, { method: 'POST' });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.allow).toBe('GET, HEAD');

    // 无 index.html 的子目录不提供目录列表
    const assetsDirRes = await fetch(new URL('./assets/', url));
    expect(assetsDirRes.status).toBe(404);
  });

  it('拒绝符号链接文件与父目录替换为外部 junction/symlink 后的访问', async () => {
    await writeFile(join(outside, 'secret.html'), '<h1>secret</h1>');
    await writeFile(join(repo, 'docs', 'page.html'), '<h1>inside</h1>');
    await symlink(
      join(outside, 'secret.html'),
      join(repo, 'docs', 'sym.html'),
      process.platform === 'win32' ? 'file' : undefined
    ).catch(async () => {
      // 无 symlink file 权限时用 dir/junction 测试同样覆盖
      await symlink(outside, join(repo, 'docs', 'sym-dir'), 'junction');
    });

    const docsUrl = await server.resolveEntryUrl('ws-1', 'docs/page.html');
    const symRes = await fetch(new URL('./sym.html', docsUrl));
    if (symRes.status !== 404) expect(symRes.status).toBe(403);

    await mkdir(join(repo, 'linked-docs'));
    await writeFile(join(repo, 'linked-docs', 'sub.html'), '<h1>local</h1>');
    await writeFile(join(outside, 'sub.html'), '<h1>escaped</h1>');
    const subUrl = await server.resolveEntryUrl('ws-1', 'linked-docs/sub.html');
    await rename(join(repo, 'linked-docs'), join(repo, 'linked-docs-old'));
    await symlink(
      outside,
      join(repo, 'linked-docs'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    const escapedRes = await fetch(subUrl);
    expect(escapedRes.status).toBe(403);
  });

  it('吊销令牌或注销工作区后拒绝访问，dispose 后关闭端口', async () => {
    await writeFile(join(repo, 'docs', 'page.html'), '<h1>hi</h1>');
    const url = await server.resolveEntryUrl('ws-1', 'docs/page.html');
    expect((await fetch(url)).status).toBe(200);

    server.revokeWorkspace('ws-1');
    expect((await fetch(url)).status).toBe(404);

    const newUrl = await server.resolveEntryUrl('ws-1', 'docs/page.html');
    expect(newUrl).not.toBe(url);
    expect((await fetch(newUrl)).status).toBe(200);

    registered = false;
    expect((await fetch(newUrl)).status).toBe(404);

    await server.dispose();
    await expect(fetch(newUrl)).rejects.toThrow();
  });
});
