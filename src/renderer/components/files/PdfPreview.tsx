import { Loader2, Minus, Plus } from 'lucide-react';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useT } from '@/i18n/I18nProvider';
import { sameBytes } from '@/stores/files';
import { openPdf, type PDFDocumentProxy, type PDFPageProxy } from './pdfjs';
import { clampZoom, useCtrlWheelZoom } from './useCtrlWheelZoom';

const ZOOM_STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const PAGE_GAP_PX = 32;

interface PageSize {
  width: number;
  height: number;
}

type PdfLoadingTask = Awaited<ReturnType<typeof openPdf>>;

interface LoadedPdf {
  doc: PDFDocumentProxy;
  task: PdfLoadingTask;
}

function destroyPdfTask(task: PdfLoadingTask | null | undefined) {
  if (!task) return;
  try {
    void Promise.resolve(task.destroy()).catch(() => {});
  } catch {
    // 忽略重复销毁或已释放实例触发的异常
  }
}

/** 只读 PDF 预览：pdf.js 懒加载，页面连续排列，进入可视区才渲染；默认适合宽度。 */
export default function PdfPreview({ data }: { data: Uint8Array }) {
  const t = useT();
  const scrollRef = useRef<HTMLDivElement>(null);
  // 记录最近一次成功加载并渲染的 PDF 字节，内容未变时跳过重新解析。
  const loadedDataRef = useRef<Uint8Array | null>(null);
  const [loaded, setLoaded] = useState<LoadedPdf | null>(null);
  const [baseSize, setBaseSize] = useState<PageSize | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [width, setWidth] = useState(0);
  const doc = loaded?.doc ?? null;

  // 组件卸载时清空已加载字节记录，确保被复用的渲染周期重新加载文档。
  useEffect(() => {
    return () => {
      loadedDataRef.current = null;
    };
  }, []);

  // 仅在新文档提交替换后或组件卸载时销毁旧的 PDF 实例，避免在加载期间销毁仍在展示的 doc。
  useEffect(() => {
    const task = loaded?.task;
    return () => {
      destroyPdfTask(task);
    };
  }, [loaded]);

  useEffect(() => {
    if (loadedDataRef.current && sameBytes(loadedDataRef.current, data)) return;

    let cancelled = false;
    let pendingTask: PdfLoadingTask | undefined;
    let committed = false;

    // 仅在首次加载或此前没有可用文档时清空状态并展示加载图标；已有文档时保留旧文档直至新文档就绪，防止滚动归零。
    if (!loadedDataRef.current) {
      setLoaded(null);
      setBaseSize(null);
      setError(null);
    }

    openPdf(data)
      .then(async (loading) => {
        pendingTask = loading;
        if (cancelled) {
          destroyPdfTask(loading);
          return;
        }
        const pdf = await loading.promise;
        const first = await pdf.getPage(1);
        const viewport = first.getViewport({ scale: 1 });
        if (cancelled) {
          destroyPdfTask(loading);
          return;
        }
        loadedDataRef.current = data;
        committed = true;
        setError(null);
        setBaseSize({ width: viewport.width, height: viewport.height });
        setLoaded({ doc: pdf, task: loading });
      })
      .catch((reason: unknown) => {
        destroyPdfTask(pendingTask);
        if (!cancelled) {
          loadedDataRef.current = null;
          setLoaded(null);
          setBaseSize(null);
          setError(reason instanceof Error ? reason.message : String(reason));
        }
      });
    return () => {
      cancelled = true;
      if (!committed) {
        destroyPdfTask(pendingTask);
      }
    };
  }, [data]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    setWidth(element.clientWidth);
    return () => observer.disconnect();
  }, []);

  const fitScale =
    baseSize && width > 0 ? Math.max(0.1, (width - PAGE_GAP_PX) / baseSize.width) : 1;
  const scale = fitScale * zoom;
  // 滚轮缩放后 zoom 可能落在档位之间，按钮跳到相邻档位
  const step = (delta: number) => {
    const next =
      delta > 0
        ? ZOOM_STEPS.find((value) => value > zoom + 0.001)
        : [...ZOOM_STEPS].reverse().find((value) => value < zoom - 0.001);
    if (next !== undefined) setZoom(next);
  };
  useCtrlWheelZoom(scrollRef, (factor) =>
    setZoom((current) =>
      clampZoom(current * factor, ZOOM_STEPS[0], ZOOM_STEPS[ZOOM_STEPS.length - 1])
    )
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b px-3 py-1 text-muted-foreground text-xs">
        <span className="flex-1 tabular-nums">
          {doc ? t('files.document.pages', { total: doc.numPages }) : ''}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t('files.document.zoomOut')}
          title={t('files.document.zoomOut')}
          disabled={!doc || zoom <= ZOOM_STEPS[0]}
          onClick={() => step(-1)}
        >
          <Minus className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 min-w-14 px-2 text-xs tabular-nums"
          title={t('files.document.fitWidth')}
          disabled={!doc}
          onClick={() => setZoom(1)}
        >
          {Math.round(zoom * 100)}%
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t('files.document.zoomIn')}
          title={t('files.document.zoomIn')}
          disabled={!doc || zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]}
          onClick={() => step(1)}
        >
          <Plus className="size-3.5" />
        </Button>
      </div>
      <div
        ref={scrollRef}
        role="document"
        aria-label={t('files.document.pdfPreview')}
        className="min-h-0 flex-1 overflow-auto bg-muted/40 py-4"
      >
        {error ? (
          <p role="alert" className="p-6 text-center text-muted-foreground text-sm">
            {t('files.document.parseFailed', { message: error })}
          </p>
        ) : !doc || !baseSize ? (
          <div role="status" className="flex justify-center p-6">
            <Loader2 className="size-6 animate-spin text-muted-foreground opacity-60" />
          </div>
        ) : (
          <div className="flex w-max min-w-full flex-col items-center gap-4 px-4">
            {Array.from({ length: doc.numPages }, (_, index) => (
              <PdfPage
                // biome-ignore lint/suspicious/noArrayIndexKey: 页码即稳定标识
                key={index}
                doc={doc}
                pageNumber={index + 1}
                scale={scale}
                fallback={baseSize}
                rootRef={scrollRef}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function PdfPage({
  doc,
  pageNumber,
  scale,
  fallback,
  rootRef,
}: {
  doc: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  fallback: PageSize;
  rootRef: RefObject<HTMLDivElement | null>;
}) {
  const t = useT();
  const boxRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [pageState, setPageState] = useState<{
    doc: PDFDocumentProxy;
    page: PDFPageProxy | null;
    failed: boolean;
  } | null>(null);
  const page = pageState?.doc === doc ? pageState.page : null;
  const failed = pageState?.doc === doc ? pageState.failed : false;

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const observer = new IntersectionObserver(
      (entries) => setVisible(entries.some((entry) => entry.isIntersecting)),
      { root: rootRef.current, rootMargin: '100% 0px' }
    );
    observer.observe(box);
    return () => observer.disconnect();
  }, [rootRef]);

  useEffect(() => {
    if (!visible || page || failed) return;
    let cancelled = false;
    doc
      .getPage(pageNumber)
      .then((loaded) => {
        if (!cancelled) setPageState({ doc, page: loaded, failed: false });
      })
      .catch(() => {
        if (!cancelled) setPageState({ doc, page: null, failed: true });
      });
    return () => {
      cancelled = true;
    };
  }, [doc, pageNumber, visible, page, failed]);

  const viewport = page?.getViewport({ scale });
  const size = viewport
    ? { width: viewport.width, height: viewport.height }
    : { width: fallback.width * scale, height: fallback.height * scale };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!visible) {
      // 离开可视区释放位图内存，再次进入时重绘。
      canvas.width = 0;
      canvas.height = 0;
      return;
    }
    if (!page) return;
    let cancelled = false;
    const ratio = window.devicePixelRatio || 1;
    const renderViewport = page.getViewport({ scale: scale * ratio });
    canvas.width = Math.floor(renderViewport.width);
    canvas.height = Math.floor(renderViewport.height);
    const task = page.render({ canvas, viewport: renderViewport });
    task.promise.catch((reason: unknown) => {
      if (
        !cancelled &&
        (reason as { name?: string } | null)?.name !== 'RenderingCancelledException'
      )
        setPageState({ doc, page, failed: true });
    });
    return () => {
      cancelled = true;
      task.cancel();
    };
  }, [doc, page, scale, visible]);

  return (
    <div
      ref={boxRef}
      className="relative shrink-0 bg-white shadow-sm ring-1 ring-black/10"
      style={{ width: size.width, height: size.height }}
    >
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={t('files.document.page', { page: pageNumber })}
        className="block size-full"
      />
      {failed && (
        <p className="absolute inset-0 m-auto h-fit text-center text-muted-foreground text-xs">
          {t('files.document.parseFailed', { message: `#${pageNumber}` })}
        </p>
      )}
    </div>
  );
}
