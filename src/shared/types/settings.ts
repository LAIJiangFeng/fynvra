import { isThinkingLevel } from '@fynvra/core';
import { asRecord, isNonEmptyString } from '../guards';
import { DEFAULT_LANGUAGE, isLanguage, type Language } from '../i18n';
import {
  type KeybindingOverrides,
  parseKeybindingOverrides,
  parseKeybindingPatch,
} from '../keybindings';
import { type NetworkProxy, parseNetworkProxy } from '../networkProxy';
import {
  DEFAULT_TERMINAL_COLOR_SCHEME,
  isTerminalColorSchemeId,
  type TerminalColorSchemeId,
} from '../terminalColorSchemes';
import type { SessionModelRef } from './chat';
import type { IpcResult } from './ipc';
import { MEMORY_EXPIRE_DAYS_MAX, MEMORY_EXPIRE_DAYS_MIN } from './memory';
import { parseWorkspace, parseWorkspaceId, type Workspace } from './workspace';

export const SETTINGS_VERSION = 1;

export const THEME_MODES = ['light', 'dark', 'system'] as const;
export type ThemeMode = (typeof THEME_MODES)[number];

export const BROWSER_LAYOUT_MODES = ['split', 'tab'] as const;
export type BrowserLayoutMode = (typeof BROWSER_LAYOUT_MODES)[number];

export function isBrowserLayoutMode(value: unknown): value is BrowserLayoutMode {
  return typeof value === 'string' && (BROWSER_LAYOUT_MODES as readonly string[]).includes(value);
}

/** 生效的内置浏览器布局模式：没写过（或不合法）时默认左右分屏 */
export function browserLayoutModeOf(
  preferences: Pick<Preferences, 'browserLayoutMode'>
): BrowserLayoutMode {
  return isBrowserLayoutMode(preferences.browserLayoutMode)
    ? preferences.browserLayoutMode
    : 'split';
}

/** 闲置多少天后归档；0 为关闭 */
export const ARCHIVE_IDLE_DAYS = [0, 7, 14, 30, 90] as const;
export type ArchiveIdleDays = (typeof ARCHIVE_IDLE_DAYS)[number];
/** 归档多少天后删除记录；0 为永不 */
export const DELETE_ARCHIVED_DAYS = [0, 30, 90] as const;
export type DeleteArchivedDays = (typeof DELETE_ARCHIVED_DAYS)[number];

export const SHELL_KINDS = [
  'pwsh',
  'powershell',
  'cmd',
  'git-bash',
  'wsl',
  'login',
  'bash',
  'zsh',
  'sh',
] as const;
export type ShellKind = (typeof SHELL_KINDS)[number];
export type ShellPreference = { kind: ShellKind } | { kind: 'custom'; path: string };
export type ShellTarget = 'agentShell' | 'terminalShell';

export interface AvailableShell {
  id: ShellKind;
  label: string;
  path: string;
  agentSupported: boolean;
}

export interface AvailableShells {
  shells: AvailableShell[];
  defaultAgentPath?: string;
  defaultTerminalPath: string;
  agentPath?: string;
  terminalPath: string;
}
export type AvailableShellsResult = IpcResult<AvailableShells>;
export type PickShellResult = PreferencesResult | { ok: false; code: 'canceled'; error: string };

/** Shell ids stay portable; custom paths must be absolute, without control characters. */
export function parseShellPreference(raw: unknown, agent = false): ShellPreference | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const { kind } = record;
  if (kind === 'custom') {
    const path = typeof record.path === 'string' ? record.path.trim() : '';
    if (
      /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/.test(path) &&
      !Array.from(path).some((character) => character.charCodeAt(0) < 32)
    ) {
      return { kind, path };
    }
    return undefined;
  }
  if (typeof kind !== 'string' || !(SHELL_KINDS as readonly string[]).includes(kind))
    return undefined;
  if (agent && ['cmd', 'wsl', 'login'].includes(kind)) return undefined;
  return { kind: kind as ShellKind };
}

export interface OpenWithApp {
  id: string;
  name: string;
  path: string;
}

export const MAX_OPEN_WITH_APPS = 20;

/** Small portable metadata only; executable access and native-picker provenance are checked in Main. */
export function parseOpenWithApps(raw: unknown): OpenWithApp[] {
  if (!Array.isArray(raw)) return [];
  const apps: OpenWithApp[] = [];
  const seen = new Set<string>();
  const shortText = (value: unknown, max: number): value is string =>
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    value === value.trim() &&
    !Array.from(value).some((character) => character.charCodeAt(0) < 32);
  for (const item of raw) {
    const entry = asRecord(item);
    if (
      !entry ||
      !shortText(entry.id, 100) ||
      !/^[a-zA-Z0-9_-]+$/.test(entry.id) ||
      entry.id === 'vscode' ||
      entry.id === 'explorer' ||
      seen.has(entry.id) ||
      !shortText(entry.name, 100) ||
      !shortText(entry.path, 4096) ||
      !/^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/.test(entry.path)
    )
      continue;
    apps.push({ id: entry.id, name: entry.name, path: entry.path });
    seen.add(entry.id);
    if (apps.length === MAX_OPEN_WITH_APPS) break;
  }
  return apps;
}

