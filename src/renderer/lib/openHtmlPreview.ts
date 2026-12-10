import type { FileError, WorkspaceFileEntry } from '@shared/types/files';
import { browserLayoutModeOf } from '@shared/types/settings';
import { isWorkspacePreviewUrl } from '../components/browser/browserHelpers';
import { useBrowserStore } from '../stores/browser';
import type { FilesStore } from '../stores/files';

/**
 * 延迟加载 settings 与 workspaceTabs，避免模块求值期访问全局 window 并断开 terminals <-> workspaceTabs 循环依赖。
 */
async function focusBrowserTabIfTabMode(workspaceId: string): Promise<void> {
  const [{ useSettingsStore }, { markWorkspaceInteraction, selectWorkspaceTab }] =
    await Promise.all([import('../stores/settings'), import('../stores/workspaceTabs')]);
  if (browserLayoutModeOf(useSettingsStore.getState()) === 'tab') {
    markWorkspaceInteraction(workspaceId);
    selectWorkspaceTab(workspaceId, 'browser');
  }
}

export async function activateWorkspaceBrowserForHtml(workspaceId: string): Promise<void> {
  await useBrowserStore.getState().ensureLoaded(workspaceId);
  if (useBrowserStore.getState().byWorkspace[workspaceId]?.open !== true) {
    const res = await window.fynvra?.browser?.state(workspaceId);
    if (res?.ok) {
      useBrowserStore.setState((prev) => ({
        byWorkspace: { ...prev.byWorkspace, [workspaceId]: res.state },
      }));
    }
  }
  await focusBrowserTabIfTabMode(workspaceId);
}

/**
 * 在当前工作区的内置预览浏览器中打开指定 URL（分屏模式保持当前标签并展开右侧预览，标签页模式自动切至浏览器标签）。
 */
export async function openUrlInWorkspaceBrowser(
  workspaceId: string,
  rawUrl: string
): Promise<boolean> {
  await useBrowserStore.getState().ensureLoaded(workspaceId);
  if (useBrowserStore.getState().byWorkspace[workspaceId]?.open !== true) {
    await useBrowserStore.getState().setOpen(workspaceId, true);
  }
  await focusBrowserTabIfTabMode(workspaceId);
  return useBrowserStore.getState().navigate(workspaceId, rawUrl);
}

export async function openEntryInWorkspaceBrowser(
  store: FilesStore,
  entry: WorkspaceFileEntry
): Promise<{ ok: true } | { ok: false; error: FileError | 'restartRequired' }> {
  const { workspaceId, openHtml } = store.getState();
  void useBrowserStore.getState().ensureLoaded(workspaceId);
  const result = await openHtml(entry);
  if (result.ok) {
    await activateWorkspaceBrowserForHtml(workspaceId);
  }
  return result;
}

export function reloadWorkspacePreviewIfActive(workspaceId: string): void {
  const current = useBrowserStore.getState().byWorkspace[workspaceId];
  if (current?.open && isWorkspacePreviewUrl(current.url)) {
    void useBrowserStore.getState().action(workspaceId, 'reload');
  }
}
