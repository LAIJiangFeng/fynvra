import type { SessionEventEnvelope } from '@shared/types/chat';
import type {
  DirectoryResult,
  EntryResult,
  FileResult,
  FileWriteResult,
  MutationResult,
  ResolveResult,
  WorkspaceFileEntry,
  WorkspaceGitStatusResult,
} from '@shared/types/files';
import { describe, expect, it, vi } from 'vitest';
import {
  bindFileUnloadGuard,
  connectFilesAutoRefresh,
  createFilesStore,
  filesStoreFor,
  isFileDirty,
  isHtmlFile,
  ROOT_DIRECTORY_ID,
} from './files';

const file = (id: string): WorkspaceFileEntry => ({
  id,
  name: `${id}.ts`,
  relativePath: `${id}.ts`,
  kind: 'file',
});
const ready = (
  text: string
): Extract<FileResult, { ok: true }> & { preview: { kind: 'text' } } => ({
  ok: true,
  preview: { kind: 'text', text, size: text.length, version: 'a'.repeat(64) },
});
const fakeApi = () => ({
  list: vi.fn(
    async (): Promise<DirectoryResult> => ({ ok: true, entries: [file('a')], truncated: false })
  ),
  gitStatus: vi.fn(
    async (): Promise<WorkspaceGitStatusResult> => ({ ok: true, files: {}, untrackedDirs: [] })
  ),
  read: vi.fn(async (): Promise<FileResult> => ready('内容')),
  write: vi.fn(
    async ({ text }: { text: string }): Promise<FileWriteResult> => ({
      ok: true,
      preview: { ...ready(text).preview, version: 'b'.repeat(64) },
    })
  ),
  create: vi.fn(
    async ({ kind }: { kind: 'file' | 'directory' }): Promise<EntryResult> => ({
      ok: true,
      entry: {
        id: `new-${kind}`,
        name: `x.${kind === 'file' ? 'ts' : ''}`,
        relativePath: `x.${kind === 'file' ? 'ts' : ''}`,
        kind,
      },
    })
  ),
  rename: vi.fn(
    async ({ entryId }: { entryId: string }): Promise<EntryResult> => ({
      ok: true,
      entry: { ...file(entryId), name: 'b.ts', relativePath: 'b.ts' },
    })
  ),
  duplicate: vi.fn(async (): Promise<EntryResult> => ({ ok: true, entry: file('copy') })),
  remove: vi.fn(async (): Promise<MutationResult> => ({ ok: true })),
  reveal: vi.fn(async (): Promise<MutationResult> => ({ ok: true })),
  copy: vi.fn(async (): Promise<MutationResult> => ({ ok: true })),
  resolve: vi.fn(async (): Promise<ResolveResult> => ({ ok: true, path: 'D:/repo/b.ts' })),
  openHtml: vi.fn(async (): Promise<MutationResult> => ({ ok: true })),
  openOutside: vi.fn(async (): Promise<MutationResult> => ({ ok: true })),
});

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('文件预览状态', () => {
  it('只读大文件不会被编辑成脏状态', async () => {
    const api = fakeApi();
    api.read.mockResolvedValue({
      ok: true,
      preview: { ...ready('大').preview, readOnly: true },
    });
    const store = createFilesStore(api, 'ws');
    await store.getState().openFile(file('a'));
    store.getState().editFile('a', '改动');
    expect(isFileDirty(store.getState().previews.a)).toBe(false);
    expect(await store.getState().saveFile('a')).toBe(true);
    expect(api.write).not.toHaveBeenCalled();
  });
  it('超限草稿保留并提示大小限制，不发送无效 IPC', async () => {
    const api = fakeApi();
    const store = createFilesStore(api, 'ws');
    await store.getState().openFile(file('a'));
    const text = '中'.repeat(100000);
    store.getState().editFile('a', text);
    expect(await store.getState().saveFile('a')).toBe(false);
    expect(store.getState().previews.a).toMatchObject({
      draft: text,
      saveError: 'tooLarge',
      saving: false,
    });
    expect(api.write).not.toHaveBeenCalled();
  });
  it('退出保护检查所有工作区的草稿，保存后不再拦截', async () => {
    const store = filesStoreFor('unload-test', fakeApi());
    const target = new EventTarget();
    const unbind = bindFileUnloadGuard(target);
    await store.getState().openFile(file('a'));
    store.getState().editFile('a', '尚未保存');
    store.getState().showChat();
    const dirty = new Event('beforeunload', { cancelable: true });
    Object.defineProperty(dirty, 'returnValue', { value: '', writable: true });
    target.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
    await store.getState().saveFile('a');
    const clean = new Event('beforeunload', { cancelable: true });
    target.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);
    unbind();
    store.getState().closeFile('a');
  });
  it('对话与文件可切换，刷新不会丢失未保存正文', async () => {
    const api = fakeApi();
    const store = createFilesStore(api, 'ws');
    await store.getState().openFile(file('a'));
    store.getState().editFile('a', '草稿');
    store.getState().showChat();
    expect(store.getState().selectedId).toBeNull();
    await store.getState().refresh();
    await store.getState().openFile(file('a'));
    expect(store.getState().previews.a?.draft).toBe('草稿');
    expect(isFileDirty(store.getState().previews.a)).toBe(true);
    expect(api.read).toHaveBeenCalledTimes(1);
  });

  it('未保存文件默认拒绝关闭，明确放弃后才关闭', async () => {
    const store = createFilesStore(fakeApi(), 'ws');
    await store.getState().openFile(file('a'));
    store.getState().editFile('a', '草稿');
    expect(store.getState().closeFile('a')).toBe(false);
    expect(store.getState().opened).toHaveLength(1);
    expect(store.getState().closeFile('a', true)).toBe(true);
    expect(store.getState().opened).toHaveLength(0);
  });

  it('保存传读取版本和草稿，成功后清除未保存状态', async () => {
    const api = fakeApi();
    const store = createFilesStore(api, 'ws');
    await store.getState().openFile(file('a'));
    store.getState().editFile('a', '草稿');
    expect(await store.getState().saveFile('a')).toBe(true);
    expect(api.write).toHaveBeenCalledWith({
      workspaceId: 'ws',
      fileId: 'a',
      version: 'a'.repeat(64),
      text: '草稿',
    });
    expect(isFileDirty(store.getState().previews.a)).toBe(false);
    expect(store.getState().previews.a?.preview).toMatchObject({
      text: '草稿',
      version: 'b'.repeat(64),
    });
  });

  it('保存中继续输入时保留新草稿，禁止关闭和重复保存', async () => {
    const api = fakeApi();
    const pending = deferred<FileWriteResult>();
    api.write.mockReturnValueOnce(pending.promise);
    const store = createFilesStore(api, 'ws');
    await store.getState().openFile(file('a'));
    store.getState().editFile('a', '保存时');
    const saving = store.getState().saveFile('a');
    store.getState().editFile('a', '保存中的新输入');
    expect(store.getState().closeFile('a', true)).toBe(false);
    expect(await store.getState().saveFile('a')).toBe(false);
    pending.resolve({ ok: true, preview: { ...ready('保存时').preview, version: 'b'.repeat(64) } });
    await saving;
    expect(store.getState().previews.a?.draft).toBe('保存中的新输入');
    expect(isFileDirty(store.getState().previews.a)).toBe(true);
    expect(api.write).toHaveBeenCalledTimes(1);
  });

  it('保存冲突保留草稿，用户明确重新读取才放弃', async () => {
    const api = fakeApi();
    api.write.mockResolvedValue({ ok: false, error: 'conflict' });
    const store = createFilesStore(api, 'ws');
    await store.getState().openFile(file('a'));
    store.getState().editFile('a', '我的修改');
    expect(await store.getState().saveFile('a')).toBe(false);
    expect(store.getState().previews.a).toMatchObject({ draft: '我的修改', saveError: 'conflict' });
    await store.getState().reloadFile('a');
    expect(store.getState().previews.a?.draft).toBe('我的修改');
    api.read.mockResolvedValue(ready('磁盘新内容'));
    await store.getState().reloadFile('a', true);
    expect(store.getState().previews.a?.draft).toBe('磁盘新内容');
  });

  it('刷新中的旧文件响应不能覆盖开始输入后的草稿', async () => {
    const api = fakeApi();
    const store = createFilesStore(api, 'ws');
    await store.getState().openFile(file('a'));
    const pending = deferred<FileResult>();
    api.read.mockReturnValueOnce(pending.promise);
    const refresh = store.getState().refresh();
    store.getState().editFile('a', '新输入');
    pending.resolve(ready('旧响应'));
    await refresh;
    expect(store.getState().previews.a?.draft).toBe('新输入');
  });

  it('Markdown 默认渲染预览，可切换双栏且各文件模式独立', async () => {
    const store = createFilesStore(fakeApi(), 'ws');
    await store.getState().openFile({ ...file('md'), name: 'README.md' });
    expect(store.getState().previews.md?.mode).toBe('preview');
    store.getState().setMode('md', 'split');
    await store.getState().openFile(file('a'));
    expect(store.getState().previews.a?.mode).toBe('edit');
    expect(store.getState().previews.md?.mode).toBe('split');
  });
  it('旧 preload 没有文件接口时，提示重启而不是误报文件权限错误', async () => {
    const store = createFilesStore(undefined, 'ws');
    await store.getState().loadDirectory();
    expect(store.getState().directories[ROOT_DIRECTORY_ID]).toMatchObject({
      loading: false,
      error: 'restartRequired',
    });
    await store.getState().openFile(file('a'));
    expect(store.getState().previews.a).toMatchObject({
      loading: false,
      preview: null,
      error: 'restartRequired',
    });
  });

  it('按需加载根目录，展开目录只传 id，重复打开文件不产生重复标签', async () => {
    const api = fakeApi();
    const store = createFilesStore(api, 'ws');
    await store.getState().loadDirectory();
    expect(api.list).toHaveBeenLastCalledWith({ workspaceId: 'ws' });
    expect(store.getState().directories[ROOT_DIRECTORY_ID]?.entries).toEqual([file('a')]);
    await store.getState().toggleDirectory('dir');
    expect(api.list).toHaveBeenLastCalledWith({ workspaceId: 'ws', directoryId: 'dir' });
    await store.getState().openFile(file('a'));
    await store.getState().openFile(file('a'));
    expect(store.getState().opened).toEqual([file('a')]);
    expect(api.read).toHaveBeenCalledTimes(1);
  });

  it('关闭当前标签后选中相邻标签，最后一个关闭后回到空预览', async () => {
    const store = createFilesStore(fakeApi(), 'ws');
    await store.getState().openFile(file('a'));
    await store.getState().openFile(file('b'));
    store.getState().closeFile('b');
    expect(store.getState().selectedId).toBe('a');
    expect(store.getState().previews.b).toBeUndefined();
    store.getState().closeFile('a');
    expect(store.getState().selectedId).toBeNull();
  });

  it('快速切换文件时，旧文件的慢响应不会夺走当前选择', async () => {
    const api = fakeApi();
    const slow = deferred<FileResult>();
    api.read.mockReturnValueOnce(slow.promise);
    const store = createFilesStore(api, 'ws');
    const first = store.getState().openFile(file('a'));
    await store.getState().openFile(file('b'));
    slow.resolve(ready('旧文件'));
    await first;
    expect(store.getState().selectedId).toBe('b');
    expect(store.getState().previews.b?.preview).toMatchObject({ text: '内容' });
  });

  it('关闭后重开同一文件时丢弃旧响应', async () => {
    const api = fakeApi();
    const slow = deferred<FileResult>();
    api.read.mockReturnValueOnce(slow.promise);
    const store = createFilesStore(api, 'ws');
    const first = store.getState().openFile(file('a'));
    store.getState().closeFile('a');
    await store.getState().openFile(file('a'));
    slow.resolve(ready('过期'));
    await first;
    expect(store.getState().previews.a?.preview).toMatchObject({ text: '内容' });
  });

  it('刷新重新加载展开目录及打开文件，保持已选标签', async () => {
    const api = fakeApi();
    const store = createFilesStore(api, 'ws');
    await store.getState().loadDirectory();
    await store.getState().toggleDirectory('dir');
    await store.getState().openFile(file('a'));
    await store.getState().openFile(file('b'));
    api.read.mockResolvedValue(ready('更新'));
    await store.getState().refresh();
    expect(api.list).toHaveBeenCalledTimes(4);
    expect(store.getState().selectedId).toBe('b');
    expect(store.getState().previews.a?.preview).toMatchObject({ text: '更新' });
  });

  it('刷新期间旧目录响应不能覆盖新目录列表', async () => {
    const api = fakeApi();
    const slow = deferred<DirectoryResult>();
    api.list.mockReturnValueOnce(slow.promise);
    const store = createFilesStore(api, 'ws');
    const first = store.getState().loadDirectory();
    await store.getState().refresh();
    slow.resolve({ ok: true, entries: [file('old')], truncated: false });
    await first;
    expect(store.getState().directories[ROOT_DIRECTORY_ID]?.entries).toEqual([file('a')]);
  });

  it('失败可重试，不把旧正文伪装成最新内容', async () => {
    const api = fakeApi();
    const store = createFilesStore(api, 'ws');
    await store.getState().openFile(file('a'));
    api.read.mockResolvedValueOnce({ ok: false, error: 'entryNotFound' });
    await store.getState().refresh();
    expect(store.getState().previews.a).toMatchObject({
      loading: false,
      preview: null,
      error: 'entryNotFound',
    });
    await store.getState().openFile(file('a'));
    expect(store.getState().previews.a?.preview).toMatchObject({ text: '内容' });
  });

  it('新建文件后刷新目录并打开；新建目录后自动展开', async () => {
    const api = fakeApi();
    const store = createFilesStore(api, 'ws');
    const created = await store.getState().createEntry(undefined, 'x.ts', 'file');
    expect(created).toMatchObject({ ok: true, entry: { id: 'new-file' } });
    expect(api.list).toHaveBeenCalledWith({ workspaceId: 'ws' });
    expect(store.getState().opened.map((entry) => entry.id)).toContain('new-file');

    await store.getState().createEntry('dir-1', 'y', 'directory');
    expect(api.create).toHaveBeenLastCalledWith({
      workspaceId: 'ws',
      parentDirectoryId: 'dir-1',
      name: 'y',
      kind: 'directory',
    });
    expect(store.getState().expanded).toContain('new-directory');
    expect(api.list).toHaveBeenCalledWith({ workspaceId: 'ws', directoryId: 'new-directory' });
    expect(store.getState().directories['new-directory']).toMatchObject({
      loading: false,
      error: null,
    });
  });

  it('重命名同步已打开标签的名称与路径', async () => {
    const api = fakeApi();
    const store = createFilesStore(api, 'ws');
    await store.getState().openFile(file('a'));
    const result = await store.getState().renameEntry(undefined, file('a'), 'b.ts');
    expect(result).toMatchObject({ ok: true, entry: { name: 'b.ts' } });
    expect(store.getState().opened[0]).toMatchObject({
      id: 'a',
      name: 'b.ts',
      relativePath: 'b.ts',
    });
  });

  it('删除条目后关闭受影响的打开标签、收起目录并刷新', async () => {
    const api = fakeApi();
    const store = createFilesStore(api, 'ws');
    await store.getState().openFile(file('a'));
    const dir: WorkspaceFileEntry = {
      id: 'dir-1',
      name: 'dir',
      relativePath: 'dir',
      kind: 'directory',
    };
    store.setState({ expanded: [...store.getState().expanded, 'dir-1'] });
    expect(await store.getState().deleteEntry(undefined, dir)).toEqual({ ok: true });
    expect(store.getState().expanded).not.toContain('dir-1');
    // 删除打开过的文件：标签与预览一并移除
    expect(await store.getState().deleteEntry(undefined, file('a'))).toEqual({ ok: true });
    expect(store.getState().opened).toEqual([]);
    expect(store.getState().previews).toEqual({});
    expect(store.getState().selectedId).toBeNull();
  });

  it('两个工作区的响应与打开标签彼此隔离', async () => {
    const api = fakeApi();
    const first = createFilesStore(api, 'first');
    const second = createFilesStore(api, 'second');
    await first.getState().openFile(file('a'));
    expect(second.getState().opened).toEqual([]);
    await second.getState().openFile(file('b'));
    expect(api.read).toHaveBeenLastCalledWith({ workspaceId: 'second', fileId: 'b' });
    expect(first.getState().selectedId).toBe('a');
  });
});