/** Renderer 可读写的界面偏好，经 `settings:update` 合并落盘。 */
export interface Preferences {
  /**
   * Git/command subprocesses and the built-in web reader (web_fetch); model, MCP and update traffic
   * never use it. Absent means preserve the inherited environment.
   */
  networkProxy?: NetworkProxy;
  /**
   * 允许 web_fetch 访问本机回环地址（localhost / 127.0.0.0/8 / ::1）；缺省或 false 为关闭。
   * 内网、链路本地、云元数据等地址始终拦截；之后新加载的会话生效。
   */
  webFetchAllowLoopback?: boolean;
  /**
   * 危险操作需要确认：开启时保护底线（rm -rf、git push 等）在 full 档也要人确认；缺省或 false 为关闭（读取用 `=== true`）。
   * 只影响 full 档，已打开的会话立即生效。
   */
  confirmDangerousActions?: boolean;
  /** User-picked applications for the workspace menu; Main verifies new executable paths. */
  openWithApps?: OpenWithApp[];
  theme: ThemeMode;
  /** 右侧面板是否展开 */
  sidePanelOpen: boolean;
  /** 左栏（工作区 / 会话）是否展开；没写过时展开（读取用 {@link sidebarOpenOf}） */
  sidebarOpen?: boolean;
  /** 内置浏览器布局模式：左右分屏或中央顶部标签页；没写过时默认左右分屏（读取用 {@link browserLayoutModeOf}） */
  browserLayoutMode?: BrowserLayoutMode;
  // --- sessions ---（Main 的归档扫描按它执行；没写过时取 DEFAULT_SESSION_PREFERENCES）
  /** 超过这么多天没有更新的会话移入「已归档」 */
  archiveIdleDays?: ArchiveIdleDays;
  /** 归档时删除会话绑定的 worktree：只删已合并且干净的 */
  cleanupWorktreeOnArchive?: boolean;
  /** 归档超过这么多天的会话删除记录（pi jsonl 保留） */
  deleteArchivedDays?: DeleteArchivedDays;
  // --- timeline ---（只影响时间线显示；没写过时取 DEFAULT_TIMELINE_PREFERENCES）
  /** read / grep / find / ls 单行显示，连续的合成一条「N 次读取」 */
  compactReadonlyTools?: boolean;
  /** 运行中的文件修改工具自动展开 diff / 写入内容 */
  autoExpandEdits?: boolean;
  /** 流式思考时展开思考块，结束后收起 */
  autoExpandThinking?: boolean;
  /** 之前的轮次折叠成一行（提问 + 时间），只展开最后一轮 */
  foldHistoryTurns?: boolean;
  /**
   * worker 会话 bash 工具用的 shell，覆盖 Main 的自动探测（Windows 上找 Git Bash）。
   * 只能手改 settings.json：`settings:update` 不接受这个字段（Renderer 不传路径）。
   */
  shellPath?: string;
  /** 本机 agent 命令壳；下次启动会话生效，旧 shellPath 始终优先。 */
  agentShell?: ShellPreference;
  /** 新终端使用的 shell；缺省沿用系统默认。 */
  terminalShell?: ShellPreference;
  /** 是否启用内置 Google Antigravity CLI (`agy acp`) 服务；缺省启用 */
  agyEnabled?: boolean;
  /**
   * 自定义 `agy` 可执行文件路径（绝对路径）。只能由 Main 文件框经 `agy:pick-binary` 写入，
   * `settings:update` 不接受这个字段（Renderer 不传路径）。
   */
  agyBinaryPath?: string;
  /** 是否启用内置 Google AI Ultra (Pi CLI) 服务；缺省启用 */
  piUltraEnabled?: boolean;
  /**
   * 自定义 `pi` 可执行文件路径（绝对路径）。只能由 Main 文件框经 `pi-ultra:pick-binary` 写入，
   * `settings:update` 不接受这个字段（Renderer 不传路径）。
   */
  piBinaryPath?: string;
  /**
   * worktree 根目录（绝对路径）：新建的 worktree 放在 `<worktreesRoot>/<仓库目录名>/<workspaceId>/<slug>`。
   * 未设置时放在仓库同级的 `<仓库目录名>-worktrees` 下。只经 `settings:pick-worktrees-root` 修改
   * （Main 弹目录框并校验），`settings:update` 不接受这个字段。
   */
  worktreesRoot?: string;
  /**
   * 每个工作区上一次用过的模型（新建会话弹层的默认值之一），只存设置里的服务 id、模型 id 与思考档位。
   * Main 在新建会话、切换模型时写入，`settings:update` 不接受这个字段。
   */
  lastModelByWorkspace?: Record<string, SessionModelRef>;
  // --- notifications ---
  /** 桌面通知开关；没配置过时按 {@link DEFAULT_NOTIFICATION_PREFERENCES}（读取用 notificationPreferencesOf） */
  notifications?: NotificationPreferences;
  // --- watchdog ---
  /** 会话守护；没配置过时按 {@link DEFAULT_WATCHDOG_PREFERENCES}（读取用 watchdogPreferencesOf） */
  watchdog?: WatchdogPreferences;
  // --- memory ---
  /** 项目记忆；没配置过时按 {@link DEFAULT_MEMORY_PREFERENCES}（读取用 memoryPreferencesOf） */
  memory?: MemoryPreferences;
  // --- keybindings ---
  /** 快捷键覆盖表：只存改过的动作，值是规整过的按键串（`mod` 原样保留，Renderer 按平台展开） */
  keybindings?: KeybindingOverrides;
  // --- language ---
  /** 界面语言（Renderer 与 Main 的文案）；没写过时跟随系统（读取用 {@link languageOf}） */
  language?: Language;
  // --- context ---
  /** 上下文自动压缩策略；没写过时用 Magic Context（读取用 {@link compactionStrategyOf}） */
  compactionStrategy?: CompactionStrategy;
  /** Native compaction total deadline, including retries and backoff; snapshotted at spawn. */
  compactionTimeoutMs?: number;
  /** 自动压缩阈值（token）；没写过时按模型窗口自动决定（读取用 {@link compactionThresholdTokensOf}） */
  compactionThresholdTokens?: number;
  // --- appearance ---（没写过时取 DEFAULT_APPEARANCE_PREFERENCES；读取用 appearancePreferencesOf）
  /** 界面字体：CSS font-family 列表；没写过时用内置字体栈 */
  uiFontFamily?: string;
  /** 界面正文字号（px）；根字号按它与 14 的比例缩放 */
  uiFontSize?: number;
  /** 界面正文的默认字重；组件里显式设了字重的文字不受影响 */
  uiFontWeight?: FontWeight;
  /** 内嵌终端的配色方案 */
  terminalColorScheme?: TerminalColorSchemeId;
  /** 终端字体；没写过时用 {@link DEFAULT_TERMINAL_FONT_FAMILY} */
  terminalFontFamily?: string;
  /** 终端字号（px） */
  terminalFontSize?: number;
  terminalFontWeight?: FontWeight;
  /** 终端粗体字重 */
  terminalFontWeightBold?: FontWeight;
}

