import { languages } from '@codemirror/language-data';
import {
  EditorSelection,
  EditorState,
  EditorView,
  type Extension,
  Prec,
} from '@uiw/react-codemirror';
import { describe, expect, it, vi } from 'vitest';
import {
  type DotenvToken,
  type DotenvTokenKind,
  dotenvHighlightExtension,
  findCodeMirrorLanguage,
  isDotenvFileName,
  stripBackupOrTemplateSuffix,
  tokenizeDotenvLine,
} from './dotenvHighlight';

// FileEditor.tsx 依赖 @/i18n/I18nProvider（内部读取 window），Node 测试环境下先置空以免模块加载失败
vi.mock('@/i18n/I18nProvider', () => ({
  useT: () => (key: string) => key,
}));

/** 校验分词结果严格递增、不重叠且区间文本匹配预期 */
function expectTokens(
  line: string,
  expected: ReadonlyArray<readonly [DotenvTokenKind, string]>
): void {
  const tokens: DotenvToken[] = tokenizeDotenvLine(line);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    expect(token.from).toBeGreaterThanOrEqual(0);
    expect(token.to).toBeGreaterThan(token.from);
    expect(token.to).toBeLessThanOrEqual(line.length);
    if (i > 0) {
      expect(token.from).toBeGreaterThanOrEqual(tokens[i - 1].to);
    }
  }
  const actual = tokens.map((token) => [token.kind, line.slice(token.from, token.to)] as const);
  expect(actual).toEqual(expected);
}

describe('stripBackupOrTemplateSuffix', () => {
  it('剥离各类备份和示例模板后缀并保留主体文件名', () => {
    expect(stripBackupOrTemplateSuffix('cloud.env.bak')).toBe('cloud.env');
    expect(stripBackupOrTemplateSuffix('cloud.env.bak-20261214')).toBe('cloud.env');
    expect(stripBackupOrTemplateSuffix('cloud.env.bak_prod')).toBe('cloud.env');
    expect(stripBackupOrTemplateSuffix('cloud.env.bak.1')).toBe('cloud.env');
    expect(stripBackupOrTemplateSuffix('cloud.local.yaml.bak-20261214')).toBe('cloud.local.yaml');
    expect(stripBackupOrTemplateSuffix('app.json.backup')).toBe('app.json');
    expect(stripBackupOrTemplateSuffix('nginx.conf.old')).toBe('nginx.conf');
    expect(stripBackupOrTemplateSuffix('nginx.conf.orig')).toBe('nginx.conf');
    expect(stripBackupOrTemplateSuffix('.env.example')).toBe('.env');
    expect(stripBackupOrTemplateSuffix('config.toml.sample')).toBe('config.toml');
    expect(stripBackupOrTemplateSuffix('settings.json.template')).toBe('settings.json');
    expect(stripBackupOrTemplateSuffix('docker-compose.yml.dist')).toBe('docker-compose.yml');
    expect(stripBackupOrTemplateSuffix('redis.conf.default')).toBe('redis.conf');
    expect(stripBackupOrTemplateSuffix('cloud.env.example.bak-20261214')).toBe('cloud.env');
    expect(stripBackupOrTemplateSuffix('dir/sub/Dockerfile.bak-20261214')).toBe('Dockerfile');
  });

  it('无主体文件名或无匹配后缀时保持不变', () => {
    expect(stripBackupOrTemplateSuffix('.bak')).toBe('.bak');
    expect(stripBackupOrTemplateSuffix('.bak-20261214')).toBe('.bak-20261214');
    expect(stripBackupOrTemplateSuffix('.example')).toBe('.example');
    expect(stripBackupOrTemplateSuffix('cloud.env')).toBe('cloud.env');
    expect(stripBackupOrTemplateSuffix('')).toBe('');
  });
});

describe('isDotenvFileName', () => {
  it('识别标准、带前缀、带环境或备份后缀的 Dotenv 文件', () => {
    expect(isDotenvFileName('.env')).toBe(true);
    expect(isDotenvFileName('.env.local')).toBe(true);
    expect(isDotenvFileName('.env.production')).toBe(true);
    expect(isDotenvFileName('.env.example')).toBe(true);
    expect(isDotenvFileName('cloud.env')).toBe(true);
    expect(isDotenvFileName('business.env')).toBe(true);
    expect(isDotenvFileName('demo-accounts.env')).toBe(true);
    expect(isDotenvFileName('cloud.env.local')).toBe(true);
    expect(isDotenvFileName('cloud.env.bak-20261214')).toBe(true);
    expect(isDotenvFileName(String.raw`D:\deploy\cloud.env.bak-20261214`)).toBe(true);
  });

  it('不误判非 Dotenv 文件', () => {
    expect(isDotenvFileName('env.ts')).toBe(false);
    expect(isDotenvFileName('something.environment')).toBe(false);
    expect(isDotenvFileName('.envrc')).toBe(false);
    expect(isDotenvFileName('cloud.local.yaml')).toBe(false);
    expect(isDotenvFileName('cloud.local.yaml.bak-20261214')).toBe(false);
    expect(isDotenvFileName('')).toBe(false);
  });
});

