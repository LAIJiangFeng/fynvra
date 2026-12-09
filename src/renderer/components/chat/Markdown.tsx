import {
  Children,
  type CSSProperties,
  isValidElement,
  memo,
  type ReactElement,
  type ReactNode,
  useMemo,
} from 'react';
import ReactMarkdown, { type Components, type ExtraProps, type Options } from 'react-markdown';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema, type Options as SanitizeOptions } from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { cn } from '@/lib/utils';
import { CodeBlock } from './CodeBlock';
import { CharLru } from './highlighter';
import { MermaidBlock } from './MermaidBlock';

export const MARKDOWN_LINK_CLASS =
  'cursor-pointer font-medium text-link underline decoration-link/45 underline-offset-4 transition-colors hover:text-link-hover hover:decoration-link-hover disabled:cursor-wait disabled:opacity-60';

const REMARK_PLUGINS = [remarkGfm];

/**
 * README 的 HTML 白名单：以 GitHub 规则（defaultSchema）为基础。
 * 去掉 source（srcset 会绕过图片控制）；src 额外允许 data:（是否显示由 README 的 img 组件再判断）；
 * 脚本、样式、内嵌框、表单等连内容一起删掉。style 与事件属性不在白名单里，id / name 保留默认前缀。
 */
export const README_SCHEMA: SanitizeOptions = {
  ...defaultSchema,
  tagNames: (defaultSchema.tagNames ?? []).filter((tag) => tag !== 'source'),
  attributes: Object.fromEntries(
    Object.entries(defaultSchema.attributes ?? {}).filter(([tag]) => tag !== 'source')
  ),
  protocols: { ...defaultSchema.protocols, src: ['http', 'https', 'data'] },
  strip: [
    'script',
    'style',
    'iframe',
    'object',
    'embed',
    'form',
    'svg',
    'math',
    'template',
    'noscript',
    'textarea',
    'select',
    'button',
  ],
};
// 顺序不可交换：先解析 HTML，再过滤整棵 HAST
const README_PLUGINS: Options['rehypePlugins'] = [rehypeRaw, [rehypeSanitize, README_SCHEMA]];
/** 已完成消息的渲染结果：虚拟列表把行卸载后再滚回来不用重新解析 Markdown */
const rendered = new CharLru<ReactElement>(1_000_000);

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return '';
}

type CodeElement = ReactElement<{ className?: string; children?: ReactNode }>;

/** HTML 的 align 只映射这三个枚举值，不接收文档中的 CSS。 */
function alignment(node: ExtraProps['node']): CSSProperties | undefined {
  const value = node?.properties.align;
  return value === 'left' || value === 'center' || value === 'right'
    ? { textAlign: value }
    : undefined;
}

/** GFM 表格列对齐给的是 style，HTML 表格给的是 align */
function cellAlignment(
  style: CSSProperties | undefined,
  node: ExtraProps['node']
): CSSProperties | undefined {
  return style?.textAlign ? { textAlign: style.textAlign } : alignment(node);
}

