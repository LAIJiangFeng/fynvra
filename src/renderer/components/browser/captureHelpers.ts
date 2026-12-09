import type { BrowserDomElement, BrowserDomRect } from '@shared/types/browser';
import { formatReadableBrowserUrl } from './browserHelpers';

export interface NormalizedPoint {
  x: number;
  y: number;
}

export interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type CropHandle = 'nw' | 'ne' | 'sw' | 'se' | 'move';
export type CaptureMode = 'grab' | 'crop' | 'note' | 'draw';
export type DrawTool = 'rect' | 'arrow' | 'pen' | 'text';

export const ANNOTATION_COLORS = ['#ef4444', '#f59e0b', '#3b82f6', '#22c55e'] as const;

export type AnnotationShape =
  | { id: number; kind: 'rect'; color: string; x: number; y: number; width: number; height: number }
  | { id: number; kind: 'arrow'; color: string; x1: number; y1: number; x2: number; y2: number }
  | { id: number; kind: 'pen'; color: string; points: NormalizedPoint[] }
  | { id: number; kind: 'text'; color: string; x: number; y: number; text: string };

export interface BrowserCaptureNote {
  id: number;
  number: number;
  x: number;
  y: number;
  text: string;
  elementIndex?: number;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function normalizeDragRect(start: NormalizedPoint, end: NormalizedPoint): NormalizedRect {
  const sx = clamp01(start.x);
  const sy = clamp01(start.y);
  const ex = clamp01(end.x);
  const ey = clamp01(end.y);
  const x = Math.min(sx, ex);
  const y = Math.min(sy, ey);
  return {
    x,
    y,
    width: Math.max(0, Math.max(sx, ex) - x),
    height: Math.max(0, Math.max(sy, ey) - y),
  };
}

export function resizeNormalizedRect(
  rect: NormalizedRect,
  handle: CropHandle,
  dx: number,
  dy: number,
  minSize = 0.02
): NormalizedRect {
  const safeMin = Math.min(0.5, Math.max(0.005, minSize));
  if (handle === 'move') {
    const x = Math.min(1 - rect.width, Math.max(0, rect.x + dx));
    const y = Math.min(1 - rect.height, Math.max(0, rect.y + dy));
    return { x, y, width: rect.width, height: rect.height };
  }

  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.width;
  let bottom = rect.y + rect.height;

  if (handle === 'nw' || handle === 'sw') {
    left = Math.min(right - safeMin, Math.max(0, left + dx));
  } else {
    right = Math.max(left + safeMin, Math.min(1, right + dx));
  }

  if (handle === 'nw' || handle === 'ne') {
    top = Math.min(bottom - safeMin, Math.max(0, top + dy));
  } else {
    bottom = Math.max(top + safeMin, Math.min(1, bottom + dy));
  }

  return {
    x: left,
    y: top,
    width: right - left,
    height: bottom - top,
  };
}

export function domRectToNormalized(
  rect: BrowserDomRect,
  viewportWidth: number,
  viewportHeight: number
): NormalizedRect {
  const vw = Math.max(1, viewportWidth);
  const vh = Math.max(1, viewportHeight);
  const left = clamp01(rect.x / vw);
  const top = clamp01(rect.y / vh);
  const right = clamp01((rect.x + rect.width) / vw);
  const bottom = clamp01((rect.y + rect.height) / vh);
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

export function findDeepestDomElementAt(
  elements: readonly BrowserDomElement[],
  viewportWidth: number,
  viewportHeight: number,
  nx: number,
  ny: number
): number | null {
  if (elements.length === 0) return null;
  const px = clamp01(nx) * Math.max(1, viewportWidth);
  const py = clamp01(ny) * Math.max(1, viewportHeight);

  const hits: BrowserDomElement[] = [];
  for (const el of elements) {
    const { x, y, width, height } = el.rect;
    if (px >= x && px <= x + width && py >= y && py <= y + height) {
      hits.push(el);
    }
  }
  if (hits.length === 0) return null;

  const specific = hits.filter((el) => el.tag !== 'body' && el.tag !== 'html');
  const pool = specific.length > 0 ? specific : hits;

  let best = pool[0];
  let bestArea = best.rect.width * best.rect.height;
  for (let i = 1; i < pool.length; i += 1) {
    const candidate = pool[i];
    const area = candidate.rect.width * candidate.rect.height;
    if (area < bestArea || (area === bestArea && candidate.index > best.index)) {
      best = candidate;
      bestArea = area;
    }
  }
  return best.index;
}

export function stepDomHierarchy(
  elements: readonly BrowserDomElement[],
  currentIndex: number,
  direction: 'up' | 'down',
  childStack: readonly number[]
): { nextIndex: number; nextStack: number[] } {
  const byIndex = new Map<number, BrowserDomElement>();
  for (const el of elements) byIndex.set(el.index, el);

  const current = byIndex.get(currentIndex);
  if (!current) return { nextIndex: currentIndex, nextStack: [...childStack] };

  if (direction === 'up') {
    if (current.parentIndex >= 0 && byIndex.has(current.parentIndex)) {
      return { nextIndex: current.parentIndex, nextStack: [...childStack, currentIndex] };
    }
    return { nextIndex: currentIndex, nextStack: [...childStack] };
  }

  const stackTop = childStack.at(-1);
  if (stackTop !== undefined) {
    const child = byIndex.get(stackTop);
    if (child && child.parentIndex === currentIndex) {
      return { nextIndex: stackTop, nextStack: childStack.slice(0, -1) };
    }
  }

  const firstChild = elements.find((el) => el.parentIndex === currentIndex);
  if (firstChild) {
    return { nextIndex: firstChild.index, nextStack: [] };
  }
  return { nextIndex: currentIndex, nextStack: [...childStack] };
}

export function formatDomElementBadge(el: BrowserDomElement): string {
  const firstClass = el.classes?.trim().split(/\s+/)[0];
  const label = el.id ? `${el.tag}#${el.id}` : firstClass ? `${el.tag}.${firstClass}` : el.tag;
  const snippet = el.text ? ` "${el.text.length > 36 ? `${el.text.slice(0, 35)}…` : el.text}"` : '';
  return `${label}${snippet} ${el.rect.width}×${el.rect.height}`;
}

function safeBacktickFence(content: string): string {
  let longest = 2;
  for (const match of content.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  return '`'.repeat(longest + 1);
}

export function formatDomCaptureForChat(input: {
  url: string;
  elements: readonly BrowserDomElement[];
  selectedIndices: readonly number[];
  notes: readonly BrowserCaptureNote[];
  headerLabel: string;
  noteLabel: string;
}): string {
  const byIndex = new Map<number, BrowserDomElement>();
  for (const el of input.elements) byIndex.set(el.index, el);

  const activeNotes = input.notes.filter((note) => note.text.trim().length > 0);
  const notesByElement = new Map<number, BrowserCaptureNote[]>();
  const orphanNotes: BrowserCaptureNote[] = [];

  for (const note of activeNotes) {
    if (note.elementIndex !== undefined && byIndex.has(note.elementIndex)) {
      const existing = notesByElement.get(note.elementIndex) ?? [];
      existing.push(note);
      notesByElement.set(note.elementIndex, existing);
    } else {
      orphanNotes.push(note);
    }
  }

  const orderedElementIds: number[] = [];
  const seen = new Set<number>();
  for (const idx of input.selectedIndices) {
    if (byIndex.has(idx) && !seen.has(idx)) {
      seen.add(idx);
      orderedElementIds.push(idx);
    }
  }
  for (const idx of notesByElement.keys()) {
    if (byIndex.has(idx) && !seen.has(idx)) {
      seen.add(idx);
      orderedElementIds.push(idx);
    }
  }

  if (orderedElementIds.length === 0 && orphanNotes.length === 0) return '';

  const readableUrl = input.url ? formatReadableBrowserUrl(input.url) : '';
  const title = readableUrl ? `${input.headerLabel} (${readableUrl})` : input.headerLabel;
  const sections: string[] = [title];

  for (const idx of orderedElementIds) {
    const el = byIndex.get(idx);
    if (!el) continue;
    const lines: string[] = [
      `- **\`${el.selector}\`** (${el.rect.width}×${el.rect.height}${el.styles ? `, \`${el.styles}\`` : ''})`,
    ];
    if (el.text) lines.push(`  - Text: ${el.text}`);
    for (const note of notesByElement.get(idx) ?? []) {
      lines.push(`  - [${note.number}] ${input.noteLabel}: ${note.text.trim()}`);
    }
    const fence = safeBacktickFence(el.html);
    lines.push(`  ${fence}html\n  ${el.html.replace(/\n/g, '\n  ')}\n  ${fence}`);
    sections.push(lines.join('\n'));
  }

  for (const note of orphanNotes) {
    sections.push(`- [${note.number}] ${input.noteLabel}: ${note.text.trim()}`);
  }

  return sections.join('\n');
}
