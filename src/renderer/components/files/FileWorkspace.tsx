import type { WorkspaceFileEntry } from '@shared/types/files';
import { browserLayoutModeOf } from '@shared/types/settings';
import {
  Columns2,
  FileCode2,
  GitCompareArrows,
  Globe,
  MessageSquare,
  Plus,
  SquareTerminal,
  X,
} from 'lucide-react';
import { type ReactNode, type Ref, useCallback, useEffect, useRef, useState } from 'react';
import { BrowserPane } from '@/components/browser/BrowserPane';
import { NewSessionButton } from '@/components/chat/NewSessionButton';
import { DiffTabPane } from '@/components/orchestration/DiffTabPane';
import { STATUS_MARK } from '@/components/orchestration/diffView';
import { TerminalPane } from '@/components/terminal/TerminalPane';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { MessageId } from '@/i18n';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { selectBrowserOf, useBrowserStore } from '@/stores/browser';
import { type DiffTab, diffTabsStoreFor } from '@/stores/diffTabs';
import { filesStoreFor, isFileDirty } from '@/stores/files';
import { useSourceDiff } from '@/stores/sessionChanges';
import { useSettingsStore } from '@/stores/settings';
import { useTerminalsStore } from '@/stores/terminals';
import {
  ensureWorkspaceTabs,
  markWorkspaceInteraction,
  retryWorkspaceTabs,
  selectWorkspaceTab,
  useWorkspaceTabsStore,
  workspaceTabLimitReached,
} from '@/stores/workspaceTabs';
import { FilePane } from './FilePane';
import { TreeContextMenu } from './FileTreeContextMenu';
import { type TabCloseAction, tabsToClose } from './tabClose';
import { WorkspaceTab, WorkspaceTabStrip } from './WorkspaceTabStrip';

/** 中央标签与对话共用空间，切换时不卸载对话或已打开的编辑器。 */
const MIN_SPLIT_PANE_WIDTH = 280;
const DEFAULT_BROWSER_RATIO = 0.48;
const KEY_SPLIT_STEP = 24;
let preferredBrowserRatio = DEFAULT_BROWSER_RATIO;

function clampBrowserWidth(desired: number, total: number): number {
  if (total <= MIN_SPLIT_PANE_WIDTH * 2) return Math.max(160, Math.round(total / 2));
  return Math.round(
    Math.min(Math.max(desired, MIN_SPLIT_PANE_WIDTH), total - MIN_SPLIT_PANE_WIDTH)
  );
}

