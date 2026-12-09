import type { BrowserDomSnapshot } from '@shared/types/browser';
import { type ChatImage, MAX_CHAT_IMAGE_BYTES } from '@shared/types/chat';
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Crosshair,
  Eraser,
  Maximize2,
  MessageSquarePlus,
  Pencil,
  RotateCcw,
  Scissors,
  Send,
  Square,
  Trash2,
  Type,
  Undo2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import {
  ANNOTATION_COLORS,
  type AnnotationShape,
  type BrowserCaptureNote,
  type CaptureMode,
  type CropHandle,
  clamp01,
  type DrawTool,
  domRectToNormalized,
  findDeepestDomElementAt,
  formatDomCaptureForChat,
  formatDomElementBadge,
  type NormalizedPoint,
  type NormalizedRect,
  normalizeDragRect,
  resizeNormalizedRect,
  stepDomHierarchy,
} from './captureHelpers';

export interface BrowserCaptureSession {
  url: string;
  imageDataUrl: string;
  dom: BrowserDomSnapshot;
}

type DragInteraction =
  | { kind: 'crop-create'; start: NormalizedPoint }
  | { kind: 'crop-adjust'; handle: CropHandle; start: NormalizedPoint; origin: NormalizedRect }
  | { kind: 'shape-rect'; start: NormalizedPoint; color: string }
  | { kind: 'shape-arrow'; start: NormalizedPoint; color: string }
  | { kind: 'shape-pen'; points: NormalizedPoint[]; color: string };

const CORNER_HANDLES: ReadonlyArray<{
  handle: Exclude<CropHandle, 'move'>;
  posClass: string;
  label: string;
}> = [
  { handle: 'nw', posClass: '-top-1.5 -left-1.5 cursor-nwse-resize', label: 'nw' },
  { handle: 'ne', posClass: '-top-1.5 -right-1.5 cursor-nesw-resize', label: 'ne' },
  { handle: 'sw', posClass: '-bottom-1.5 -left-1.5 cursor-nesw-resize', label: 'sw' },
  { handle: 'se', posClass: '-bottom-1.5 -right-1.5 cursor-nwse-resize', label: 'se' },
];

function dataUrlToChatImage(dataUrl: string, mimeType: ChatImage['mimeType']): ChatImage {
  const comma = dataUrl.indexOf(',');
  return {
    data: comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl,
    mimeType,
  };
}