/**
 * `userData/settings.json` 的完整结构。Main 是唯一写入者：
 * `preferences` 由 Renderer 经 `settings:update` 修改，`workspaces` 只经 `workspaces:*` 修改。
 */
export interface Settings {
  version: typeof SETTINGS_VERSION;
  preferences: Preferences;
  workspaces: Workspace[];
}

export type PreferencesResult = IpcResult<{ preferences: Preferences }>;

/** 一个工作区登记的 worktree 占用的磁盘空间。 */
export interface WorktreesUsage {
  /** 字节数；硬链接（如 pnpm 的 node_modules）只计一次 */
  bytes: number;
  /** 目录已不存在或读不了的 worktree 数 */
  missing: number;
}

/** 一个工作区的 worktree 去向与占用。路径仅供展示，不得回传 Main。 */
export interface WorkspaceWorktreesInfo {
  workspaceId: string;
  name: string;
  /** 新建 worktree 的根目录，其下按 `<workspaceId>/<slug>` 分子目录 */
  root: string;
  /** 默认位置用不了、退回 userData 的原因 */
  fallback?: string;
  /** 编排快照里登记的 worktree 数 */
  count: number;
  /** 请求了占用统计时才有 */
  usage?: WorktreesUsage;
}

/** `settings:worktrees-root-info` 的结果。 */
export interface WorktreesRootInfo {
  /** 没有配置 `preferences.worktreesRoot`：worktree 建在仓库同级目录 */
  isDefault: boolean;
  worktreesRoot?: string;
  /** 默认位置不可写时退回的目录（`userData/worktrees`） */
  fallbackRoot: string;
  workspaces: WorkspaceWorktreesInfo[];
}

export type WorktreesRootInfoResult = IpcResult<{ info: WorktreesRootInfo }>;
export type PickWorktreesRootResult =
  | { ok: true; preferences: Preferences }
  | { ok: false; code: 'canceled' | 'invalid' | 'failed'; error: string };

/** 上下文自动压缩：pi 原生、关闭，或使用内置的 Magic Context 插件 */
export const COMPACTION_STRATEGIES = ['native', 'off', 'magic-context'] as const;
export type CompactionStrategy = (typeof COMPACTION_STRATEGIES)[number];

export function isCompactionStrategy(value: unknown): value is CompactionStrategy {
  return typeof value === 'string' && (COMPACTION_STRATEGIES as readonly string[]).includes(value);
}

/** 生效的压缩策略：没写过或磁盘上的值不合法时使用 Magic Context */
export function compactionStrategyOf(
  preferences: Pick<Preferences, 'compactionStrategy'>
): CompactionStrategy {
  return isCompactionStrategy(preferences.compactionStrategy)
    ? preferences.compactionStrategy
    : 'magic-context';
}

export const DEFAULT_COMPACTION_TIMEOUT_MS = 10 * 60_000;
export const MIN_COMPACTION_TIMEOUT_MS = 30_000;
export const MAX_COMPACTION_TIMEOUT_MS = 30 * 60_000;

export function isCompactionTimeoutMs(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= MIN_COMPACTION_TIMEOUT_MS &&
    value <= MAX_COMPACTION_TIMEOUT_MS
  );
}

export function compactionTimeoutMsOf(
  preferences: Pick<Preferences, 'compactionTimeoutMs'>
): number {
  return isCompactionTimeoutMs(preferences.compactionTimeoutMs)
    ? preferences.compactionTimeoutMs
    : DEFAULT_COMPACTION_TIMEOUT_MS;
}

export const MIN_COMPACTION_THRESHOLD_TOKENS = 64_000;
export const MAX_COMPACTION_THRESHOLD_TOKENS = 2_000_000;

export function isCompactionThresholdTokens(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= MIN_COMPACTION_THRESHOLD_TOKENS &&
    value <= MAX_COMPACTION_THRESHOLD_TOKENS
  );
}

/** 用户设定的自动压缩阈值；undefined 表示按模型窗口自动决定 */
export function compactionThresholdTokensOf(
  preferences: Pick<Preferences, 'compactionThresholdTokens'>
): number | undefined {
  return isCompactionThresholdTokens(preferences.compactionThresholdTokens)
    ? preferences.compactionThresholdTokens
    : undefined;
}

export const DEFAULT_PREFERENCES: Readonly<Preferences> = Object.freeze({
  theme: 'system',
  sidePanelOpen: true,
});

export function createDefaultSettings(): Settings {
  return { version: SETTINGS_VERSION, preferences: { ...DEFAULT_PREFERENCES }, workspaces: [] };
}

export function isThemeMode(value: unknown): value is ThemeMode {
  return typeof value === 'string' && (THEME_MODES as readonly string[]).includes(value);
}

/** 生效的界面语言设置：没写过时跟随系统 */
export function languageOf(preferences: Pick<Preferences, 'language'>): Language {
  return preferences.language ?? DEFAULT_LANGUAGE;
}

/** 生效的左栏开合：没写过（或写的不是布尔值）时展开 */
export function sidebarOpenOf(preferences: Pick<Preferences, 'sidebarOpen'>): boolean {
  return preferences.sidebarOpen ?? true;
}

