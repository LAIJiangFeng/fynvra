import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface WorkspacePreviewServerDeps {
  getWorkspace(workspaceId: string): { id: string; repoPath: string } | undefined;
}

export interface WorkspacePreviewServer {
  resolveEntryUrl(workspaceId: string, relativePath: string): Promise<string>;
  revokeWorkspace(workspaceId: string): void;
  dispose(): Promise<void>;
}

const TOKEN_BYTES = 16;
const ROUTE_RE = /^\/_ws\/([A-Za-z0-9_-]{22,64})\/(.*)$/;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const UNC_OR_DEVICE_RE = /^[\\/]{2}/;

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
};

function mimeTypeFor(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

function isUnsafeSegment(segment: string): boolean {
  return (
    !segment ||
    segment === '.' ||
    segment === '..' ||
    segment.includes('/') ||
    segment.includes('\\') ||
    segment.includes(':') ||
    segment.includes('\0') ||
    WINDOWS_RESERVED_NAME_RE.test(segment)
  );
}

function isWithinRootStrict(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isSafeLocalPath(realTarget: string): boolean {
  if (UNC_OR_DEVICE_RE.test(realTarget)) return false;
  try {
    return !pathToFileURL(realTarget).hostname;
  } catch {
    return false;
  }
}

function sendStatus(
  res: ServerResponse,
  status: number,
  extraHeaders?: Record<string, string>
): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, {
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end();
}

export function createWorkspacePreviewServer(
  deps: WorkspacePreviewServerDeps
): WorkspacePreviewServer {
  const tokenByWorkspace = new Map<string, string>();
  const workspaceByToken = new Map<string, string>();
  const sockets = new Set<Socket>();

  let server: Server | null = null;
  let activePort = 0;
  let listeningPromise: Promise<number> | null = null;
  let disposed = false;

  const ensureToken = (workspaceId: string): string => {
    const existing = tokenByWorkspace.get(workspaceId);
    if (existing) return existing;
    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    tokenByWorkspace.set(workspaceId, token);
    workspaceByToken.set(token, workspaceId);
    return token;
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (disposed || activePort <= 0) {
      sendStatus(res, 503);
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendStatus(res, 405, { Allow: 'GET, HEAD' });
      return;
    }

    const hostHeader =
      typeof req.headers.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
    if (hostHeader !== `127.0.0.1:${activePort}`) {
      sendStatus(res, 403);
      return;
    }

    const fetchSite = req.headers['sec-fetch-site'];
    const fetchSiteValue = typeof fetchSite === 'string' ? fetchSite.trim().toLowerCase() : '';
    if (fetchSiteValue === 'cross-site') {
      sendStatus(res, 403);
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', `http://127.0.0.1:${activePort}`);
    } catch {
      sendStatus(res, 400);
      return;
    }

    const match = ROUTE_RE.exec(parsedUrl.pathname);
    if (!match) {
      sendStatus(res, 404);
      return;
    }

    const [, token, rawTail] = match;
    const workspaceId = workspaceByToken.get(token);
    if (!workspaceId) {
      sendStatus(res, 404);
      return;
    }

    const workspace = deps.getWorkspace(workspaceId);
    if (!workspace) {
      sendStatus(res, 404);
      return;
    }

    const rawPath = rawTail === '' || rawTail.endsWith('/') ? `${rawTail}index.html` : rawTail;
    const rawParts = rawPath.split('/');
    const segments: string[] = [];
    for (const part of rawParts) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(part);
      } catch {
        sendStatus(res, 400);
        return;
      }
      if (isUnsafeSegment(decoded)) {
        sendStatus(res, 403);
        return;
      }
      segments.push(decoded);
    }

    let rootReal: string;
    try {
      rootReal = await realpath(workspace.repoPath);
    } catch {
      sendStatus(res, 404);
      return;
    }
    if (!isSafeLocalPath(rootReal)) {
      sendStatus(res, 403);
      return;
    }

    const candidate = join(rootReal, ...segments);
    let linkStat: Awaited<ReturnType<typeof lstat>>;
    try {
      linkStat = await lstat(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      sendStatus(res, code === 'ENOENT' || code === 'ENOTDIR' ? 404 : 403);
      return;
    }

    if (linkStat.isSymbolicLink()) {
      sendStatus(res, 403);
      return;
    }

    let targetReal: string;
    try {
      targetReal = await realpath(candidate);
    } catch {
      sendStatus(res, 404);
      return;
    }
    if (!isSafeLocalPath(targetReal) || !isWithinRootStrict(rootReal, targetReal)) {
      sendStatus(res, 403);
      return;
    }

    if (linkStat.isDirectory()) {
      if (!parsedUrl.pathname.endsWith('/')) {
        const indexPath = join(candidate, 'index.html');
        try {
          const indexLink = await lstat(indexPath);
          if (!indexLink.isSymbolicLink() && indexLink.isFile()) {
            const indexReal = await realpath(indexPath);
            if (isSafeLocalPath(indexReal) && isWithinRootStrict(rootReal, indexReal)) {
              sendStatus(res, 302, {
                Location: `${parsedUrl.pathname}/${parsedUrl.search}`,
              });
              return;
            }
          }
        } catch {
          // 目录下无可读 index.html 时统一返回 404，不暴露目录列表。
        }
      }
      sendStatus(res, 404);
      return;
    }

    if (!linkStat.isFile()) {
      sendStatus(res, 404);
      return;
    }

    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(targetReal, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      sendStatus(res, code === 'ENOENT' || code === 'ENOTDIR' ? 404 : 403);
      return;
    }

    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        await handle.close();
        sendStatus(res, 404);
        return;
      }

      const headers: Record<string, string> = {
        'Content-Type': mimeTypeFor(targetReal),
        'Content-Length': String(info.size),
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      };

      if (method === 'HEAD') {
        await handle.close();
        res.writeHead(200, headers);
        res.end();
        return;
      }

      res.writeHead(200, headers);
      const stream = handle.createReadStream({ autoClose: true });
      const destroyStream = () => {
        if (!stream.destroyed) stream.destroy();
      };
      res.once('close', destroyStream);
      stream.once('error', () => {
        res.off('close', destroyStream);
        if (!res.writableEnded) res.destroy();
      });
      stream.once('close', () => {
        res.off('close', destroyStream);
      });
      stream.pipe(res);
    } catch {
      await handle.close().catch(() => undefined);
      sendStatus(res, 500);
    }
  };

  const ensureListening = (): Promise<number> => {
    if (disposed) return Promise.reject(new Error('Preview server disposed'));
    if (activePort > 0) return Promise.resolve(activePort);
    if (listeningPromise) return listeningPromise;

    listeningPromise = new Promise<number>((resolve, reject) => {
      const srv = createServer((req, res) => {
        void handleRequest(req, res).catch(() => {
          sendStatus(res, 500);
        });
      });

      srv.on('connection', (socket) => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
      });

      const onStartupError = (error: Error) => {
        server = null;
        listeningPromise = null;
        activePort = 0;
        reject(error);
      };

      srv.once('error', onStartupError);
      srv.listen({ host: '127.0.0.1', port: 0 }, () => {
        srv.off('error', onStartupError);
        const addr = srv.address() as AddressInfo | null;
        if (!addr || typeof addr.port !== 'number' || addr.port <= 0) {
          listeningPromise = null;
          srv.close();
          reject(new Error('Failed to bind workspace preview server port'));
          return;
        }
        server = srv;
        activePort = addr.port;
        if (disposed) {
          for (const socket of sockets) socket.destroy();
          sockets.clear();
          srv.close();
          activePort = 0;
          server = null;
          listeningPromise = null;
          reject(new Error('Preview server disposed'));
          return;
        }
        resolve(activePort);
      });
    });

    return listeningPromise;
  };

  return {
    async resolveEntryUrl(workspaceId, relativePath) {
      if (disposed) throw new Error('Preview server disposed');
      const workspace = deps.getWorkspace(workspaceId);
      if (!workspace) throw new Error('Workspace not found');

      if (!relativePath || typeof relativePath !== 'string') {
        throw new Error('Invalid relative path');
      }
      const parts = relativePath.split('/');
      if (parts.some((part) => isUnsafeSegment(part))) {
        throw new Error('Invalid relative path');
      }

      const port = await ensureListening();
      const token = ensureToken(workspaceId);
      const encoded = parts.map((part) => encodeURIComponent(part)).join('/');
      return `http://127.0.0.1:${port}/_ws/${token}/${encoded}`;
    },

    revokeWorkspace(workspaceId) {
      const token = tokenByWorkspace.get(workspaceId);
      if (!token) return;
      tokenByWorkspace.delete(workspaceId);
      workspaceByToken.delete(token);
    },

    async dispose() {
      disposed = true;
      tokenByWorkspace.clear();
      workspaceByToken.clear();
      activePort = 0;
      listeningPromise = null;

      const srv = server;
      server = null;
      if (!srv) return;

      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();

      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    },
  };
}