function estimateBase64Bytes(base64: string): number {
  return Math.floor((base64.length * 3) / 4);
}

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load screenshot'));
    img.src = src;
  });
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function drawCanvasShape(
  ctx: CanvasRenderingContext2D,
  shape: AnnotationShape,
  toX: (nx: number) => number,
  toY: (ny: number) => number,
  toW: (nw: number) => number,
  toH: (nh: number) => number,
  scale: number
) {
  ctx.save();
  ctx.strokeStyle = shape.color;
  ctx.fillStyle = shape.color;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.lineWidth = Math.max(2, 3 * scale);

  if (shape.kind === 'rect') {
    ctx.strokeRect(toX(shape.x), toY(shape.y), toW(shape.width), toH(shape.height));
  } else if (shape.kind === 'arrow') {
    const x1 = toX(shape.x1);
    const y1 = toY(shape.y1);
    const x2 = toX(shape.x2);
    const y2 = toY(shape.y2);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();

    const angle = Math.atan2(y2 - y1, x2 - x1);
    const headLen = Math.max(10, 14 * scale);
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(
      x2 - headLen * Math.cos(angle - Math.PI / 6),
      y2 - headLen * Math.sin(angle - Math.PI / 6)
    );
    ctx.lineTo(
      x2 - headLen * Math.cos(angle + Math.PI / 6),
      y2 - headLen * Math.sin(angle + Math.PI / 6)
    );
    ctx.closePath();
    ctx.fill();
  } else if (shape.kind === 'pen') {
    if (shape.points.length >= 2) {
      ctx.beginPath();
      ctx.moveTo(toX(shape.points[0].x), toY(shape.points[0].y));
      for (let i = 1; i < shape.points.length; i += 1) {
        ctx.lineTo(toX(shape.points[i].x), toY(shape.points[i].y));
      }
      ctx.stroke();
    }
  } else if (shape.kind === 'text') {
    const fontSize = Math.max(12, Math.round(14 * scale));
    ctx.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`;
    ctx.textBaseline = 'middle';
    const padX = Math.max(6, 8 * scale);
    const boxH = Math.max(22, 26 * scale);
    const textWidth = ctx.measureText(shape.text).width;
    const bx = toX(shape.x);
    const by = toY(shape.y) - boxH / 2;

    drawRoundedRectPath(ctx, bx, by, textWidth + padX * 2, boxH, Math.max(4, 6 * scale));
    ctx.fillStyle = 'rgba(9, 9, 11, 0.88)';
    ctx.fill();
    ctx.lineWidth = Math.max(1.5, 2 * scale);
    ctx.strokeStyle = shape.color;
    ctx.stroke();

    ctx.fillStyle = shape.color;
    ctx.fillText(shape.text, bx + padX, by + boxH / 2);
  }
  ctx.restore();
}

async function renderAnnotatedCapture(input: {
  imageDataUrl: string;
  cropRect: NormalizedRect | null;
  stageWidth: number;
  dom: BrowserDomSnapshot;
  selectedIndices: readonly number[];
  shapes: readonly AnnotationShape[];
  notes: readonly BrowserCaptureNote[];
}): Promise<ChatImage> {
  const img = await loadHtmlImage(input.imageDataUrl);
  const fullW = Math.max(1, img.naturalWidth);
  const fullH = Math.max(1, img.naturalHeight);
  const crop = input.cropRect ?? { x: 0, y: 0, width: 1, height: 1 };

  const sx = Math.max(0, Math.min(fullW - 1, Math.round(crop.x * fullW)));
  const sy = Math.max(0, Math.min(fullH - 1, Math.round(crop.y * fullH)));
  const sw = Math.max(1, Math.min(fullW - sx, Math.round(crop.width * fullW)));
  const sh = Math.max(1, Math.min(fullH - sy, Math.round(crop.height * fullH)));

  const canvas = document.createElement('canvas');
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable');

  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
  ctx.imageSmoothingEnabled = true;

  const scale = input.stageWidth > 0 ? fullW / input.stageWidth : 1;
  const toX = (nx: number) => nx * fullW - sx;
  const toY = (ny: number) => ny * fullH - sy;
  const toW = (nw: number) => nw * fullW;
  const toH = (nh: number) => nh * fullH;

  // Draw selected DOM outlines first
  for (const idx of input.selectedIndices) {
    const el = input.dom.elements.find((item) => item.index === idx);
    if (!el) continue;
    const norm = domRectToNormalized(el.rect, input.dom.viewportWidth, input.dom.viewportHeight);
    ctx.save();
    ctx.fillStyle = 'rgba(59, 130, 246, 0.1)';
    ctx.strokeStyle = '#3b82f6';
    ctx.lineWidth = Math.max(1.5, 2 * scale);
    ctx.fillRect(toX(norm.x), toY(norm.y), toW(norm.width), toH(norm.height));
    ctx.strokeRect(toX(norm.x), toY(norm.y), toW(norm.width), toH(norm.height));
    ctx.restore();
  }

  for (const shape of input.shapes) {
    drawCanvasShape(ctx, shape, toX, toY, toW, toH, scale);
  }

  // Draw numbered comment pins on top
  for (const note of input.notes) {
    if (!note.text.trim()) continue;
    const cx = toX(note.x);
    const cy = toY(note.y);
    const radius = Math.max(10, 12 * scale);
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fillStyle = '#3b82f6';
    ctx.fill();
    ctx.lineWidth = Math.max(1.5, 2 * scale);
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.font = `700 ${Math.max(11, Math.round(12 * scale))}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(note.number), cx, cy + 0.5);
    ctx.restore();
  }

  const pngUrl = canvas.toDataURL('image/png');
  const pngImage = dataUrlToChatImage(pngUrl, 'image/png');
  if (estimateBase64Bytes(pngImage.data) <= MAX_CHAT_IMAGE_BYTES) {
    return pngImage;
  }
  const jpegUrl = canvas.toDataURL('image/jpeg', 0.88);
  return dataUrlToChatImage(jpegUrl, 'image/jpeg');
}

function arrowHeadPoints(x1: number, y1: number, x2: number, y2: number): string {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const head = 12;
  const p1x = x2 - head * Math.cos(angle - Math.PI / 6);
  const p1y = y2 - head * Math.sin(angle - Math.PI / 6);
  const p2x = x2 - head * Math.cos(angle + Math.PI / 6);
  const p2y = y2 - head * Math.sin(angle + Math.PI / 6);
  return `${x2},${y2} ${p1x},${p1y} ${p2x},${p2y}`;
}