/** 生效的 agy CLI 启用状态：未配置时默认启用 */
export function agyEnabledOf(preferences: Pick<Preferences, 'agyEnabled'>): boolean {
  return preferences.agyEnabled ?? true;
}

/** 生效的 Google AI Ultra (Pi CLI) 启用状态：未配置时默认启用 */
export function piUltraEnabledOf(preferences: Pick<Preferences, 'piUltraEnabled'>): boolean {
  return preferences.piUltraEnabled !== false;
}

// --- sessions ---
export type SessionPreferences = Required<
  Pick<Preferences, 'archiveIdleDays' | 'cleanupWorktreeOnArchive' | 'deleteArchivedDays'>
>;

/** 自动归档、清理与删除默认都不做：都是改动用户数据的动作，由用户打开 */
export const DEFAULT_SESSION_PREFERENCES: Readonly<SessionPreferences> = Object.freeze({
  archiveIdleDays: 0,
  cleanupWorktreeOnArchive: false,
  deleteArchivedDays: 0,
});

export function isArchiveIdleDays(value: unknown): value is ArchiveIdleDays {
  return (ARCHIVE_IDLE_DAYS as readonly unknown[]).includes(value);
}

export function isDeleteArchivedDays(value: unknown): value is DeleteArchivedDays {
  return (DELETE_ARCHIVED_DAYS as readonly unknown[]).includes(value);
}

/** 生效的会话偏好：没写过的取默认值 */
export function sessionPreferencesOf(preferences: Partial<SessionPreferences>): SessionPreferences {
  const defaults = DEFAULT_SESSION_PREFERENCES;
  return {
    archiveIdleDays: preferences.archiveIdleDays ?? defaults.archiveIdleDays,
    cleanupWorktreeOnArchive:
      preferences.cleanupWorktreeOnArchive ?? defaults.cleanupWorktreeOnArchive,
    deleteArchivedDays: preferences.deleteArchivedDays ?? defaults.deleteArchivedDays,
  };
}

function parseSessionPreferences(
  record: Record<string, unknown> | null
): Partial<SessionPreferences> {
  const { archiveIdleDays, cleanupWorktreeOnArchive, deleteArchivedDays } = record ?? {};
  return {
    ...(isArchiveIdleDays(archiveIdleDays) ? { archiveIdleDays } : {}),
    ...(typeof cleanupWorktreeOnArchive === 'boolean' ? { cleanupWorktreeOnArchive } : {}),
    ...(isDeleteArchivedDays(deleteArchivedDays) ? { deleteArchivedDays } : {}),
  };
}

// --- timeline ---
const TIMELINE_FLAGS = [
  'compactReadonlyTools',
  'autoExpandEdits',
  'autoExpandThinking',
  'foldHistoryTurns',
] as const;

export type TimelinePreferences = Required<Pick<Preferences, (typeof TIMELINE_FLAGS)[number]>>;

export const DEFAULT_TIMELINE_PREFERENCES: Readonly<TimelinePreferences> = Object.freeze({
  compactReadonlyTools: true,
  autoExpandEdits: true,
  autoExpandThinking: true,
  foldHistoryTurns: false,
});

/** 生效的时间线偏好：没写过的取默认值 */
export function timelinePreferencesOf(
  preferences: Partial<TimelinePreferences>
): TimelinePreferences {
  const resolved = { ...DEFAULT_TIMELINE_PREFERENCES };
  for (const flag of TIMELINE_FLAGS) resolved[flag] = preferences[flag] ?? resolved[flag];
  return resolved;
}

function parseTimelinePreferences(
  record: Record<string, unknown> | null
): Partial<TimelinePreferences> {
  const parsed: Partial<TimelinePreferences> = {};
  for (const flag of TIMELINE_FLAGS) {
    const value = record?.[flag];
    if (typeof value === 'boolean') parsed[flag] = value;
  }
  return parsed;
}

// --- appearance ---
/** 字重的可选值，与 xterm.js 的 FontWeight 一致（400 / 700 即 normal / bold） */
export const FONT_WEIGHTS = [
  '100',
  '200',
  '300',
  'normal',
  '500',
  '600',
  'bold',
  '800',
  '900',
] as const;
export type FontWeight = (typeof FONT_WEIGHTS)[number];

/** 字体（CSS font-family 列表）trim 后的最大长度 */
export const MAX_FONT_FAMILY_LENGTH = 200;
/** 字号范围（px，整数）。界面字号指正文字号 */
export const UI_FONT_SIZE_RANGE = Object.freeze({ min: 12, max: 24 });
export const TERMINAL_FONT_SIZE_RANGE = Object.freeze({ min: 8, max: 32 });
/** 终端字体留空时用的字体栈 */
export const DEFAULT_TERMINAL_FONT_FAMILY = 'Consolas, "Cascadia Mono", Menlo, monospace';

export type AppearancePreferences = Required<
  Pick<
    Preferences,
    | 'uiFontFamily'
    | 'uiFontSize'
    | 'uiFontWeight'
    | 'terminalColorScheme'
    | 'terminalFontFamily'
    | 'terminalFontSize'
    | 'terminalFontWeight'
    | 'terminalFontWeightBold'
  >
>;

/** 字体为空串表示用内置字体栈（界面）或 {@link DEFAULT_TERMINAL_FONT_FAMILY}（终端） */
export const DEFAULT_APPEARANCE_PREFERENCES: Readonly<AppearancePreferences> = Object.freeze({
  uiFontFamily: '',
  uiFontSize: 14,
  uiFontWeight: 'normal',
  terminalColorScheme: DEFAULT_TERMINAL_COLOR_SCHEME,
  terminalFontFamily: '',
  terminalFontSize: 14,
  terminalFontWeight: 'normal',
  terminalFontWeightBold: 'bold',
});

export function isFontWeight(value: unknown): value is FontWeight {
  return typeof value === 'string' && (FONT_WEIGHTS as readonly string[]).includes(value);
}

