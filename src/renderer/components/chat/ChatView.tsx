import { GitBranch, Square, Volume2, VolumeX, X } from 'lucide-react';
import { useSettingsViewStore } from '@/components/settings/settingsViewStore';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useT } from '@/i18n/I18nProvider';
import {
  selectNotice,
  selectSessionOf,
  selectSessionsOf,
  selectStatusOf,
  useSessionsStore,
} from '@/stores/sessions';
import { useGeneralPreferencesStore } from '@/stores/settings';
import { useTtsStore } from '@/stores/tts';
import { ApprovalBar } from './ApprovalBar';
import { Composer } from './Composer';
import { strategyLabel, strategyNotice } from './contextDisplay';
import { FynvraMark } from './FynvraMark';
import { NewSessionButton } from './NewSessionButton';
import { RoleBadge, StatusDot, useSessionBranch } from './SessionBadges';
import { Timeline } from './Timeline';

/** 聊天视图：会话标题、时间线、审批条、输入框。按会话 key 挂载。 */
export function ChatView({ sessionId }: { sessionId: string }) {
  const session = useSessionsStore(selectSessionOf(sessionId));
  const status = useSessionsStore(selectStatusOf(sessionId));
  const branch = useSessionBranch(sessionId);
  const ttsSettings = useTtsStore((state) => state.settings);
  const ttsPlaying = useTtsStore((state) => state.playing);
  const updateTts = useTtsStore((state) => state.update);
  const stopTts = useTtsStore((state) => state.stop);
  const t = useT();

  const ttsConfigured = ttsSettings?.hasApiKey === true;
  const ttsEnabled = ttsSettings?.enabled === true;
  const ttsActionLabel = !ttsConfigured
    ? t('tts.configureTitle')
    : ttsEnabled
      ? t('tts.disableAuto')
      : t('tts.enableAuto');

  return (
    <main className="flex min-w-0 flex-1 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2.5 border-b px-4">
        <StatusDot status={status} awaitingWorkers={session?.awaitingWorkers} />
        <h1 className="min-w-0 truncate font-medium">{session?.title ?? t('sessions.title')}</h1>
        {session && <RoleBadge roleId={session.roleId} profile={session.profile} />}
        {branch && <BranchBadge branch={branch.branch} cwd={branch.cwd} />}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {ttsPlaying && (
            <Button
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs"
              onClick={() => void stopTts()}
            >
              <Square className="size-3" />
              {t('tts.stopPlayback')}
            </Button>
          )}
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={ttsActionLabel}
            title={ttsActionLabel}
            aria-pressed={ttsConfigured && ttsEnabled}
            className={ttsConfigured && ttsEnabled ? 'text-primary' : 'text-muted-foreground'}
            onClick={() => {
              if (!ttsConfigured) {
                useSettingsViewStore.getState().show('chat');
              } else {
                void updateTts({ enabled: !ttsEnabled });
              }
            }}
          >
            {ttsConfigured && ttsEnabled ? <Volume2 /> : <VolumeX />}
          </Button>
          <span className="shrink-0 text-muted-foreground text-xs">
            {t(`sessions.status.${status}`)}
          </span>
        </div>
      </header>
      <ChatNotice />
      <TtsNotice />
      <ChatWarning sessionId={sessionId} />
      <RuntimeStrategyNotice sessionId={sessionId} />
      <Timeline sessionId={sessionId} />
      <ApprovalBar sessionId={sessionId} />
      <Composer sessionId={sessionId} />
    </main>
  );
}

/**
 * 分支徽标：会话 cwd 当前检出的分支（worker 会话是它 worktree 的分支，detached 时是短 sha），悬停显示 cwd。
 * 用户在外部 checkout 后，Main 重读到变化会推 sessions:changed，这里随列表刷新。
 */
