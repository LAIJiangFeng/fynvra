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
 * 强制推送与删除远端分支。普通 `git push` 不算。解析与 {@link protectedAction} 相同（宁可多拦）。
 */
export function groupForbiddenAction(command: string): string | undefined {
  for (const words of segments(command)) {
    const hit = matchSegment(words, matchGroupGit);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * group 档位用：把一条 shell 命令按顺序拆成「切换目录」「写入目标」「普通词」三类步骤，由调用方按有效 cwd 解析路径。
 * 写入目标是删除 / 移动 / 改名类命令的路径参数，以及重定向和 Out-File / Set-Content / Add-Content 的目标。
 * 启发式：分段与 {@link groupForbiddenAction} 相同，引号里的空格也切词；变量、编码等写法由调用方按解析不了处理。
 * 同一段里的 cd 在该段的词之后生效。
 */
export type ShellStep =
  | { kind: 'cd'; target: string | undefined }
  | { kind: 'write'; target: string | undefined }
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
/** 写文件的 cmdlet：路径是 -Path / -LiteralPath / -FilePath 的值，或第一个位置参数 */
const CONTENT_PROGRAMS = new Set(['out-file', 'set-content', 'add-content']);
const CD_PROGRAMS = new Set(['cd', 'pushd', 'popd', 'set-location', 'sl', 'chdir']);
const PATH_PARAMETERS = ['path', 'literalpath', 'filepath', 'pspath', 'lp'];
/** 写文件 cmdlet 里不带值的开关 */
const CONTENT_SWITCHES = new Set([
  'force',
  'nonewline',
  'append',
  'noclobber',
  'passthru',
  'whatif',
  'confirm',
  'asbytestream',
]);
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
  'cd',
  'chdir',
]);

export function shellSteps(command: string): ShellStep[] {
  const steps: ShellStep[] = [];
  // 句柄重定向（2>&1、*>&1、>&-）去掉；`&>`、`>&file`、`>|` 都是写文件
  const prepared = command.replace(/[\d*]*>&(\d+|-)/g, ' ').replace(/&>>?|>&|>\|/g, ' > ');
  for (const raw of segments(prepared)) {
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
      const isFlag = (arg: string) =>
        arg.startsWith('-') || (CMD_PROGRAMS.has(program) && CMD_SWITCH.test(arg));
      if (CD_PROGRAMS.has(program)) {
        // popd 与 `cd -` 的去处这里算不出：当作解析不了
        const target = program === 'popd' ? '$' : rest.find((arg) => !isFlag(arg) || arg === '-');
        cd = { kind: 'cd', target: target === '-' ? '$' : target };
      } else if (DELETE_PROGRAMS.has(program) || MOVE_PROGRAMS.has(program)) {
        for (const arg of rest) {
          if (!isFlag(arg))
            for (const part of arg.split(',')) steps.push({ kind: 'write', target: part });
        }
      } else if (CONTENT_PROGRAMS.has(program)) {
        steps.push(...contentTargets(rest));
      }
    }
    if (cd) steps.push(cd);
  }
  return steps;
}

/** Out-File / Set-Content / Add-Content 的写入目标 */
function contentTargets(args: string[]): ShellStep[] {
  const targets: ShellStep[] = [];
  let positional = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    if (!arg.startsWith('-')) {
      if (!positional) targets.push({ kind: 'write', target: arg });
      positional = true;
      continue;
    }
    const [rawName = '', inline] = arg.slice(1).split(/:(.*)/s);
    const name = rawName.toLowerCase();
    const isPath = name !== '' && PATH_PARAMETERS.some((param) => param.startsWith(name));
    if (isPath) {
      targets.push({ kind: 'write', target: inline ?? args[++index] });
    } else if (inline === undefined && !CONTENT_SWITCHES.has(name)) {
      index++;
    }
  }
  return targets;
}

/** 按 shell 分隔符切成简单命令，再按空白切词并去掉两端引号；续行先接上 */
function segments(command: string): string[][] {
  return command
    .replace(/[`\\]\r?\n/g, ' ')
    .split(/[\r\n;&|(){}`]/)
    .map((segment) =>
      segment
        .split(/\s+/)
        .map((word) => word.replace(/^["']+|["']+$/g, ''))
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

/** group 档位的 git 规则：push 只拦强推与删远端分支；clean 只放行试运行 */
function matchGroupGit(rest: string[], at: number): string | undefined {
  const subcommand = rest[at]?.toLowerCase();
  const args = rest.slice(at + 1);
  if (subcommand === 'reset' && args.some((word) => word === '--hard')) return 'git reset --hard';
  if (subcommand === 'clean') return isCleanDryRun(args) ? undefined : 'git clean';
  if (subcommand !== 'push') return undefined;
  for (const word of args) {
    if (
      isForcePushLongOption(word) ||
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

function isForcePushLongOption(word: string): boolean {
  if (!word.startsWith('--')) return false;
  const name = (word.slice(2).split('=')[0] as string).toLowerCase();
  return name !== '' && FORCE_PUSH_LONG_OPTIONS.some((option) => option.startsWith(name));
}

/**
 * `git clean` 是不是试运行：`--dry-run`（可缩写），或短选项串里 `n` 出现在任何 `e` 之前（`-e` 后面是取值）。
 * 单独的 `-e` / `--exclude` 吃掉后一个参数
 */
function isCleanDryRun(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index++) {
    const word = args[index] as string;
    const lower = word.toLowerCase();
    if (lower === '--') return false;
    if (lower === '-e' || lower === '--exclude') {
      index++;
      continue;
    }
    if (lower.startsWith('--')) {
      const name = lower.slice(2).split('=')[0] as string;
      if (name.length >= 3 && 'dry-run'.startsWith(name)) return true;
      continue;
    }
    if (/^-[a-z]+$/i.test(word)) {
      const n = word.indexOf('n');
      const e = word.indexOf('e');
      if (n > 0 && (e < 0 || n < e)) return true;
    }
  }
  return false;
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
