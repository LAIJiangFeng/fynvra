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

export const MAX_CAPTURE_UNDO = 100;

export type CaptureUndoEntry =
  | { kind: 'shape'; shapeId?: number }
  | { kind: 'crop'; prevCropRect: NormalizedRect | null }
  | { kind: 'grab'; prevSelectedIndices: number[] }
  | { kind: 'note'; prevNotes: BrowserCaptureNote[] }
  | { kind: 'clear-shapes'; prevShapes: AnnotationShape[] };

export interface CaptureUndoableState {
  cropRect: NormalizedRect | null;
  shapes: AnnotationShape[];
  selectedIndices: number[];
  notes: BrowserCaptureNote[];
}

function cloneShape(shape: AnnotationShape): AnnotationShape {
  return shape.kind === 'pen'
    ? { ...shape, points: shape.points.map((point) => ({ ...point })) }
    : { ...shape };
}

function cloneUndoEntry(entry: CaptureUndoEntry): CaptureUndoEntry {
  switch (entry.kind) {
    case 'shape':
      return { ...entry };
    case 'crop':
      return { kind: 'crop', prevCropRect: entry.prevCropRect ? { ...entry.prevCropRect } : null };
    case 'grab':
      return { kind: 'grab', prevSelectedIndices: [...entry.prevSelectedIndices] };
    case 'note':
      return { kind: 'note', prevNotes: entry.prevNotes.map((note) => ({ ...note })) };
    case 'clear-shapes':
      return { kind: 'clear-shapes', prevShapes: entry.prevShapes.map(cloneShape) };
  }
}

/** 推入一条撤销记录（深拷贝快照并限制最大栈深） */
export function pushCaptureUndo(
  stack: readonly CaptureUndoEntry[],
  entry: CaptureUndoEntry,
  maxEntries = MAX_CAPTURE_UNDO
): CaptureUndoEntry[] {
  const safeMax = Math.max(1, maxEntries);
  const next = [...stack, cloneUndoEntry(entry)];
  return next.length > safeMax ? next.slice(next.length - safeMax) : next;
}

/** 执行一步统一撤销，覆盖绘图、清空标记、框选、DOM 选择与注释 */
export function applyCaptureUndo(
  state: CaptureUndoableState,
  stack: readonly CaptureUndoEntry[]
): {
  nextState: CaptureUndoableState;
  nextStack: CaptureUndoEntry[];
  undone: CaptureUndoEntry | null;
} {
  if (stack.length === 0) {
    return { nextState: state, nextStack: [], undone: null };
  }
  const undone = stack[stack.length - 1];
  const nextStack = stack.slice(0, -1);

  switch (undone.kind) {
    case 'shape': {
      const nextShapes =
        undone.shapeId !== undefined
          ? state.shapes.filter((shape) => shape.id !== undone.shapeId)
          : state.shapes.slice(0, -1);
      return {
        nextState: { ...state, shapes: nextShapes },
        nextStack,
        undone,
      };
    }
    case 'crop':
      return {
        nextState: {
          ...state,
          cropRect: undone.prevCropRect ? { ...undone.prevCropRect } : null,
        },
        nextStack,
        undone,
      };
    case 'grab':
      return {
        nextState: {
          ...state,
          selectedIndices: [...undone.prevSelectedIndices],
        },
        nextStack,
        undone,
      };
    case 'note':
      return {
        nextState: {
          ...state,
          notes: undone.prevNotes.map((note) => ({ ...note })),
        },
        nextStack,
        undone,
      };
    case 'clear-shapes':
      return {
        nextState: {
          ...state,
          shapes: undone.prevShapes.map(cloneShape),
        },
        nextStack,
        undone,
      };
  }
}

function serializeAnnotationShape(shape: AnnotationShape) {
  if (shape.kind === 'rect') {
    return ['rect', shape.id, shape.color, shape.x, shape.y, shape.width, shape.height];
  }
  if (shape.kind === 'arrow') {
    return ['arrow', shape.id, shape.color, shape.x1, shape.y1, shape.x2, shape.y2];
  }
  if (shape.kind === 'pen') {
    return ['pen', shape.id, shape.color, shape.points.map((point) => [point.x, point.y])];
  }
  return ['text', shape.id, shape.color, shape.x, shape.y, shape.text];
}