function isFontSizeIn(value: unknown, range: { min: number; max: number }): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= range.min && value <= range.max
  );
}

export function isUiFontSize(value: unknown): value is number {
  return isFontSizeIn(value, UI_FONT_SIZE_RANGE);
}

export function isTerminalFontSize(value: unknown): value is number {
  return isFontSizeIn(value, TERMINAL_FONT_SIZE_RANGE);
}

/**
 * 字体（CSS font-family 列表）：trim 后不超过 {@link MAX_FONT_FAMILY_LENGTH} 个字符，
 * 不含控制字符与 `;{}`（不能借字体带进别的 CSS 声明）。返回 trim 后的值，空串表示默认；不合法时为 null。
 */
export function parseFontFamily(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const family = value.trim();
  return family.length <= MAX_FONT_FAMILY_LENGTH && !/[\p{Cc};{}]/u.test(family) ? family : null;
}

/** 生效的外观设置：没写过的（或不合法的）取默认值 */
export function appearancePreferencesOf(
  preferences: Partial<AppearancePreferences>
): AppearancePreferences {
  return { ...DEFAULT_APPEARANCE_PREFERENCES, ...parseAppearancePreferences(preferences) };
}

/** 宽松收窄：逐项取合法值，非法的丢弃；字体为空串时不写（即默认） */
function parseAppearancePreferences(
  record: Record<string, unknown> | null
): Partial<AppearancePreferences> {
  const {
    uiFontFamily,
    uiFontSize,
    uiFontWeight,
    terminalColorScheme,
    terminalFontFamily,
    terminalFontSize,
    terminalFontWeight,
    terminalFontWeightBold,
  } = record ?? {};
  const uiFont = parseFontFamily(uiFontFamily);
  const terminalFont = parseFontFamily(terminalFontFamily);
  return {
    ...(uiFont ? { uiFontFamily: uiFont } : {}),
    ...(isUiFontSize(uiFontSize) ? { uiFontSize } : {}),
    ...(isFontWeight(uiFontWeight) ? { uiFontWeight } : {}),
    ...(isTerminalColorSchemeId(terminalColorScheme) ? { terminalColorScheme } : {}),
    ...(terminalFont ? { terminalFontFamily: terminalFont } : {}),
    ...(isTerminalFontSize(terminalFontSize) ? { terminalFontSize } : {}),
    ...(isFontWeight(terminalFontWeight) ? { terminalFontWeight } : {}),
    ...(isFontWeight(terminalFontWeightBold) ? { terminalFontWeightBold } : {}),
  };
}

/** 形如绝对路径：`/…`、`\\server\share…`、`C:\…` / `C:/…`。src/shared 不能用 node:path，只看形状。 */
function looksAbsolute(path: string): boolean {
  return /^(?:[\\/]|[A-Za-z]:[\\/])/.test(path);
}

function parseModelRef(raw: unknown): SessionModelRef | null {
  const record = asRecord(raw);
  if (!record || !isNonEmptyString(record.providerId) || !isNonEmptyString(record.modelId)) {
    return null;
  }
  const { providerId, modelId, thinking, fastMode } = record;
  if (thinking !== undefined && !isThinkingLevel(thinking)) return null;
  if (fastMode !== undefined && typeof fastMode !== 'boolean') return null;
  return {
    providerId,
    modelId,
    ...(thinking !== undefined ? { thinking } : {}),
    ...(fastMode === true ? { fastMode: true } : {}),
  };
}

/** 键须是合法的工作区 id，值只取 id 引用；逐条丢弃非法项，一条不剩时返回 undefined。 */
function parseLastModels(raw: unknown): Record<string, SessionModelRef> | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const entries: [string, SessionModelRef][] = [];
  for (const [workspaceId, value] of Object.entries(record)) {
    const ref = parseModelRef(value);
    if (parseWorkspaceId(workspaceId) && ref) entries.push([workspaceId, ref]);
  }
  // fromEntries 定义自有属性：键是 `__proto__` 也不会改到原型
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** 宽松收窄：逐字段取合法值，缺失或非法的字段用默认值。 */
export function parsePreferences(raw: unknown): Preferences {
  const record = asRecord(raw);
  const networkProxy = parseNetworkProxy(record?.networkProxy);
  const theme = record?.theme;
  const sidePanelOpen = record?.sidePanelOpen;
  const sidebarOpen = record?.sidebarOpen;
  const shellPath = typeof record?.shellPath === 'string' ? record.shellPath.trim() : '';
  const agentShell = parseShellPreference(record?.agentShell, true);
  const terminalShell = parseShellPreference(record?.terminalShell);
  const worktreesRoot =
    typeof record?.worktreesRoot === 'string' ? record.worktreesRoot.trim() : '';
  const agyBinaryPath =
    typeof record?.agyBinaryPath === 'string' ? record.agyBinaryPath.trim() : '';
  const piBinaryPath = typeof record?.piBinaryPath === 'string' ? record.piBinaryPath.trim() : '';
  const lastModelByWorkspace = parseLastModels(record?.lastModelByWorkspace);
  const notifications = parseNotificationPreferences(record?.notifications);
  const watchdog = parseWatchdogPreferences(record?.watchdog);
  const memory = parseMemoryPreferences(record?.memory);
  // --- keybindings ---
  const keybindings = parseKeybindingOverrides(record?.keybindings);
  // --- language ---
  const language = record?.language;
  const compactionStrategy = record?.compactionStrategy;
  return {
    ...(networkProxy ? { networkProxy } : {}),
    ...(typeof record?.webFetchAllowLoopback === 'boolean'
      ? { webFetchAllowLoopback: record.webFetchAllowLoopback }
      : {}),
    ...(typeof record?.confirmDangerousActions === 'boolean'
      ? { confirmDangerousActions: record.confirmDangerousActions }
      : {}),
    theme: isThemeMode(theme) ? theme : DEFAULT_PREFERENCES.theme,
    sidePanelOpen:
      typeof sidePanelOpen === 'boolean' ? sidePanelOpen : DEFAULT_PREFERENCES.sidePanelOpen,
    ...(typeof sidebarOpen === 'boolean' ? { sidebarOpen } : {}),
    ...(isBrowserLayoutMode(record?.browserLayoutMode)
      ? { browserLayoutMode: record.browserLayoutMode }
      : {}),
    ...(Array.isArray(record?.openWithApps)
      ? { openWithApps: parseOpenWithApps(record.openWithApps) }
      : {}),
    ...parseSessionPreferences(record),
    ...parseTimelinePreferences(record),
    ...parseAppearancePreferences(record),
    ...(shellPath ? { shellPath } : {}),
    ...(agentShell ? { agentShell } : {}),
    ...(terminalShell ? { terminalShell } : {}),
    ...(typeof record?.agyEnabled === 'boolean' ? { agyEnabled: record.agyEnabled } : {}),
    ...(looksAbsolute(agyBinaryPath) ? { agyBinaryPath } : {}),
    ...(typeof record?.piUltraEnabled === 'boolean'
      ? { piUltraEnabled: record.piUltraEnabled }
      : {}),
    ...(looksAbsolute(piBinaryPath) ? { piBinaryPath } : {}),
    ...(looksAbsolute(worktreesRoot) ? { worktreesRoot } : {}),
    ...(lastModelByWorkspace ? { lastModelByWorkspace } : {}),
    ...(notifications ? { notifications } : {}),
    ...(watchdog ? { watchdog } : {}),
    ...(memory ? { memory } : {}),
    // --- keybindings ---
    ...(keybindings ? { keybindings } : {}),
    // --- language ---
    ...(isLanguage(language) ? { language } : {}),
    // --- context ---
    ...(isCompactionTimeoutMs(record?.compactionTimeoutMs)
      ? { compactionTimeoutMs: record.compactionTimeoutMs }
      : {}),
    ...(isCompactionThresholdTokens(record?.compactionThresholdTokens)
      ? { compactionThresholdTokens: record.compactionThresholdTokens }
      : {}),
    ...(isCompactionStrategy(compactionStrategy) ? { compactionStrategy } : {}),
  };
}