/** 默认不渲染原始 HTML，链接交给系统浏览器（Main 拦截新窗口）。 */
function componentsFor(streaming: boolean): Components {
  return {
    pre({ children }) {
      const code = Children.toArray(children).find(isValidElement) as CodeElement | undefined;
      if (!code) return <pre>{children}</pre>;
      const lang = /language-(\S+)/.exec(code.props.className ?? '')?.[1] ?? '';
      const text = textOf(code.props.children).replace(/\n$/, '');
      // 流式中源码不完整，结束后再出图
      if (lang.toLowerCase() === 'mermaid' && !streaming) return <MermaidBlock code={text} />;
      // 流式中代码还在变，先不高亮，结束后再上色
      return <CodeBlock code={text} lang={lang} highlight={!streaming} />;
    },
    code: ({ className, children }) => (
      <code className={cn('rounded bg-muted px-1.5 py-0.5 font-mono text-[0.85em]', className)}>
        {children}
      </code>
    ),
    a: ({ href, children }) => (
      <a href={href} target="_blank" rel="noreferrer" className={MARKDOWN_LINK_CLASS}>
        {children}
      </a>
    ),
    p: ({ children, node }) => (
      <p style={alignment(node)} className="my-2 leading-7 first:mt-0 last:mb-0">
        {children}
      </p>
    ),
    ul: ({ children }) => <ul className="my-2 list-disc space-y-1 pl-6">{children}</ul>,
    ol: ({ children }) => <ol className="my-2 list-decimal space-y-1 pl-6">{children}</ol>,
    li: ({ children }) => <li className="leading-7">{children}</li>,
    h1: ({ children, node }) => (
      <h1 style={alignment(node)} className="mt-5 mb-3 font-semibold text-xl">
        {children}
      </h1>
    ),
    h2: ({ children, node }) => (
      <h2 style={alignment(node)} className="mt-5 mb-2 font-semibold text-lg">
        {children}
      </h2>
    ),
    h3: ({ children, node }) => (
      <h3 style={alignment(node)} className="mt-4 mb-2 font-semibold text-base">
        {children}
      </h3>
    ),
    h4: ({ children, node }) => (
      <h4 style={alignment(node)} className="mt-3 mb-1.5 font-semibold">
        {children}
      </h4>
    ),
    h5: ({ children, node }) => (
      <h5 style={alignment(node)} className="mt-3 mb-1.5 font-semibold text-sm">
        {children}
      </h5>
    ),
    h6: ({ children, node }) => (
      <h6
        style={alignment(node)}
        className="mt-3 mb-1.5 font-semibold text-muted-foreground text-sm"
      >
        {children}
      </h6>
    ),
    div: ({ children, node }) => <div style={alignment(node)}>{children}</div>,
    sub: ({ children }) => <sub className="text-[0.75em]">{children}</sub>,
    sup: ({ children }) => <sup className="text-[0.75em]">{children}</sup>,
    br: () => <br />,
    details: ({ children, open }) => (
      <details open={open} className="my-2 rounded-md border px-3 py-2">
        {children}
      </details>
    ),
    summary: ({ children }) => <summary className="cursor-pointer font-medium">{children}</summary>,
    blockquote: ({ children }) => (
      <blockquote className="my-3 border-l-2 pl-4 text-muted-foreground">{children}</blockquote>
    ),
    hr: () => <hr className="my-4" />,
    table: ({ children }) => (
      <div className="my-3 overflow-x-auto">
        <table className="w-full border-collapse text-sm">{children}</table>
      </div>
    ),
    th: ({ children, style, node, colSpan, rowSpan }) => (
      <th
        style={cellAlignment(style, node)}
        colSpan={colSpan}
        rowSpan={rowSpan}
        className="border bg-muted/50 px-3 py-1.5 text-left font-medium"
      >
        {children}
      </th>
    ),
    td: ({ children, style, node, colSpan, rowSpan }) => (
      <td
        style={cellAlignment(style, node)}
        colSpan={colSpan}
        rowSpan={rowSpan}
        className="border px-3 py-1.5"
      >
        {children}
      </td>
    ),
  };
}

const STATIC_COMPONENTS = componentsFor(false);
const STREAMING_COMPONENTS = componentsFor(true);

/** GFM Markdown：表格、任务列表、代码块高亮与复制。 */
export const Markdown = memo(function Markdown({
  text,
  streaming = false,
  className,
  remarkPlugins,
  rehypePlugins,
  components,
  urlTransform,
  cacheKey,
  html = false,
}: {
  text: string;
  streaming?: boolean;
  className?: string;
  /** 可选覆盖 Remark 插件列表（如聊天自动文件链接）；省略则使用默认 GFM。 */
  remarkPlugins?: Options['remarkPlugins'];
  /** 文件预览显式提供 raw → sanitize；聊天保持默认解析行为。 */
  rehypePlugins?: Options['rehypePlugins'];
  components?: Components;
  /** 聊天链接可保留原值给受控组件，DOM URL 仍须过滤。 */
  urlTransform?: Options['urlTransform'];
  /**
   * 给了就缓存非流式的渲染结果（另加 text）。调用方要保证：同一个 key
   * 下 components / rehypePlugins / urlTransform 的行为不变。
   */
  cacheKey?: string;
  /** 只有 README 传 true：按 README_SCHEMA 过滤后渲染内嵌 HTML（会取代 rehypePlugins）；聊天保持 false */
  html?: boolean;
}) {
  const renderers = useMemo(
    () => ({ ...(streaming ? STREAMING_COMPONENTS : STATIC_COMPONENTS), ...components }),
    [streaming, components]
  );
  const key =
    !streaming && cacheKey !== undefined
      ? `${html ? 'h' : 't'}${remarkPlugins ? 'r' : ''}\u0000${cacheKey}\u0000${text}`
      : null;
  let content = key ? rendered.get(key) : undefined;
  if (!content) {
    // react-markdown 是同步、无 hook 的函数，直接调用拿到元素树才能缓存
    content = ReactMarkdown({
      remarkPlugins: remarkPlugins ?? REMARK_PLUGINS,
      rehypePlugins: html ? README_PLUGINS : rehypePlugins,
      components: renderers,
      urlTransform,
      children: text,
    });
    if (key) rendered.set(key, content);
  }
  return <div className={cn('min-w-0 break-words text-sm', className)}>{content}</div>;
});
