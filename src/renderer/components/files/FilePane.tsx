import { chordFromEvent } from '@shared/keybindings';
import type { FileError, WorkspaceFileEntry } from '@shared/types/files';
import { FileCode2, Globe, Loader2, RefreshCw, Save, Search } from 'lucide-react';
import {
  lazy,
  Suspense,
  useDeferredValue,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';
import { Button } from '@/components/ui/button';
import { useT } from '@/i18n/I18nProvider';
import { KEY_PLATFORM, matchAction } from '@/lib/keybindings';
import { openEntryInWorkspaceBrowser, reloadWorkspacePreviewIfActive } from '@/lib/openHtmlPreview';
import { cn } from '@/lib/utils';
import {
  type FileMode,
  type FilesStore,
  isFileDirty,
  isHtmlFile,
  isMarkdown,
} from '@/stores/files';
import { FileMarkdownPreview } from './FileMarkdownPreview';
import ImagePreview from './ImagePreview';
import { PreviewFindBar } from './PreviewFindBar';

const FileEditor = lazy(() => import('./FileEditor'));
const PdfPreview = lazy(() => import('./PdfPreview'));
const DocxPreview = lazy(() => import('./DocxPreview'));
const MODES: FileMode[] = ['preview', 'edit', 'split'];
// 更大的 Markdown 解析和渲染会卡住界面好几秒，只读打开时只显示源码。
const MAX_MARKDOWN_PREVIEW_BYTES = 1024 * 1024;

function isReplaceShortcut(event: KeyboardEvent): boolean {
  const chord = chordFromEvent(event);
  return KEY_PLATFORM === 'mac' ? chord === 'alt+meta+f' : chord === 'ctrl+h';
}

export function FilePane({
  file,
  store,
  active,
  onReload,
}: {
  file: WorkspaceFileEntry;
  store: FilesStore;
  active: boolean;
  onReload(): void;
}) {
  const current = store((state) => state.previews[file.id]);
  const t = useT();
  const draft = useDeferredValue(current?.draft ?? '');
  const preview = current?.preview;
  const readOnly = preview?.kind === 'text' && preview.readOnly === true;
  // 只读大文件不超过 1 MiB 的 Markdown 仍可预览，更大的只看源码。
  const markdown =
    isMarkdown(file.name) &&
    (!readOnly || (preview?.kind === 'text' && preview.size <= MAX_MARKDOWN_PREVIEW_BYTES));
  const dirty = isFileDirty(current);
  const mode = current?.mode;
  const previewFindable =
    !current?.error &&
    ((preview?.kind === 'text' && markdown && mode !== 'edit') ||
      preview?.kind === 'docx' ||
      preview?.kind === 'document-text');
  const editorFindable =
    !current?.error && preview?.kind === 'text' && (!markdown || mode !== 'preview');
  const canReplaceInEditor = editorFindable && !readOnly;
  const canFind = previewFindable || editorFindable;
  const previewRef = useRef<HTMLElement>(null);
  const editorContainerRef = useRef<HTMLDivElement>(null);
  const [previewFindOpen, setPreviewFindOpen] = useState(false);
  const [previewFindSignal, setPreviewFindSignal] = useState(0);
  const [editorFindOpen, setEditorFindOpen] = useState(false);
  const [editorFindSignal, setEditorFindSignal] = useState(0);
  const [editorReplaceSignal, setEditorReplaceSignal] = useState(0);
  const [browserError, setBrowserError] = useState<FileError | 'restartRequired' | null>(null);
  const saveCurrentFile = async () => {
    const ok = await store.getState().saveFile(file.id);
    if (ok) reloadWorkspacePreviewIfActive(store.getState().workspaceId);
  };
  const save = useEffectEvent(() => {
    void saveCurrentFile();
  });
  const openPreviewFind = () => {
    setPreviewFindOpen(true);
    setPreviewFindSignal((signal) => signal + 1);
  };
  const openEditorFind = (expandReplace = false) => {
    setEditorFindOpen(true);
    if (expandReplace) setEditorReplaceSignal((signal) => signal + 1);
    else setEditorFindSignal((signal) => signal + 1);
  };
  /** 查找（默认 Ctrl/Cmd+F）：按当前可见视图及双栏焦点定位目标查找条 */
  const openFind = useEffectEvent((event: KeyboardEvent) => {
    if (!canFind) return;
    event.preventDefault();
    if (editorFindable && previewFindable) {
      if (editorContainerRef.current?.contains(document.activeElement)) {
        openEditorFind(false);
      } else {
        openPreviewFind();
      }
      return;
    }
    if (editorFindable) openEditorFind(false);
    else openPreviewFind();
  });
  /** 替换（Windows/Linux 为 Ctrl+H，macOS 为 Cmd+Alt+F）：展开编辑器替换栏 */
  const openReplace = useEffectEvent((event: KeyboardEvent) => {
    if (!canReplaceInEditor) return;
    event.preventDefault();
    openEditorFind(true);
  });
  const openFindFromToolbar = () => {
    if (!canFind) return;
    if (editorFindable && previewFindable) {
      if (
        editorContainerRef.current?.contains(document.activeElement) ||
        (editorFindOpen && !previewFindOpen)
      ) {
        openEditorFind(false);
      } else {
        openPreviewFind();
      }
      return;
    }
    if (editorFindable) openEditorFind(false);
    else openPreviewFind();
  };
  // 切换文件（标签失活）或视图不可查找时自动关闭对应查找条
  useEffect(() => {
    if (!active || !previewFindable) setPreviewFindOpen(false);
  }, [active, previewFindable]);
  useEffect(() => {
    if (!active || !editorFindable) setEditorFindOpen(false);
  }, [active, editorFindable]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 切换打开文件时清除上次预览失败提示
  useEffect(() => {
    setBrowserError(null);
  }, [file.id]);
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (matchAction(event, 'save-file')) {
        // 弹窗内的保存由确认按钮处理，不抢占其他编辑界面的快捷键。
        if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
        event.preventDefault();
        if (!readOnly) save();
      } else if (matchAction(event, 'find-in-file')) {
        if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
        openFind(event);
      } else if (isReplaceShortcut(event)) {
        if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
        openReplace(event);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [active, readOnly]);

  return (
    <section
      aria-label={t('files.preview')}
      className="@container flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-1.5 text-xs">
        <span
          className="min-w-12 flex-1 truncate font-mono text-muted-foreground @max-[30rem]:basis-full"
          title={file.relativePath}
        >
          {file.relativePath}
        </span>
        {preview?.kind === 'text' && markdown && (
          <fieldset className="flex rounded-md bg-muted p-0.5" aria-label={t('files.viewMode')}>
            {MODES.map((mode) => (
              <Button
                key={mode}
                size="sm"
                variant="ghost"
                className={cn(
                  'h-6 px-2 text-xs',
                  current?.mode === mode && 'bg-background shadow-sm'
                )}
                aria-pressed={current?.mode === mode}
                onClick={() => store.getState().setMode(file.id, mode)}
              >
                {t(`files.modes.${mode}`)}
              </Button>
            ))}
          </fieldset>
        )}
        {isHtmlFile(file.name) && (
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={() => {
              setBrowserError(null);
              void openEntryInWorkspaceBrowser(store, file).then((result) => {
                if (!result.ok) setBrowserError(result.error);
              });
            }}
          >
            <Globe className="size-3.5" />
            {t('files.openInBrowser')}
          </Button>
        )}
        {preview?.kind === 'text' && !readOnly ? (
          <>
            <span role="status" className="text-muted-foreground">
              {t(current?.saving ? 'files.saving' : dirty ? 'files.unsaved' : 'files.saved')}
            </span>
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2 text-xs"
              disabled={!dirty || current?.saving}
              onClick={() => void saveCurrentFile()}
              title={t('files.saveHint')}
            >
              {current?.saving ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Save className="size-3.5" />
              )}
              {t('files.save')}
            </Button>
          </>
        ) : (
          preview && <span className="text-muted-foreground">{t('files.readonly')}</span>
        )}
        {canFind && (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t('files.find.button')}
            title={t('files.find.buttonHint')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={openFindFromToolbar}
          >
            <Search className="size-3.5" />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t('files.reload')}
          title={t('files.reload')}
          disabled={current?.saving || current?.loading}
          onClick={onReload}
        >
          <RefreshCw className={cn('size-3.5', current?.loading && 'animate-spin')} />
        </Button>
      </div>
      {current?.saveError && (
        <div role="alert" className="border-b bg-destructive/10 px-4 py-2 text-destructive text-xs">
          {t(`files.errors.${current.saveError}`)}
        </div>
      )}
      {browserError && (
        <div role="alert" className="border-b bg-destructive/10 px-4 py-2 text-destructive text-xs">
          {t(`files.errors.${browserError}`)}
        </div>
      )}
      {current?.error ? (
        <div
          role="alert"
          className="m-auto space-y-3 p-6 text-center text-muted-foreground text-sm"
        >
          <p>{t(`files.errors.${current.error}`)}</p>
          <Button variant="outline" size="sm" onClick={onReload}>
            {t('common.retry')}
          </Button>
        </div>
      ) : !preview ? (
        <FileMessage
          loading
          title={t(
            window.fynvra.window.platform === 'win32' && /\.doc$/i.test(file.name)
              ? 'files.document.docConverting'
              : 'common.loading'
          )}
        />
      ) : preview.kind === 'unsupported' ? (
        <FileMessage title={t(`files.${preview.reason}`)} description={t('files.limits')} />
      ) : preview.kind === 'image' ? (
        <ImagePreview dataUrl={preview.dataUrl} name={file.name} />
      ) : preview.kind === 'pdf' ? (
        <Suspense fallback={<FileMessage loading title={t('common.loading')} />}>
          <PdfPreview data={preview.data} />
        </Suspense>
      ) : preview.kind === 'docx' || preview.kind === 'document-text' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {(preview.kind === 'document-text' || preview.convertedFrom === 'doc') && (
            <p className="shrink-0 border-b bg-muted/40 px-4 py-1.5 text-muted-foreground text-xs">
              {t(
                preview.kind === 'docx'
                  ? 'files.document.docConverted'
                  : preview.conversion === 'unavailable'
                    ? 'files.document.docNoWord'
                    : preview.conversion === 'failed'
                      ? 'files.document.docConvertFailed'
                      : 'files.document.docNotice'
              )}
            </p>
          )}
          <div className="relative min-h-0 flex-1">
            <article
              ref={previewRef}
              tabIndex={-1}
              aria-label={t('files.document.wordPreview')}
              className="h-full overflow-auto bg-background px-6 py-4 outline-none"
            >
              {preview.kind === 'docx' ? (
                <Suspense fallback={<FileMessage loading title={t('common.loading')} />}>
                  <DocxPreview data={preview.data} />
                </Suspense>
              ) : (
                <pre className="mx-auto max-w-3xl whitespace-pre-wrap break-words font-sans text-sm leading-relaxed">
                  {preview.text}
                </pre>
              )}
            </article>
            <PreviewFindBar
              containerRef={previewRef}
              open={previewFindOpen}
              focusSignal={previewFindSignal}
              onClose={() => setPreviewFindOpen(false)}
            />
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {readOnly && (
            <p className="shrink-0 truncate border-b bg-muted/40 px-4 py-1.5 text-muted-foreground text-xs">
              {t(
                isMarkdown(file.name) && !markdown
                  ? 'files.largeReadonlySource'
                  : 'files.largeReadonly',
                { size: formatSize(preview.size) }
              )}
            </p>
          )}
          <div
            className={cn(
              'grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] overflow-hidden',
              markdown &&
                current.mode === 'split' &&
                'grid-rows-[minmax(0,1fr)_minmax(0,1fr)] @min-[42rem]:grid-cols-2 @min-[42rem]:grid-rows-[minmax(0,1fr)]'
            )}
          >
            <div
              ref={editorContainerRef}
              className={cn(
                'relative min-h-0 min-w-0 overflow-hidden',
                markdown && current.mode === 'preview' && 'hidden'
              )}
            >
              <Suspense fallback={<FileMessage loading title={t('common.loading')} />}>
                <FileEditor
                  name={file.name}
                  value={current.draft}
                  source={preview.text}
                  readOnly={readOnly}
                  findOpen={editorFindOpen}
                  findFocusSignal={editorFindSignal}
                  replaceFocusSignal={editorReplaceSignal}
                  onCloseFind={() => setEditorFindOpen(false)}
                  onChange={(text) => store.getState().editFile(file.id, text)}
                />
              </Suspense>
            </div>
            {markdown && (
              <div
                className={cn(
                  'relative min-h-0 min-w-0',
                  current.mode === 'edit' && 'hidden',
                  current.mode === 'split' &&
                    'border-t @min-[42rem]:border-t-0 @min-[42rem]:border-l'
                )}
              >
                <article
                  ref={previewRef}
                  tabIndex={-1}
                  aria-label={t('files.markdownPreview')}
                  className="h-full overflow-auto bg-background px-6 py-4 outline-none"
                >
                  {/* 只读大文件的延迟值尚未追上原文时先显示加载，避免空白 */}
                  {readOnly && draft !== (current?.draft ?? '') ? (
                    <FileMessage loading title={t('common.loading')} />
                  ) : (
                    <FileMarkdownPreview
                      key={preview.version}
                      file={file}
                      store={store}
                      text={draft}
                    />
                  )}
                </article>
                <PreviewFindBar
                  containerRef={previewRef}
                  open={previewFindOpen}
                  focusSignal={previewFindSignal}
                  onClose={() => setPreviewFindOpen(false)}
                />
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

/** 只读文件必大于 256 KiB，只需 KiB / MiB。 */
function formatSize(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${Math.round(bytes / 1024)} KiB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

function FileMessage({
  title,
  description,
  loading = false,
}: {
  title: string;
  description?: string;
  loading?: boolean;
}) {
  const Icon = loading ? Loader2 : FileCode2;
  return (
    <div
      role="status"
      className="m-auto flex max-w-sm flex-col items-center gap-2 p-6 text-center text-muted-foreground"
    >
      <Icon className={cn('size-7 opacity-50', loading && 'animate-spin')} />
      <p className="text-sm">{title}</p>
      {description && <p className="text-xs leading-relaxed">{description}</p>}
    </div>
  );
}
