import type {
  BrowserAction,
  BrowserBounds,
  BrowserConsoleEntry,
  BrowserDomSnapshot,
  BrowserStateView,
  BrowserViewportSize,
} from '@shared/types/browser';
import type { ChatImage } from '@shared/types/chat';
import type { IpcResult } from '@shared/types/ipc';
import { create } from 'zustand';

const EMPTY_BROWSER_LOGS = Object.freeze([]) as unknown as BrowserConsoleEntry[];
const emptyBrowserStates = new Map<string, BrowserStateView>();
const MAX_EMPTY_CACHE = 256;

function emptyBrowserState(workspaceId: string): BrowserStateView {
  const cached = emptyBrowserStates.get(workspaceId);
  if (cached) return cached;
  if (emptyBrowserStates.size >= MAX_EMPTY_CACHE) {
    emptyBrowserStates.clear();
  }
  const created: BrowserStateView = Object.freeze({
    workspaceId,
    open: false,
    url: '',
    title: '',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    devtoolsOpen: false,
    logs: EMPTY_BROWSER_LOGS,
  });
  emptyBrowserStates.set(workspaceId, created);
  return created;
}

export interface BrowserPreviewSnapshot {
  url: string;
  dataUrl: string;
}

interface BrowserStoreState {
  byWorkspace: Record<string, BrowserStateView>;
  errorByWorkspace: Record<string, string | undefined>;
  selectedByWorkspace: Record<string, boolean>;
  previewByWorkspace: Record<string, BrowserPreviewSnapshot | undefined>;
  ensureLoaded(workspaceId: string): Promise<void>;
  setOpen(workspaceId: string, open: boolean): Promise<void>;
  toggle(workspaceId: string): Promise<void>;
  selectTab(workspaceId: string, selected: boolean): void;
  forgetWorkspace(workspaceId: string): void;
  navigate(workspaceId: string, url: string): Promise<boolean>;
  action(workspaceId: string, action: BrowserAction): Promise<void>;
  capture(workspaceId: string): Promise<IpcResult<{ image: ChatImage }>>;
  snapshotDom(workspaceId: string): Promise<IpcResult<{ snapshot: BrowserDomSnapshot }>>;
  refreshPreview(workspaceId: string): Promise<void>;
  setBounds(input: {
    workspaceId: string;
    visible: boolean;
    bounds?: BrowserBounds;
    viewport?: BrowserViewportSize;
  }): void;
  clearError(workspaceId: string): void;
}

const loadingWorkspaces = new Set<string>();
const capturingPreviewWorkspaces = new Set<string>();
let subscribed = false;

function browserApi() {
  return typeof window === 'undefined' ? undefined : window.fynvra?.browser;
}

function storePreviewImage(
  workspaceId: string,
  image: ChatImage,
  get: () => BrowserStoreState,
  set: (partial: (state: BrowserStoreState) => Partial<BrowserStoreState>) => void
) {
  const latestUrl = get().byWorkspace[workspaceId]?.url;
  if (!latestUrl) return;
  set((prev) => ({
    previewByWorkspace: {
      ...prev.previewByWorkspace,
      [workspaceId]: {
        url: latestUrl,
        dataUrl: `data:${image.mimeType};base64,${image.data}`,
      },
    },
  }));
}

function ensureSubscribed() {
  if (subscribed) return;
  const api = browserApi();
  if (!api) return;
  subscribed = true;
  api.onChanged(({ workspaceId, state }) => {
    useBrowserStore.setState((prev) => ({
      byWorkspace: { ...prev.byWorkspace, [workspaceId]: state },
      ...(!state.open && prev.selectedByWorkspace[workspaceId]
        ? { selectedByWorkspace: { ...prev.selectedByWorkspace, [workspaceId]: false } }
        : {}),
      ...(!state.url && prev.previewByWorkspace[workspaceId]
        ? { previewByWorkspace: { ...prev.previewByWorkspace, [workspaceId]: undefined } }
        : {}),
    }));
  });
}