describe('findCodeMirrorLanguage', () => {
  it('对备份或模板配置文件回退识别底层语言', () => {
    expect(findCodeMirrorLanguage('cloud.local.yaml.bak-20261214', languages)?.name).toBe('YAML');
    expect(findCodeMirrorLanguage('Dockerfile.bak-20261214', languages)?.name).toBe('Dockerfile');
    expect(findCodeMirrorLanguage('settings.json.example', languages)?.name).toBe('JSON');
    expect(findCodeMirrorLanguage('cloud.env.bak-20261214', languages)).toBeUndefined();
  });

  it('覆盖补充的常见开发配置文件扩展名与文件名', () => {
    expect(findCodeMirrorLanguage('tsconfig.jsonc', languages)?.name).toBe('JSON');
    expect(findCodeMirrorLanguage('theme.json5', languages)?.name).toBe('JSON');
    expect(findCodeMirrorLanguage('fynvra.code-workspace', languages)?.name).toBe('JSON');
    expect(findCodeMirrorLanguage('.babelrc', languages)?.name).toBe('JSON');
    expect(findCodeMirrorLanguage('.eslintrc', languages)?.name).toBe('JSON');
    expect(findCodeMirrorLanguage('.prettierrc', languages)?.name).toBe('JSON');

    expect(findCodeMirrorLanguage('redis.conf', languages)?.name).toBe('Properties files');
    expect(findCodeMirrorLanguage('setup.cfg', languages)?.name).toBe('Properties files');
    expect(findCodeMirrorLanguage('.npmrc', languages)?.name).toBe('Properties files');
    expect(findCodeMirrorLanguage('.editorconfig', languages)?.name).toBe('Properties files');
    expect(findCodeMirrorLanguage('.gitconfig', languages)?.name).toBe('Properties files');

    expect(findCodeMirrorLanguage('.bashrc', languages)?.name).toBe('Shell');
    expect(findCodeMirrorLanguage('.zshrc', languages)?.name).toBe('Shell');
    expect(findCodeMirrorLanguage('.bash_profile', languages)?.name).toBe('Shell');
    expect(findCodeMirrorLanguage('.profile', languages)?.name).toBe('Shell');
    expect(findCodeMirrorLanguage('zsh', languages)?.name).toBe('Shell');
    expect(findCodeMirrorLanguage('init.zsh', languages)?.name).toBe('Shell');

    expect(findCodeMirrorLanguage('Dockerfile.prod', languages)?.name).toBe('Dockerfile');
    expect(findCodeMirrorLanguage('app.dockerfile', languages)?.name).toBe('Dockerfile');
    expect(findCodeMirrorLanguage('Containerfile', languages)?.name).toBe('Dockerfile');
    expect(findCodeMirrorLanguage('nginx.conf', languages)?.name).toBe('Nginx');
  });
});