/**
 * 把磁盘上（或任意来源）的未知值收窄成合法 Settings：非法字段回落默认值，
 * 非法或重复 id 的工作区丢弃，未知键丢弃。永不抛异常，每次返回新对象。
 */
export function parseSettings(raw: unknown): Settings {
  const record = asRecord(raw);
  const workspaces: Workspace[] = [];
  const seen = new Set<string>();
  for (const entry of Array.isArray(record?.workspaces) ? record.workspaces : []) {
    const workspace = parseWorkspace(entry);
    if (!workspace || seen.has(workspace.id)) continue;
    seen.add(workspace.id);
    workspaces.push(workspace);
  }
  return {
    version: SETTINGS_VERSION,
    preferences: parsePreferences(record?.preferences),
    workspaces,
  };
}

/**
 * IPC 入参收窄（严格）：只接受已知字段且值合法的部分更新；
 * 任何未知字段或非法值都让整个 patch 作废，返回 null。
 */
export function parsePreferencesPatch(raw: unknown): Partial<Preferences> | null {
  const record = asRecord(raw);
  if (!record) return null;
  const patch: Partial<Preferences> = {};
  for (const key of Object.keys(record)) {
    const value = record[key];
    switch (key) {
      case 'networkProxy': {
        const proxy = value === undefined ? undefined : parseNetworkProxy(value);
        if (proxy === null) return null;
        patch.networkProxy = proxy;
        break;
      }
      case 'openWithApps': {
        const apps = parseOpenWithApps(value);
        if (!Array.isArray(value) || apps.length !== value.length) return null;
        patch.openWithApps = apps;
        break;
      }
      case 'agentShell':
      case 'terminalShell': {
        // An explicit undefined resets the preference; JSON persistence omits it.
        const shell = parseShellPreference(value, key === 'agentShell');
        if (value !== undefined && !shell) return null;
        patch[key] = shell;
        break;
      }
      // --- sessions ---
      case 'archiveIdleDays':
        if (!isArchiveIdleDays(value)) return null;
        patch.archiveIdleDays = value;
        break;
      case 'deleteArchivedDays':
        if (!isDeleteArchivedDays(value)) return null;
        patch.deleteArchivedDays = value;
        break;
      case 'cleanupWorktreeOnArchive':
      // --- timeline ---
      case 'compactReadonlyTools':
      case 'autoExpandEdits':
      case 'autoExpandThinking':
      case 'foldHistoryTurns':
        if (typeof value !== 'boolean') return null;
        patch[key] = value;
        break;
      case 'theme':
        if (!isThemeMode(value)) return null;
        patch.theme = value;
        break;
      case 'sidePanelOpen':
        if (typeof value !== 'boolean') return null;
        patch.sidePanelOpen = value;
        break;
      case 'sidebarOpen':
        if (typeof value !== 'boolean') return null;
        patch.sidebarOpen = value;
        break;
      case 'browserLayoutMode':
        if (!isBrowserLayoutMode(value)) return null;
        patch.browserLayoutMode = value;
        break;
      case 'webFetchAllowLoopback':
      case 'confirmDangerousActions':
      case 'agyEnabled':
      case 'piUltraEnabled':
        if (typeof value !== 'boolean') return null;
        patch[key] = value;
        break;
      case 'notifications': {
        const notifications = parseNotificationPreferencesPatch(value);
        if (!notifications) return null;
        patch.notifications = notifications;
        break;
      }
      case 'watchdog': {
        const watchdog = parseWatchdogPreferencesPatch(value);
        if (!watchdog) return null;
        patch.watchdog = watchdog;
        break;
      }
      case 'memory': {
        const memory = parseMemoryPreferencesPatch(value);
        if (!memory) return null;
        patch.memory = memory;
        break;
      }
      // --- keybindings ---：整张覆盖表一起换，空表是全部重置
      case 'keybindings': {
        const keybindings = parseKeybindingPatch(value);
        if (!keybindings) return null;
        patch.keybindings = keybindings;
        break;
      }
      // --- language ---
      case 'language':
        if (!isLanguage(value)) return null;
        patch.language = value;
        break;
      // --- context ---
      case 'compactionTimeoutMs':
        if (!isCompactionTimeoutMs(value)) return null;
        patch.compactionTimeoutMs = value;
        break;
      case 'compactionThresholdTokens':
        // undefined 是恢复自动（删掉该字段）
        if (value !== undefined && !isCompactionThresholdTokens(value)) return null;
        patch.compactionThresholdTokens = value;
        break;
      case 'compactionStrategy':
        if (!isCompactionStrategy(value)) return null;
        patch.compactionStrategy = value;
        break;
      // --- appearance ---：undefined 与字体的空串都是恢复默认（删掉该字段）
      case 'uiFontFamily':
      case 'terminalFontFamily': {
        const family = value === undefined ? '' : parseFontFamily(value);
        if (family === null) return null;
        patch[key] = family || undefined;
        break;
      }
      case 'uiFontSize':
        if (value !== undefined && !isUiFontSize(value)) return null;
        patch.uiFontSize = value;
        break;
      case 'terminalFontSize':
        if (value !== undefined && !isTerminalFontSize(value)) return null;
        patch.terminalFontSize = value;
        break;
      case 'uiFontWeight':
      case 'terminalFontWeight':
      case 'terminalFontWeightBold':
        if (value !== undefined && !isFontWeight(value)) return null;
        patch[key] = value;
        break;
      case 'terminalColorScheme':
        if (value !== undefined && !isTerminalColorSchemeId(value)) return null;
        patch.terminalColorScheme = value;
        break;
      default:
        return null;
    }
  }
  return patch;
}

