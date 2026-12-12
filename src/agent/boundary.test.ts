import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const AGENT_DIR = fileURLToPath(new URL('.', import.meta.url));
const ROOT_DIR = resolve(AGENT_DIR, '../..');
const AGENT_RUNTIME_SRC_DIR = join(ROOT_DIR, 'packages', 'agent-runtime', 'src');
// `from '…'`、`import '…'`、`import('…')`、`require('…')`
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
const COMMENTS = /\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm;
// 匹配整条纯类型导入/导出语句（如 `import type ... from '...'`、`export type ... from '...'`）
const TYPE_ONLY_STMT =
  /\b(?:import|export)\s+type\s+(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\}|[\w$]+)\s+from\s*['"][^'"]+['"]\s*;?/g;
// 匹配具名导入/导出块，用于进一步检查花括号内是否全部带有 `type` 修饰
const NAMED_FROM_STMT = /\b(?:import|export)\s*\{([^}]*)\}\s*from\s*['"][^'"]+['"]\s*;?/g;

/**
 * worker 进程允许的依赖：agent-runtime、core、src/shared、Node 内置，
 * 以及 agent-runtime 不导出的 pi SDK 入口（ModelRuntime / SessionManager / 类型）。不允许 electron。
 */
const ALLOWED = [
  /^\./,
  /^node:/,
  /^@shared\//,
  /^@fynvra\/(agent-runtime|core)$/,
  /^@earendil-works\/pi-(ai|coding-agent)$/,
  /^@earendil-works\/pi-ai\/providers\/all$/,
];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

/** 剥离源码中的块注释与行注释（保留字符串字面量内的文本），以及纯类型导入/导出语句 */
function stripCommentsAndTypeOnlyImports(source: string): string {
  const withoutComments = source.replace(
    /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\*[\s\S]*?\*\/|\/\/.*$/gm,
    (match, stringLiteral: string | undefined) => (stringLiteral ? match : '')
  );
  return withoutComments
    .replace(TYPE_ONLY_STMT, '')
    .replace(NAMED_FROM_STMT, (match, specifiers: string) => {
      const items = specifiers
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
      // 仅当全部具名项均带 `type` 前缀时才视作纯类型导入/导出并剥离，保留含运行时值的混合导入
      return items.length > 0 && items.every((item) => /^type\s+/.test(item)) ? '' : match;
    });
}

/** 从模块说明符提取第三方裸包名；相对路径、`node:*` 与 `@fynvra/*` 返回 null */
function extractThirdPartyPackageName(specifier: string): string | null {
  if (
    specifier.startsWith('.') ||
    specifier.startsWith('node:') ||
    specifier.startsWith('@fynvra/')
  ) {
    return null;
  }
  if (specifier.startsWith('@')) {
    const [scope, name] = specifier.split('/');
    return scope && name ? `${scope}/${name}` : specifier;
  }
  return specifier.split('/')[0] ?? specifier;
}

describe('src/agent boundary', () => {
  it('worker 源码不 import electron，只用 agent-runtime / core / shared / Node 内置 / pi SDK', () => {
    const offenders = sources(AGENT_DIR).flatMap((file) =>
      [...readFileSync(file, 'utf8').replace(COMMENTS, '').matchAll(SPECIFIER)]
        .map((match) => match[1] ?? '')
        .filter((specifier) => !ALLOWED.some((pattern) => pattern.test(specifier)))
        .map((specifier) => `${relative(AGENT_DIR, file)} → ${specifier}`)
    );
    expect(offenders).toEqual([]);
  });

  it('@fynvra/agent-runtime 的所有第三方运行时依赖均同步声明在根 package.json dependencies 中', () => {
    const rootPkg = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    const rootDependencies = new Set(Object.keys(rootPkg.dependencies ?? {}));

    const missing = sources(AGENT_RUNTIME_SRC_DIR).flatMap((file) => {
      const stripped = stripCommentsAndTypeOnlyImports(readFileSync(file, 'utf8'));
      const seen = new Set<string>();
      const fileMissing: string[] = [];
      for (const match of stripped.matchAll(SPECIFIER)) {
        const pkgName = extractThirdPartyPackageName(match[1] ?? '');
        if (!pkgName || seen.has(pkgName) || rootDependencies.has(pkgName)) continue;
        seen.add(pkgName);
        fileMissing.push(`${relative(AGENT_RUNTIME_SRC_DIR, file)} → ${pkgName}`);
      }
      return fileMissing;
    });

    expect(missing).toEqual([]);
  });
});
