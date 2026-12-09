import {
  File,
  FileArchive,
  FileCode,
  FileCog,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  type LucideIcon,
} from 'lucide-react';
import { classifyFileTypeIcon, type FileTypeIconKind } from '@/lib/fileTypeIcon';
import { cn } from '@/lib/utils';

const FILE_TYPE_STYLE: Record<FileTypeIconKind, { icon: LucideIcon; colorClass: string }> = {
  ts: { icon: FileCode, colorClass: 'text-sky-600 dark:text-sky-400' },
  tsx: { icon: FileCode, colorClass: 'text-cyan-600 dark:text-cyan-400' },
  test: { icon: FileCode, colorClass: 'text-emerald-600 dark:text-emerald-400' },
  js: { icon: FileCode, colorClass: 'text-yellow-600 dark:text-yellow-400' },
  markdown: { icon: FileText, colorClass: 'text-amber-600 dark:text-amber-400' },
  json: { icon: FileJson, colorClass: 'text-violet-600 dark:text-violet-400' },
  config: { icon: FileCog, colorClass: 'text-purple-600 dark:text-purple-400' },
  style: { icon: FileCode, colorClass: 'text-pink-600 dark:text-pink-400' },
  markup: { icon: FileCode, colorClass: 'text-orange-600 dark:text-orange-400' },
  image: { icon: FileImage, colorClass: 'text-teal-600 dark:text-teal-400' },
  shell: { icon: FileTerminal, colorClass: 'text-lime-600 dark:text-lime-400' },
  python: { icon: FileCode, colorClass: 'text-blue-600 dark:text-blue-400' },
  code: { icon: FileCode, colorClass: 'text-indigo-600 dark:text-indigo-400' },
  sheet: { icon: FileSpreadsheet, colorClass: 'text-emerald-600 dark:text-emerald-400' },
  archive: { icon: FileArchive, colorClass: 'text-amber-700 dark:text-amber-300' },
  document: { icon: FileText, colorClass: 'text-red-600 dark:text-red-400' },
  default: { icon: File, colorClass: 'text-muted-foreground' },
};

/** 侧栏文件树按文件类型渲染带色彩的图标 */
export function FileTypeIcon({ name, className }: { name: string; className?: string }) {
  const { icon: Icon, colorClass } = FILE_TYPE_STYLE[classifyFileTypeIcon(name)];
  return <Icon aria-hidden="true" className={cn('size-3.5 shrink-0', colorClass, className)} />;
}
