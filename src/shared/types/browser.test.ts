import { describe, expect, it } from 'vitest';
import {
  isLoopbackBrowserUrl,
  normalizeBrowserInputUrl,
  parseBrowserActionInput,
  parseBrowserBoundsInput,
  parseBrowserNavigateInput,
  parseBrowserSetOpenInput,
  parseBrowserWorkspaceInput,
} from './browser';

describe('normalizeBrowserInputUrl', () => {
  it('normalizes port shortcuts and bare loopback hosts to http', () => {
    expect(normalizeBrowserInputUrl(':5173')).toEqual({ ok: true, url: 'http://localhost:5173/' });
    expect(normalizeBrowserInputUrl(':3000/app?x=1')).toEqual({
      ok: true,
      url: 'http://localhost:3000/app?x=1',
    });
    expect(normalizeBrowserInputUrl('localhost:5173')).toEqual({
      ok: true,
      url: 'http://localhost:5173/',
    });
    expect(normalizeBrowserInputUrl('app.localhost:8080/home')).toEqual({
      ok: true,
      url: 'http://app.localhost:8080/home',
    });
    expect(normalizeBrowserInputUrl('127.0.0.1:4173')).toEqual({
      ok: true,
      url: 'http://127.0.0.1:4173/',
    });
    expect(normalizeBrowserInputUrl('[::1]:3000')).toEqual({
      ok: true,
      url: 'http://[::1]:3000/',
    });
  });

  it('normalizes bare domains with dots to https and keeps explicit http/https', () => {
    expect(normalizeBrowserInputUrl('example.com/docs')).toEqual({
      ok: true,
      url: 'https://example.com/docs',
    });
    expect(normalizeBrowserInputUrl('example.com:8443/api')).toEqual({
      ok: true,
      url: 'https://example.com:8443/api',
    });
    expect(normalizeBrowserInputUrl('  http://localhost:5173/test  ')).toEqual({
      ok: true,
      url: 'http://localhost:5173/test',
    });
  });

  it('rejects empty strings, control chars, non-http schemes, credentials, and single-label hosts', () => {
    for (const bad of [
      '',
      '   ',
      'http://localhost:5173/\n',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,hi',
      'about:blank',
      'ftp://example.com',
      'http://user:pass@localhost:5173',
      'http://localhost:0',
      'intranet',
      'a'.repeat(2050),
    ]) {
      expect(normalizeBrowserInputUrl(bad).ok, bad).toBe(false);
    }
  });
});

describe('isLoopbackBrowserUrl', () => {
  it('identifies loopback http(s) URLs only', () => {
    expect(isLoopbackBrowserUrl('http://localhost:5173')).toBe(true);
    expect(isLoopbackBrowserUrl('http://sub.localhost:3000/a')).toBe(true);
    expect(isLoopbackBrowserUrl('http://127.0.0.1:8080')).toBe(true);
    expect(isLoopbackBrowserUrl('http://[::1]:5173')).toBe(true);
    expect(isLoopbackBrowserUrl('https://example.com')).toBe(false);
    expect(isLoopbackBrowserUrl('http://192.168.1.2')).toBe(false);
    expect(isLoopbackBrowserUrl('file:///etc/hosts')).toBe(false);
  });
});

