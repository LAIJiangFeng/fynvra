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
    const hit = matchSegment(words, matchGit);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * 群会话（group 档位）一律拒绝的破坏性命令：递归删除、`git clean`（试运行除外）、`git reset --hard`、发布包、
 * 强制推送与删除远端分支、用 git 配置或别名改写 push 的行为。普通 `git push` 不算。
 * 分段同 {@link protectedAction}，另外先去掉 cmd 的 `^` 与 PowerShell 的反引号转义（只用于分析）。
 */
export function groupForbiddenAction(command: string): string | undefined {
  for (const words of segments(command, true)) {
    const hit = matchSegment(words, matchGroupGit);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * group 档位用：把一条 shell 命令按顺序拆成步骤，由调用方按有效 cwd 解析路径：
 * - cd：切换目录（`unknown` 表示去处算不出，如 popd、`cd -`）；
 * - write：删除 / 移动 / 复制 / 写文件类命令的目标与重定向目标；
 * - search：搜索 / 列目录 / 读文件类程序的参数（都按路径处理）；
 * - word：其余的词。
 * 启发式：分段与 {@link groupForbiddenAction} 相同，引号里的空格也切词。同一段里的 cd 在该段的词之后生效。
 */
export type ShellStep =
  | { kind: 'cd'; target: string | undefined; unknown?: true }
  | { kind: 'write'; target: string | undefined }
  | { kind: 'search'; word: string }
  | { kind: 'word'; word: string };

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
  for (const raw of segments(prepared, true)) {
    const words: string[] = [];
    for (let index = 0; index < raw.length; index++) {
      const word = raw[index] as string;
      const at = word.indexOf('>');
      if (at < 0) {
        words.push(word);
        continue;
      }
      const before = word.slice(0, at);
      if (before !== '' && !/^[\d*]+$/.test(before)) words.push(before);
      let target: string | undefined = word.slice(at).replace(/^>+/, '');
      if (target === '') target = raw[++index];
      steps.push({ kind: 'write', target });
      if (target !== undefined) steps.push({ kind: 'word', word: target });
    }
    let cd: ShellStep | undefined;
    const subcommands = new Set<number>();
    for (const [index, word] of words.entries()) {
      steps.push({ kind: 'word', word });
      if (subcommands.has(index)) continue;
      const program = programName(word);
      const rest = words.slice(index + 1);
      if (program === 'git') {
        const at = gitSubcommandIndex(rest);
        if (at >= 0) subcommands.add(index + 1 + at);
      } else if (SUBCOMMAND_HOSTS.has(program)) {
        subcommands.add(index + 1);
      }
      const isSwitch = (arg: string) => CMD_PROGRAMS.has(program) && CMD_SWITCH.test(arg);
      if (CD_PROGRAMS.has(program)) {
        cd = cdStep(program, rest, isSwitch);
      } else if (
        DELETE_PROGRAMS.has(program) ||
        MOVE_PROGRAMS.has(program) ||
        COPY_PROGRAMS.has(program) ||
        CONTENT_PROGRAMS.has(program)
      ) {
        steps.push(...writeTargets(CONTENT_PROGRAMS.has(program), rest, isSwitch));
      } else if (SEARCH_PROGRAMS.has(program)) {
        steps.push(...searchArgs(rest));
      }
    }
    if (cd) steps.push(cd);
  }
  return steps;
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

/** 搜索 / 列目录类程序的参数：开关跳过（不吃值），`-Path:值` 取值，其余都按路径 */
function searchArgs(rest: string[]): ShellStep[] {
  const steps: ShellStep[] = [];
  for (const arg of rest) {
    if (arg.startsWith('-')) {
      const inline = inlineOption(arg);
      if (inline) steps.push({ kind: 'search', word: inline.value });
      continue;
    }
    steps.push({ kind: 'search', word: arg });
  }
  return steps;
}

/**
 * 按 shell 分隔符切成简单命令，再按空白切词并去掉两端引号；续行先接上。
 * `group` 时反引号不当分隔符，而是和 `^` 一起从词里去掉（转义符），`${NAME}` 先改写成 `$NAME`（免得被花括号切开）
 */
function segments(command: string, group = false): string[][] {
  let text = command.replace(/[`\\]\r?\n/g, ' ');
  if (group) text = text.replace(/\$\{((?:env:)?\w+)\}/gi, '$$$1');
  return text
    .split(group ? /[\r\n;&|(){}]/ : /[\r\n;&|(){}`]/)
    .map((segment) =>
      segment
        .split(/\s+/)
        .map((word) => (group ? word.replace(/[\^`]/g, '') : word).replace(/^["']+|["']+$/g, ''))
        .filter(Boolean)
    )
    .filter((words) => words.length > 0);
}

function matchSegment(
  words: string[],
  gitRule: (rest: string[], at: number) => string | undefined
): string | undefined {
  const subcommands = new Set<number>();
  for (let index = 0; index < words.length; index++) {
    if (subcommands.has(index)) continue;
    const program = programName(words[index] as string);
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
