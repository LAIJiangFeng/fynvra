import { Folder, FolderGit2, LoaderCircle } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { useBotsStore } from '@/stores/bots';
import { selectSessionOf, useSessionsStore } from '@/stores/sessions';
import { useWorkspacesStore } from '@/stores/workspaces';
import { FynvraMark } from './FynvraMark';
import { isOrchestratorSession, useRoles } from './roles';

/**
 * 空会话极简留白欢迎页（贴近 Claude Desktop / Cursor）：
 * 仅展示 Fynvra 品牌标识、当前工作区名称与一句话定位，以及 3 项克制的键盘语法提示。
 */
export function EmptySessionState({ sessionId, loading }: { sessionId: string; loading: boolean }) {
  const session = useSessionsStore(selectSessionOf(sessionId));
  const workspace = useWorkspacesStore((state) =>
    session?.workspaceId
      ? state.workspaces.find(
          (candidate) => candidate.id === session.workspaceId && !candidate.hidden
        )
      : undefined
  );
  const roles = useRoles();
  const bots = useBotsStore((state) => state.view?.bots);
  const t = useT();

  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <LoaderCircle className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const orchestrator =
    session !== undefined &&
    session.profile !== 'triage' &&
    isOrchestratorSession(session, roles, bots);
  const WorkspaceIcon = workspace?.vcs === 'none' ? Folder : FolderGit2;

  return (
    <div className="flex min-h-0 flex-1 select-none overflow-y-auto px-6 py-8">
      <div className="m-auto flex w-full max-w-md flex-col items-center pb-6 text-center">
        <FynvraMark className="size-14 rounded-[18px] [&_svg]:size-7" />

        <h2 className="mt-4 font-semibold text-2xl text-foreground tracking-tight">Fynvra</h2>

        <div className="mt-2 flex max-w-full flex-wrap items-center justify-center gap-x-2 gap-y-1 text-[13px] text-muted-foreground">
          {workspace && (
            <>
              <span
                title={workspace.displayPath}
                className="inline-flex max-w-56 items-center gap-1.5 text-foreground/80"
              >
                <WorkspaceIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate font-medium">{workspace.name}</span>
              </span>
              <span aria-hidden className="text-muted-foreground/40">
                ·
              </span>
            </>
          )}
          <span>
            {t(orchestrator ? 'chat.welcome.taglineOrchestrator' : 'chat.welcome.taglineDirect')}
          </span>
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-center gap-x-4 gap-y-1.5 text-[11px] text-muted-foreground/70">
          {orchestrator && (
            <span className="inline-flex items-center gap-1.5">
              <TipKey>@</TipKey>
              <span>{t('chat.welcome.tips.assignRole')}</span>
            </span>
          )}
          <span className="inline-flex items-center gap-1.5">
            <TipKey>/</TipKey>
            <span>
              {t(
                orchestrator
                  ? 'chat.welcome.tips.workflowsAndCommands'
                  : 'chat.welcome.tips.commands'
              )}
            </span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <TipKey>Shift+Tab</TipKey>
            <span>{t('chat.welcome.tips.switchApproval')}</span>
          </span>
        </div>
      </div>
    </div>
  );
}

function TipKey({ children }: { children: string }) {
  return (
    <kbd className="rounded border border-border/80 bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-foreground/80">
      {children}
    </kbd>
  );
}