describe('browser IPC parsers', () => {
  it('validates workspace input and rejects extra keys', () => {
    expect(parseBrowserWorkspaceInput({ workspaceId: 'ws_1' })).toEqual({ workspaceId: 'ws_1' });
    expect(parseBrowserWorkspaceInput({ workspaceId: 'ws_1', extra: true })).toBeNull();
    expect(parseBrowserWorkspaceInput({ workspaceId: '../bad' })).toBeNull();
    expect(parseBrowserWorkspaceInput(null)).toBeNull();
  });

  it('validates set-open input', () => {
    expect(parseBrowserSetOpenInput({ workspaceId: 'ws_1', open: true })).toEqual({
      workspaceId: 'ws_1',
      open: true,
    });
    expect(parseBrowserSetOpenInput({ workspaceId: 'ws_1', open: 'true' })).toBeNull();
    expect(parseBrowserSetOpenInput({ workspaceId: 'ws_1', open: true, x: 1 })).toBeNull();
  });

  it('validates navigate input', () => {
    expect(parseBrowserNavigateInput({ workspaceId: 'ws_1', url: 'localhost:5173' })).toEqual({
      workspaceId: 'ws_1',
      url: 'localhost:5173',
    });
    expect(parseBrowserNavigateInput({ workspaceId: 'ws_1', url: 123 })).toBeNull();
    expect(parseBrowserNavigateInput({ workspaceId: 'ws_1', url: 'x', extra: 1 })).toBeNull();
  });

  it('validates action input', () => {
    for (const action of [
      'back',
      'forward',
      'reload',
      'stop',
      'toggle-devtools',
      'clear-logs',
      'open-external',
    ]) {
      expect(parseBrowserActionInput({ workspaceId: 'ws_1', action })).toEqual({
        workspaceId: 'ws_1',
        action,
      });
    }
    expect(parseBrowserActionInput({ workspaceId: 'ws_1', action: 'eval' })).toBeNull();
    expect(parseBrowserActionInput({ workspaceId: 'ws_1', action: 'reload', x: 1 })).toBeNull();
  });

  it('validates bounds input', () => {
    expect(parseBrowserBoundsInput({ workspaceId: 'ws_1', visible: false })).toEqual({
      workspaceId: 'ws_1',
      visible: false,
    });
    expect(
      parseBrowserBoundsInput({
        workspaceId: 'ws_1',
        visible: true,
        bounds: { x: 10, y: 20, width: 500, height: 600 },
      })
    ).toEqual({
      workspaceId: 'ws_1',
      visible: true,
      bounds: { x: 10, y: 20, width: 500, height: 600 },
    });
    expect(
      parseBrowserBoundsInput({
        workspaceId: 'ws_1',
        visible: true,
        bounds: { x: -1, y: 0, width: 100, height: 100 },
      })
    ).toBeNull();
    expect(
      parseBrowserBoundsInput({
        workspaceId: 'ws_1',
        visible: true,
        bounds: { x: 0, y: 0, width: 100, height: 100, extra: 1 },
      })
    ).toBeNull();
    expect(
      parseBrowserBoundsInput({
        workspaceId: 'ws_1',
        visible: true,
        bounds: { x: 0, y: 0, width: 40_000, height: 100 },
      })
    ).toBeNull();
    expect(
      parseBrowserBoundsInput({
        workspaceId: 'ws_1',
        visible: true,
        bounds: { x: 10.5, y: 20.25, width: 500.75, height: 600 },
        viewport: { width: 1280, height: 800 },
      })
    ).toEqual({
      workspaceId: 'ws_1',
      visible: true,
      bounds: { x: 10.5, y: 20.25, width: 500.75, height: 600 },
      viewport: { width: 1280, height: 800 },
    });
    expect(
      parseBrowserBoundsInput({
        workspaceId: 'ws_1',
        visible: true,
        bounds: { x: 10, y: 20, width: 500, height: 600 },
        viewport: { width: 0, height: 800 },
      })
    ).toBeNull();
    expect(
      parseBrowserBoundsInput({
        workspaceId: 'ws_1',
        visible: true,
        bounds: { x: 10, y: 20, width: 500, height: 600 },
        viewport: { width: 1280, height: 40_000 },
      })
    ).toBeNull();
    expect(
      parseBrowserBoundsInput({
        workspaceId: 'ws_1',
        visible: true,
        bounds: { x: 10, y: 20, width: 500, height: 600 },
        viewport: { width: 1280, height: 800, extra: 1 },
      })
    ).toBeNull();
    expect(
      parseBrowserBoundsInput({
        workspaceId: 'ws_1',
        visible: true,
        viewport: 'bad',
      })
    ).toBeNull();
  });
});