function BranchBadge({ branch, cwd }: { branch: string; cwd: string }) {
  return (
    <Badge variant="outline" title={cwd} className="max-w-56 font-mono">
      <GitBranch aria-hidden />
      <span className="truncate">{branch}</span>
    </Badge>
  );
}

function RuntimeStrategyNotice({ sessionId }: { sessionId: string }) {
  const snapshot = useSessionsStore((state) => state.runtimeBySession[sessionId]?.contextRuntime);
  const selected = useGeneralPreferencesStore((state) => state.compaction);
  const t = useT();
  const notice = strategyNotice(snapshot, selected, t);
  // The existing warning handles fallback. This row explains unapplied settings without a fake reload action.
  if (!notice || snapshot?.configuredStrategy === selected) return null;
  return (
    <div role="status" className="shrink-0 border-b px-4 py-1.5 text-muted-foreground text-xs">
      {t('chat.actualEngine', { engine: strategyLabel(snapshot?.effectiveStrategy, t) })} · {notice}
    </div>
  );
}

/** 顶部可关闭的错误提示横幅，供会话操作错误与语音播报错误复用 */
function ErrorNoticeBanner({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  const t = useT();
  return (
    <div
      role="alert"
      className="flex shrink-0 items-center gap-2 border-destructive/30 border-b bg-destructive/5 py-1.5 pr-2 pl-4 text-destructive text-sm"
    >
      <span className="min-w-0 flex-1 truncate" title={message}>
        {message}
      </span>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={t('sessions.dismissNotice')}
        onClick={onDismiss}
      >
        <X />
      </Button>
    </div>
  );
}

/** 读记录、停止、审批答复等操作失败的提示，可关闭。 */
function ChatNotice() {
  const notice = useSessionsStore(selectNotice);
  const dismiss = useSessionsStore((state) => state.dismissNotice);
  if (!notice) return null;
  return <ErrorNoticeBanner message={notice} onDismiss={dismiss} />;
}

/** 自动语音播报合成或播放失败的可关闭错误横幅。 */
export function TtsNotice() {
  const error = useTtsStore((state) => state.error);
  if (!error) return null;
  return (
    <ErrorNoticeBanner message={error} onDismiss={() => useTtsStore.getState().clearError()} />
  );
}

/**
 * Magic Context 锁定说明：只在恢复锁仍在时显示；普通回退到标准压缩静默进行。
 * 可关闭，但关闭不解除恢复锁。不等待确认，也不显示 provider 原始错误或 prompt。
 */
export function ChatWarning({ sessionId }: { sessionId: string }) {
  const notice = useSessionsStore((state) => {
    const runtime = state.runtimeBySession[sessionId];
    if (!runtime?.warning || runtime.warningSeq === runtime.dismissedWarningSeq) return undefined;
    return runtime.recoveryRequired ? ('chat.magicContextFallback' as const) : undefined;
  });
  const dismiss = useSessionsStore((state) => state.dismissWarning);
  const t = useT();
  if (!notice) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex shrink-0 items-center gap-2 border-amber-500/30 border-b bg-amber-500/10 py-1.5 pr-2 pl-4 text-amber-800 text-sm dark:text-amber-200"
    >
      <span className="min-w-0 flex-1 whitespace-pre-wrap" title={t(notice)}>
        {t(notice)}
      </span>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={t('sessions.dismissNotice')}
        onClick={() => dismiss(sessionId)}
      >
        <X />
      </Button>
    </div>
  );
}

/** 工作区已选、还没选会话时的主区域内容。 */
export function ChatPlaceholder({ workspaceId }: { workspaceId: string }) {
  const hasSessions = useSessionsStore((state) => selectSessionsOf(workspaceId)(state).length > 0);
  const t = useT();
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <FynvraMark />
      <p className="font-semibold text-base text-foreground tracking-tight">Fynvra</p>
      <p className="text-muted-foreground text-sm">
        {t(hasSessions ? 'sessions.pickOrCreate' : 'sessions.none')}
      </p>
      <NewSessionButton />
    </div>
  );
}