describe('tokenizeDotenvLine', () => {
  it('处理空行、纯空白行与整行注释', () => {
    expectTokens('', []);
    expectTokens('   \t  ', []);
    expectTokens('# top level comment', [['comment', '# top level comment']]);
    expectTokens('   # indented comment', [['comment', '# indented comment']]);
  });

  it('识别 export 关键字、变量名与等号操作符', () => {
    expectTokens('export COMPOSE_PROJECT_NAME=fynvra', [
      ['keyword', 'export'],
      ['key', 'COMPOSE_PROJECT_NAME'],
      ['operator', '='],
      ['value', 'fynvra'],
    ]);
    expectTokens('export_mode=true', [
      ['key', 'export_mode'],
      ['operator', '='],
      ['boolean', 'true'],
    ]);
    expectTokens('export=1', [
      ['key', 'export'],
      ['operator', '='],
      ['number', '1'],
    ]);
    expectTokens('spring.datasource-url=jdbc:mysql://127.0.0.1:3306/db?a=1', [
      ['key', 'spring.datasource-url'],
      ['operator', '='],
      ['value', 'jdbc:mysql://127.0.0.1:3306/db?a=1'],
    ]);
  });

  it('区分单引号（不解析插值）与双引号（解析插值与转义）', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 测试 Dotenv 单引号字面量插值文本
    expectTokens("SECRET='${RAW_DOLLAR} # keep' # trailing", [
      ['key', 'SECRET'],
      ['operator', '='],
      // biome-ignore lint/suspicious/noTemplateCurlyInString: 测试 Dotenv 单引号字面量插值文本
      ['string', "'${RAW_DOLLAR} # keep'"],
      ['comment', '# trailing'],
    ]);

    // biome-ignore lint/suspicious/noTemplateCurlyInString: 测试 Dotenv 双引号插值语法文本
    expectTokens('API_URL="https://${HOST}:${PORT:-8080}/$STAGE" # endpoint', [
      ['key', 'API_URL'],
      ['operator', '='],
      ['string', '"https://'],
      // biome-ignore lint/suspicious/noTemplateCurlyInString: 测试 Dotenv 插值 Token 文本
      ['interpolation', '${HOST}'],
      ['string', ':'],
      // biome-ignore lint/suspicious/noTemplateCurlyInString: 测试 Dotenv 插值 Token 文本
      ['interpolation', '${PORT:-8080}'],
      ['string', '/'],
      ['interpolation', '$STAGE'],
      ['string', '"'],
      ['comment', '# endpoint'],
    ]);

    expectTokens(String.raw`ESCAPED="quote \" and \$NOT_VAR # literal"`, [
      ['key', 'ESCAPED'],
      ['operator', '='],
      ['string', String.raw`"quote \" and \$NOT_VAR # literal"`],
    ]);

    expectTokens('EMPTY=""', [
      ['key', 'EMPTY'],
      ['operator', '='],
      ['string', '""'],
    ]);
  });

  it('识别布尔值、数字、普通配置值与未引号插值', () => {
    expectTokens('ENABLED=true', [
      ['key', 'ENABLED'],
      ['operator', '='],
      ['boolean', 'true'],
    ]);
    expectTokens('LEGACY=FALSE', [
      ['key', 'LEGACY'],
      ['operator', '='],
      ['boolean', 'FALSE'],
    ]);
    expectTokens('FALLBACK=null', [
      ['key', 'FALLBACK'],
      ['operator', '='],
      ['boolean', 'null'],
    ]);
    expectTokens('PORT=8080 # http port', [
      ['key', 'PORT'],
      ['operator', '='],
      ['number', '8080'],
      ['comment', '# http port'],
    ]);
    expectTokens('RATIO=0.5', [
      ['key', 'RATIO'],
      ['operator', '='],
      ['number', '0.5'],
    ]);
    expectTokens('INTERSTACK_BIND_IP=127.0.0.1', [
      ['key', 'INTERSTACK_BIND_IP'],
      ['operator', '='],
      ['value', '127.0.0.1'],
    ]);
    expectTokens('PATH=/usr/local/bin:$PATH', [
      ['key', 'PATH'],
      ['operator', '='],
      ['value', '/usr/local/bin:'],
      ['interpolation', '$PATH'],
    ]);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 测试未加引号值中的花括号插值文本
    expectTokens('BASE_URL=http://${HOST}:${PORT}/v1', [
      ['key', 'BASE_URL'],
      ['operator', '='],
      ['value', 'http://'],
      // biome-ignore lint/suspicious/noTemplateCurlyInString: 测试未加引号值中的花括号插值文本
      ['interpolation', '${HOST}'],
      ['value', ':'],
      // biome-ignore lint/suspicious/noTemplateCurlyInString: 测试未加引号值中的花括号插值文本
      ['interpolation', '${PORT}'],
      ['value', '/v1'],
    ]);
  });

  it('仅在空白后的 # 才识别为行内注释，避免误伤 URL 锚点与密码', () => {
    expectTokens('DOCS_URL=https://example.com/guide#section', [
      ['key', 'DOCS_URL'],
      ['operator', '='],
      ['value', 'https://example.com/guide#section'],
    ]);
    expectTokens('DB_PASS=p@ss#word123 # inline note', [
      ['key', 'DB_PASS'],
      ['operator', '='],
      ['value', 'p@ss#word123'],
      ['comment', '# inline note'],
    ]);
    expectTokens('HASH_START=#literal', [
      ['key', 'HASH_START'],
      ['operator', '='],
      ['value', '#literal'],
    ]);
    expectTokens('EMPTY_WITH_COMMENT= # only comment', [
      ['key', 'EMPTY_WITH_COMMENT'],
      ['operator', '='],
      ['comment', '# only comment'],
    ]);
    expectTokens('EMPTY_VAL=', [
      ['key', 'EMPTY_VAL'],
      ['operator', '='],
    ]);
  });
});

describe('dotenvHighlightExtension', () => {
  it('可无副作用地挂载到 CodeMirror EditorState', () => {
    const state = EditorState.create({
      doc: '# comment\nexport PORT=8080\n',
      extensions: [dotenvHighlightExtension],
    });
    expect(state.doc.lines).toBe(3);
  });
});