export const useBrowserStore = create<BrowserStoreState>()((set, get) => ({
  byWorkspace: {},
  errorByWorkspace: {},
  selectedByWorkspace: {},
  previewByWorkspace: {},

  async ensureLoaded(workspaceId) {
    ensureSubscribed();
    if (get().byWorkspace[workspaceId] || loadingWorkspaces.has(workspaceId)) return;
    const api = browserApi();
    if (!api) return;
    loadingWorkspaces.add(workspaceId);
    try {
      const res = await api.state(workspaceId);
      if (res.ok) {
        set((prev) => ({
          byWorkspace: { ...prev.byWorkspace, [workspaceId]: res.state },
        }));
      }
    } finally {
      loadingWorkspaces.delete(workspaceId);
    }
  },

  async setOpen(workspaceId, open) {
    ensureSubscribed();
    const current = get().byWorkspace[workspaceId] ?? emptyBrowserState(workspaceId);
    set((prev) => ({
      byWorkspace: { ...prev.byWorkspace, [workspaceId]: { ...current, open } },
      ...(!open && prev.selectedByWorkspace[workspaceId]
        ? { selectedByWorkspace: { ...prev.selectedByWorkspace, [workspaceId]: false } }
        : {}),
    }));
    const api = browserApi();
    if (!api) return;
    const res = await api.setOpen(workspaceId, open);
    if (res.ok) {
      set((prev) => ({
        byWorkspace: { ...prev.byWorkspace, [workspaceId]: res.state },
        ...(!res.state.open && prev.selectedByWorkspace[workspaceId]
          ? { selectedByWorkspace: { ...prev.selectedByWorkspace, [workspaceId]: false } }
          : {}),
      }));
    }
  },

  async toggle(workspaceId) {
    const open = get().byWorkspace[workspaceId]?.open === true;
    await get().setOpen(workspaceId, !open);
  },

  selectTab(workspaceId, selected) {
    if (Boolean(get().selectedByWorkspace[workspaceId]) === selected) return;
    set((prev) => ({
      selectedByWorkspace: { ...prev.selectedByWorkspace, [workspaceId]: selected },
    }));
  },

  forgetWorkspace(workspaceId) {
    set((prev) => {
      const byWorkspace = { ...prev.byWorkspace };
      const errorByWorkspace = { ...prev.errorByWorkspace };
      const selectedByWorkspace = { ...prev.selectedByWorkspace };
      const previewByWorkspace = { ...prev.previewByWorkspace };
      delete byWorkspace[workspaceId];
      delete errorByWorkspace[workspaceId];
      delete selectedByWorkspace[workspaceId];
      delete previewByWorkspace[workspaceId];
      return { byWorkspace, errorByWorkspace, selectedByWorkspace, previewByWorkspace };
    });
  },

  async navigate(workspaceId, url) {
    ensureSubscribed();
    set((prev) => ({
      errorByWorkspace: { ...prev.errorByWorkspace, [workspaceId]: undefined },
    }));
    const api = browserApi();
    if (!api) return false;
    const res = await api.navigate(workspaceId, url);
    if (res.ok) {
      set((prev) => ({
        byWorkspace: { ...prev.byWorkspace, [workspaceId]: res.state },
      }));
      return true;
    }
    set((prev) => ({
      errorByWorkspace: { ...prev.errorByWorkspace, [workspaceId]: res.error },
    }));
    return false;
  },

  async action(workspaceId, action) {
    ensureSubscribed();
    const api = browserApi();
    if (!api) return;
    const res = await api.action(workspaceId, action);
    if (res.ok) {
      set((prev) => ({
        byWorkspace: { ...prev.byWorkspace, [workspaceId]: res.state },
      }));
    }
  },

  async capture(workspaceId) {
    const api = browserApi();
    if (!api) return { ok: false, error: 'Browser API unavailable' };
    const res = await api.capture(workspaceId);
    if (res.ok) storePreviewImage(workspaceId, res.image, get, set);
    return res;
  },

  async snapshotDom(workspaceId) {
    const api = browserApi();
    if (!api) return { ok: false, error: 'Browser API unavailable' };
    return api.snapshotDom(workspaceId);
  },

  async refreshPreview(workspaceId) {
    if (capturingPreviewWorkspaces.has(workspaceId)) return;
    const api = browserApi();
    if (!api) return;
    const targetUrl = get().byWorkspace[workspaceId]?.url;
    if (!targetUrl) return;
    capturingPreviewWorkspaces.add(workspaceId);
    try {
      const res = await api.capture(workspaceId);
      if (res.ok) storePreviewImage(workspaceId, res.image, get, set);
    } finally {
      capturingPreviewWorkspaces.delete(workspaceId);
    }
  },

  setBounds(input) {
    const api = browserApi();
    if (!api) return;
    void api.setBounds(input);
  },

  clearError(workspaceId) {
    set((prev) => ({
      errorByWorkspace: { ...prev.errorByWorkspace, [workspaceId]: undefined },
    }));
  },
}));

export function selectBrowserOf(workspaceId: string) {
  return (state: BrowserStoreState): BrowserStateView =>
    state.byWorkspace[workspaceId] ?? emptyBrowserState(workspaceId);
}
