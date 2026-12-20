/**
 * 保护底线：命令里出现这些操作时，任何审批档位都要人确认（allowSession 也不豁免）。
 *
 * 只做规则匹配，宁可多问不可漏问：引号不当作边界（`bash -c "rm -rf x"` 照样命中），
 * 程序名不要求在行首（`sudo` / `xargs` / `find -exec` 等包装后面照样命中）。
 * 返回命中的规则名，供审批条与拒绝文本展示。
 */

/** rm 的短选项（GNU / BSD）；不在其中的「短选项串」按 PowerShell 参数处理（如 `-Force`） */
const RM_SHORT_FLAGS = /^-[firdv]+$/i;
/** 递归删除的程序：POSIX rm，以及 PowerShell 里 Remove-Item 的别名 */
const RECURSIVE_DELETE = new Set(['rm', 'remove-item', 'ri', 'del', 'erase', 'rd', 'rmdir']);
/** cmd 的 `/s` 递归删除 */
const CMD_DELETE = new Set(['del', 'erase', 'rd', 'rmdir']);
const PACKAGE_MANAGERS = new Set([
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'deno',
  'jsr',
  'cargo',
  'poetry',
  'uv',
  'hatch',
  'flit',
  'pdm',
]);
/** 后面紧跟的是子命令而不是程序（`git rm -r --cached`、`pnpm rm -r`、`docker rm -f`） */
const SUBCOMMAND_HOSTS = new Set([
  'git',
  'docker',
  'podman',
  'kubectl',
  'gh',
  'hg',
  'svn',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'cargo',
]);
/** 取一个独立参数的 git 全局选项 */
const GIT_OPTIONS_WITH_VALUE = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--exec-path',
]);