export function FileWorkspace({
  workspaceId,
  children,
}: {
  workspaceId: string;
  children: ReactNode;
}) {
  const browserState = useBrowserStore(selectBrowserOf(workspaceId));
  const browserLoaded = useBrowserStore((state) => state.byWorkspace[workspaceId] !== undefined);
  const browserSelected = useBrowserStore(
    (state) => state.selectedByWorkspace[workspaceId] === true
  );
  const setBrowserOpen = useBrowserStore((state) => state.setOpen);
  const ensureBrowserLoaded = useBrowserStore((state) => state.ensureLoaded);
  const layoutMode = useSettingsStore(browserLayoutModeOf);
  const setBrowserLayoutMode = useSettingsStore((state) => state.setBrowserLayoutMode);
  const closeSidePanel = useSettingsStore((state) => state.closeSidePanel);
  const browserOpen = browserState.open;
  const isSplitMode = layoutMode === 'split';
  const browserSplitVisible = browserOpen && isSplitMode;
  const browserTabVisible = browserOpen && !isSplitMode;
  const browserErrorCount = browserState.logs.filter((item) => item.level === 'error').length;
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const lastLeftTabRef = useRef<string>('chat');
  const prevSplitVisibleRef = useRef<{ workspaceId: string; splitVisible: boolean } | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [browserRatio, setBrowserRatio] = useState(preferredBrowserRatio);
  const [draggingTabKey, setDraggingTabKey] = useState<string | null>(null);
  const [dropSplitActive, setDropSplitActive] = useState(false);
  const store = filesStoreFor(workspaceId, window.fynvra.files);
  const opened = store((state) => state.opened);
  const selectedId = store((state) => state.selectedId);
  const previews = store((state) => state.previews);
  const diffStore = diffTabsStoreFor(workspaceId);
  const diffTabs = diffStore((state) => state.opened);
  const diffId = diffStore((state) => state.selectedId);
  const allTerminals = useTerminalsStore((state) => state.tabs);
  const terminals = allTerminals.filter((tab) => tab.workspaceId === workspaceId);
  const terminalId = useTerminalsStore((state) => state.selected[workspaceId] ?? null);
  const browserTabActive =
    browserTabVisible && browserSelected && selectedId === null && !terminalId && !diffId;
  const chatActive = !browserTabActive && selectedId === null && !terminalId && !diffId;
  const [closingTerminal, setClosingTerminal] = useState<string | null>(null);
  const persistenceError = useWorkspaceTabsStore(
    (state) => state.views[workspaceId]?.error ?? state.views[workspaceId]?.warning
  );
  const tabsReady = useWorkspaceTabsStore((state) => state.views[workspaceId]?.ready ?? false);
  const selectTerminal = (id: string | null) =>
    useTerminalsStore.getState().select(workspaceId, id);
  const showChat = () => {
    markWorkspaceInteraction(workspaceId);
    selectWorkspaceTab(workspaceId, 'chat');
  };
  const showBrowser = () => {
    markWorkspaceInteraction(workspaceId);
    selectWorkspaceTab(workspaceId, 'browser');
  };
  const openBrowser = () => {
    if (isSplitMode) {
      closeSidePanel();
      void setBrowserOpen(workspaceId, true);
    } else {
      void setBrowserOpen(workspaceId, true);
      showBrowser();
    }
  };
  const handleToggleBrowser = () => {
    if (browserOpen) void setBrowserOpen(workspaceId, false);
    else openBrowser();
  };
  const switchToTabMode = () => {
    setBrowserLayoutMode('tab');
    showBrowser();
  };
  const switchToSplitMode = () => {
    const restoreKey = lastLeftTabRef.current;
    setBrowserLayoutMode('split');
    closeSidePanel();
    useBrowserStore.getState().selectTab(workspaceId, false);
    if (selectedId === null && !terminalId && !diffId && restoreKey !== 'chat') {
      const exists =
        (restoreKey.startsWith('file:') &&
          opened.some((file) => `file:${file.id}` === restoreKey)) ||
        (restoreKey.startsWith('diff:') &&
          diffTabs.some((tab) => `diff:${tab.id}` === restoreKey)) ||
        (restoreKey.startsWith('terminal:') &&
          terminals.some((tab) => `terminal:${tab.id}` === restoreKey));
      if (exists) selectWorkspaceTab(workspaceId, restoreKey);
    }
  };
  const handleTabDragChange = useCallback((tabKey: string | null) => {
    setDraggingTabKey(tabKey);
    if (!tabKey) setDropSplitActive(false);
  }, []);
  const selectedTab = useRef<HTMLDivElement>(null);
  const [confirm, setConfirm] = useState<{
    file: WorkspaceFileEntry;
    action: 'close' | 'reload';
  } | null>(null);
  const [menu, setMenu] = useState<{
    tabKey: string;
    keys: string[];
    x: number;
    y: number;
  } | null>(null);
  const [bulk, setBulk] = useState<{ files: string[]; terminals: string[] } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const t = useT();

  useEffect(() => {
    if (selectedId || diffId || terminalId || browserTabActive)
      selectedTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selectedId, diffId, terminalId, browserTabActive]);

  useEffect(() => {
    if (browserTabActive) return;
    lastLeftTabRef.current = terminalId
      ? `terminal:${terminalId}`
      : diffId
        ? `diff:${diffId}`
        : selectedId
          ? `file:${selectedId}`
          : 'chat';
  }, [browserTabActive, diffId, selectedId, terminalId]);

  useEffect(() => {
    if (!browserLoaded && !browserOpen) return;
    const prev = prevSplitVisibleRef.current;
    if (prev && prev.workspaceId === workspaceId && !prev.splitVisible && browserSplitVisible) {
      closeSidePanel();
    }
    prevSplitVisibleRef.current = { workspaceId, splitVisible: browserSplitVisible };
  }, [browserLoaded, browserOpen, browserSplitVisible, closeSidePanel, workspaceId]);

  useEffect(() => {
    void ensureWorkspaceTabs(workspaceId);
  }, [workspaceId]);

  useEffect(() => {
    void ensureBrowserLoaded(workspaceId);
  }, [ensureBrowserLoaded, workspaceId]);

  useEffect(() => {
    const el = splitContainerRef.current;
    if (!el) return;
    setContainerWidth(el.clientWidth);
    const observer = new ResizeObserver(() => setContainerWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  function requestClose(file: WorkspaceFileEntry) {
    if (!tabsReady) return;
    if (!store.getState().closeFile(file.id) && !store.getState().previews[file.id]?.saving)
      setConfirm({ file, action: 'close' });
  }

  /** 单个关闭：与点 × 完全一致 */
  function closeTab(key: string) {
    const id = key.slice(key.indexOf(':') + 1);
    if (key.startsWith('file:')) {
      const file = store.getState().opened.find((entry) => entry.id === id);
      if (file) requestClose(file);
    } else if (key.startsWith('diff:')) diffStore.getState().close(id);
    else if (key === 'browser') void setBrowserOpen(workspaceId, false);
    else if (key.startsWith('terminal:')) {
      const tab = useTerminalsStore.getState().tabs.find((entry) => entry.id === id);
      if (tab?.exited) void useTerminalsStore.getState().close(id);
      else if (tab) setClosingTerminal(id);
    }
  }

  /** 批量关闭：未保存文件和运行中终端留到汇总确认，正在保存的文件跳过 */
  function closeTabs(keys: string[]) {
    if (!tabsReady || keys.length === 0) return;
    markWorkspaceInteraction(workspaceId);
    const files: string[] = [];
    const running: string[] = [];
    for (const key of keys) {
      const id = key.slice(key.indexOf(':') + 1);
      if (key.startsWith('file:')) {
        if (store.getState().previews[id]?.saving) continue;
        if (!store.getState().closeFile(id)) files.push(id);
      } else if (key.startsWith('diff:')) diffStore.getState().close(id);
      else if (key === 'browser') void setBrowserOpen(workspaceId, false);
      else if (key.startsWith('terminal:')) {
        const tab = useTerminalsStore.getState().tabs.find((entry) => entry.id === id);
        if (tab?.exited) void useTerminalsStore.getState().close(id);
        else if (tab) running.push(id);
      }
    }
    if (files.length || running.length) setBulk({ files, terminals: running });
  }

  const menuItem = (action: TabCloseAction, label: MessageId) => {
    const keys = menu ? tabsToClose(menu.keys, menu.tabKey, action) : [];
    const target = menu?.tabKey ?? '';
    return {
      id: action,
      label: t(label),
      // 没有 onSelect 的条目在 TreeContextMenu 里不可选
      onSelect:
        tabsReady && keys.length > 0
          ? () => (action === 'close' ? closeTab(target) : closeTabs(keys))
          : undefined,
    };
  };

  function requestReload(file: WorkspaceFileEntry) {
    if (isFileDirty(store.getState().previews[file.id])) setConfirm({ file, action: 'reload' });
    else void store.getState().reloadFile(file.id);
  }

  const pending = confirm ? previews[confirm.file.id] : undefined;
  /** 非当前面板：保留布局但不可见、不可聚焦、不被读屏（inert） */
  const paneProps = (visible: boolean) => ({
    className: cn(
      'absolute inset-0 flex min-h-0 min-w-0 flex-col',
      !visible && 'invisible pointer-events-none'
    ),
    inert: !visible,
  });
  return (
    <section
      aria-label={t('files.workspace')}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <nav aria-label={t('files.opened')} className="flex h-10 shrink-0 border-b bg-sidebar/60">
        <WorkspaceTabStrip
          workspaceId={workspaceId}
          onTabDragChange={handleTabDragChange}
          onTabContextMenu={(tabKey, keys, x, y) => setMenu({ tabKey, keys, x, y })}
        >
          <WorkspaceTab tabKey="chat">
            <button
              type="button"
              aria-pressed={chatActive}
              onClick={showChat}
              className={cn(
                'flex shrink-0 items-center gap-2 border-r border-t-2 border-t-transparent px-4 text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                chatActive && 'border-t-primary bg-background font-medium'
              )}
            >
              <MessageSquare className="size-3.5" />
              {t('files.chat')}
            </button>
          </WorkspaceTab>
          {browserTabVisible && (
            <WorkspaceTab tabKey="browser">
              <div
                ref={browserTabActive ? selectedTab : undefined}
                className={cn(
                  'flex shrink-0 items-center border-r border-t-2 border-t-transparent text-muted-foreground',
                  browserTabActive && 'border-t-primary bg-background text-foreground'
                )}
              >
                <button
                  type="button"
                  title={browserState.url || t('files.browser')}
                  aria-pressed={browserTabActive}
                  className="flex h-full max-w-52 items-center gap-2 pr-1 pl-3 text-xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={showBrowser}
                >
                  <span className="relative shrink-0">
                    <Globe className="size-3.5" />
                    {browserErrorCount > 0 && (
                      <span
                        aria-hidden
                        className="-top-0.5 -right-0.5 absolute size-1.5 rounded-full bg-destructive"
                      />
                    )}
                  </span>
                  <span className="truncate">{browserState.title || t('files.browser')}</span>
                </button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  className="mx-1 size-6"
                  aria-label={t('browser.close')}
                  onClick={() => void setBrowserOpen(workspaceId, false)}
                >
                  <X className="size-3" />
                </Button>
              </div>
            </WorkspaceTab>
          )}
          {opened.map((file) => (
            <WorkspaceTab key={file.id} tabKey={`file:${file.id}`}>
              <div
                key={file.id}
                ref={file.id === selectedId ? selectedTab : undefined}
                className={cn(
                  'flex shrink-0 items-center border-r border-t-2 border-t-transparent text-muted-foreground',
                  file.id === selectedId && 'border-t-primary bg-background text-foreground'
                )}
              >
                <button
                  type="button"
                  title={file.relativePath}
                  aria-pressed={file.id === selectedId}
                  className="flex h-full max-w-52 items-center gap-2 pr-1 pl-3 text-xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={() => void store.getState().openFile(file)}
                >
                  <FileCode2 className="size-3.5 shrink-0" />
                  <span className="truncate">{file.name}</span>
                  {isFileDirty(previews[file.id]) && (
                    <span className="size-1.5 shrink-0 rounded-full bg-amber-500">
                      <span className="sr-only">{t('files.unsaved')}</span>
                    </span>
                  )}
                </button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  className="mx-1 size-6"
                  disabled={!tabsReady || previews[file.id]?.saving}
                  aria-label={t('files.closeFile', { name: file.name })}
                  onClick={() => requestClose(file)}
                >
                  <X className="size-3" />
                </Button>
              </div>
            </WorkspaceTab>
          ))}
          {diffTabs.map((tab) => (
            <WorkspaceTab key={tab.id} tabKey={`diff:${tab.id}`}>
              <DiffWorkspaceTab
                key={tab.id}
                tab={tab}
                active={tab.id === diffId}
                tabRef={tab.id === diffId ? selectedTab : undefined}
                onSelect={() => diffStore.getState().select(tab.id)}
                onClose={() => diffStore.getState().close(tab.id)}
              />
            </WorkspaceTab>
          ))}
          {terminals.map((tab) => (
            <WorkspaceTab key={tab.id} tabKey={`terminal:${tab.id}`}>
              <div
                key={tab.id}
                ref={tab.id === terminalId ? selectedTab : undefined}
                className={cn(
                  'flex shrink-0 items-center border-r border-t-2 border-t-transparent text-muted-foreground',
                  tab.id === terminalId && 'border-t-primary bg-background text-foreground'
                )}
              >
                <button
                  type="button"
                  aria-pressed={tab.id === terminalId}
                  className="flex h-full items-center gap-2 pr-1 pl-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={() => {
                    store.getState().showChat();
                    selectTerminal(tab.id);
                  }}
                >
                  <SquareTerminal className="size-3.5" />
                  {t('files.terminal')} {tab.number}
                  {tab.exited && (
                    <span className="text-muted-foreground">{t('terminals.finished')}</span>
                  )}
                </button>
                <Button
                  size="icon-xs"
                  variant="ghost"
                  className="mx-1 size-6"
                  aria-label={t('terminals.closeTitle')}
                  onClick={() => {
                    if (tab.exited) void useTerminalsStore.getState().close(tab.id);
                    else setClosingTerminal(tab.id);
                  }}
                >
                  <X className="size-3" />
                </Button>
              </div>
            </WorkspaceTab>
          ))}
        </WorkspaceTabStrip>
        <NewSessionButton>
          {(openChat) => (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="m-1 shrink-0"
                    aria-label={t('files.newTab')}
                    title={t('files.newTab')}
                  />
                }
              >
                <Plus />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-36">
                <DropdownMenuItem onClick={openChat}>
                  <MessageSquare />
                  {t('files.chat')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!tabsReady}
                  onClick={() => {
                    if (workspaceTabLimitReached(workspaceId)) return;
                    markWorkspaceInteraction(workspaceId);
                    store.getState().showChat();
                    void useTerminalsStore.getState().create(workspaceId);
                  }}
                >
                  <SquareTerminal />
                  {t('files.terminal')}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={openBrowser}>
                  <Globe />
                  {t('files.browser')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </NewSessionButton>
        <div className="ml-auto flex shrink-0 items-center pr-1.5">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant={browserOpen ? 'secondary' : 'ghost'}
                  aria-pressed={browserOpen}
                  aria-label={t('browser.toggle')}
                  className="relative"
                />
              }
              onClick={handleToggleBrowser}
            >
              <Globe className="size-4" />
              {browserErrorCount > 0 && (
                <span
                  aria-hidden
                  className="absolute top-1 right-1 size-1.5 rounded-full bg-destructive"
                />
              )}
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('browser.toggle')}</TooltipContent>
          </Tooltip>
        </div>
      </nav>
      {persistenceError && (
        <div role="alert" className="border-b bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {persistenceError}
          <Button
            size="sm"
            variant="ghost"
            className="ml-2 h-6"
            onClick={() => void retryWorkspaceTabs(workspaceId)}
          >
            {t('common.retry')}
          </Button>
        </div>
      )}
      {/* 面板叠放、非当前的只隐身不 display:none，切回来不用整块重新布局（聊天首滑卡顿） */}
      <div ref={splitContainerRef} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <div className="relative min-h-0 min-w-0 flex-1">
          <div {...paneProps(chatActive)}>{children}</div>
          {browserTabVisible && (
            <div {...paneProps(browserTabActive)}>
              <BrowserPane
                workspaceId={workspaceId}
                active={browserTabActive}
                layoutMode="tab"
                dragging={draggingTabKey !== null}
                onToggleLayoutMode={switchToSplitMode}
                onFocusChat={showChat}
                onRevealBrowser={showBrowser}
              />
            </div>
          )}
          {opened.map((file) => (
            <div key={file.id} {...paneProps(selectedId === file.id)}>
              {tabsReady ? (
                <FilePane
                  file={file}
                  store={store}
                  active={selectedId === file.id}
                  onReload={() => requestReload(file)}
                />
              ) : (
                <div role="status" className="m-auto p-6 text-muted-foreground text-sm">
                  {t('common.loading')}
                </div>
              )}
            </div>
          ))}
          {diffTabs.map((tab) => (
            <div key={tab.id} {...paneProps(diffId === tab.id)}>
              <DiffTabPane tab={tab} active={diffId === tab.id} />
            </div>
          ))}
          {terminals.map((tab) => (
            <div key={tab.id} {...paneProps(terminalId === tab.id)}>
              <TerminalPane id={tab.id} active={terminalId === tab.id} />
            </div>
          ))}
          {browserTabVisible && draggingTabKey === 'browser' && (
            <div
              aria-hidden
              className="absolute inset-0 z-30"
              onDragOver={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                const isRightHalf = event.clientX >= rect.left + rect.width / 2;
                event.preventDefault();
                event.dataTransfer.dropEffect = isRightHalf ? 'move' : 'none';
                setDropSplitActive(isRightHalf);
              }}
              onDragLeave={(event) => {
                const related = event.relatedTarget;
                if (!(related instanceof Node) || !event.currentTarget.contains(related)) {
                  setDropSplitActive(false);
                }
              }}
              onDrop={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                const isRightHalf = event.clientX >= rect.left + rect.width / 2;
                event.preventDefault();
                setDropSplitActive(false);
                setDraggingTabKey(null);
                if (isRightHalf) switchToSplitMode();
              }}
            >
              {dropSplitActive && (
                <div className="pointer-events-none absolute inset-y-2 right-2 left-1/2 flex items-center justify-center gap-2 rounded-md border-2 border-primary/50 border-dashed bg-primary/10 font-medium text-primary text-xs">
                  <Columns2 className="size-4" />
                  <span>{t('browser.dropToSplit')}</span>
                </div>
              )}
            </div>
          )}
        </div>
        {browserSplitVisible &&
          (() => {
            const total = containerWidth || splitContainerRef.current?.clientWidth || 1000;
            const browserWidth = clampBrowserWidth(Math.round(total * browserRatio), total);
            const updateSplitWidth = (nextWidth: number) => {
              const clamped = clampBrowserWidth(nextWidth, total);
              const nextRatio = total > 0 ? clamped / total : DEFAULT_BROWSER_RATIO;
              preferredBrowserRatio = nextRatio;
              setBrowserRatio(nextRatio);
            };
            return (
              <>
                {/* biome-ignore lint/a11y/useSemanticElements: 可聚焦、可拖动的分隔条（ARIA window splitter） */}
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t('browser.splitSeparator')}
                  aria-valuemin={MIN_SPLIT_PANE_WIDTH}
                  aria-valuemax={Math.max(MIN_SPLIT_PANE_WIDTH, total - MIN_SPLIT_PANE_WIDTH)}
                  aria-valuenow={browserWidth}
                  tabIndex={0}
                  title={t('browser.splitSeparatorHint')}
                  className="relative z-20 w-1.5 shrink-0 cursor-col-resize touch-none border-l bg-border/40 outline-none transition-colors hover:bg-ring/40 focus-visible:bg-ring/50"
                  onPointerDown={(event) => {
                    if (event.button !== 0) return;
                    event.preventDefault();
                    const handle = event.currentTarget;
                    const startX = event.clientX;
                    const startWidth = browserWidth;
                    let frame = 0;
                    let latestX = startX;
                    handle.setPointerCapture(event.pointerId);
                    const flush = () => {
                      frame = 0;
                      updateSplitWidth(startWidth + (startX - latestX));
                    };
                    const move = (moveEvent: PointerEvent) => {
                      latestX = moveEvent.clientX;
                      if (!frame) frame = window.requestAnimationFrame(flush);
                    };
                    const end = () => {
                      if (frame) {
                        window.cancelAnimationFrame(frame);
                        flush();
                      }
                      handle.removeEventListener('pointermove', move);
                      handle.removeEventListener('pointerup', end);
                      handle.removeEventListener('pointercancel', end);
                      handle.removeEventListener('lostpointercapture', end);
                    };
                    handle.addEventListener('pointermove', move);
                    handle.addEventListener('pointerup', end);
                    handle.addEventListener('pointercancel', end);
                    handle.addEventListener('lostpointercapture', end);
                  }}
                  onDoubleClick={() => {
                    preferredBrowserRatio = 0.5;
                    setBrowserRatio(0.5);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                      event.preventDefault();
                      updateSplitWidth(
                        browserWidth +
                          (event.key === 'ArrowLeft' ? KEY_SPLIT_STEP : -KEY_SPLIT_STEP)
                      );
                    }
                  }}
                />
                <div style={{ width: browserWidth }} className="flex min-h-0 shrink-0 flex-col">
                  <BrowserPane
                    workspaceId={workspaceId}
                    active
                    layoutMode="split"
                    dragging={draggingTabKey !== null}
                    onToggleLayoutMode={switchToTabMode}
                    onFocusChat={showChat}
                  />
                </div>
              </>
            );
          })()}
      </div>
      {menu && (
        <TreeContextMenu
          x={menu.x}
          y={menu.y}
          items={[
            ...(menu.tabKey === 'browser'
              ? [
                  {
                    id: 'split-right',
                    label: t('browser.splitRight'),
                    onSelect: switchToSplitMode,
                  },
                ]
              : []),
            ...(menu.tabKey === 'chat' ? [] : [menuItem('close', 'workspaceTabs.close')]),
            menuItem('others', 'workspaceTabs.closeOthers'),
            menuItem('left', 'workspaceTabs.closeLeft'),
            menuItem('right', 'workspaceTabs.closeRight'),
          ]}
          onClose={closeMenu}
        />
      )}
      <Dialog
        open={bulk !== null}
        onOpenChange={(open) => {
          if (!open) setBulk(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('workspaceTabs.bulkCloseTitle')}</DialogTitle>
            <DialogDescription>
              {t(
                !bulk?.terminals.length
                  ? 'workspaceTabs.bulkCloseFilesHint'
                  : !bulk.files.length
                    ? 'workspaceTabs.bulkCloseTerminalsHint'
                    : 'workspaceTabs.bulkCloseHint',
                {
                  files: bulk?.files.length ?? 0,
                  terminals: bulk?.terminals.length ?? 0,
                }
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={() => setBulk(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => {
                if (bulk) {
                  // closeFile 对正在保存的文件返回 false，自然跳过
                  for (const id of bulk.files) store.getState().closeFile(id, true);
                  for (const id of bulk.terminals) void useTerminalsStore.getState().close(id);
                }
                setBulk(null);
              }}
            >
              {t('workspaceTabs.closeAll')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={closingTerminal !== null}
        onOpenChange={(open) => {
          if (!open) setClosingTerminal(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('terminals.closeTitle')}</DialogTitle>
            <DialogDescription>{t('terminals.closeHint')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={() => setClosingTerminal(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => {
                if (closingTerminal) void useTerminalsStore.getState().close(closingTerminal);
                setClosingTerminal(null);
              }}
            >
              {t('terminals.closeTitle')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open && !pending?.saving) setConfirm(null);
        }}
      >
        <DialogContent showCloseButton={!pending?.saving}>
          <DialogHeader>
            <DialogTitle>
              {t(confirm?.action === 'reload' ? 'files.reloadTitle' : 'files.closeTitle')}
            </DialogTitle>
            <DialogDescription>
              {t('files.unsavedHint', { name: confirm?.file.name ?? '' })}
            </DialogDescription>
          </DialogHeader>
          {pending?.saveError && (
            <p role="alert" className="text-destructive text-sm">
              {t(`files.errors.${pending.saveError}`)}
            </p>
          )}
          <DialogFooter>
            <Button
              size="sm"
              variant="outline"
              disabled={pending?.saving}
              onClick={() => setConfirm(null)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={pending?.saving}
              onClick={() => {
                if (!confirm) return;
                if (confirm.action === 'close') store.getState().closeFile(confirm.file.id, true);
                else void store.getState().reloadFile(confirm.file.id, true);
                setConfirm(null);
              }}
            >
              {t(confirm?.action === 'reload' ? 'files.discardReload' : 'files.discard')}
            </Button>
            {confirm?.action === 'close' && (
              <Button
                size="sm"
                disabled={pending?.saving}
                onClick={async () => {
                  if (await store.getState().saveFile(confirm.file.id)) {
                    if (store.getState().closeFile(confirm.file.id)) setConfirm(null);
                  }
                }}
              >
                {t(pending?.saving ? 'files.saving' : 'files.saveClose')}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

function DiffWorkspaceTab({
  tab,
  active,
  tabRef,
  onSelect,
  onClose,
}: {
  tab: DiffTab;
  active: boolean;
  tabRef?: Ref<HTMLDivElement>;
  onSelect: () => void;
  onClose: () => void;
}) {
  const entry = useSourceDiff(tab.source);
  const branch = entry?.status === 'ready' ? entry.data.branch : undefined;
  const name = tab.path.slice(tab.path.lastIndexOf('/') + 1);
  const path = tab.oldPath ? `${tab.oldPath} → ${tab.path}` : tab.path;
  const mark = STATUS_MARK[tab.status];
  const t = useT();
  const section = t(
    tab.section === 'committed'
      ? 'orchestration.committedChanges'
      : 'orchestration.uncommittedChanges'
  );

  return (
    <div
      ref={tabRef}
      className={cn(
        'flex shrink-0 items-center border-r border-t-2 border-t-transparent text-muted-foreground',
        active && 'border-t-primary bg-background text-foreground'
      )}
    >
      <button
        type="button"
        title={[path, branch, section].filter(Boolean).join('\n')}
        aria-pressed={active}
        className="flex h-full max-w-52 items-center gap-2 pr-1 pl-3 text-xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={onSelect}
      >
        <GitCompareArrows className="size-3.5 shrink-0" />
        <span className="truncate">{name}</span>
        <span className={cn('shrink-0 font-mono font-semibold', mark.className)}>
          <span aria-hidden>{mark.letter}</span>
          <span className="sr-only">{t(`orchestration.fileStatus.${tab.status}`)}</span>
        </span>
      </button>
      <Button
        size="icon-xs"
        variant="ghost"
        className="mx-1 size-6"
        aria-label={t('orchestration.closeDiff', { name })}
        onClick={onClose}
      >
        <X className="size-3" />
      </Button>
    </div>
  );
}