describe('connectFilesAutoRefresh', () => {
  it('debounces refresh of the loaded selected workspace on tool_end and focus', async () => {
    vi.useFakeTimers();
    const api = fakeApi();
    const store = filesStoreFor('auto-refresh', api);
    filesStoreFor('never-loaded', api);
    let emit: (envelope: SessionEventEnvelope) => void = () => {};
    const target = new EventTarget();
    let selected = 'never-loaded';
    const dispose = connectFilesAutoRefresh(
      (cb) => {
        emit = cb;
        return () => {};
      },
      target,
      () => selected,
      100
    );
    const event = (type: string) =>
      ({ sessionId: 's', event: { type, seq: 1 } }) as unknown as SessionEventEnvelope;
    emit(event('tool_end'));
    await vi.advanceTimersByTimeAsync(100);
    expect(api.list).not.toHaveBeenCalled();

    await store.getState().loadDirectory();
    selected = 'auto-refresh';
    emit(event('text_delta'));
    await vi.advanceTimersByTimeAsync(100);
    expect(api.list).toHaveBeenCalledTimes(1);
    emit(event('tool_end'));
    target.dispatchEvent(new Event('focus'));
    emit(event('agent_settled'));
    await vi.advanceTimersByTimeAsync(100);
    expect(api.list).toHaveBeenCalledTimes(2);
    dispose();
    vi.useRealTimers();
  });

  it('keeps typing done while a background read is in flight', async () => {
    const api = fakeApi();
    let resolve: (value: FileResult) => void = () => {};
    const store = createFilesStore(api, 'ws');
    await store.getState().openFile(file('a'));
    api.read.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const reload = store.getState().reloadFile('a');
    store.getState().editFile('a', 'typed');
    resolve(ready('remote'));
    await reload;
    expect(store.getState().previews.a?.draft).toBe('typed');
  });

  it('加载与保存文件后刷新工作区 Git 状态索引', async () => {
    const api = fakeApi();
    api.gitStatus
      .mockResolvedValueOnce({
        ok: true,
        files: { 'src/a.ts': 'untracked' },
        untrackedDirs: [],
      })
      .mockResolvedValueOnce({
        ok: true,
        files: { 'src/a.ts': 'modified' },
        untrackedDirs: [],
      });

    const store = createFilesStore(api, 'ws');
    await store.getState().loadDirectory();
    await vi.waitFor(() => {
      expect(store.getState().gitStatusIndex.direct.get('src/a.ts')).toBe('untracked');
      expect(store.getState().gitStatusIndex.folders.get('src')).toBe('untracked');
    });

    await store.getState().openFile(file('a'));
    store.getState().editFile('a', '新内容');
    expect(await store.getState().saveFile('a')).toBe(true);
    await vi.waitFor(() => {
      expect(store.getState().gitStatusIndex.direct.get('src/a.ts')).toBe('modified');
    });
  });

  it('识别 HTML 文件并经 openHtml 打开而不打开编辑器标签', async () => {
    expect(isHtmlFile('index.html')).toBe(true);
    expect(isHtmlFile('DEMO.HTM')).toBe(true);
    expect(isHtmlFile('index.xhtml')).toBe(false);
    expect(isHtmlFile('page.html.exe')).toBe(false);
    expect(isHtmlFile('notes.md')).toBe(false);

    const api = fakeApi();
    const store = createFilesStore(api, 'ws');
    expect(store.getState().workspaceId).toBe('ws');
    const htmlEntry: WorkspaceFileEntry = {
      id: 'html-1',
      name: '演示导航.html',
      relativePath: 'docs/演示导航.html',
      kind: 'file',
    };
    expect(await store.getState().openHtml(htmlEntry)).toEqual({ ok: true });
    expect(api.openHtml).toHaveBeenCalledExactlyOnceWith({
      workspaceId: 'ws',
      entryId: 'html-1',
    });
    expect(store.getState().opened).toEqual([]);
    expect(store.getState().selectedId).toBeNull();

    const noApiStore = createFilesStore(undefined, 'ws');
    expect(await noApiStore.getState().openHtml(htmlEntry)).toEqual({
      ok: false,
      error: 'restartRequired',
    });
  });
});
