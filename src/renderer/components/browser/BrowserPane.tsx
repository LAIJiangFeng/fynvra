import {
  type ChatImage,
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_IMAGES,
  MAX_CHAT_IMAGES_TOTAL_BYTES,
} from '@shared/types/chat';
import type { BrowserLayoutMode } from '@shared/types/settings';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Bug,
  Camera,
  Columns2,
  ExternalLink,
  Globe,
  Loader2,
  Maximize2,
  RotateCw,
  Send,
  Square,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useSettingsViewStore } from '@/components/settings/settingsViewStore';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useT } from '@/i18n/I18nProvider';
import { ShortcutHint, useActionHandler } from '@/lib/keybindings';
import { cn } from '@/lib/utils';
import { selectBrowserOf, useBrowserStore } from '@/stores/browser';
import { type ImageRejection, useSessionsStore } from '@/stores/sessions';
import { useWorkspaceTabsStore } from '@/stores/workspaceTabs';
import { BrowserCaptureOverlay, type BrowserCaptureSession } from './BrowserCaptureOverlay';
import {
  appendTextToDraft,
  doesOverlayOccludeViewport,
  formatBrowserLogsForChat,
  formatReadableBrowserUrl,
  OVERLAY_SELECTOR,
} from './browserHelpers';

const QUICK_DEV_URLS = [
  'http://localhost:5173',
  'http://localhost:3000',
  'http://localhost:8080',
  'http://localhost:4173',
] as const;

const MiB = 1024 * 1024;

function isNodeOccludingViewport(viewportRect: DOMRect): boolean {
  const nodes = document.querySelectorAll(OVERLAY_SELECTOR);
  for (const node of nodes) {
    const style = window.getComputedStyle(node);
    const occluded = doesOverlayOccludeViewport(
      {
        role: node.getAttribute('role'),
        slot: node.getAttribute('data-slot'),
        ariaModal: node.getAttribute('aria-modal'),
        ariaHidden: node.getAttribute('aria-hidden'),
        hidden: node.hasAttribute('hidden'),
        hasStartingStyle: node.hasAttribute('data-starting-style'),
        hasEndingStyle: node.hasAttribute('data-ending-style'),
        hasOpenAttr: node.hasAttribute('data-open'),
        hasClosedAttr: node.hasAttribute('data-closed'),
        dataState: node.getAttribute('data-state'),
        insideTooltip: Boolean(node.closest('[role="tooltip"], [data-slot="tooltip-content"]')),
        display: style.display,
        visibility: style.visibility,
        opacity: style.opacity,
        rect: node.getBoundingClientRect(),
      },
      viewportRect
    );
    if (occluded) return true;
  }
  return false;
}

