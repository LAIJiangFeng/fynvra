import type { BrowserDomElement } from '@shared/types/browser';
import { describe, expect, it } from 'vitest';
import {
  findDeepestDomElementAt,
  formatDomCaptureForChat,
  formatDomElementBadge,
  normalizeDragRect,
  resizeNormalizedRect,
  stepDomHierarchy,
} from './captureHelpers';

const SAMPLE_ELEMENTS: BrowserDomElement[] = [
  {
    index: 0,
    parentIndex: -1,
    tag: 'body',
    selector: 'body',
    html: '<body>...</body>',
    rect: { x: 0, y: 0, width: 1000, height: 800 },
  },
  {
    index: 1,
    parentIndex: 0,
    tag: 'div',
    id: 'toolbar',
    classes: 'flex gap-2',
    selector: '#toolbar',
    html: '<div id="toolbar" class="flex gap-2">...</div>',
    styles: 'display:flex; padding:8px',
    rect: { x: 100, y: 100, width: 500, height: 80 },
  },
  {
    index: 2,
    parentIndex: 1,
    tag: 'button',
    classes: 'ant-btn primary',
    selector: '#toolbar > button.ant-btn.primary',
    text: '新增条目',
    html: '<button class="ant-btn primary">新增 `条目`</button>',
    styles: 'font-size:14px; color:rgb(255, 255, 255)',
    rect: { x: 450, y: 120, width: 100, height: 36 },
  },
];

describe('captureHelpers', () => {
  it('normalizes and resizes crop rectangles while preserving bounds and min size', () => {
    const dragged = normalizeDragRect({ x: 0.8, y: 0.9 }, { x: 0.2, y: 0.1 });
    expect(dragged.x).toBeCloseTo(0.2);
    expect(dragged.y).toBeCloseTo(0.1);
    expect(dragged.width).toBeCloseTo(0.6);
    expect(dragged.height).toBeCloseTo(0.8);

    const moved = resizeNormalizedRect(
      { x: 0.2, y: 0.2, width: 0.4, height: 0.3 },
      'move',
      0.6,
      -0.5
    );
    expect(moved).toEqual({ x: 0.6, y: 0, width: 0.4, height: 0.3 });

    const resized = resizeNormalizedRect(
      { x: 0.2, y: 0.2, width: 0.4, height: 0.3 },
      'nw',
      0.5,
      0.5,
      0.05
    );
    expect(resized.x).toBeCloseTo(0.55);
    expect(resized.y).toBeCloseTo(0.45);
    expect(resized.width).toBeCloseTo(0.05);
    expect(resized.height).toBeCloseTo(0.05);
  });

  it('finds deepest DOM element under cursor and steps parent/child hierarchy cleanly', () => {
    expect(findDeepestDomElementAt(SAMPLE_ELEMENTS, 1000, 800, 0.48, 0.17)).toBe(2);
    expect(findDeepestDomElementAt(SAMPLE_ELEMENTS, 1000, 800, 0.2, 0.15)).toBe(1);
    expect(findDeepestDomElementAt(SAMPLE_ELEMENTS, 1000, 800, 0.05, 0.05)).toBe(0);

    const up1 = stepDomHierarchy(SAMPLE_ELEMENTS, 2, 'up', []);
    expect(up1).toEqual({ nextIndex: 1, nextStack: [2] });
    const up2 = stepDomHierarchy(SAMPLE_ELEMENTS, up1.nextIndex, 'up', up1.nextStack);
    expect(up2).toEqual({ nextIndex: 0, nextStack: [2, 1] });
    const down1 = stepDomHierarchy(SAMPLE_ELEMENTS, up2.nextIndex, 'down', up2.nextStack);
    expect(down1).toEqual({ nextIndex: 1, nextStack: [2] });
    const down2 = stepDomHierarchy(SAMPLE_ELEMENTS, down1.nextIndex, 'down', down1.nextStack);
    expect(down2).toEqual({ nextIndex: 2, nextStack: [] });
  });

  it('formats DOM badges and chat Markdown with safe backtick fences and notes', () => {
    expect(formatDomElementBadge(SAMPLE_ELEMENTS[1])).toBe('div#toolbar 500×80');
    expect(formatDomElementBadge(SAMPLE_ELEMENTS[2])).toBe('button.ant-btn "新增条目" 100×36');

    expect(
      formatDomCaptureForChat({
        url: 'http://localhost:5173',
        elements: SAMPLE_ELEMENTS,
        selectedIndices: [],
        notes: [{ id: 1, number: 1, x: 0.1, y: 0.1, text: '   ' }],
        headerLabel: 'DOM',
        noteLabel: 'Comment',
      })
    ).toBe('');

    const md = formatDomCaptureForChat({
      url: 'http://localhost:5173',
      elements: SAMPLE_ELEMENTS,
      selectedIndices: [2],
      notes: [
        { id: 1, number: 1, x: 0.5, y: 0.17, text: '把这个按钮改圆角 8px', elementIndex: 2 },
        { id: 2, number: 2, x: 0.02, y: 0.02, text: '顶部留白少一点' },
      ],
      headerLabel: '页面元素与批注',
      noteLabel: '注释',
    });

    expect(md).toContain('页面元素与批注 (http://localhost:5173)');
    expect(md).toContain('`#toolbar > button.ant-btn.primary`');
    expect(md).toContain('[1] 注释: 把这个按钮改圆角 8px');
    expect(md).toContain('``html');
    expect(md).toContain('[2] 注释: 顶部留白少一点');
  });
});
