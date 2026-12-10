import type { BrowserDomElement } from '@shared/types/browser';
import { describe, expect, it } from 'vitest';
import {
  type AnnotationShape,
  applyCaptureUndo,
  type BrowserCaptureNote,
  buildCaptureContentSignature,
  type CaptureUndoableState,
  type CaptureUndoEntry,
  clampHudPosition,
  combineCapturePromptAndDom,
  findDeepestDomElementAt,
  formatDomCaptureForChat,
  formatDomElementBadge,
  isCaptureReadyToDirectSend,
  normalizeDragRect,
  pushCaptureUndo,
  resizeNormalizedRect,
  resolveCaptureOverlayKeyAction,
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

  it('统一撤销栈支持撤销绘图、清空标记、框选、DOM 选择与注释', () => {
    const rect1: AnnotationShape = {
      id: 1,
      kind: 'rect',
      color: '#ef4444',
      x: 0.1,
      y: 0.1,
      width: 0.2,
      height: 0.2,
    };
    const pen2: AnnotationShape = {
      id: 2,
      kind: 'pen',
      color: '#3b82f6',
      points: [
        { x: 0.1, y: 0.1 },
        { x: 0.2, y: 0.2 },
      ],
    };
    const note1: BrowserCaptureNote = {
      id: 10,
      number: 1,
      x: 0.4,
      y: 0.4,
      text: '把间距调小',
      elementIndex: 2,
    };

    let state: CaptureUndoableState = {
      cropRect: null,
      shapes: [],
      selectedIndices: [],
      notes: [],
    };
    let stack: CaptureUndoEntry[] = [];

    // 1. 框选区域
    stack = pushCaptureUndo(stack, { kind: 'crop', prevCropRect: state.cropRect });
    state = { ...state, cropRect: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 } };

    // 2. 选择 DOM 元素
    stack = pushCaptureUndo(stack, { kind: 'grab', prevSelectedIndices: state.selectedIndices });
    state = { ...state, selectedIndices: [2] };

    // 3. 添加编号注释
    stack = pushCaptureUndo(stack, { kind: 'note', prevNotes: state.notes });
    state = { ...state, notes: [note1] };

    // 4. 添加两个图形并清空标记
    stack = pushCaptureUndo(stack, { kind: 'shape', shapeId: rect1.id });
    state = { ...state, shapes: [rect1] };
    stack = pushCaptureUndo(stack, { kind: 'shape', shapeId: pen2.id });
    state = { ...state, shapes: [rect1, pen2] };
    stack = pushCaptureUndo(stack, { kind: 'clear-shapes', prevShapes: state.shapes });
    state = { ...state, shapes: [] };

    // 逐步回滚验证每一步状态
    const afterUndoClear = applyCaptureUndo(state, stack);
    expect(afterUndoClear.undone?.kind).toBe('clear-shapes');
    expect(afterUndoClear.nextState.shapes).toEqual([rect1, pen2]);

    const afterUndoPen = applyCaptureUndo(afterUndoClear.nextState, afterUndoClear.nextStack);
    expect(afterUndoPen.undone).toEqual({ kind: 'shape', shapeId: 2 });
    expect(afterUndoPen.nextState.shapes).toEqual([rect1]);

    const afterUndoRect = applyCaptureUndo(afterUndoPen.nextState, afterUndoPen.nextStack);
    expect(afterUndoRect.nextState.shapes).toEqual([]);

    const afterUndoNote = applyCaptureUndo(afterUndoRect.nextState, afterUndoRect.nextStack);
    expect(afterUndoNote.undone?.kind).toBe('note');
    expect(afterUndoNote.nextState.notes).toEqual([]);

    const afterUndoGrab = applyCaptureUndo(afterUndoNote.nextState, afterUndoNote.nextStack);
    expect(afterUndoGrab.undone?.kind).toBe('grab');
    expect(afterUndoGrab.nextState.selectedIndices).toEqual([]);

    const afterUndoCrop = applyCaptureUndo(afterUndoGrab.nextState, afterUndoGrab.nextStack);
    expect(afterUndoCrop.undone?.kind).toBe('crop');
    expect(afterUndoCrop.nextState.cropRect).toBeNull();
    expect(afterUndoCrop.nextStack).toEqual([]);

    // 空栈再次撤销保持原样
    const emptyUndo = applyCaptureUndo(afterUndoCrop.nextState, afterUndoCrop.nextStack);
    expect(emptyUndo.undone).toBeNull();
    expect(emptyUndo.nextState).toEqual(afterUndoCrop.nextState);
  });

  it('根据暂存签名与草稿状态判断抓取面板是否就绪可直接发送', () => {
    const baseState = {
      cropRect: { x: 0.1, y: 0.2, width: 0.4, height: 0.3 },
      shapes: [
        {
          id: 1,
          kind: 'rect',
          color: '#ef4444',
          x: 0.15,
          y: 0.25,
          width: 0.2,
          height: 0.1,
        } satisfies AnnotationShape,
      ],
      selectedIndices: [2],
      notes: [
        { id: 10, number: 1, x: 0.5, y: 0.17, text: '按钮太窄', elementIndex: 2 },
      ] satisfies BrowserCaptureNote[],
      promptText: '',
      textDraftValue: '',
      noteDraftValue: '',
    };

    const stagedSignature = buildCaptureContentSignature(baseState);

    // 1. 初始态尚未发到对话框时返回 false
    expect(
      isCaptureReadyToDirectSend({
        stagedSignature: null,
        currentSignature: stagedSignature,
        hasComposerDraft: true,
      })
    ).toBe(false);

    // 2. 发到对话框后签名一致且左侧草稿非空时返回 true
    expect(
      isCaptureReadyToDirectSend({
        stagedSignature,
        currentSignature: buildCaptureContentSignature({
          ...baseState,
          cropRect: { height: 0.3, width: 0.4, y: 0.2, x: 0.1 },
        }),
        hasComposerDraft: true,
      })
    ).toBe(true);

    // 3. 左侧草稿被清空或已手动发出时变回 false
    expect(
      isCaptureReadyToDirectSend({
        stagedSignature,
        currentSignature: stagedSignature,
        hasComposerDraft: false,
      })
    ).toBe(false);

    // 4. 画布形状、框选、DOM 选择、编号注释或草稿文本任一变化后签名改变并变回 false
    const mutatedInputs = [
      { ...baseState, cropRect: { x: 0.1, y: 0.2, width: 0.5, height: 0.3 } },
      { ...baseState, cropRect: null },
      {
        ...baseState,
        shapes: [
          ...baseState.shapes,
          { id: 2, kind: 'arrow', color: '#3b82f6', x1: 0.1, y1: 0.1, x2: 0.4, y2: 0.4 } as const,
        ],
      },
      { ...baseState, selectedIndices: [2, 1] },
      {
        ...baseState,
        notes: [{ id: 10, number: 1, x: 0.5, y: 0.17, text: '按钮改成主色调', elementIndex: 2 }],
      },
      { ...baseState, promptText: '顺便调整字号' },
      { ...baseState, textDraftValue: '新文字标记' },
      { ...baseState, noteDraftValue: '编辑中的注释' },
    ];
    for (const next of mutatedInputs) {
      expect(
        isCaptureReadyToDirectSend({
          stagedSignature,
          currentSignature: buildCaptureContentSignature(next),
          hasComposerDraft: true,
        })
      ).toBe(false);
    }
  });

  it('拼接浮出描述输入与 DOM / 批注 Markdown', () => {
    expect(combineCapturePromptAndDom('', '')).toBe('');
    expect(combineCapturePromptAndDom('  \n  ', '   ')).toBe('');
    expect(combineCapturePromptAndDom('  把按钮改成主色调  ', '')).toBe('把按钮改成主色调');
    expect(combineCapturePromptAndDom('', '  ## DOM\n- button  ')).toBe('## DOM\n- button');
    expect(combineCapturePromptAndDom('  按钮太靠左了  ', '  ## DOM\n- button  ')).toBe(
      '按钮太靠左了\n\n## DOM\n- button'
    );
  });

  it('解析抓取面板快捷键并在文本输入框中避免误触', () => {
    const baseEvent = {
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
    };

    // 文本输入框内不拦截单键、Enter、Escape 或 Ctrl+Z
    for (const key of ['s', 'c', 'r', '1', '/', 'i', 'Escape', 'Enter']) {
      expect(
        resolveCaptureOverlayKeyAction({ ...baseEvent, key }, { inTextInput: true, mode: 'crop' })
      ).toBeNull();
    }
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'z', ctrlKey: true },
        { inTextInput: true, mode: 'draw' }
      )
    ).toBeNull();

    // 非输入框内基础操作快捷键
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'Escape' },
        { inTextInput: false, mode: 'grab' }
      )
    ).toBe('cancel');
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'z', ctrlKey: true },
        { inTextInput: false, mode: 'grab' }
      )
    ).toBe('undo');
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'Z', metaKey: true },
        { inTextInput: false, mode: 'crop' }
      )
    ).toBe('undo');
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'z', ctrlKey: true, shiftKey: true },
        { inTextInput: false, mode: 'draw' }
      )
    ).toBeNull();
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'Enter' },
        { inTextInput: false, mode: 'draw' }
      )
    ).toBe('send');
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'Enter', metaKey: true },
        { inTextInput: false, mode: 'draw' }
      )
    ).toBe('send');
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'c' },
        { inTextInput: false, mode: 'grab' }
      )
    ).toBe('copy');
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'C', ctrlKey: true },
        { inTextInput: false, mode: 'grab' }
      )
    ).toBe('copy');
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'Backspace', ctrlKey: true, shiftKey: true },
        { inTextInput: false, mode: 'draw' }
      )
    ).toBe('clear-drawings');

    // 模式切换与子工具快捷键
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: '1' },
        { inTextInput: false, mode: 'draw' }
      )
    ).toEqual({ type: 'mode', mode: 'grab' });
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'G' },
        { inTextInput: false, mode: 'draw' }
      )
    ).toEqual({ type: 'mode', mode: 'grab' });
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: '2' },
        { inTextInput: false, mode: 'grab' }
      )
    ).toEqual({ type: 'mode', mode: 'crop' });
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 's' },
        { inTextInput: false, mode: 'grab' }
      )
    ).toEqual({ type: 'mode', mode: 'crop' });
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: '3' },
        { inTextInput: false, mode: 'grab' }
      )
    ).toEqual({ type: 'mode', mode: 'note' });
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'n' },
        { inTextInput: false, mode: 'grab' }
      )
    ).toEqual({ type: 'mode', mode: 'note' });
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: '4' },
        { inTextInput: false, mode: 'grab' }
      )
    ).toEqual({ type: 'mode', mode: 'draw' });
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'D' },
        { inTextInput: false, mode: 'grab' }
      )
    ).toEqual({ type: 'mode', mode: 'draw' });
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'r' },
        { inTextInput: false, mode: 'grab' }
      )
    ).toEqual({ type: 'draw-tool', tool: 'rect' });
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'a' },
        { inTextInput: false, mode: 'grab' }
      )
    ).toEqual({ type: 'draw-tool', tool: 'arrow' });
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'p' },
        { inTextInput: false, mode: 'grab' }
      )
    ).toEqual({ type: 'draw-tool', tool: 'pen' });
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'T' },
        { inTextInput: false, mode: 'grab' }
      )
    ).toEqual({ type: 'draw-tool', tool: 'text' });
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: '/' },
        { inTextInput: false, mode: 'draw' }
      )
    ).toBe('focus-prompt');
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'i' },
        { inTextInput: false, mode: 'draw' }
      )
    ).toBe('focus-prompt');

    // F 仅在 crop 模式下触发全选整页
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'f' },
        { inTextInput: false, mode: 'crop' }
      )
    ).toBe('select-full-page');
    expect(
      resolveCaptureOverlayKeyAction(
        { ...baseEvent, key: 'F' },
        { inTextInput: false, mode: 'draw' }
      )
    ).toBeNull();
  });

  it('将悬浮工具栏坐标限制在画布可视区内并处理小画布退回', () => {
    // 常规范围内坐标保持不变（带小数时做四舍五入）
    expect(
      clampHudPosition({ x: 120, y: 200 }, { width: 420, height: 120 }, { width: 900, height: 700 })
    ).toEqual({ x: 120, y: 200 });
    expect(
      clampHudPosition(
        { x: 120.4, y: 200.6 },
        { width: 420, height: 120 },
        { width: 900, height: 700 }
      )
    ).toEqual({ x: 120, y: 201 });

    // 左上超界钳制到 padding
    expect(
      clampHudPosition({ x: -40, y: 2 }, { width: 420, height: 120 }, { width: 900, height: 700 })
    ).toEqual({ x: 8, y: 8 });

    // 右下超界钳制到 stageSize - hudSize - padding
    expect(
      clampHudPosition({ x: 800, y: 650 }, { width: 420, height: 120 }, { width: 900, height: 700 })
    ).toEqual({ x: 472, y: 572 });

    // 画布尺寸小于工具栏尺寸时退回 padding，不出现负向越界
    expect(
      clampHudPosition({ x: 150, y: 90 }, { width: 520, height: 240 }, { width: 360, height: 180 })
    ).toEqual({ x: 8, y: 8 });
    expect(
      clampHudPosition(
        { x: -10, y: 300 },
        { width: 520, height: 240 },
        { width: 360, height: 180 },
        12
      )
    ).toEqual({ x: 12, y: 12 });
  });
});
