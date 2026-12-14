export type FileTypeIconKind =
  | 'ts'
  | 'tsx'
  | 'test'
  | 'js'
  | 'markdown'
  | 'json'
  | 'config'
  | 'style'
  | 'markup'
  | 'image'
  | 'shell'
  | 'python'
  | 'code'
  | 'sheet'
  | 'archive'
  | 'document'
  | 'default';

const SPECIAL_CONFIG_NAMES = new Set([
  'dockerfile',
  'containerfile',
  'makefile',
  '.gitignore',
  '.gitattributes',
  '.npmrc',
  '.nvmrc',
  '.editorconfig',
  '.envrc',
  'biome.json',
]);

/** 常见的备份或示例模板后缀（要求前面仍有主体文件名） */
const BACKUP_OR_TEMPLATE_SUFFIX_RE =
  /\.(?:bak(?:[-_.][a-z0-9_-]+)*|backup(?:[-_.][a-z0-9_-]+)*|old|orig|example|sample|template|dist|default)$/i;

const EXT_KIND: Readonly<Record<string, Exclude<FileTypeIconKind, 'default'>>> = {
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  tsx: 'tsx',
  jsx: 'tsx',
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  md: 'markdown',
  mdx: 'markdown',
  markdown: 'markdown',
  rst: 'markdown',
  txt: 'markdown',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  env: 'config',
  yaml: 'config',
  yml: 'config',
  toml: 'config',
  ini: 'config',
  conf: 'config',
  cfg: 'config',
  properties: 'config',
  dockerfile: 'config',
  css: 'style',
  scss: 'style',
  sass: 'style',
  less: 'style',
  html: 'markup',
  htm: 'markup',
  vue: 'markup',
  svelte: 'markup',
  xml: 'markup',
  svg: 'image',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  ico: 'image',
  avif: 'image',
  bmp: 'image',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  ps1: 'shell',
  bat: 'shell',
  cmd: 'shell',
  py: 'python',
  pyi: 'python',
  rs: 'code',
  go: 'code',
  c: 'code',
  h: 'code',
  cpp: 'code',
  hpp: 'code',
  cc: 'code',
  java: 'code',
  kt: 'code',
  cs: 'code',
  rb: 'code',
  php: 'code',
  swift: 'code',
  dart: 'code',
  lua: 'code',
  sql: 'code',
  csv: 'sheet',
  tsv: 'sheet',
  xls: 'sheet',
  xlsx: 'sheet',
  zip: 'archive',
  tar: 'archive',
  gz: 'archive',
  tgz: 'archive',
  '7z': 'archive',
  rar: 'archive',
  pdf: 'document',
  doc: 'document',
  docx: 'document',
};

/** 提取路径中的文件名（兼容 POSIX 与 Windows 分隔符） */
function extractBaseName(fileName: string): string {
  const norm = fileName.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const slash = norm.lastIndexOf('/');
  return slash >= 0 ? norm.slice(slash + 1) : norm;
}

/**
 * 剥离文件名末尾的备份或模板后缀（如 `.bak`、`.bak-20261214`、`.example` 等），
 * 仅当剥离后前面仍保留非空主体文件名时生效。
 */
export function stripBackupOrTemplateSuffix(fileName: string): string {
  let current = extractBaseName(fileName);
  if (!current) return '';
  while (true) {
    const match = BACKUP_OR_TEMPLATE_SUFFIX_RE.exec(current);
    if (!match || match.index === 0) break;
    current = current.slice(0, match.index);
  }
  return current;
}

function matchesDotenvBaseName(lowerBase: string): boolean {
  return (
    lowerBase === '.env' ||
    lowerBase.startsWith('.env.') ||
    lowerBase.endsWith('.env') ||
    /\.env\.[a-z0-9._-]+$/i.test(lowerBase)
  );
}

/** 判断文件名（含路径或备份/模板后缀）是否为 Dotenv 环境变量文件 */
export function isDotenvFileName(fileName: string): boolean {
  const rawBase = extractBaseName(fileName).toLowerCase();
  if (!rawBase) return false;
  const strippedBase = stripBackupOrTemplateSuffix(rawBase).toLowerCase();
  return matchesDotenvBaseName(rawBase) || matchesDotenvBaseName(strippedBase);
}

function classifyBaseFileName(lower: string): FileTypeIconKind | null {
  if (/\.(?:test|spec)\.[a-z0-9]+$/.test(lower)) return 'test';
  if (
    SPECIAL_CONFIG_NAMES.has(lower) ||
    lower.startsWith('dockerfile.') ||
    isDotenvFileName(lower) ||
    /\.config\.[a-z0-9]+$/.test(lower) ||
    /^tsconfig(?:\..+)?\.json$/.test(lower)
  ) {
    return 'config';
  }

  const dot = lower.lastIndexOf('.');
  if (dot <= 0 || dot === lower.length - 1) return null;
  const ext = lower.slice(dot + 1);
  return EXT_KIND[ext] ?? null;
}

/** 根据文件名与扩展名归类文件图标类型 */
export function classifyFileTypeIcon(fileName: string): FileTypeIconKind {
  const base = extractBaseName(fileName);
  if (!base) return 'default';

  const lower = base.toLowerCase();
  const direct = classifyBaseFileName(lower);
  if (direct) return direct;

  const stripped = stripBackupOrTemplateSuffix(lower).toLowerCase();
  if (stripped && stripped !== lower) {
    return classifyBaseFileName(stripped) ?? 'default';
  }
  return 'default';
}
