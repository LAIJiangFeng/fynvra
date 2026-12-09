import { describe, expect, it } from 'vitest';
import {
  appendTextToDraft,
  doesOverlayOccludeViewport,
  formatBrowserLogsForChat,
  formatReadableBrowserUrl,
  isWorkspacePreviewUrl,
  type OverlayCandidateLike,
  rectsIntersect,
} from './browserHelpers';

function makeCandidate(overrides: Partial<OverlayCandidateLike> = {}): OverlayCandidateLike {
  return {
    role: null,
    slot: null,
    ariaModal: null,
    ariaHidden: null,
    hidden: false,
    hasStartingStyle: false,
    hasEndingStyle: false,
    hasOpenAttr: false,
    hasClosedAttr: false,
    dataState: null,
    insideTooltip: false,
    display: 'block',
    visibility: 'visible',
    opacity: '1',
    rect: { left: 0, top: 0, right: 1200, bottom: 800 },
    ...overrides,
  };
}

describe('browserHelpers', () => {
  it('checks rectangle intersections accurately', () => {
    const viewport = { left: 400, top: 80, right: 900, bottom: 700 };
    expect(rectsIntersect(viewport, { left: 10, top: 100, right: 300, bottom: 300 })).toBe(false);
    expect(rectsIntersect(viewport, { left: 350, top: 100, right: 450, bottom: 300 })).toBe(true);
    expect(rectsIntersect(viewport, { left: 500, top: 100, right: 500, bottom: 200 })).toBe(false);
  });

  it('appends browser blocks cleanly to existing drafts', () => {
    expect(appendTextToDraft('', 'error block')).toBe('error block');
    expect(appendTextToDraft('   ', 'error block')).toBe('error block');
    expect(appendTextToDraft('Fix this bug', 'error block')).toBe('Fix this bug\n\nerror block');
    expect(appendTextToDraft('Fix this bug\n  ', 'error block')).toBe(
      'Fix this bug\n\nerror block'
    );
  });

  it('formats console errors and load errors into a safe fenced block', () => {
    expect(formatBrowserLogsForChat('http://localhost:5173', [], 'Browser console')).toBe('');
    const formatted = formatBrowserLogsForChat(
      'http://localhost:5173',
      [
        {
          id: 1,
          level: 'error',
          message: 'Uncaught ```TypeError```: oops',
          sourceId: 'src/App.tsx',
          lineNumber: 42,
          timestamp: 1000,
        },
      ],
      'Browser console',
      'ERR_CONNECTION_REFUSED (-102)'
    );
    expect(formatted).toContain('Browser console (http://localhost:5173)');
    expect(formatted).toContain('````text');
    expect(formatted).toContain('[load-error] ERR_CONNECTION_REFUSED (-102)');
    expect(formatted).toContain('[error] Uncaught ```TypeError```: oops (src/App.tsx:42)');
  });

  it('handles @base-ui entry/exit frames, modal vs non-modal dialogs, and hidden elements', () => {
    const viewport = { left: 500, top: 80, right: 1100, bottom: 750 };

    // 1. @base-ui Dialog on Frame 1 (data-starting-style + opacity: 0) still occludes immediately
    expect(
      doesOverlayOccludeViewport(
        makeCandidate({
          slot: 'dialog-content',
          hasStartingStyle: true,
          hasOpenAttr: true,
          opacity: '0',
          rect: { left: 200, top: 200, right: 450, bottom: 450 },
        }),
        viewport
      )
    ).toBe(true);

    // 2. DropdownMenu / Select / Popover with starting style occludes when intersecting, not when outside
    expect(
      doesOverlayOccludeViewport(
        makeCandidate({
          slot: 'dropdown-menu-content',
          hasStartingStyle: true,
          opacity: '0',
          rect: { left: 600, top: 120, right: 760, bottom: 320 },
        }),
        viewport
      )
    ).toBe(true);
    expect(
      doesOverlayOccludeViewport(
        makeCandidate({
          slot: 'select-content',
          hasStartingStyle: true,
          opacity: '0',
          rect: { left: 50, top: 120, right: 260, bottom: 320 },
        }),
        viewport
      )
    ).toBe(false);

    // 3. Non-modal TaskDrawer (role="dialog", aria-modal="false") does not occlude unless intersecting
    expect(
      doesOverlayOccludeViewport(
        makeCandidate({
          role: 'dialog',
          ariaModal: 'false',
          rect: { left: 1120, top: 40, right: 1400, bottom: 750 },
        }),
        viewport
      )
    ).toBe(false);
    expect(
      doesOverlayOccludeViewport(
        makeCandidate({
          role: 'dialog',
          ariaModal: 'false',
          rect: { left: 1000, top: 40, right: 1300, bottom: 750 },
        }),
        viewport
      )
    ).toBe(true);

    // 4. Exit transition keeps occluding until opacity reaches 0 without ending style
    expect(
      doesOverlayOccludeViewport(
        makeCandidate({
          slot: 'dialog-overlay',
          hasEndingStyle: true,
          hasClosedAttr: true,
          opacity: '0.4',
        }),
        viewport
      )
    ).toBe(true);
    expect(
      doesOverlayOccludeViewport(
        makeCandidate({
          slot: 'dialog-overlay',
          hasEndingStyle: false,
          hasClosedAttr: true,
          opacity: '0',
        }),
        viewport
      )
    ).toBe(false);

    // 5. Hidden / aria-hidden / inside tooltip never occludes
    expect(
      doesOverlayOccludeViewport(makeCandidate({ slot: 'dialog-content', hidden: true }), viewport)
    ).toBe(false);
    expect(
      doesOverlayOccludeViewport(
        makeCandidate({ slot: 'dialog-content', ariaHidden: 'true' }),
        viewport
      )
    ).toBe(false);
    expect(
      doesOverlayOccludeViewport(makeCandidate({ role: 'menu', insideTooltip: true }), viewport)
    ).toBe(false);
  });

  it('decodes workspace preview URLs safely for display and detects preview origin', () => {
    const encoded =
      'http://127.0.0.1:51234/_ws/abc123token/docs/%E4%BA%A7%E5%93%81%E5%8E%9F%E5%9E%8B/%E6%BC%94%E7%A4%BA%E5%AF%BC%E8%88%AA.html';
    expect(formatReadableBrowserUrl(encoded)).toBe(
      'http://127.0.0.1:51234/_ws/abc123token/docs/产品原型/演示导航.html'
    );
    // Preserves %23 / %3F reserved sequences and rejects control characters / invalid encoding
    expect(formatReadableBrowserUrl('http://127.0.0.1:51234/_ws/tok/page%23a%3Fb.html')).toBe(
      'http://127.0.0.1:51234/_ws/tok/page%23a%3Fb.html'
    );
    expect(formatReadableBrowserUrl('http://127.0.0.1:51234/_ws/tok/bad%00.html')).toBe(
      'http://127.0.0.1:51234/_ws/tok/bad%00.html'
    );
    expect(formatReadableBrowserUrl('http://127.0.0.1:51234/_ws/tok/%zz.html')).toBe(
      'http://127.0.0.1:51234/_ws/tok/%zz.html'
    );
    expect(formatReadableBrowserUrl('')).toBe('');

    expect(isWorkspacePreviewUrl(encoded)).toBe(true);
    expect(isWorkspacePreviewUrl('http://localhost:5173/_ws/tok/index.html')).toBe(false);
    expect(isWorkspacePreviewUrl('https://127.0.0.1:51234/_ws/tok/index.html')).toBe(false);
    expect(isWorkspacePreviewUrl('http://127.0.0.1:51234/api/health')).toBe(false);

    const logBlock = formatBrowserLogsForChat(
      encoded,
      [{ id: 1, level: 'error', message: 'boom', timestamp: 1 }],
      'Browser console'
    );
    expect(logBlock).toContain('docs/产品原型/演示导航.html');
  });
});