/** 稳定序列化抓取面板的框选、绘图标记、选中 DOM 索引、编号注释与待提交草稿文本，生成状态指纹 */
export function buildCaptureContentSignature(input: {
  cropRect: NormalizedRect | null;
  shapes: readonly AnnotationShape[];
  selectedIndices: readonly number[];
  notes: readonly BrowserCaptureNote[];
  promptText: string;
  textDraftValue?: string;
  noteDraftValue?: string;
}): string {
  return JSON.stringify({
    cropRect: input.cropRect
      ? {
          x: input.cropRect.x,
          y: input.cropRect.y,
          width: input.cropRect.width,
          height: input.cropRect.height,
        }
      : null,
    shapes: input.shapes.map(serializeAnnotationShape),
    selectedIndices: [...input.selectedIndices],
    notes: input.notes.map((note) => [
      note.id,
      note.number,
      note.x,
      note.y,
      note.text,
      note.elementIndex ?? null,
    ]),
    promptText: input.promptText,
    textDraftValue: input.textDraftValue ?? '',
    noteDraftValue: input.noteDraftValue ?? '',
  });
}

/** 判断抓取面板是否处于已填入左侧对话框且无未同步改动、可直接发送的就绪状态 */
export function isCaptureReadyToDirectSend(input: {
  stagedSignature: string | null;
  currentSignature: string;
  hasComposerDraft: boolean;
}): boolean {
  return (
    input.stagedSignature !== null &&
    input.stagedSignature === input.currentSignature &&
    input.hasComposerDraft
  );
}

/** 将浮出输入框的问题描述与抓取到的 DOM / 编号注释 Markdown 按固定顺序拼接 */
export function combineCapturePromptAndDom(promptText: string, domMarkdown: string): string {
  const trimmedPrompt = promptText.trim();
  const trimmedDom = domMarkdown.trim();
  if (trimmedPrompt && trimmedDom) return `${trimmedPrompt}\n\n${trimmedDom}`;
  return trimmedPrompt || trimmedDom;
}

export type CaptureKeyAction =
  | 'cancel'
  | 'undo'
  | 'send'
  | 'copy'
  | 'clear-drawings'
  | 'select-full-page'
  | 'focus-prompt'
  | { type: 'mode'; mode: CaptureMode }
  | { type: 'draw-tool'; tool: DrawTool };

export interface CaptureKeyEventLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
}

/** 解析抓取面板快捷键；处于文本输入状态或输入法组字中时不拦截，避免误触单键与文本撤销 */
export function resolveCaptureOverlayKeyAction(
  event: CaptureKeyEventLike,
  context: { inTextInput: boolean; mode: CaptureMode }
): CaptureKeyAction | null {
  if (context.inTextInput || event.isComposing || event.altKey) return null;

  const hasMod = event.ctrlKey || event.metaKey;
  const lower = event.key.toLowerCase();

  if (event.key === 'Escape' && !hasMod && !event.shiftKey) {
    return 'cancel';
  }
  if (hasMod && !event.shiftKey && lower === 'z') {
    return 'undo';
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    return 'send';
  }
  if (lower === 'c' && (!hasMod || !event.shiftKey)) {
    return 'copy';
  }
  if (hasMod && event.shiftKey && event.key === 'Backspace') {
    return 'clear-drawings';
  }
  if (hasMod) return null;

  if (!event.shiftKey) {
    if (event.key === '1') return { type: 'mode', mode: 'grab' };
    if (event.key === '2') return { type: 'mode', mode: 'crop' };
    if (event.key === '3') return { type: 'mode', mode: 'note' };
    if (event.key === '4') return { type: 'mode', mode: 'draw' };
  }

  if (event.key === '/') return 'focus-prompt';

  switch (lower) {
    case 'g':
      return { type: 'mode', mode: 'grab' };
    case 's':
      return { type: 'mode', mode: 'crop' };
    case 'n':
      return { type: 'mode', mode: 'note' };
    case 'd':
      return { type: 'mode', mode: 'draw' };
    case 'r':
      return { type: 'draw-tool', tool: 'rect' };
    case 'a':
      return { type: 'draw-tool', tool: 'arrow' };
    case 'p':
      return { type: 'draw-tool', tool: 'pen' };
    case 't':
      return { type: 'draw-tool', tool: 'text' };
    case 'i':
      return 'focus-prompt';
    case 'f':
      return context.mode === 'crop' ? 'select-full-page' : null;
    default:
      return null;
  }
}

/** 将悬浮工具栏坐标限制在画布可视区内，避免拖出边界或展开后被裁切 */
export function clampHudPosition(
  pos: { x: number; y: number },
  hudSize: { width: number; height: number },
  stageSize: { width: number; height: number },
  padding = 8
): { x: number; y: number } {
  const maxX = Math.max(padding, stageSize.width - hudSize.width - padding);
  const maxY = Math.max(padding, stageSize.height - hudSize.height - padding);
  const safeX = Number.isFinite(pos.x) ? pos.x : padding;
  const safeY = Number.isFinite(pos.y) ? pos.y : padding;
  return {
    x: Math.round(Math.min(maxX, Math.max(padding, safeX))),
    y: Math.round(Math.min(maxY, Math.max(padding, safeY))),
  };
}
