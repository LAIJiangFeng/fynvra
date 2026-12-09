import type { BrowserConsoleEntry } from '@shared/types/browser';

export interface ClientRectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export const OVERLAY_SELECTOR = [
  '[data-slot="dialog-overlay"]',
  '[data-slot="dialog-content"]',
  '[data-slot="alert-dialog-overlay"]',
  '[data-slot="alert-dialog-content"]',
  '[data-slot="dropdown-menu-content"]',
  '[data-slot="popover-content"]',
  '[data-slot="select-content"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
].join(', ');

export interface OverlayCandidateLike {
  role: string | null;
  slot: string | null;
  ariaModal: string | null;
  ariaHidden: string | null;
  hidden: boolean;
  hasStartingStyle: boolean;
  hasEndingStyle: boolean;
  hasOpenAttr: boolean;
  hasClosedAttr: boolean;
  dataState: string | null;
  insideTooltip: boolean;
  display: string;
  visibility: string;
  opacity: string;
  rect: ClientRectLike;
}

export function rectsIntersect(a: ClientRectLike, b: ClientRectLike): boolean {
  if (a.right <= a.left || a.bottom <= a.top || b.right <= b.left || b.bottom <= b.top) {
    return false;
  }
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

export function doesOverlayOccludeViewport(
  candidate: OverlayCandidateLike,
  viewportRect: ClientRectLike
): boolean {
  if (candidate.insideTooltip || candidate.hidden || candidate.ariaHidden === 'true') {
    return false;
  }
  const isStartingOrOpen =
    candidate.hasStartingStyle || candidate.hasOpenAttr || candidate.dataState === 'open';
  const isClosedIdle =
    (candidate.hasClosedAttr || candidate.dataState === 'closed') &&
    !candidate.hasEndingStyle &&
    candidate.opacity === '0';
  if (
    candidate.display === 'none' ||
    candidate.visibility === 'hidden' ||
    isClosedIdle ||
    (candidate.opacity === '0' && !isStartingOrOpen)
  ) {
    return false;
  }
  if (candidate.rect.right <= candidate.rect.left || candidate.rect.bottom <= candidate.rect.top) {
    return false;
  }
  const isModalDialog =
    candidate.slot === 'dialog-overlay' ||
    candidate.slot === 'dialog-content' ||
    candidate.slot === 'alert-dialog-overlay' ||
    candidate.slot === 'alert-dialog-content' ||
    candidate.role === 'alertdialog' ||
    (candidate.role === 'dialog' && candidate.ariaModal !== 'false');
  return isModalDialog || rectsIntersect(candidate.rect, viewportRect);
}

export function appendTextToDraft(currentDraft: string, block: string): string {
  const trimmedBlock = block.trim();
  if (!trimmedBlock) return currentDraft;
  const trimmedDraft = currentDraft.replace(/\s+$/, '');
  if (!trimmedDraft) return trimmedBlock;
  return `${trimmedDraft}\n\n${trimmedBlock}`;
}

export function formatReadableBrowserUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const decoded = decodeURI(rawUrl);
    for (let i = 0; i < decoded.length; i += 1) {
      const code = decoded.charCodeAt(i);
      if (code < 32 || code === 127) return rawUrl;
    }
    return decoded;
  } catch {
    return rawUrl;
  }
}

export function isWorkspacePreviewUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'http:' &&
      parsed.hostname === '127.0.0.1' &&
      parsed.pathname.startsWith('/_ws/')
    );
  } catch {
    return false;
  }
}

export function formatBrowserLogsForChat(
  url: string,
  logs: readonly BrowserConsoleEntry[],
  headerLabel: string,
  loadError?: string
): string {
  const lines: string[] = [];
  if (loadError) lines.push(`[load-error] ${loadError}`);
  for (const entry of logs) {
    const loc = entry.sourceId
      ? ` (${entry.sourceId}${entry.lineNumber ? `:${entry.lineNumber}` : ''})`
      : '';
    lines.push(`[${entry.level}] ${entry.message}${loc}`);
  }
  if (lines.length === 0) return '';
  const body = lines.join('\n');
  let longest = 2;
  for (const match of body.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  const fence = '`'.repeat(longest + 1);
  const readableUrl = url ? formatReadableBrowserUrl(url) : '';
  const title = readableUrl ? `${headerLabel} (${readableUrl})` : headerLabel;
  return `${title}\n${fence}text\n${body}\n${fence}`;
}