/** 将主题扩展挂载到 EditorState 并提取编译后的 CSS 规则文本 */
function collectThemeRules(extension: Extension): string {
  const state = EditorState.create({
    doc: 'DB_HOST=localhost\n',
    extensions: [extension],
  });
  return state
    .facet(EditorView.styleModule)
    .map((mod) => mod.getRules())
    .join('\n');
}

describe('EDITOR_THEME 选区与当前行透明度规则', () => {
  it('拆分 .cm-activeLine 与 .cm-activeLineGutter，避免不透明实色遮挡选区层', async () => {
    // tsconfig.node.json 未配置 DOM/JSX 与 @/* 别名，通过 vi.importActual 在运行时加载组件模块
    const { EDITOR_THEME } = await vi.importActual<{ EDITOR_THEME: Extension }>('./FileEditor');
    const rules = collectThemeRules(EDITOR_THEME);

    expect(rules).toMatch(/\.cm-activeLineGutter\s*\{[^}]*background-color:\s*var\(--accent\)/);
    expect(rules).not.toMatch(/\.cm-activeLine(?!Gutter)[^}]*var\(--accent\)/);
    expect(rules).toMatch(
      /\.cm-activeLine\s*\{[^}]*background-color:\s*rgba\(113,\s*113,\s*122,\s*0\.08\)/
    );
    expect(rules).toMatch(
      /\.dark\s+\.[^\s]+\s+\.cm-activeLine\s*\{[^}]*background-color:\s*rgba\(161,\s*161,\s*170,\s*0\.10?\)/
    );
  });

  it('在明暗主题下均显式配置聚焦/失焦选区背景与同词高亮，且不覆盖原生 ::selection', async () => {
    const { EDITOR_THEME } = await vi.importActual<{ EDITOR_THEME: Extension }>('./FileEditor');
    const rules = collectThemeRules(EDITOR_THEME);

    expect(rules).not.toContain('::selection');
    // 浅色失焦与聚焦选区高亮
    expect(rules).toMatch(
      /\.cm-selectionBackground\s*\{[^}]*background-color:\s*rgba\(9,\s*105,\s*218,\s*0\.16\)/
    );
    expect(rules).toMatch(
      /\.cm-focused\s*>\s*\.cm-scroller\s*>\s*\.cm-selectionLayer\s+\.cm-selectionBackground\s*\{[^}]*background-color:\s*rgba\(9,\s*105,\s*218,\s*0\.26\)/
    );
    // 深色失焦与聚焦选区高亮
    expect(rules).toMatch(
      /\.dark\s+\.[^\s]+\s+\.cm-selectionBackground\s*\{[^}]*background-color:\s*rgba\(56,\s*139,\s*253,\s*0\.22\)/
    );
    expect(rules).toMatch(
      /\.dark\s+\.[^\s]+\.cm-focused\s*>\s*\.cm-scroller\s*>\s*\.cm-selectionLayer\s+\.cm-selectionBackground\s*\{[^}]*background-color:\s*rgba\(56,\s*139,\s*253,\s*0\.36\)/
    );
    // 同词自动高亮
    expect(rules).toMatch(
      /\.cm-selectionMatch\s*\{[^}]*background-color:\s*rgba\(9,\s*105,\s*218,\s*0\.12\)/
    );
    expect(rules).toMatch(
      /\.dark\s+\.[^\s]+\s+\.cm-selectionMatch\s*\{[^}]*background-color:\s*rgba\(56,\s*139,\s*253,\s*0\.18\)/
    );
    expect(rules).toMatch(
      /\.dark\s+\.[^\s]+\s+\.cm-searchMatch\s+\.cm-selectionMatch[^{]*\{[^}]*background-color:\s*transparent/
    );
  });

  it('与 dotenvHighlightExtension 组合挂载到 EditorState 时选区状态正常', async () => {
    const { EDITOR_THEME } = await vi.importActual<{ EDITOR_THEME: Extension }>('./FileEditor');
    const doc = 'API_KEY="secret-token"\nPORT=8080\n';
    const from = doc.indexOf('secret-token');
    const to = from + 'secret-token'.length;

    const state = EditorState.create({
      doc,
      selection: EditorSelection.single(from, to),
      extensions: [Prec.highest(EDITOR_THEME), dotenvHighlightExtension],
    });

    expect(state.selection.main.empty).toBe(false);
    expect(state.sliceDoc(state.selection.main.from, state.selection.main.to)).toBe('secret-token');
    expect(state.facet(EditorView.styleModule).length).toBeGreaterThanOrEqual(2);
  });
});