export function BrowserPane({
  workspaceId,
  active = true,
  layoutMode = 'split',
  dragging,
  onToggleLayoutMode,
  onFocusChat,
  onRevealBrowser,
}: {
  workspaceId: string;
  active?: boolean;
  layoutMode?: BrowserLayoutMode;
  dragging: boolean;
  onToggleLayoutMode?: () => void;
  onFocusChat: () => void;
  onRevealBrowser?: () => void;
}) {
  const t = useT();
  const state = useBrowserStore(selectBrowserOf(workspaceId));
  const navError = useBrowserStore((s) => s.errorByWorkspace[workspaceId]);
  const preview = useBrowserStore((s) => s.previewByWorkspace[workspaceId]);
  const ensureLoaded = useBrowserStore((s) => s.ensureLoaded);
  const setOpen = useBrowserStore((s) => s.setOpen);
  const navigate = useBrowserStore((s) => s.navigate);
  const action = useBrowserStore((s) => s.action);
  const capture = useBrowserStore((s) => s.capture);
  const snapshotDom = useBrowserStore((s) => s.snapshotDom);
  const refreshPreview = useBrowserStore((s) => s.refreshPreview);
  const setBounds = useBrowserStore((s) => s.setBounds);
  const clearError = useBrowserStore((s) => s.clearError);

  const settingsOpen = useSettingsViewStore((s) => s.open);
  const closing = useWorkspaceTabsStore((s) => s.closing);

  const viewportRef = useRef<HTMLDivElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const [address, setAddress] = useState(() => formatReadableBrowserUrl(state.url));
  const [editingAddress, setEditingAddress] = useState(false);
  const [startingCapture, setStartingCapture] = useState(false);
  const [captureSession, setCaptureSession] = useState<BrowserCaptureSession | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const [stagedLogsSignature, setStagedLogsSignature] = useState<string | null>(null);
  const [occluded, setOccluded] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const lastSentRef = useRef<string>('');
  const lastCaptureUrlRef = useRef(state.url);

  useEffect(() => {
    void ensureLoaded(workspaceId);
  }, [ensureLoaded, workspaceId]);

  useEffect(() => {
    if (!editingAddress) setAddress(formatReadableBrowserUrl(state.url));
  }, [editingAddress, state.url]);

  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(null), 4000);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  const checkOcclusion = useCallback(() => {
    const el = viewportRef.current;
    if (!el) {
      setOccluded(false);
      return;
    }
    const rect = el.getBoundingClientRect();
    setOccluded(isNodeOccludingViewport(rect));
  }, []);

  useEffect(() => {
    if (!state.open || !state.url || lastCaptureUrlRef.current !== state.url) {
      lastCaptureUrlRef.current = state.url;
      setCaptureSession(null);
    }
  }, [state.open, state.url]);

  const hasLivePage = active && state.open && Boolean(state.url);
  const activeCaptureSession =
    captureSession && state.open && captureSession.url === state.url ? captureSession : null;
  const shouldShowNative =
    hasLivePage &&
    !settingsOpen &&
    !closing &&
    !dragging &&
    !occluded &&
    !logsOpen &&
    !activeCaptureSession;
  const showStandIn = hasLivePage && !shouldShowNative;
  const previewDataUrl = preview && preview.url === state.url ? preview.dataUrl : undefined;

  useEffect(() => {
    checkOcclusion();
    let rafId = 0;
    const scheduleCheck = () => {
      checkOcclusion();
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        checkOcclusion();
      });
    };
    const observer = new MutationObserver(scheduleCheck);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'data-open',
        'data-closed',
        'data-starting-style',
        'data-ending-style',
        'data-state',
        'style',
        'class',
        'hidden',
        'aria-hidden',
      ],
    });
    document.addEventListener('transitionend', scheduleCheck, true);
    document.addEventListener('animationend', scheduleCheck, true);
    return () => {
      observer.disconnect();
      document.removeEventListener('transitionend', scheduleCheck, true);
      document.removeEventListener('animationend', scheduleCheck, true);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [checkOcclusion]);

  const syncBounds = useCallback(() => {
    const el = viewportRef.current;

    if (!shouldShowNative || !el) {
      const sig = `${workspaceId}:0`;
      if (lastSentRef.current !== sig) {
        lastSentRef.current = sig;
        setBounds({ workspaceId, visible: false });
      }
      return;
    }

    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) {
      const sig = `${workspaceId}:0`;
      if (lastSentRef.current !== sig) {
        lastSentRef.current = sig;
        setBounds({ workspaceId, visible: false });
      }
      return;
    }

    const bounds = {
      x: Math.max(0, Math.round(rect.left)),
      y: Math.max(0, Math.round(rect.top)),
      width: Math.max(0, Math.round(rect.width)),
      height: Math.max(0, Math.round(rect.height)),
    };
    const sig = `${workspaceId}:1:${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
    if (lastSentRef.current !== sig) {
      lastSentRef.current = sig;
      setBounds({ workspaceId, visible: true, bounds });
    }
  }, [workspaceId, shouldShowNative, setBounds]);

  useEffect(() => {
    if (!shouldShowNative || state.loading || !state.url) return;
    const timer = window.setTimeout(() => {
      void refreshPreview(workspaceId);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [refreshPreview, shouldShowNative, state.loading, state.url, workspaceId]);

  const prevStandInRef = useRef(false);
  useEffect(() => {
    if (showStandIn && !prevStandInRef.current && !previewDataUrl) {
      void refreshPreview(workspaceId);
    }
    prevStandInRef.current = showStandIn;
  }, [previewDataUrl, refreshPreview, showStandIn, workspaceId]);

  const resizeRefreshArgsRef = useRef({
    shouldShowNative,
    loading: state.loading,
    url: state.url,
    workspaceId,
    refreshPreview,
  });
  resizeRefreshArgsRef.current = {
    shouldShowNative,
    loading: state.loading,
    url: state.url,
    workspaceId,
    refreshPreview,
  };

  useLayoutEffect(() => {
    syncBounds();
  }, [syncBounds]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    let previewTimer = 0;
    const handleResize = () => {
      checkOcclusion();
      syncBounds();
      if (previewTimer) window.clearTimeout(previewTimer);
      previewTimer = window.setTimeout(() => {
        previewTimer = 0;
        const {
          shouldShowNative: visibleNow,
          loading,
          url,
          workspaceId: wsId,
          refreshPreview: refresh,
        } = resizeRefreshArgsRef.current;
        if (visibleNow && !loading && url) {
          void refresh(wsId);
        }
      }, 400);
    };
    const observer = new ResizeObserver(handleResize);
    observer.observe(el);
    window.addEventListener('resize', handleResize);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', handleResize);
      if (previewTimer) window.clearTimeout(previewTimer);
    };
  }, [checkOcclusion, syncBounds]);

  useLayoutEffect(
    () => () => {
      lastSentRef.current = '';
      setBounds({ workspaceId, visible: false });
    },
    [setBounds, workspaceId]
  );

  const activeSessionId = useSessionsStore((s) =>
    s.workspaceId === workspaceId ? s.activeSessionId : null
  );
  const activeSessionHasDraft = useSessionsStore((s) => {
    if (s.workspaceId !== workspaceId || !s.activeSessionId) return false;
    const id = s.activeSessionId;
    return (
      (s.drafts[id]?.trim().length ?? 0) > 0 ||
      (s.draftImages[id]?.length ?? 0) > 0 ||
      (s.draftFiles[id]?.length ?? 0) > 0
    );
  });

  // 切换工作区/会话，或左侧草稿被清空/发出时，重置已暂存报错签名，确保按钮退回初始态
  const prevLogsContextRef = useRef({
    workspaceId,
    activeSessionId,
    hasDraft: activeSessionHasDraft,
  });
  useEffect(() => {
    const prev = prevLogsContextRef.current;
    if (
      prev.workspaceId !== workspaceId ||
      prev.activeSessionId !== activeSessionId ||
      (prev.hasDraft && !activeSessionHasDraft)
    ) {
      setStagedLogsSignature(null);
    }
    prevLogsContextRef.current = {
      workspaceId,
      activeSessionId,
      hasDraft: activeSessionHasDraft,
    };
  }, [workspaceId, activeSessionId, activeSessionHasDraft]);

  const errorCount = state.logs.filter((item) => item.level === 'error').length;
  const totalLogCount = state.logs.length + (state.loadError ? 1 : 0);

  const handleSubmitUrl = async (event: React.FormEvent) => {
    event.preventDefault();
    const ok = await navigate(workspaceId, address);
    if (ok) {
      setEditingAddress(false);
      urlInputRef.current?.blur();
    }
  };

  const handleOpenCaptureOverlay = async () => {
    if (!state.url || startingCapture) return;
    if (activeCaptureSession) {
      setCaptureSession(null);
      return;
    }
    setStartingCapture(true);
    setLogsOpen(false);
    try {
      const targetUrl = state.url;
      const [capRes, domRes] = await Promise.all([capture(workspaceId), snapshotDom(workspaceId)]);
      if (!capRes.ok) {
        setFeedback({ kind: 'error', text: capRes.error });
        return;
      }
      const imageDataUrl = `data:${capRes.image.mimeType};base64,${capRes.image.data}`;
      const preloadImg = new Image();
      preloadImg.src = imageDataUrl;
      await preloadImg.decode().catch(() => undefined);
      const fallbackWidth = Math.max(1, viewportRef.current?.clientWidth ?? 1);
      const fallbackHeight = Math.max(1, viewportRef.current?.clientHeight ?? 1);
      setCaptureSession({
        url: targetUrl,
        imageDataUrl,
        dom: domRes.ok
          ? domRes.snapshot
          : { viewportWidth: fallbackWidth, viewportHeight: fallbackHeight, elements: [] },
      });
    } finally {
      setStartingCapture(false);
    }
  };

  const formatImageRejection = (rejection: ImageRejection) =>
    rejection === 'count'
      ? t('chat.imagesTooMany', { max: MAX_CHAT_IMAGES })
      : rejection === 'size'
        ? t('chat.imageTooLarge', {
            single: MAX_CHAT_IMAGE_BYTES / MiB,
            total: MAX_CHAT_IMAGES_TOTAL_BYTES / MiB,
          })
        : t('chat.imageUnreadable');

  const handleStageCaptureToChat = ({
    image,
    markdown,
  }: {
    image?: ChatImage;
    markdown?: string;
  }): boolean => {
    if (!activeSessionId) {
      setFeedback({ kind: 'error', text: t('browser.noActiveSession') });
      return false;
    }
    const sessStore = useSessionsStore.getState();
    if (image) {
      const rejection = sessStore.attachImages(activeSessionId, [image]);
      if (rejection) {
        setFeedback({ kind: 'error', text: formatImageRejection(rejection) });
        return false;
      }
    }
    if (markdown) {
      const current = sessStore.drafts[activeSessionId] ?? '';
      sessStore.setDraft(activeSessionId, appendTextToDraft(current, markdown));
    }
    // 分屏模式下同步展示左侧对话框草稿；标签页模式保留当前浏览器页面，方便直接点「直接发送」
    if (layoutMode === 'split') {
      onFocusChat();
    }
    setFeedback({ kind: 'info', text: t('browser.capture.sentToChat') });
    return true;
  };

  const handleDirectSendChat = (): boolean => {
    const sessStore = useSessionsStore.getState();
    if (!activeSessionId || sessStore.activeSessionId !== activeSessionId) {
      setFeedback({ kind: 'error', text: t('browser.noActiveSession') });
      return false;
    }
    const draftText = sessStore.drafts[activeSessionId] ?? '';
    const hasDraft =
      draftText.trim().length > 0 ||
      (sessStore.draftImages[activeSessionId]?.length ?? 0) > 0 ||
      (sessStore.draftFiles[activeSessionId]?.length ?? 0) > 0;
    if (!hasDraft) {
      return false;
    }
    void sessStore.send(draftText);
    setCaptureSession(null);
    setLogsOpen(false);
    setStagedLogsSignature(null);
    onFocusChat();
    setFeedback({ kind: 'info', text: t('browser.capture.sentDirectly') });
    return true;
  };

  const currentLogsBlock = formatBrowserLogsForChat(
    state.url,
    state.logs,
    t('browser.consoleBlockHeader'),
    state.loadError
  );
  const logsReadyToDirectSend =
    Boolean(currentLogsBlock) && stagedLogsSignature === currentLogsBlock && activeSessionHasDraft;

  const handleLogsChatAction = () => {
    if (logsReadyToDirectSend) {
      handleDirectSendChat();
      return;
    }
    if (!activeSessionId) {
      setFeedback({ kind: 'error', text: t('browser.noActiveSession') });
      return;
    }
    if (!currentLogsBlock) {
      setFeedback({ kind: 'info', text: t('browser.noLogs') });
      return;
    }
    const sessStore = useSessionsStore.getState();
    const current = sessStore.drafts[activeSessionId] ?? '';
    sessStore.setDraft(activeSessionId, appendTextToDraft(current, currentLogsBlock));
    setStagedLogsSignature(currentLogsBlock);
    if (layoutMode === 'split') {
      onFocusChat();
    }
    setFeedback({ kind: 'info', text: t('browser.logsSent') });
  };

  // 响应全局截图抓取快捷键：标签页模式下切到浏览器再打开，已激活时在开启与关闭间切换
  const triggerCaptureFromShortcut = () => {
    if (!state.open || !state.url) return;
    if (!active) {
      onRevealBrowser?.();
      if (!activeCaptureSession) {
        void handleOpenCaptureOverlay();
      }
      return;
    }
    void handleOpenCaptureOverlay();
  };

  useActionHandler('browser-capture', triggerCaptureFromShortcut, state.open && Boolean(state.url));

  const shortcutTriggerRef = useRef(triggerCaptureFromShortcut);
  useLayoutEffect(() => {
    shortcutTriggerRef.current = triggerCaptureFromShortcut;
  });

  // 订阅内置浏览器 WebContentsView 内透传回来的截图快捷键事件
  useEffect(() => {
    const api = window.fynvra?.browser;
    if (!api?.onCaptureShortcut) return;
    return api.onCaptureShortcut((payload) => {
      if (payload.workspaceId === workspaceId) {
        shortcutTriggerRef.current();
      }
    });
  }, [workspaceId]);

  const bannerError = navError || state.loadError;

  return (
    <section
      aria-label={t('browser.title')}
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-background"
    >
      <header className="flex h-10 shrink-0 items-center gap-1 border-b bg-sidebar/60 px-2">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={!state.canGoBack}
                aria-label={t('browser.back')}
              />
            }
            onClick={() => void action(workspaceId, 'back')}
          >
            <ArrowLeft className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent side="top">{t('browser.back')}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={!state.canGoForward}
                aria-label={t('browser.forward')}
              />
            }
            onClick={() => void action(workspaceId, 'forward')}
          >
            <ArrowRight className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent side="top">{t('browser.forward')}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={!state.url}
                aria-label={t(state.loading ? 'browser.stop' : 'browser.reload')}
              />
            }
            onClick={() => void action(workspaceId, state.loading ? 'stop' : 'reload')}
          >
            {state.loading ? <Square className="size-3" /> : <RotateCw className="size-3.5" />}
          </TooltipTrigger>
          <TooltipContent side="top">
            {t(state.loading ? 'browser.stop' : 'browser.reload')}
          </TooltipContent>
        </Tooltip>

        <form onSubmit={(e) => void handleSubmitUrl(e)} className="min-w-0 flex-1">
          <Input
            ref={urlInputRef}
            value={address}
            aria-label={t('browser.urlLabel')}
            placeholder={t('browser.urlPlaceholder')}
            className="h-7 px-2 font-mono text-xs"
            onFocus={(e) => {
              setEditingAddress(true);
              clearError(workspaceId);
              e.currentTarget.select();
            }}
            onBlur={() => setEditingAddress(false)}
            onChange={(e) => setAddress(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setAddress(formatReadableBrowserUrl(state.url));
                setEditingAddress(false);
                e.currentTarget.blur();
              }
            }}
          />
        </form>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant={activeCaptureSession ? 'secondary' : 'ghost'}
                disabled={!state.url || startingCapture}
                aria-label={t('browser.capture.enter')}
              />
            }
            onClick={() => void handleOpenCaptureOverlay()}
          >
            {startingCapture ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Camera className="size-3.5" />
            )}
          </TooltipTrigger>
          <TooltipContent side="top">
            {t('browser.capture.enter')}
            <ShortcutHint action="browser-capture" />
          </TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size={logsReadyToDirectSend ? 'sm' : 'icon-xs'}
                variant={logsReadyToDirectSend ? 'default' : 'ghost'}
                disabled={totalLogCount === 0}
                aria-label={t(
                  logsReadyToDirectSend ? 'browser.directSend' : 'browser.sendLogsToChat'
                )}
                className={cn(
                  logsReadyToDirectSend &&
                    'h-7 gap-1 bg-emerald-600 px-2 text-white text-xs hover:bg-emerald-500'
                )}
              />
            }
            onClick={handleLogsChatAction}
          >
            {logsReadyToDirectSend ? (
              <>
                <Send className="size-3" />
                {t('browser.directSend')}
              </>
            ) : (
              <Bug className="size-3.5" />
            )}
          </TooltipTrigger>
          <TooltipContent side="top">
            {t(logsReadyToDirectSend ? 'browser.directSend' : 'browser.sendLogsToChat')}
          </TooltipContent>
        </Tooltip>

        <Popover open={logsOpen} onOpenChange={setLogsOpen}>
          <PopoverTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                className="relative"
                aria-label={t('browser.consoleLogs')}
                title={t('browser.consoleLogs')}
              />
            }
          >
            <AlertTriangle
              className={cn(
                'size-3.5',
                errorCount > 0 ? 'text-destructive' : totalLogCount > 0 && 'text-amber-500'
              )}
            />
            {totalLogCount > 0 && (
              <span
                className={cn(
                  '-top-0.5 -right-0.5 absolute flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-0.5 font-mono text-[9px] leading-none',
                  errorCount > 0
                    ? 'bg-destructive text-destructive-foreground'
                    : 'bg-amber-500 text-white'
                )}
              >
                {totalLogCount > 99 ? '99+' : totalLogCount}
              </span>
            )}
          </PopoverTrigger>
          <PopoverContent align="end" className="flex w-96 flex-col p-0">
            <div className="flex items-center gap-2 border-b px-3 py-2">
              <span className="font-medium text-xs">{t('browser.consoleLogs')}</span>
              {totalLogCount > 0 && (
                <Badge variant="outline" className="text-[10px]">
                  {totalLogCount}
                </Badge>
              )}
              <div className="ml-auto flex items-center gap-1">
                <Button
                  size="sm"
                  variant={logsReadyToDirectSend ? 'default' : 'secondary'}
                  className={cn(
                    'h-6 min-w-[5.75rem] justify-center gap-1 px-2 text-xs',
                    logsReadyToDirectSend && 'bg-emerald-600 text-white hover:bg-emerald-500'
                  )}
                  disabled={totalLogCount === 0}
                  onClick={handleLogsChatAction}
                >
                  {logsReadyToDirectSend ? (
                    <>
                      <Send className="size-3" />
                      {t('browser.directSend')}
                    </>
                  ) : (
                    <>
                      <Bug className="size-3" />
                      {t('browser.sendLogsToChat')}
                    </>
                  )}
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  disabled={totalLogCount === 0}
                  aria-label={t('browser.clearLogs')}
                  title={t('browser.clearLogs')}
                  onClick={() => void action(workspaceId, 'clear-logs')}
                >
                  <Trash2 className="size-3" />
                </Button>
              </div>
            </div>
            <div className="max-h-64 overflow-y-auto p-2 text-xs">
              {totalLogCount === 0 ? (
                <p className="py-4 text-center text-muted-foreground">{t('browser.noLogs')}</p>
              ) : (
                <ul className="space-y-1.5 font-mono text-[11px]">
                  {state.loadError && (
                    <li className="rounded border border-destructive/30 bg-destructive/10 px-2 py-1 text-destructive">
                      [load-error] {state.loadError}
                    </li>
                  )}
                  {state.logs.map((entry) => (
                    <li
                      key={entry.id}
                      className={cn(
                        'rounded border px-2 py-1 break-all',
                        entry.level === 'error'
                          ? 'border-destructive/30 bg-destructive/10 text-destructive'
                          : 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200'
                      )}
                    >
                      <div>{entry.message}</div>
                      {entry.sourceId && (
                        <div className="mt-0.5 text-[10px] opacity-75">
                          {entry.sourceId}
                          {entry.lineNumber ? `:${entry.lineNumber}` : ''}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </PopoverContent>
        </Popover>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant={state.devtoolsOpen ? 'secondary' : 'ghost'}
                disabled={!state.url}
                aria-label={t('browser.devtools')}
              />
            }
            onClick={() => void action(workspaceId, 'toggle-devtools')}
          >
            <Wrench className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent side="top">{t('browser.devtools')}</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost"
                disabled={!state.url}
                aria-label={t('browser.openExternal')}
              />
            }
            onClick={() => void action(workspaceId, 'open-external')}
          >
            <ExternalLink className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent side="top">{t('browser.openExternal')}</TooltipContent>
        </Tooltip>

        {onToggleLayoutMode && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost"
                  aria-label={t(
                    layoutMode === 'split' ? 'browser.dockToTab' : 'browser.splitRight'
                  )}
                />
              }
              onClick={onToggleLayoutMode}
            >
              {layoutMode === 'split' ? (
                <Maximize2 className="size-3.5" />
              ) : (
                <Columns2 className="size-3.5" />
              )}
            </TooltipTrigger>
            <TooltipContent side="top">
              {t(layoutMode === 'split' ? 'browser.dockToTab' : 'browser.splitRight')}
            </TooltipContent>
          </Tooltip>
        )}

        <Tooltip>
          <TooltipTrigger
            render={<Button size="icon-xs" variant="ghost" aria-label={t('browser.close')} />}
            onClick={() => void setOpen(workspaceId, false)}
          >
            <X className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent side="top">{t('browser.close')}</TooltipContent>
        </Tooltip>
      </header>

      {bannerError && (
        <div
          role="alert"
          className="flex shrink-0 items-center gap-2 border-destructive/30 border-b bg-destructive/10 px-3 py-1.5 text-destructive text-xs"
        >
          <span className="min-w-0 flex-1 truncate" title={bannerError}>
            {bannerError}
          </span>
          {state.url && (
            <Button
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-xs"
              onClick={() => void action(workspaceId, 'reload')}
            >
              {t('browser.retry')}
            </Button>
          )}
        </div>
      )}

      {feedback && (
        <div
          role="status"
          className={cn(
            'shrink-0 border-b px-3 py-1 text-xs',
            feedback.kind === 'error'
              ? 'border-destructive/30 bg-destructive/10 text-destructive'
              : 'bg-muted/60 text-muted-foreground'
          )}
        >
          {feedback.text}
        </div>
      )}

      <div
        ref={viewportRef}
        className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        {showStandIn && previewDataUrl && !activeCaptureSession && (
          <img
            src={previewDataUrl}
            alt=""
            aria-hidden
            draggable={false}
            className="pointer-events-none size-full select-none object-cover object-left-top"
          />
        )}
        {activeCaptureSession && (
          <BrowserCaptureOverlay
            session={activeCaptureSession}
            hasComposerDraft={activeSessionHasDraft}
            onCancel={() => setCaptureSession(null)}
            onStageToChat={handleStageCaptureToChat}
            onDirectSendChat={handleDirectSendChat}
            onFeedback={setFeedback}
          />
        )}
        {!state.url && (
          <div className="m-auto flex max-w-sm flex-col items-center gap-3 p-6 text-center">
            <Globe className="size-9 text-muted-foreground/60" />
            <p className="font-medium text-sm">{t('browser.emptyTitle')}</p>
            <p className="text-muted-foreground text-xs">{t('browser.emptyHint')}</p>
            <div className="flex flex-wrap justify-center gap-1.5">
              {QUICK_DEV_URLS.map((preset) => (
                <Button
                  key={preset}
                  size="sm"
                  variant="outline"
                  className="h-7 px-2 font-mono text-xs"
                  onClick={() => {
                    setAddress(preset);
                    void navigate(workspaceId, preset);
                  }}
                >
                  {preset.replace('http://', '')}
                </Button>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
