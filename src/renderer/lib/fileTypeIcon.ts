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
  'makefile',
  '.gitignore',
  '.gitattributes',
  '.npmrc',
  '.nvmrc',
  '.editorconfig',
  'biome.json',
]);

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
  yaml: 'config',
  yml: 'config',
  toml: 'config',
  ini: 'config',
  conf: 'config',
  cfg: 'config',
  properties: 'config',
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

/** 根据文件名与扩展名归类文件图标类型 */
export function classifyFileTypeIcon(fileName: string): FileTypeIconKind {
  const norm = fileName.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const lower = norm.slice(norm.lastIndexOf('/') + 1).toLowerCase();
  if (!lower) return 'default';

  if (/\.(?:test|spec)\.[a-z0-9]+$/.test(lower)) return 'test';
  if (
    SPECIAL_CONFIG_NAMES.has(lower) ||
    lower.startsWith('.env') ||
    /\.config\.[a-z0-9]+$/.test(lower) ||
    /^tsconfig(?:\..+)?\.json$/.test(lower)
  ) {
    return 'config';
  }

  const dot = lower.lastIndexOf('.');
  if (dot <= 0 || dot === lower.length - 1) return 'default';
  const ext = lower.slice(dot + 1);
  return EXT_KIND[ext] ?? 'default';
}