export function BrowserCaptureOverlay({
  session,
  onCancel,
  onSendToChat,
  onFeedback,
}: {
  session: BrowserCaptureSession;
  onCancel: () => void;
  onSendToChat: (payload: { image?: ChatImage; markdown?: string }) => Promise<boolean> | boolean;
  onFeedback: (msg: { kind: 'info' | 'error'; text: string }) => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const hudRef = useRef<HTMLDivElement>(null);
  const nextIdRef = useRef(1);

  const [mode, setMode] = useState<CaptureMode>('grab');
  const [drawTool, setDrawTool] = useState<DrawTool>('rect');
  const [hudAtTop, setHudAtTop] = useState(false);
  const [color, setColor] = useState<string>(ANNOTATION_COLORS[0]);
  const [cropRect, setCropRect] = useState<NormalizedRect | null>(null);
  const [shapes, setShapes] = useState<AnnotationShape[]>([]);
  const [draftShape, setDraftShape] = useState<AnnotationShape | null>(null);
  const [selectedIndices, setSelectedIndices] = useState<number[]>([]);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [childStack, setChildStack] = useState<number[]>([]);
  const [notes, setNotes] = useState<BrowserCaptureNote[]>([]);
  const [editingNoteId, setEditingNoteId] = useState<number | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [textDraft, setTextDraft] = useState<{ x: number; y: number; value: string } | null>(null);
  const [drag, setDrag] = useState<DragInteraction | null>(null);
  const [stageSize, setStageSize] = useState({ width: 800, height: 600 });
  const [sending, setSending] = useState(false);

  const labels = useCaptureLabels();

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const sync = () => {
      const rect = el.getBoundingClientRect();
      setStageSize({
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
      });
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const elementByIndex = useMemo(() => {
    const map = new Map<number, BrowserDomSnapshot['elements'][number]>();
    for (const el of session.dom.elements) map.set(el.index, el);
    return map;
  }, [session.dom.elements]);

  const pointFromEvent = useCallback((clientX: number, clientY: number): NormalizedPoint => {
    const el = stageRef.current;
    if (!el) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    return {
      x: clamp01((clientX - rect.left) / Math.max(1, rect.width)),
      y: clamp01((clientY - rect.top) / Math.max(1, rect.height)),
    };
  }, []);

  const copySelectedDom = useCallback(async () => {
    const md = formatDomCaptureForChat({
      url: session.url,
      elements: session.dom.elements,
      selectedIndices,
      notes,
      headerLabel: labels.domBlockHeader,
      noteLabel: labels.note,
    });
    if (!md) {
      onFeedback({ kind: 'info', text: labels.nothingToCopy });
      return;
    }
    try {
      await navigator.clipboard.writeText(md);
      onFeedback({ kind: 'info', text: labels.domCopied });
    } catch {
      onFeedback({ kind: 'error', text: 'Clipboard write failed' });
    }
  }, [
    labels.domBlockHeader,
    labels.domCopied,
    labels.note,
    labels.nothingToCopy,
    notes,
    onFeedback,
    selectedIndices,
    session.dom.elements,
    session.url,
  ]);

  const handleSend = useCallback(async () => {
    if (sending) return;
    setSending(true);
    try {
      const committedNotes =
        editingNoteId !== null && noteDraft.trim()
          ? notes.map((item) =>
              item.id === editingNoteId ? { ...item, text: noteDraft.trim() } : item
            )
          : notes;
      const image = await renderAnnotatedCapture({
        imageDataUrl: session.imageDataUrl,
        cropRect,
        stageWidth: stageSize.width,
        dom: session.dom,
        selectedIndices,
        shapes,
        notes: committedNotes,
      });
      const markdown = formatDomCaptureForChat({
        url: session.url,
        elements: session.dom.elements,
        selectedIndices,
        notes: committedNotes,
        headerLabel: labels.domBlockHeader,
        noteLabel: labels.note,
      });
      await onSendToChat({ image, ...(markdown ? { markdown } : {}) });
    } catch {
      onFeedback({ kind: 'error', text: 'Capture render failed' });
    } finally {
      setSending(false);
    }
  }, [
    cropRect,
    editingNoteId,
    labels.domBlockHeader,
    labels.note,
    noteDraft,
    notes,
    onFeedback,
    onSendToChat,
    selectedIndices,
    sending,
    session.dom,
    session.imageDataUrl,
    session.url,
    shapes,
    stageSize.width,
  ]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;

      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        setShapes((prev) => prev.slice(0, -1));
      } else if (event.key === 'Enter') {
        event.preventDefault();
        void handleSend();
      } else if (event.key === 's' || event.key === 'S') {
        event.preventDefault();
        setMode('crop');
      } else if (event.key === 'c' || event.key === 'C') {
        event.preventDefault();
        void copySelectedDom();
      } else if (mode === 'grab' && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        const anchor = hoveredIndex ?? selectedIndices.at(-1);
        if (anchor === undefined || anchor === null) return;
        event.preventDefault();
        const { nextIndex, nextStack } = stepDomHierarchy(
          session.dom.elements,
          anchor,
          event.key === 'ArrowUp' ? 'up' : 'down',
          childStack
        );
        if (nextIndex !== anchor) {
          setChildStack(nextStack);
          setHoveredIndex(nextIndex);
          if (selectedIndices.includes(anchor)) {
            setSelectedIndices((prev) =>
              prev
                .map((id) => (id === anchor ? nextIndex : id))
                .filter((v, i, a) => a.indexOf(v) === i)
            );
          }
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    childStack,
    copySelectedDom,
    handleSend,
    hoveredIndex,
    mode,
    onCancel,
    selectedIndices,
    session.dom.elements,
  ]);

  const commitNoteDraft = (noteId: number, value: string) => {
    const trimmed = value.trim();
    if (!trimmed) {
      setNotes((prev) =>
        prev.filter((item) => item.id !== noteId).map((item, idx) => ({ ...item, number: idx + 1 }))
      );
    } else {
      setNotes((prev) =>
        prev.map((item) => (item.id === noteId ? { ...item, text: trimmed } : item))
      );
    }
    setEditingNoteId(null);
    setNoteDraft('');
  };

  const commitTextDraft = () => {
    if (!textDraft) return;
    const trimmed = textDraft.value.trim();
    if (trimmed) {
      const id = nextIdRef.current++;
      setShapes((prev) => [
        ...prev,
        { id, kind: 'text', color, x: textDraft.x, y: textDraft.y, text: trimmed },
      ]);
    }
    setTextDraft(null);
  };

  const clearHover = useCallback(() => {
    setHoveredIndex((prev) => (prev === null ? prev : null));
  }, []);

  const isPointerOverHud = (event: React.PointerEvent): boolean => {
    const hud = hudRef.current;
    if (!hud) return false;
    if (hud.contains(event.target as Node)) return true;
    const rect = hud.getBoundingClientRect();
    return (
      event.clientX >= rect.left &&
      event.clientX <= rect.right &&
      event.clientY >= rect.top &&
      event.clientY <= rect.bottom
    );
  };

  const handleStagePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if (isPointerOverHud(event)) {
      clearHover();
      return;
    }
    const pt = pointFromEvent(event.clientX, event.clientY);

    if (editingNoteId !== null) {
      commitNoteDraft(editingNoteId, noteDraft);
      return;
    }
    if (textDraft) {
      commitTextDraft();
      return;
    }

    if (mode === 'grab') {
      const hit = findDeepestDomElementAt(
        session.dom.elements,
        session.dom.viewportWidth,
        session.dom.viewportHeight,
        pt.x,
        pt.y
      );
      if (hit === null) {
        if (!event.shiftKey) setSelectedIndices([]);
        return;
      }
      setChildStack([]);
      setSelectedIndices((prev) => {
        if (event.shiftKey) {
          return prev.includes(hit) ? prev.filter((id) => id !== hit) : [...prev, hit];
        }
        return prev.length === 1 && prev[0] === hit ? [] : [hit];
      });
      return;
    }

    if (mode === 'note') {
      const hit = findDeepestDomElementAt(
        session.dom.elements,
        session.dom.viewportWidth,
        session.dom.viewportHeight,
        pt.x,
        pt.y
      );
      const id = nextIdRef.current++;
      setNotes((prev) => [
        ...prev,
        {
          id,
          number: prev.length + 1,
          x: pt.x,
          y: pt.y,
          text: '',
          ...(hit !== null ? { elementIndex: hit } : {}),
        },
      ]);
      setEditingNoteId(id);
      setNoteDraft('');
      return;
    }

    if (mode === 'crop') {
      if (
        cropRect &&
        pt.x >= cropRect.x &&
        pt.x <= cropRect.x + cropRect.width &&
        pt.y >= cropRect.y &&
        pt.y <= cropRect.y + cropRect.height
      ) {
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Ignore pointer capture errors
        }
        setDrag({ kind: 'crop-adjust', handle: 'move', start: pt, origin: cropRect });
        return;
      }
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore pointer capture errors
      }
      setDrag({ kind: 'crop-create', start: pt });
      setCropRect({ x: pt.x, y: pt.y, width: 0, height: 0 });
      return;
    }

    if (mode === 'draw') {
      if (drawTool === 'text') {
        setTextDraft({ x: pt.x, y: pt.y, value: '' });
        return;
      }
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore pointer capture errors
      }
      if (drawTool === 'rect') {
        setDrag({ kind: 'shape-rect', start: pt, color });
        setDraftShape({ id: 0, kind: 'rect', color, x: pt.x, y: pt.y, width: 0, height: 0 });
      } else if (drawTool === 'arrow') {
        setDrag({ kind: 'shape-arrow', start: pt, color });
        setDraftShape({ id: 0, kind: 'arrow', color, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y });
      } else if (drawTool === 'pen') {
        setDrag({ kind: 'shape-pen', points: [pt], color });
        setDraftShape({ id: 0, kind: 'pen', color, points: [pt] });
      }
    }
  };

  const handleStagePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drag && isPointerOverHud(event)) {
      clearHover();
      return;
    }
    const pt = pointFromEvent(event.clientX, event.clientY);

    if (!drag) {
      if (mode === 'grab' || mode === 'note') {
        const hit = findDeepestDomElementAt(
          session.dom.elements,
          session.dom.viewportWidth,
          session.dom.viewportHeight,
          pt.x,
          pt.y
        );
        if (hit !== hoveredIndex) {
          setHoveredIndex(hit);
          setChildStack([]);
        }
      } else if (hoveredIndex !== null) {
        clearHover();
      }
      return;
    }

    if (drag.kind === 'crop-create') {
      setCropRect(normalizeDragRect(drag.start, pt));
    } else if (drag.kind === 'crop-adjust') {
      setCropRect(
        resizeNormalizedRect(drag.origin, drag.handle, pt.x - drag.start.x, pt.y - drag.start.y)
      );
    } else if (drag.kind === 'shape-rect') {
      const r = normalizeDragRect(drag.start, pt);
      setDraftShape({ id: 0, kind: 'rect', color: drag.color, ...r });
    } else if (drag.kind === 'shape-arrow') {
      setDraftShape({
        id: 0,
        kind: 'arrow',
        color: drag.color,
        x1: drag.start.x,
        y1: drag.start.y,
        x2: pt.x,
        y2: pt.y,
      });
    } else if (drag.kind === 'shape-pen') {
      const nextPoints = [...drag.points, pt];
      setDrag({ ...drag, points: nextPoints });
      setDraftShape({ id: 0, kind: 'pen', color: drag.color, points: nextPoints });
    }
  };

  const finishDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore capture errors
    }

    if (drag.kind === 'crop-create') {
      if (!cropRect || cropRect.width < 0.02 || cropRect.height < 0.02) {
        setCropRect(null);
      } else {
        setMode('draw');
        setDrawTool('rect');
      }
    } else if (drag.kind === 'shape-rect' && draftShape?.kind === 'rect') {
      if (draftShape.width >= 0.01 && draftShape.height >= 0.01) {
        const id = nextIdRef.current++;
        setShapes((prev) => [...prev, { ...draftShape, id }]);
      }
    } else if (drag.kind === 'shape-arrow' && draftShape?.kind === 'arrow') {
      const dist = Math.hypot(draftShape.x2 - draftShape.x1, draftShape.y2 - draftShape.y1);
      if (dist >= 0.015) {
        const id = nextIdRef.current++;
        setShapes((prev) => [...prev, { ...draftShape, id }]);
      }
    } else if (drag.kind === 'shape-pen' && draftShape?.kind === 'pen') {
      if (draftShape.points.length >= 2) {
        const id = nextIdRef.current++;
        setShapes((prev) => [...prev, { ...draftShape, id }]);
      }
    }

    setDrag(null);
    setDraftShape(null);
  };

  const hoveredElement = hoveredIndex !== null ? elementByIndex.get(hoveredIndex) : undefined;
  const hoveredRect = hoveredElement
    ? domRectToNormalized(
        hoveredElement.rect,
        session.dom.viewportWidth,
        session.dom.viewportHeight
      )
    : null;

  const displayedShapes = draftShape ? [...shapes, draftShape] : shapes;
  const cropPixelSize = cropRect
    ? {
        w: Math.round(cropRect.width * stageSize.width),
        h: Math.round(cropRect.height * stageSize.height),
      }
    : null;

  const activeHint =
    mode === 'grab'
      ? labels.hintGrab
      : mode === 'crop'
        ? labels.hintCrop
        : mode === 'note'
          ? labels.hintNote
          : labels.hintDraw;

  const editingNote =
    editingNoteId !== null ? notes.find((n) => n.id === editingNoteId) : undefined;

  return (
    <div className="absolute inset-0 z-20 select-none overflow-hidden">
      <div
        ref={stageRef}
        className={cn(
          'relative size-full',
          mode === 'crop' || mode === 'draw' ? 'cursor-crosshair' : 'cursor-pointer'
        )}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerLeave={() => {
          if (!drag) clearHover();
        }}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
      >
        <img
          src={session.imageDataUrl}
          alt=""
          aria-hidden
          draggable={false}
          style={{ width: `${stageSize.width}px`, height: `${stageSize.height}px` }}
          className="pointer-events-none block select-none"
        />

        {/* Crop dimmed mask & interactive handles */}
        {cropRect && (
          <>
            <div
              aria-hidden
              className="pointer-events-none absolute top-0 right-0 left-0 bg-black/55"
              style={{ height: `${cropRect.y * 100}%` }}
            />
            <div
              aria-hidden
              className="pointer-events-none absolute right-0 bottom-0 left-0 bg-black/55"
              style={{ top: `${(cropRect.y + cropRect.height) * 100}%` }}
            />
            <div
              aria-hidden
              className="pointer-events-none absolute left-0 bg-black/55"
              style={{
                top: `${cropRect.y * 100}%`,
                height: `${cropRect.height * 100}%`,
                width: `${cropRect.x * 100}%`,
              }}
            />
            <div
              aria-hidden
              className="pointer-events-none absolute right-0 bg-black/55"
              style={{
                top: `${cropRect.y * 100}%`,
                height: `${cropRect.height * 100}%`,
                left: `${(cropRect.x + cropRect.width) * 100}%`,
              }}
            />
            <div
              className="pointer-events-none absolute border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.4)]"
              style={{
                left: `${cropRect.x * 100}%`,
                top: `${cropRect.y * 100}%`,
                width: `${cropRect.width * 100}%`,
                height: `${cropRect.height * 100}%`,
              }}
            >
              {cropPixelSize && (
                <div
                  className={cn(
                    'pointer-events-none absolute rounded bg-zinc-900/90 px-1.5 py-0.5 font-mono text-[10px] text-white',
                    cropRect.y > 0.05 ? '-top-6 left-0' : 'top-1.5 left-1.5'
                  )}
                >
                  {cropPixelSize.w} × {cropPixelSize.h}
                </div>
              )}
              {CORNER_HANDLES.map(({ handle, posClass, label }) => (
                <button
                  key={handle}
                  type="button"
                  aria-label={label}
                  className={cn(
                    'pointer-events-auto absolute size-3 rounded-xs border border-zinc-900 bg-white shadow',
                    posClass
                  )}
                  onPointerEnter={() => {
                    if (!drag) clearHover();
                  }}
                  onPointerMove={(event) => {
                    event.stopPropagation();
                    if (!drag) clearHover();
                  }}
                  onPointerDown={(event) => {
                    event.stopPropagation();
                    const pt = pointFromEvent(event.clientX, event.clientY);
                    stageRef.current?.focus();
                    setDrag({ kind: 'crop-adjust', handle, start: pt, origin: cropRect });
                  }}
                />
              ))}
            </div>
          </>
        )}

        {/* Selected DOM elements */}
        {selectedIndices.map((idx) => {
          const el = elementByIndex.get(idx);
          if (!el) return null;
          const rect = domRectToNormalized(
            el.rect,
            session.dom.viewportWidth,
            session.dom.viewportHeight
          );
          return (
            <div
              key={idx}
              aria-hidden
              className="pointer-events-none absolute border-2 border-blue-500 bg-blue-500/12"
              style={{
                left: `${rect.x * 100}%`,
                top: `${rect.y * 100}%`,
                width: `${rect.width * 100}%`,
                height: `${rect.height * 100}%`,
              }}
            />
          );
        })}

        {/* Hovered DOM element highlight + badge */}
        {(mode === 'grab' || mode === 'note') && hoveredElement && hoveredRect && (
          <div
            aria-hidden
            className="pointer-events-none absolute border border-blue-400 border-dashed bg-blue-500/10"
            style={{
              left: `${hoveredRect.x * 100}%`,
              top: `${hoveredRect.y * 100}%`,
              width: `${hoveredRect.width * 100}%`,
              height: `${hoveredRect.height * 100}%`,
            }}
          >
            <div
              className={cn(
                'pointer-events-none absolute left-0 max-w-80 truncate rounded bg-zinc-900/92 px-2 py-0.5 font-mono text-[11px] text-white shadow',
                hoveredRect.y > 0.08 ? '-top-6' : 'top-1'
              )}
            >
              {formatDomElementBadge(hoveredElement)}
            </div>
          </div>
        )}

        {/* Vector draw annotations */}
        <svg
          aria-hidden
          viewBox={`0 0 ${stageSize.width} ${stageSize.height}`}
          className="pointer-events-none absolute inset-0 size-full"
        >
          {displayedShapes.map((shape) => {
            if (shape.kind === 'rect') {
              return (
                <rect
                  key={shape.id}
                  x={shape.x * stageSize.width}
                  y={shape.y * stageSize.height}
                  width={shape.width * stageSize.width}
                  height={shape.height * stageSize.height}
                  fill="none"
                  stroke={shape.color}
                  strokeWidth={2.5}
                  rx={2}
                />
              );
            }
            if (shape.kind === 'arrow') {
              const x1 = shape.x1 * stageSize.width;
              const y1 = shape.y1 * stageSize.height;
              const x2 = shape.x2 * stageSize.width;
              const y2 = shape.y2 * stageSize.height;
              return (
                <g key={shape.id}>
                  <line
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke={shape.color}
                    strokeWidth={2.5}
                    strokeLinecap="round"
                  />
                  <polygon points={arrowHeadPoints(x1, y1, x2, y2)} fill={shape.color} />
                </g>
              );
            }
            if (shape.kind === 'pen') {
              const pts = shape.points
                .map((p) => `${p.x * stageSize.width},${p.y * stageSize.height}`)
                .join(' ');
              return (
                <polyline
                  key={shape.id}
                  points={pts}
                  fill="none"
                  stroke={shape.color}
                  strokeWidth={2.5}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              );
            }
            return null;
          })}
        </svg>

        {/* HTML overlay for text annotations */}
        {shapes
          .filter((s): s is Extract<AnnotationShape, { kind: 'text' }> => s.kind === 'text')
          .map((shape) => (
            <div
              key={shape.id}
              aria-hidden
              className="-translate-y-1/2 pointer-events-none absolute rounded-md border px-2 py-0.5 font-semibold text-xs shadow"
              style={{
                left: `${shape.x * 100}%`,
                top: `${shape.y * 100}%`,
                backgroundColor: 'rgba(9, 9, 11, 0.88)',
                borderColor: shape.color,
                color: shape.color,
              }}
            >
              {shape.text}
            </div>
          ))}

        {/* Inline text input for Draw -> Text */}
        {textDraft && (
          <div
            className="-translate-y-1/2 absolute z-30 flex items-center gap-1 rounded-md border bg-background/95 p-1 shadow-lg backdrop-blur"
            style={{
              left: `${Math.min(72, textDraft.x * 100)}%`,
              top: `${Math.max(8, Math.min(82, textDraft.y * 100))}%`,
              borderColor: color,
            }}
            onPointerEnter={() => {
              if (!drag) clearHover();
            }}
            onPointerMove={(e) => {
              e.stopPropagation();
              if (!drag) clearHover();
            }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <Input
              autoFocus
              value={textDraft.value}
              placeholder={labels.textPlaceholder}
              className="h-7 w-48 text-xs"
              style={{ color }}
              onChange={(e) => setTextDraft({ ...textDraft, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.stopPropagation();
                  commitTextDraft();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setTextDraft(null);
                }
              }}
            />
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={labels.undo}
              onClick={() => setTextDraft(null)}
            >
              <X className="size-3.5" />
            </Button>
            <Button size="icon-xs" aria-label={labels.toolText} onClick={commitTextDraft}>
              <Check className="size-3.5" />
            </Button>
          </div>
        )}

        {/* Numbered comment pins */}
        {notes.map((note) => (
          <button
            key={note.id}
            type="button"
            title={note.text || labels.notePlaceholder}
            className={cn(
              '-translate-x-1/2 -translate-y-1/2 absolute z-20 flex size-6 items-center justify-center rounded-full border-2 border-white bg-blue-600 font-bold text-white text-xs shadow transition-transform hover:scale-110',
              editingNoteId === note.id && 'ring-2 ring-blue-400'
            )}
            style={{ left: `${note.x * 100}%`, top: `${note.y * 100}%` }}
            onPointerEnter={() => {
              if (!drag) clearHover();
            }}
            onPointerMove={(e) => {
              e.stopPropagation();
              if (!drag) clearHover();
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              setEditingNoteId(note.id);
              setNoteDraft(note.text);
            }}
          >
            {note.number}
          </button>
        ))}

        {/* Floating comment editor card */}
        {editingNote && (
          <div
            className="absolute z-30 flex items-center gap-1 rounded-md border bg-popover/95 p-1.5 text-popover-foreground shadow-lg backdrop-blur"
            style={{
              left: `${Math.min(68, editingNote.x * 100)}%`,
              top: `${Math.min(78, editingNote.y * 100 + 3)}%`,
            }}
            onPointerEnter={() => {
              if (!drag) clearHover();
            }}
            onPointerMove={(e) => {
              e.stopPropagation();
              if (!drag) clearHover();
            }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <Input
              autoFocus
              value={noteDraft}
              placeholder={labels.notePlaceholder}
              className="h-7 w-56 text-xs"
              onChange={(e) => setNoteDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.stopPropagation();
                  commitNoteDraft(editingNote.id, noteDraft);
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  commitNoteDraft(editingNote.id, editingNote.text);
                }
              }}
            />
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={labels.deleteNote}
              onClick={() => commitNoteDraft(editingNote.id, '')}
            >
              <Trash2 className="size-3.5 text-destructive" />
            </Button>
            <Button
              size="icon-xs"
              aria-label={labels.note}
              onClick={() => commitNoteDraft(editingNote.id, noteDraft)}
            >
              <Check className="size-3.5" />
            </Button>
          </div>
        )}
      </div>

      {/* Floating HUD */}
      <div
        ref={hudRef}
        className={cn(
          '-translate-x-1/2 pointer-events-auto absolute left-1/2 z-30 flex max-w-[calc(100%-1rem)] cursor-default flex-col items-center gap-1.5',
          hudAtTop ? 'top-3' : 'bottom-3'
        )}
        onPointerEnter={() => {
          if (!drag) clearHover();
        }}
        onPointerMove={(e) => {
          e.stopPropagation();
          if (!drag) clearHover();
        }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        {/* Contextual sub-bar */}
        <div className="flex flex-wrap items-center justify-center gap-1 rounded-full border border-white/15 bg-zinc-900/90 px-2.5 py-1 text-[11px] text-zinc-200 shadow-lg backdrop-blur">
          {mode === 'draw' ? (
            <>
              <Button
                size="sm"
                variant={drawTool === 'rect' ? 'secondary' : 'ghost'}
                className="h-6 gap-1 rounded-full px-2 text-[11px]"
                onClick={() => setDrawTool('rect')}
              >
                <Square className="size-3" />
                {labels.toolRect}
              </Button>
              <Button
                size="sm"
                variant={drawTool === 'arrow' ? 'secondary' : 'ghost'}
                className="h-6 gap-1 rounded-full px-2 text-[11px]"
                onClick={() => setDrawTool('arrow')}
              >
                <ArrowUpRight className="size-3" />
                {labels.toolArrow}
              </Button>
              <Button
                size="sm"
                variant={drawTool === 'pen' ? 'secondary' : 'ghost'}
                className="h-6 gap-1 rounded-full px-2 text-[11px]"
                onClick={() => setDrawTool('pen')}
              >
                <Pencil className="size-3" />
                {labels.toolPen}
              </Button>
              <Button
                size="sm"
                variant={drawTool === 'text' ? 'secondary' : 'ghost'}
                className="h-6 gap-1 rounded-full px-2 text-[11px]"
                onClick={() => setDrawTool('text')}
              >
                <Type className="size-3" />
                {labels.toolText}
              </Button>
              <span className="mx-0.5 h-3.5 w-px bg-white/15" />
              <fieldset
                aria-label={labels.colorLabel}
                className="m-0 flex items-center gap-1 border-0 p-0"
              >
                {ANNOTATION_COLORS.map((swatch) => (
                  <button
                    key={swatch}
                    type="button"
                    aria-label={swatch}
                    aria-pressed={color === swatch}
                    className={cn(
                      'size-3.5 rounded-full border transition-transform',
                      color === swatch
                        ? 'scale-115 border-white ring-1 ring-white/60'
                        : 'border-white/30'
                    )}
                    style={{ backgroundColor: swatch }}
                    onClick={() => setColor(swatch)}
                  />
                ))}
              </fieldset>
              <span className="mx-0.5 h-3.5 w-px bg-white/15" />
              <Button
                size="sm"
                variant="ghost"
                disabled={shapes.length === 0}
                className="h-6 gap-1 rounded-full px-2 text-[11px]"
                onClick={() => setShapes((prev) => prev.slice(0, -1))}
              >
                <Undo2 className="size-3" />
                {labels.undo}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={shapes.length === 0}
                className="h-6 gap-1 rounded-full px-2 text-[11px]"
                onClick={() => setShapes([])}
              >
                <Eraser className="size-3" />
                {labels.clearDrawings}
              </Button>
            </>
          ) : mode === 'crop' ? (
            <>
              <span className="px-1.5 text-zinc-300">{activeHint}</span>
              <Button
                size="sm"
                variant="ghost"
                className="h-6 gap-1 rounded-full px-2 text-[11px]"
                onClick={() => {
                  setCropRect({ x: 0, y: 0, width: 1, height: 1 });
                  setMode('draw');
                }}
              >
                <Maximize2 className="size-3" />
                {labels.selectFullPage}
              </Button>
              {cropRect && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 gap-1 rounded-full px-2 text-[11px]"
                  onClick={() => setCropRect(null)}
                >
                  <RotateCcw className="size-3" />
                  {labels.clearCrop}
                </Button>
              )}
            </>
          ) : (
            <span className="px-1.5 text-zinc-300">{activeHint}</span>
          )}
        </div>

        {/* Main pill */}
        <div className="flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto whitespace-nowrap rounded-full border border-white/15 bg-zinc-950/95 p-1 text-white shadow-xl backdrop-blur [scrollbar-width:none]">
          <Button
            size="sm"
            variant={mode === 'grab' ? 'secondary' : 'ghost'}
            className="h-7 shrink-0 gap-1 rounded-full px-2 text-xs"
            onClick={() => setMode('grab')}
          >
            <Crosshair className="size-3.5" />
            {labels.grab}
            {selectedIndices.length > 0 && (
              <span className="rounded-full bg-blue-500/20 px-1.5 font-mono text-[10px] text-blue-300">
                {selectedIndices.length}
              </span>
            )}
          </Button>
          <Button
            size="sm"
            variant={mode === 'crop' ? 'secondary' : 'ghost'}
            className="h-7 shrink-0 gap-1 rounded-full px-2 text-xs"
            onClick={() => setMode('crop')}
          >
            <Scissors className="size-3.5" />
            {labels.crop}
          </Button>
          <Button
            size="sm"
            variant={mode === 'note' ? 'secondary' : 'ghost'}
            className="h-7 shrink-0 gap-1 rounded-full px-2 text-xs"
            onClick={() => setMode('note')}
          >
            <MessageSquarePlus className="size-3.5" />
            {labels.note}
            {notes.length > 0 && (
              <span className="rounded-full bg-blue-500/20 px-1.5 font-mono text-[10px] text-blue-300">
                {notes.length}
              </span>
            )}
          </Button>
          <Button
            size="sm"
            variant={mode === 'draw' ? 'secondary' : 'ghost'}
            className="h-7 shrink-0 gap-1 rounded-full px-2 text-xs"
            onClick={() => setMode('draw')}
          >
            <Pencil className="size-3.5" />
            {labels.draw}
          </Button>

          <span className="mx-0.5 h-4 w-px shrink-0 bg-white/15" />

          <Button
            size="sm"
            variant="ghost"
            className="h-7 shrink-0 gap-1 rounded-full px-2 text-xs"
            onClick={() => void copySelectedDom()}
          >
            <Copy className="size-3.5" />
            {labels.copy}
          </Button>

          <Button
            size="sm"
            disabled={sending}
            className="h-7 shrink-0 gap-1 rounded-full px-2.5 text-xs"
            onClick={() => void handleSend()}
          >
            <Send className="size-3.5" />
            {labels.sendToChat}
          </Button>

          <Button
            size="icon-xs"
            variant="ghost"
            className="size-7 shrink-0 rounded-full"
            aria-label={hudAtTop ? labels.dockBottom : labels.dockTop}
            title={hudAtTop ? labels.dockBottom : labels.dockTop}
            onClick={() => setHudAtTop((v) => !v)}
          >
            {hudAtTop ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}
          </Button>

          <Button
            size="icon-xs"
            variant="ghost"
            className="size-7 shrink-0 rounded-full"
            aria-label={labels.cancel}
            onClick={onCancel}
          >
            <X className="size-3.5" />
          </Button>
        </div>
      </div>
    </div>
  );
}