/** 严格收窄可选的布尔开关参数：`undefined` 取默认值；只认 `{ [key]: boolean }`，其余一律 null。 */
function parseFlagInput(raw: unknown, key: string, fallback: boolean): boolean | null {
  if (raw === undefined) return fallback;
  const record = asRecord(raw);
  if (!record || Object.keys(record).some((name) => name !== key)) return null;
  const value = record[key];
  if (value === undefined) return fallback;
  return typeof value === 'boolean' ? value : null;
}

/**
 * `settings:pick-worktrees-root` 入参：无参时 Main 弹目录选择框；`{ reset: true }` 恢复默认位置。
 * 不接收路径。
 */
export function parsePickWorktreesRootInput(raw: unknown): { reset: boolean } | null {
  const reset = parseFlagInput(raw, 'reset', false);
  return reset === null ? null : { reset };
}

/** `settings:worktrees-root-info` 入参：默认统计占用；`{ usage: false }` 只取路径（快）。 */
export function parseWorktreesRootInfoInput(raw: unknown): { usage: boolean } | null {
  const usage = parseFlagInput(raw, 'usage', true);
  return usage === null ? null : { usage };
}

// --- notifications ---

/** 桌面通知（Task 24）。 */
export interface NotificationPreferences {
  /** 总开关 */
  enabled: boolean;
  /** 完成 / 失败只弹主 agent 的：worker 的完成、失败不弹，提问与审批照弹 */
  mainAgentOnly: boolean;
  /** worker 提问、上报，以及任何会话的审批请求 */
  askAndApproval: boolean;
  /** 系统默认提示音 */
  sound: boolean;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: Readonly<NotificationPreferences> = Object.freeze({
  enabled: true,
  mainAgentOnly: true,
  askAndApproval: true,
  sound: true,
});

const NOTIFICATION_KEYS = Object.keys(
  DEFAULT_NOTIFICATION_PREFERENCES
) as (keyof NotificationPreferences)[];

/** 生效的通知设置（副本）：settings.json 里没有这一块时为默认值。 */
export function notificationPreferencesOf(preferences: Preferences): NotificationPreferences {
  return { ...(preferences.notifications ?? DEFAULT_NOTIFICATION_PREFERENCES) };
}

/** 宽松收窄：不是对象时 null；逐项取布尔值，缺失或非法的项用默认值，未知键丢弃。 */
function parseNotificationPreferences(raw: unknown): NotificationPreferences | null {
  const record = asRecord(raw);
  if (!record) return null;
  const parsed = { ...DEFAULT_NOTIFICATION_PREFERENCES };
  for (const key of NOTIFICATION_KEYS) {
    const value = record[key];
    if (typeof value === 'boolean') parsed[key] = value;
  }
  return parsed;
}

/** `settings:update` 里的 notifications：整块替换，所以四项都得是布尔值，有未知键就作废。 */
function parseNotificationPreferencesPatch(raw: unknown): NotificationPreferences | null {
  const record = asRecord(raw);
  if (!record) return null;
  const keys = Object.keys(record);
  if (keys.length !== NOTIFICATION_KEYS.length) return null;
  if (!keys.every((key) => (NOTIFICATION_KEYS as string[]).includes(key))) return null;
  if (!NOTIFICATION_KEYS.every((key) => typeof record[key] === 'boolean')) return null;
  return parseNotificationPreferences(record);
}

// --- watchdog ---

export type WatchdogScope = 'orchestrator' | 'all';

/** 会话守护：主 agent 出错或卡住时自动恢复。 */
export interface WatchdogPreferences {
  /** 总开关 */
  enabled: boolean;
  /** 检测间隔（秒），整数 15–1800 */
  intervalSeconds: number;
  /** 每个会话连续自动恢复的上限，整数 1–50 */
  maxAttempts: number;
  /** 监控范围：主 agent 会话 / 全部直接对话的会话（永远不含派发的 worker） */
  scope: WatchdogScope;
  /** 触发：模型请求失败 */
  onModelError: boolean;
  /** 触发：agent 进程崩溃 / 宿主错误 */
  onCrash: boolean;
  /** 触发：长时间无输出 */
  onStall: boolean;
  /** 无输出多少分钟算卡住，整数 10–240 */
  stallMinutes: number;
}

export const DEFAULT_WATCHDOG_PREFERENCES: Readonly<WatchdogPreferences> = Object.freeze({
  enabled: false,
  intervalSeconds: 60,
  maxAttempts: 10,
  scope: 'orchestrator',
  onModelError: true,
  onCrash: true,
  onStall: false,
  stallMinutes: 30,
});

const WATCHDOG_INT_RANGES = {
  intervalSeconds: [15, 1800],
  maxAttempts: [1, 50],
  stallMinutes: [10, 240],
} as const;
const WATCHDOG_BOOL_KEYS = ['enabled', 'onModelError', 'onCrash', 'onStall'] as const;
const WATCHDOG_KEYS = Object.keys(DEFAULT_WATCHDOG_PREFERENCES);

function isWatchdogInt(key: keyof typeof WATCHDOG_INT_RANGES, value: unknown): value is number {
  const [min, max] = WATCHDOG_INT_RANGES[key];
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
}

function isWatchdogScope(value: unknown): value is WatchdogScope {
  return value === 'orchestrator' || value === 'all';
}

/** 生效的守护设置（副本）：settings.json 里没有这一块时为默认值。 */
export function watchdogPreferencesOf(
  preferences: Pick<Preferences, 'watchdog'>
): WatchdogPreferences {
  return { ...(preferences.watchdog ?? DEFAULT_WATCHDOG_PREFERENCES) };
}

/** 宽松收窄：不是对象时 null；逐项取合法值，缺失或非法的项用默认值，未知键丢弃。 */
function parseWatchdogPreferences(raw: unknown): WatchdogPreferences | null {
  const record = asRecord(raw);
  if (!record) return null;
  const parsed: WatchdogPreferences = { ...DEFAULT_WATCHDOG_PREFERENCES };
  for (const key of WATCHDOG_BOOL_KEYS) {
    const value = record[key];
    if (typeof value === 'boolean') parsed[key] = value;
  }
  for (const key of Object.keys(WATCHDOG_INT_RANGES) as (keyof typeof WATCHDOG_INT_RANGES)[]) {
    const value = record[key];
    if (isWatchdogInt(key, value)) parsed[key] = value;
  }
  if (isWatchdogScope(record.scope)) parsed.scope = record.scope;
  return parsed;
}

/** `settings:update` 里的 watchdog：整块替换，每项都得合法，缺字段或有未知键就作废。 */
function parseWatchdogPreferencesPatch(raw: unknown): WatchdogPreferences | null {
  const record = asRecord(raw);
  if (!record) return null;
  const keys = Object.keys(record);
  if (keys.length !== WATCHDOG_KEYS.length) return null;
  if (!keys.every((key) => WATCHDOG_KEYS.includes(key))) return null;
  if (!WATCHDOG_BOOL_KEYS.every((key) => typeof record[key] === 'boolean')) return null;
  const intKeys = Object.keys(WATCHDOG_INT_RANGES) as (keyof typeof WATCHDOG_INT_RANGES)[];
  if (!intKeys.every((key) => isWatchdogInt(key, record[key]))) return null;
  if (!isWatchdogScope(record.scope)) return null;
  return parseWatchdogPreferences(record);
}

// --- memory ---

/** 项目记忆（§7.15）：跨会话、多 agent 共用的长期记忆。 */
export interface MemoryPreferences {
  /** 总开关：关闭后不注入、不调用工具、不维护，已有数据保留 */
  enabled: boolean;
  /** 多少天没被确认使用就过期，整数 7–365（与 memory.ts 的 MEMORY_EXPIRE_DAYS_* 一致） */
  expireDays: number;
}

export const DEFAULT_MEMORY_PREFERENCES: Readonly<MemoryPreferences> = Object.freeze({
  enabled: true,
  expireDays: 28,
});

const MEMORY_PREF_KEYS = ['enabled', 'expireDays'];

function isMemoryExpireDays(value: unknown): value is number {
  return (
    Number.isInteger(value) &&
    (value as number) >= MEMORY_EXPIRE_DAYS_MIN &&
    (value as number) <= MEMORY_EXPIRE_DAYS_MAX
  );
}

/** 生效的记忆设置（副本）：settings.json 里没有这一块时为默认值。 */
export function memoryPreferencesOf(preferences: Pick<Preferences, 'memory'>): MemoryPreferences {
  return { ...(preferences.memory ?? DEFAULT_MEMORY_PREFERENCES) };
}

/** 宽松收窄：不是对象时 null；逐项取合法值，缺失或非法的项用默认值，未知键丢弃。 */
function parseMemoryPreferences(raw: unknown): MemoryPreferences | null {
  const record = asRecord(raw);
  if (!record) return null;
  return {
    enabled:
      typeof record.enabled === 'boolean' ? record.enabled : DEFAULT_MEMORY_PREFERENCES.enabled,
    expireDays: isMemoryExpireDays(record.expireDays)
      ? record.expireDays
      : DEFAULT_MEMORY_PREFERENCES.expireDays,
  };
}

/** 设置更新整块替换，只接受现行字段。 */
function parseMemoryPreferencesPatch(raw: unknown): MemoryPreferences | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (!Object.keys(record).every((key) => MEMORY_PREF_KEYS.includes(key))) return null;
  if (typeof record.enabled !== 'boolean' || !isMemoryExpireDays(record.expireDays)) return null;
  return { enabled: record.enabled, expireDays: record.expireDays };
}