/** 命中的保护底线规则名；没有命中返回 undefined */
export function protectedAction(command: string): string | undefined {
  for (const words of segments(command)) {
    const hit = matchSegment(words, words.map(programName), matchGit);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * 群会话（group 档位）一律拒绝的破坏性命令：递归删除、`git clean`（试运行除外）、`git reset --hard`、发布包、
 * 强制推送与删除远端分支、用 git 配置或别名改写 push 的行为。普通 `git push` 不算。
 * 分段同 {@link protectedAction}，另外先去掉引号、cmd 的 `^` 与 PowerShell 的反引号转义，选项与 refspec 里的反斜杠
 * 也去掉（bash 转义：`--f\orce`、`\+main`），程序名两种都认（只用于分析）。
 */
export function groupForbiddenAction(command: string): string | undefined {
  if (GIT_CONFIG_ENV.test(command.replace(/[\^`"'\\]/g, ''))) return 'GIT_CONFIG_* environment';
  for (const words of segments(command, true)) {
    const plain = words.map((word) => word.replace(/\\/g, ''));
    const hit = matchSegment(plain, words.map(groupProgramName), matchGroupGit);
    if (hit) return hit;
  }
  return undefined;
}

/** 用环境变量注入 git 配置（可改写 push 行为）：bash 的 `VAR=… cmd`、PowerShell 的 `$env:VAR=…` 都拦 */
const GIT_CONFIG_ENV = /GIT_CONFIG_(COUNT|PARAMETERS|KEY_|VALUE_)/i;

/**
 * group 档位用：把一条 shell 命令按顺序拆成步骤，由调用方按有效 cwd 解析路径：
 * - cd：切换目录（`unknown` 表示去处算不出，如 popd、`cd -`）；
 * - write：删除 / 移动 / 复制 / 写文件类命令的目标与重定向目标；
 * - search：搜索 / 列目录 / 读文件类程序的参数（都按路径处理）；
 * - word：其余的词；`text` 表示是说明文字（git 的 `-m`、gh 的 `--title` / `--body` 等的取值，含同在引号里的后续词）或 grep 类的搜索模式，
 *   不按文件名规则判。
 * 启发式：分段与 {@link groupForbiddenAction} 相同，引号里的空格也切词。同一段里的 cd 在该段的词之后生效。
 */
export type ShellStep =
  | { kind: 'cd'; target: string | undefined; unknown?: true }
  | { kind: 'write'; target: string | undefined }
  | { kind: 'search'; word: string; pattern?: true }
  | { kind: 'word'; word: string; text?: true };

/** 删除类（含 PowerShell 别名） */
const DELETE_PROGRAMS = new Set([
  'rm',
  'rmdir',
  'unlink',
  'del',
  'erase',
  'rd',
  'remove-item',
  'ri',
  'clear-content',
  'clc',
]);
/** 移动 / 改名类（含 PowerShell 别名） */
const MOVE_PROGRAMS = new Set([
  'mv',
  'move',
  'mi',
  'ren',
  'rename',
  'rni',
  'move-item',
  'rename-item',
]);
/** 复制与 tee 类：所有非选项词都是写入目标（从工作区外复制进来也会被拦，宁可多拦） */
const COPY_PROGRAMS = new Set([
  'cp',
  'copy',
  'copy-item',
  'cpi',
  'xcopy',
  'robocopy',
  'tee',
  'tee-object',
]);
/** 写文件的 cmdlet：第一个位置参数与路径参数是目标；第二个位置参数是 Value / Encoding，不是路径 */
const CONTENT_PROGRAMS = new Set(['out-file', 'set-content', 'add-content', 'sc', 'ac']);
/** 新建文件 / 目录：所有非选项词与 `-Path` 的值都是写入目标 */
const NEW_ITEM_PROGRAMS = new Set(['new-item', 'ni']);
/**
 * 输出类参数：程序 → 取值是写入目标的选项。`-x` 是 POSIX 短选项（可连写、可紧跟取值：`-sSo x`、`-ox`），
 * `--x` 是长选项（可缩写、可写成 `--x=值`），其余按 PowerShell 参数（不分大小写、至少 4 个字母的缩写、可写成 `-X:值`）
 */
const OUTPUT_OPTIONS = new Map<string, readonly string[]>([
  ['curl', ['-o', '--output']],
  ['wget', ['-O', '--output-document']],
  ['tar', ['-C', '--directory']],
  ['invoke-webrequest', ['-OutFile']],
  ['iwr', ['-OutFile']],
  ['invoke-restmethod', ['-OutFile']],
  ['irm', ['-OutFile']],
]);
/** 原地修改：带这个选项时，除脚本外的非选项词都是写入目标 */
const IN_PLACE_OPTIONS = new Map<string, RegExp>([
  ['sed', /^-[a-zA-Z]*i|^--in-place/],
  ['perl', /^-[a-zA-Z]*i/],
]);
/** sed / perl 用选项给出脚本（`-e 脚本`、`-f 文件`、`-ne`）：之后的位置参数全是文件 */
const SCRIPT_OPTION = /^(-[a-zA-Z]*[ef]|--expression|--file)$/;
/** 第一个位置参数是搜索模式（没用 -e / -f / -Pattern 等给出时），不按文件名规则判 */
const GREP_PROGRAMS = new Set([
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'ag',
  'ack',
  'findstr',
  'select-string',
  'sls',
]);
const PATTERN_OPTION = /^(-[a-zA-Z]*[ef]|--regexp|--file|-pattern)(=|:|$)/i;
/** 取值是说明文字的选项（可连写 `-mxxx` / `--message=xxx`）；按程序区分：`cp -t`、`git commit -t` 的取值是路径 */
const PROSE_OPTIONS = new Map<string, RegExp>([
  ['git', /^(?:-m|--message(?==|$))/],
  ['gh', /^(?:-[tb]|--(?:title|body)(?==|$))/],
]);
const CD_PROGRAMS = new Set([
  'cd',
  'chdir',
  'pushd',
  'popd',
  'set-location',
  'sl',
  'push-location',
  'pop-location',
]);
/** 搜索 / 列目录 / 读文件 / 打包类：参数一律按路径检查 */
const SEARCH_PROGRAMS = new Set([
  'rg',
  'grep',
  'egrep',
  'fgrep',
  'ag',
  'ack',
  'findstr',
  'find',
  'fd',
  'ls',
  'dir',
  'tree',
  'du',
  'get-childitem',
  'gci',
  'select-string',
  'sls',
  'cat',
  'type',
  'gc',
  'get-content',
  'more',
  'less',
  'head',
  'tail',
  'tar',
  'zip',
  '7z',
  'compress-archive',
]);
/** 写文件 cmdlet 里取值、但值不是路径的参数 */
const VALUE_PARAMETERS = ['value', 'encoding', 'inputobject', 'width'];
/** 写文件 cmdlet 的其他参数（含通用参数）：只用来判断缩写是否有歧义，有歧义时不吃掉后一个词 */
const OTHER_PARAMETERS = [
  'path',
  'literalpath',
  'filepath',
  'pspath',
  'lp',
  'force',
  'nonewline',
  'append',
  'noclobber',
  'passthru',
  'whatif',
  'confirm',
  'asbytestream',
  'verbose',
  'debug',
  'erroraction',
  'warningaction',
  'informationaction',
  'errorvariable',
  'warningvariable',
  'informationvariable',
  'outvariable',
  'outbuffer',
  'pipelinevariable',
  'filter',
  'include',
  'exclude',
  'credential',
  'stream',
  'delimiter',
];
/** cmd 的开关（`/s`、`/q/s`、`/a:h`），不是路径 */
const CMD_SWITCH = /^(\/[a-z?](:\S*)?)+$/i;
const CMD_PROGRAMS = new Set([
  'del',
  'erase',
  'rd',
  'rmdir',
  'move',
  'ren',
  'rename',
  'copy',
  'xcopy',
  'robocopy',
  'cd',
  'chdir',
  'pushd',
]);

export function shellSteps(command: string): ShellStep[] {
  const steps: ShellStep[] = [];
  // 句柄重定向（2>&1、*>&1、>&-）去掉；`&>`、`>&file`、`>|` 都是写文件
  const prepared = command.replace(/[\d*]*>&(\d+|-)/g, ' ').replace(/&>>?|>&|>\|/g, ' > ');
  const parsed = splitSegments(prepared, true);
  // 有转义（`\`、反引号、`$'`）或某段引号没配平时引号跟踪不可信：说明文字不往后接，只认选项后紧跟的一个词
  const strict = /[\\`]|\$'/.test(prepared) || parsed.some((segment) => !segment.balanced);
  for (const { words: raw, joined: rawJoined, ticked: rawTicked, isolated } of parsed) {
    const words: string[] = [];
    const joined: boolean[] = [];
    // 原词带反引号（可能是命令替换），不能算说明文字或搜索模式
    const ticked: boolean[] = [];
    for (let index = 0; index < raw.length; index++) {
      const word = raw[index] as string;
      const inQuote = !strict && rawJoined[index] === true;
      const tick = rawTicked[index] === true;
      const at = word.indexOf('>');
      if (at < 0) {
        // PowerShell / cmd 的 cd..、cd\：拆成 cd 加去处
        const cd = word.match(/^(cd|chdir)([.\\/].*)$/i);
        if (cd) {
          words.push(cd[1] as string, cd[2] as string);
          joined.push(inQuote, false);
          ticked.push(tick, tick);
        } else {
          words.push(word);
          joined.push(inQuote);
          ticked.push(tick);
        }
        continue;
      }
      const before = word.slice(0, at);
      if (before !== '' && !/^[\d*]+$/.test(before)) {
        words.push(before);
        joined.push(inQuote);
        ticked.push(tick);
      }
      let target: string | undefined = word.slice(at).replace(/^>+/, '');
      if (target === '') target = raw[++index];
      // 没有目标的 > 不算写入（shell 会报语法错）：提交说明里的 <a@b>、Promise<void>、-->
      if (target === undefined) continue;
      steps.push({ kind: 'write', target }, { kind: 'word', word: target });
    }
    let cd: ShellStep | undefined;
    const subcommands = new Set<number>();
    // 本段里是说明文字或搜索模式的词的下标（按段标记，免得把后一段的词算进前一段的说明）
    const texts = new Set<number>();
    // 段首程序（第一个非空词）：只有它的说明选项与搜索模式算数，别的程序参数里的 git / grep 不算
    const head = words.findIndex((word) => word !== '');
    for (const [index, word] of words.entries()) {
      // 空词（`""`、`^`）只占位置，不生成步骤
      if (word === '') continue;
      steps.push(texts.has(index) ? { kind: 'word', word, text: true } : { kind: 'word', word });
      if (subcommands.has(index)) continue;
      const program = groupProgramName(word);
      const rest = words.slice(index + 1);
      if (index === head) {
        const at = index + 1;
        for (const i of textIndexes(program, rest, joined.slice(at), ticked.slice(at))) {
          texts.add(at + i);
        }
      }
      if (program === 'git') {
        const at = gitSubcommandIndex(rest);
        if (at >= 0) subcommands.add(index + 1 + at);
        steps.push(...gitTargets(rest, at));
      } else if (SUBCOMMAND_HOSTS.has(program)) {
        subcommands.add(index + 1);
      }
      const isSwitch = (arg: string) => CMD_PROGRAMS.has(program) && CMD_SWITCH.test(arg);
      const removes = DELETE_PROGRAMS.has(program) || MOVE_PROGRAMS.has(program);
      if (CD_PROGRAMS.has(program)) {
        cd = cdStep(program, rest, isSwitch);
      } else if (
        removes ||
        COPY_PROGRAMS.has(program) ||
        CONTENT_PROGRAMS.has(program) ||
        NEW_ITEM_PROGRAMS.has(program)
      ) {
        const targets = writeTargets(CONTENT_PROGRAMS.has(program), rest, isSwitch);
        // 删除 / 移动类在段首或 xargs 之后却没有显式目标：目标来自管道（… | Remove-Item、xargs rm），算不出来
        const piped = index === 0 || words.slice(0, index).some((w) => programName(w) === 'xargs');
        if (removes && piped && targets.length === 0)
          targets.push({ kind: 'write', target: undefined });
        steps.push(...targets);
      } else if (SEARCH_PROGRAMS.has(program)) {
        steps.push(...searchArgs(program, rest));
        if (program === 'find') steps.push(...findTargets(rest));
      }
      const outputs = OUTPUT_OPTIONS.get(program);
      if (outputs) steps.push(...optionTargets(outputs, rest));
      const inPlace = IN_PLACE_OPTIONS.get(program);
      if (inPlace && rest.some((arg) => inPlace.test(arg))) steps.push(...inPlaceTargets(rest));
    }
    if (cd) steps.push(cd);
    // 子 shell（`( … )`、`$( … )`）与管道里的 cd 不改变后续命令的目录：之后的有效 cwd 一律视为未知
    if (cd && isolated) steps.push({ kind: 'cd', target: undefined, unknown: true });
  }
  return steps;
}

/**
 * rest 里不按文件名规则判的词的下标：说明选项的取值（选项后的一个词，或连写的选项词本身），加上与它同在一对引号里的
 * 后续词（`joined`）；引号外的后续词是独立参数（`git stash push -m wip id_rsa`），`--` 之后全按路径。
 * 另有 grep 类程序没用 -e / -f 等给出模式时的第一个位置参数（同 {@link searchArgs}）。带反引号的词（`ticked`）都不算。
 * git 只看子命令之后的词（`-C x`、`-c a=b` 等全局选项不参与）
 */
function textIndexes(
  program: string,
  rest: string[],
  joined: boolean[],
  ticked: boolean[]
): number[] {
  if (GREP_PROGRAMS.has(program) && !rest.some((arg) => PATTERN_OPTION.test(arg))) {
    const at = rest.findIndex((arg) => !arg.startsWith('-'));
    return at < 0 || ticked[at] ? [] : [at];
  }
  const option = PROSE_OPTIONS.get(program);
  if (!option) return [];
  const from = program === 'git' ? gitSubcommandIndex(rest) + 1 : 0;
  if (program === 'git' && from === 0) return [];
  const indexes: number[] = [];
  // value：下一个词是选项的取值；prose：上一个词是说明，引号未闭合时下一个词仍是
  let value = false;
  let prose = false;
  for (let at = from; at < rest.length; at++) {
    const word = rest[at] as string;
    if (!ticked[at] && (value || (prose && joined[at]))) {
      indexes.push(at);
      value = false;
      prose = true;
      continue;
    }
    value = false;
    prose = false;
    if (word === '--') break;
    if (ticked[at]) continue;
    const match = word.startsWith('-') ? option.exec(word) : null;
    if (!match) continue;
    // 连写的取值（`-mxxx`、`--body=xxx`）所在的词本身也是说明
    if (word.length > match[0].length) {
      indexes.push(at);
      prose = true;
    } else value = true;
  }
  return indexes;
}

const toWrites = (targets: Array<string | undefined>): ShellStep[] =>
  targets.map((target) => ({ kind: 'write', target }));

/** git 的 `-C`、`--git-dir`、`--work-tree` 与 `git worktree add <路径>`：都按写入目标检查（须在工作区内） */
function gitTargets(rest: string[], at: number): ShellStep[] {
  const targets: Array<string | undefined> = [];
  const end = at < 0 ? rest.length : at;
  for (let index = 0; index < end; index++) {
    const word = rest[index] as string;
    if (word === '-C' || word === '--git-dir' || word === '--work-tree') {
      targets.push(rest[++index]);
    } else {
      const inline = word.match(/^--(?:git-dir|work-tree)=(.*)$/);
      if (inline) targets.push(inline[1]);
    }
  }
  if (at >= 0 && rest[at] === 'worktree' && rest[at + 1] === 'add') {
    for (let index = at + 2; index < rest.length; index++) {
      const word = rest[index] as string;
      if (/^(-[bB]|--reason)$/.test(word)) index++;
      else if (!word.startsWith('-')) {
        targets.push(word);
        break;
      }
    }
  }
  return toWrites(targets);
}

/** `find … -delete` 与 `find … -exec rm …`：find 的路径参数是写入目标（不带路径时是当前目录） */
function findTargets(rest: string[]): ShellStep[] {
  const deletes = rest.some(
    (word, index) =>
      word === '-delete' ||
      (/^-(exec|execdir|ok|okdir)$/.test(word) &&
        (DELETE_PROGRAMS.has(groupProgramName(rest[index + 1] ?? '')) ||
          MOVE_PROGRAMS.has(groupProgramName(rest[index + 1] ?? ''))))
  );
  if (!deletes) return [];
  const paths: string[] = [];
  for (const word of rest) {
    if (paths.length === 0 && /^-[HLP]$/.test(word)) continue;
    if (word.startsWith('-') || word === '!') break;
    paths.push(word);
  }
  return toWrites(paths.length > 0 ? paths : ['.']);
}

/** 输出类参数的取值（见 {@link OUTPUT_OPTIONS}） */
function optionTargets(options: readonly string[], rest: string[]): ShellStep[] {
  const targets: Array<string | undefined> = [];
  for (let index = 0; index < rest.length; index++) {
    for (const option of options) {
      const value = optionValue(option, rest[index] as string);
      if (value === undefined) continue;
      targets.push(value === '' ? rest[++index] : value);
      break;
    }
  }
  return toWrites(targets);
}

/** arg 是 option 时返回紧跟的取值（'' 表示取值是下一个词），不是返回 undefined */
function optionValue(option: string, arg: string): string | undefined {
  if (option.startsWith('--')) {
    if (!arg.startsWith('--')) return undefined;
    const [name = '', ...value] = arg.slice(2).split('=');
    return name.length >= 2 && option.slice(2).startsWith(name) ? value.join('=') : undefined;
  }
  if (!/^-[^-]/.test(arg)) return undefined;
  if (option.length === 2) {
    for (let at = 1; at < arg.length && /[a-zA-Z]/.test(arg[at] as string); at++) {
      if (arg[at] === option[1]) return arg.slice(at + 1);
    }
    return undefined;
  }
  const [name = '', ...value] = arg.slice(1).split(':');
  const full = option.slice(1).toLowerCase();
  return name.length >= 4 && full.startsWith(name.toLowerCase()) ? value.join(':') : undefined;
}

/** `sed -i` / `perl -i` 的写入目标：脚本之外的所有非选项词 */
function inPlaceTargets(rest: string[]): ShellStep[] {
  const files: string[] = [];
  let script = false;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index] as string;
    if (SCRIPT_OPTION.test(arg)) {
      script = true;
      index++;
    } else if (/^--(expression|file)=/.test(arg)) script = true;
    else if (!arg.startsWith('-')) files.push(arg);
  }
  return toWrites(script ? files : files.slice(1));
}

/** `-Name:值`（PowerShell）与 `--name=值` 的取值；不是这种写法返回 undefined */
function inlineOption(arg: string): { name: string; value: string } | undefined {
  const match = arg.match(/^--?([\w-]+)[:=](.*)$/s);
  return match
    ? { name: (match[1] as string).toLowerCase(), value: match[2] as string }
    : undefined;
}

/** popd / `cd -` / 多个参数等算不出去处时 unknown；cd、Set-Location 不带参数时去家目录 */
function cdStep(program: string, rest: string[], isSwitch: (arg: string) => boolean): ShellStep {
  if (program === 'popd' || program === 'pop-location' || rest.includes('-')) {
    return { kind: 'cd', target: undefined, unknown: true };
  }
  const targets: string[] = [];
  for (const arg of rest) {
    const inline = arg.startsWith('-') ? inlineOption(arg) : undefined;
    if (inline) targets.push(inline.value);
    else if (!arg.startsWith('-') && !isSwitch(arg)) targets.push(arg);
  }
  if (targets.length === 1) return { kind: 'cd', target: targets[0] };
  if (targets.length === 0 && !program.startsWith('push')) return { kind: 'cd', target: undefined };
  return { kind: 'cd', target: undefined, unknown: true };
}

/**
 * 写入类命令的目标：所有非选项词（`--` 之后全算），以及 `-Path:值` / `--x=值` 的取值。
 * 不认识的 `-参数` 一律当开关，不吃掉后一个词；写文件 cmdlet 只有 Value 等取值参数会吃掉后一个词
 */
function writeTargets(
  content: boolean,
  rest: string[],
  isSwitch: (arg: string) => boolean
): ShellStep[] {
  const targets: ShellStep[] = [];
  const add = (value: string) => {
    for (const part of value.split(',')) if (part) targets.push({ kind: 'write', target: part });
  };
  let positional = 0;
  let options = true;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index] as string;
    if (options && arg === '--') {
      options = false;
      continue;
    }
    if (options && arg.startsWith('-')) {
      const inline = inlineOption(arg);
      if (inline) {
        if (!(content && isValueParameter(inline.name))) add(inline.value);
      } else if (content && isValueParameter(arg.slice(1).toLowerCase())) {
        index++;
      }
      continue;
    }
    if (options && isSwitch(arg)) continue;
    // 写文件 cmdlet 的第二个起的位置参数绑定到 Value / Encoding
    if (content && positional++ > 0) continue;
    add(arg);
  }
  return targets;
}

/** 名字是且只是 Value 等取值参数的缩写（有歧义时 PowerShell 会报错不执行，按开关处理更保守） */
function isValueParameter(name: string): boolean {
  if (name.length < 2) return false;
  return (
    VALUE_PARAMETERS.some((param) => param.startsWith(name)) &&
    !OTHER_PARAMETERS.some((param) => param.startsWith(name))
  );
}

/** 搜索 / 列目录类程序的参数：开关跳过（不吃值），`-Path:值` 取值，其余都按路径；grep 类的第一个位置参数标成搜索模式 */
function searchArgs(program: string, rest: string[]): ShellStep[] {
  const steps: ShellStep[] = [];
  let pattern = GREP_PROGRAMS.has(program) && !rest.some((arg) => PATTERN_OPTION.test(arg));
  for (const arg of rest) {
    if (arg.startsWith('-')) {
      const inline = inlineOption(arg);
      if (inline) steps.push({ kind: 'search', word: inline.value });
      continue;
    }
    // 空词占掉模式的位置，但不生成步骤
    if (arg !== '')
      steps.push(pattern ? { kind: 'search', word: arg, pattern } : { kind: 'search', word: arg });
    pattern = false;
  }
  return steps;
}

/**
 * group 档位的分隔符：shell 分隔符，以及词两端的花括号（`{ … }` 代码块）；词中间的花括号与词两端不含空白、
 * 带逗号的 `{a,b}` 是 bash 的花括号展开，留在词里（`~/.cod{e,}x`、`{~/.ssh/id_rsa,x}`），由调用方逐片段检查
 */
const GROUP_SEPARATORS =
  /([\r\n;&|()]|(?<![^\s;&|(){}])\{(?![^\s{}]*,[^\s{}]*\})|\{(?![^\s;&|(){}])|(?<![^\s;&|(){}])\}|(?<!\{[^\s{}]*,[^\s{}]*)\}(?![^\s;&|(){}]))/;

function segments(command: string, group = false): string[][] {
  // 空词占位只给 shellSteps 定位说明 / 模式用，规则匹配不看
  return splitSegments(command, group).map((segment) =>
    segment.words.filter((word) => word !== '')
  );
}

/**
 * 按 shell 分隔符切成简单命令，再按空白切词并去掉两端引号；续行先接上。
 * `group` 时反引号不当分隔符，而是和 `^`、所有引号一起从词里去掉（转义符与引号拼接：`"g"it`、`--fo''rce`），
 * `${NAME}` 先改写成 `$NAME`（免得被花括号切开）；`isolated` 表示这段在 `( … )` 里或挨着管道 `|`；
 * `joined` 表示这个词与前一个词同在一对引号里（引号里的空格也切词，说明文字靠它定界）；
 * `group` 时去掉引号与转义后为空的词保留成空串占位（`grep "" .env` 里 `.env` 不能顶到模式的位置），
 * `ticked` 表示原词带反引号，`balanced` 表示这段的引号配平
 */
function splitSegments(
  command: string,
  group: boolean
): Array<{
  words: string[];
  joined: boolean[];
  ticked: boolean[];
  isolated: boolean;
  balanced: boolean;
}> {
  let text = command.replace(/[`\\]\r?\n/g, ' ');
  if (group) text = text.replace(/\$\{((?:env:)?\w+)\}/gi, '$$$1');
  // 带捕获组切分：偶数下标是段，奇数下标是分隔符
  const parts = text.split(group ? GROUP_SEPARATORS : /([\r\n;&|(){}`])/);
  const result: ReturnType<typeof splitSegments> = [];
  let depth = 0;
  for (let index = 0; index < parts.length; index += 2) {
    const words: string[] = [];
    const joined: boolean[] = [];
    const ticked: boolean[] = [];
    let open: string | undefined;
    for (const raw of (parts[index] as string).split(/\s+/)) {
      const inQuote = open !== undefined;
      for (const char of raw) {
        if (open === undefined) {
          if (char === '"' || char === "'") open = char;
        } else if (char === open) open = undefined;
      }
      const word = group ? raw.replace(/[\^`"']/g, '') : raw.replace(/^["']+|["']+$/g, '');
      if (word === '' && !(group && raw !== '')) continue;
      words.push(word);
      joined.push(inQuote);
      ticked.push(raw.includes('`'));
    }
    const after = parts[index + 1];
    if (words.length > 0) {
      const isolated = depth > 0 || parts[index - 1] === '|' || after === '|';
      result.push({ words, joined, ticked, isolated, balanced: open === undefined });
    }
    if (after === '(') depth++;
    else if (after === ')') depth = Math.max(0, depth - 1);
  }
  return result;
}

function matchSegment(
  words: string[],
  programs: string[],
  gitRule: (rest: string[], at: number) => string | undefined
): string | undefined {
  const subcommands = new Set<number>();
  for (let index = 0; index < words.length; index++) {
    if (subcommands.has(index)) continue;
    const program = programs[index] as string;
    const rest = words.slice(index + 1);
    if (program === 'git') {
      const at = gitSubcommandIndex(rest);
      if (at >= 0) subcommands.add(index + 1 + at);
      const hit = gitRule(rest, at);
      if (hit) return hit;
    } else if (SUBCOMMAND_HOSTS.has(program)) {
      subcommands.add(index + 1);
    }
    const hit = matchDelete(program, rest) ?? matchPublish(program, rest);
    if (hit) return hit;
  }
  return undefined;
}

/** `/usr/bin/git`、`C:\…\git.exe`、`Microsoft.PowerShell.Management\Remove-Item` → 小写的程序名 */
function programName(word: string): string {
  const base = word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1);
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
}

/** group 档位认的程序名：去掉反斜杠后是已知程序就取它（bash 转义 `g\it`、`r\m`），否则按原词（`C:\…\git.exe`） */
function groupProgramName(word: string): string {
  const plain = programName(word.replace(/\\/g, ''));
  return KNOWN_PROGRAMS.has(plain) ? plain : programName(word);
}

const KNOWN_PROGRAMS = new Set([
  'git',
  'xargs',
  ...RECURSIVE_DELETE,
  ...PACKAGE_MANAGERS,
  ...SUBCOMMAND_HOSTS,
  ...DELETE_PROGRAMS,
  ...MOVE_PROGRAMS,
  ...COPY_PROGRAMS,
  ...CONTENT_PROGRAMS,
  ...NEW_ITEM_PROGRAMS,
  ...CD_PROGRAMS,
  ...SEARCH_PROGRAMS,
  ...OUTPUT_OPTIONS.keys(),
  ...IN_PLACE_OPTIONS.keys(),
]);

function gitSubcommandIndex(rest: string[]): number {
  for (let index = 0; index < rest.length; index++) {
    const word = rest[index] as string;
    if (!word.startsWith('-')) return index;
    if (GIT_OPTIONS_WITH_VALUE.has(word)) index++;
  }
  return -1;
}

function matchGit(rest: string[], at: number): string | undefined {
  const subcommand = rest[at]?.toLowerCase();
  if (subcommand === 'push') return 'git push';
  if (subcommand === 'reset' && rest.slice(at + 1).some((word) => word === '--hard')) {
    return 'git reset --hard';
  }
  return undefined;
}

/** 能改变 push 行为或定义别名的配置键：`-c` 全局选项与 `git config` 都按它判 */
const GIT_OVERRIDE_KEY = /^(alias|remote|push|include|includeif)\./i;
const GIT_CONFIG_WRITE_KEY = /^(alias|push|include|includeif)\.|^remote\..*\.(push|mirror)$/i;

/**
 * group 档位的 git 规则（默认拒绝、只放行白名单）：push 只拦强推与删远端分支；clean 只放行试运行；
 * reset 拦 `--hard` 及其缩写；拦 `-c alias.* / remote.* / push.*` 与 `git config` 写别名和 push 相关配置
 */
function matchGroupGit(rest: string[], at: number): string | undefined {
  const end = at < 0 ? rest.length : at;
  for (let index = 0; index < end; index++) {
    const word = rest[index] as string;
    let value: string | undefined;
    if (word === '-c' || word === '--config-env') value = rest[++index];
    else if (word.startsWith('--config-env=')) value = word.slice('--config-env='.length);
    else if (/^-c./.test(word)) value = word.slice(2);
    if (value !== undefined && GIT_OVERRIDE_KEY.test(value)) return 'git -c alias / remote / push';
  }
  const subcommand = rest[at]?.toLowerCase();
  const args = rest.slice(at + 1);
  // 任何子命令里的 --mirror（可缩写）：`git remote add --mirror=push` 让之后的普通 push 变成镜像推送
  if (
    args.some(
      (word) => isLongOptionPrefix(word, ['mirror']) && (word.split('=')[0] as string).length >= 4
    )
  ) {
    return 'git --mirror';
  }
  if (subcommand === 'config' && args.some((word) => GIT_CONFIG_WRITE_KEY.test(word))) {
    return 'git config alias / push';
  }
  if (subcommand === 'reset' && args.some((word) => isLongOptionPrefix(word, ['hard']))) {
    return 'git reset --hard';
  }
  if (subcommand === 'clean') return isCleanDryRun(args) ? undefined : 'git clean';
  if (subcommand !== 'push') return undefined;
  for (const word of args) {
    if (
      isLongOptionPrefix(word, FORCE_PUSH_LONG_OPTIONS) ||
      // 短选项可以连写：-f、-d、-uf
      (/^-[a-z0-9]+$/i.test(word) && /[fd]/.test(word)) ||
      // `+main` 强推、`:main` 删除远端分支
      word.startsWith('+') ||
      word.startsWith(':')
    ) {
      return 'git push --force / --delete';
    }
  }
  return undefined;
}

/** git 接受长选项的唯一前缀（`--del` 即 `--delete`）：选项名是这些的前缀就拦，有歧义的缩写 git 自己会报错 */
const FORCE_PUSH_LONG_OPTIONS = [
  'force',
  'force-with-lease',
  'force-if-includes',
  'delete',
  'mirror',
  'prune',
];

function isLongOptionPrefix(word: string, options: readonly string[]): boolean {
  if (!word.startsWith('--')) return false;
  const name = (word.slice(2).split('=')[0] as string).toLowerCase();
  return name !== '' && options.some((option) => option.startsWith(name));
}

/**
 * `git clean` 是不是试运行（白名单）：`--` 之前的选项只能是由 n d f x X q 组成的短选项串，或 `--dry-run` /
 * `--quiet`（可缩写），且至少出现一次 n 或 `--dry-run`。`-e`、`--exclude`、`--no-dry-run`、`-i` 与未知选项都不放行
 */
function isCleanDryRun(args: readonly string[]): boolean {
  let dryRun = false;
  for (const word of args) {
    if (word === '--') break;
    if (!word.startsWith('-')) continue;
    if (/^-[ndfxXq]+$/.test(word)) {
      if (word.includes('n')) dryRun = true;
      continue;
    }
    const name = word.startsWith('--') ? word.slice(2) : '';
    if (name !== '' && 'dry-run'.startsWith(name)) {
      dryRun = true;
      continue;
    }
    if (name !== '' && 'quiet'.startsWith(name)) continue;
    return false;
  }
  return dryRun;
}

function matchDelete(program: string, rest: string[]): string | undefined {
  if (CMD_DELETE.has(program) && rest.some(isCmdRecursiveSwitch)) return 'del /s';
  if (!RECURSIVE_DELETE.has(program) || !rest.some(isRecursiveFlag)) return undefined;
  return program === 'rm' ? 'rm -rf' : 'Remove-Item -Recurse';
}

function matchPublish(program: string, rest: string[]): string | undefined {
  if (!PACKAGE_MANAGERS.has(program)) return undefined;
  return rest.some((word) => word.toLowerCase() === 'publish') ? `${program} publish` : undefined;
}

/** `-r` / `-rf` / `-Rf` / `--recursive`（可缩写），或 PowerShell 的 `-Recurse`（可缩写，可带 `:$true`） */
function isRecursiveFlag(word: string): boolean {
  if (RM_SHORT_FLAGS.test(word)) return /r/i.test(word);
  const lower = word.toLowerCase();
  if (lower.startsWith('--')) return lower.length >= 3 && '--recursive'.startsWith(lower);
  const name = lower.split(':')[0] as string;
  return name.length >= 2 && '-recurse'.startsWith(name);
}

/** cmd 的开关可以连写：`/s`、`/S`、`/q/s` */
function isCmdRecursiveSwitch(word: string): boolean {
  return word.startsWith('/') && word.toLowerCase().split('/').includes('s');
}