function useCaptureLabels() {
  const t = useT();
  return {
    grab: t('browser.capture.grab'),
    crop: t('browser.capture.crop'),
    note: t('browser.capture.note'),
    draw: t('browser.capture.draw'),
    copy: t('browser.capture.copy'),
    sendToChat: t('browser.capture.sendToChat'),
    cancel: t('browser.capture.cancel'),
    toolRect: t('browser.capture.toolRect'),
    toolArrow: t('browser.capture.toolArrow'),
    toolPen: t('browser.capture.toolPen'),
    toolText: t('browser.capture.toolText'),
    undo: t('browser.capture.undo'),
    clearDrawings: t('browser.capture.clearDrawings'),
    selectFullPage: t('browser.capture.selectFullPage'),
    clearCrop: t('browser.capture.clearCrop'),
    colorLabel: t('browser.capture.colorLabel'),
    hintGrab: t('browser.capture.hintGrab'),
    hintCrop: t('browser.capture.hintCrop'),
    hintNote: t('browser.capture.hintNote'),
    hintDraw: t('browser.capture.hintDraw'),
    textPlaceholder: t('browser.capture.textPlaceholder'),
    notePlaceholder: t('browser.capture.notePlaceholder'),
    deleteNote: t('browser.capture.deleteNote'),
    domCopied: t('browser.capture.domCopied'),
    nothingToCopy: t('browser.capture.nothingToCopy'),
    domBlockHeader: t('browser.capture.domBlockHeader'),
    dockTop: t('browser.capture.dockTop'),
    dockBottom: t('browser.capture.dockBottom'),
  };
}
