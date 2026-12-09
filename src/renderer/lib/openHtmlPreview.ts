import type { FileError, WorkspaceFileEntry } from '@shared/types/files';
import { browserLayoutModeOf } from '@shared/types/settings';
import { isWorkspacePreviewUrl } from '@/components/browser/browserHelpers';
import { useBrowserStore } from '@/stores/browser';
import type { FilesStore } from '@/stores/files';
import { useSettingsStore } from '@/stores/settings';
import { markWorkspaceInteraction, selectWorkspaceTab } from '@/stores/workspaceTabs';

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
  if (browserLayoutModeOf(useSettingsStore.getState()) === 'tab') {
    markWorkspaceInteraction(workspaceId);
    selectWorkspaceTab(workspaceId, 'browser');
  }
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
