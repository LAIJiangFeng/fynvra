// 角色市场契约 v1 的校验：role.json、revoked.json、roles-index.json。
// 所有校验函数都返回错误信息数组（空数组表示通过），不抛异常，方便一次性列出全部问题。

export const ROLE_ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*-[0-9a-f]{6}$/;
// 预发布标识按 . 分段，每段不能为空（拒绝 1.0.0-a.、1.0.0-.a）
export const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
export const COMMIT_RE = /^[0-9a-f]{40}$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;
export const PATH_RE = /^[A-Za-z0-9._/-]+$/;
export const SKILL_DIR_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const KEY_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;
export const PLUGIN_ID_RE = /^[a-z][a-z0-9]*(\.[a-z0-9-]+)+$/;
const NPM_NAME_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const NPM_SPEC_RE = /^[A-Za-z0-9._~^*<>=+-]{1,64}$/;
const THINKING_RE = /^effort:[a-z][a-z0-9+._-]{0,31}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 有意匹配控制字符
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export const TOOLS = ['all', 'readonly', 'orchestrator'];
export const APPROVAL_MODES = ['supervised', 'auto-edits', 'full'];
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const MCP_COMMANDS = ['npx', 'uvx'];

export const MAX_SYSTEM_PROMPT_BYTES = 64 * 1024;
export const MAX_SKILL_SIZE = 5 * 1024 * 1024;
export const MAX_PACKAGE_SIZE = 50 * 1024 * 1024;
export const MAX_README_SIZE = 256 * 1024;
// 以下三项是客户端的硬上限（plugins/market.ts、roles/roleMarket.ts），超出客户端装不上
export const MAX_UNZIPPED_BYTES = 200 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 20_000;
export const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_LIST = 50;

// Windows 保留设备名，不分大小写，带扩展名或名字后跟空格也算（con.md、con .md 同样写不出来）；与客户端 RESERVED_NAME 一致
const WIN_RESERVED_RE = /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i;

// 包内文件名或目录名的问题：客户端要在 Windows 上写盘，NTFS 禁用字符、保留名、结尾的点或空格都会写入失败或重名
export function entryNameProblem(name) {
  if (/[\\:*?"<>|]/.test(name) || CONTROL_RE.test(name))
    return '文件名或目录名不能含 \\ : * ? " < > | 或控制字符';
  if (WIN_RESERVED_RE.test(name))
    return '文件名或目录名不能是 Windows 保留名（CON、PRN、AUX、NUL、CONIN$、CONOUT$、COM1–9、COM¹²³、LPT1–9、LPT¹²³）';
  if (/[. ]$/.test(name)) return '文件名或目录名不能以 . 或空格结尾';
  return null;
}

// 不分大小写比较路径用的两个键，任一相同即算重名：
// NFC 规整后转大写与客户端 rolePackagePathKey 一致（σ / ς、NFC / NFD）；
// NFC 后转小写保住旧规则（ẞ / ß、İ / i̇），注册表不能比原来宽松
export const pathKeys = (p) => {
  const n = p.normalize('NFC');
  return [`U:${n.toUpperCase()}`, `L:${n.toLowerCase()}`];
};

// 包内路径（含各级目录）按 pathKeys 的冲突：Windows 客户端不分大小写，会报 duplicate-entry 或写坏文件
// 返回冲突描述数组，如 ['skills/a/Notes.md 与 skills/a/notes.md']
export function caseConflicts(paths) {
  const seen = new Map();
  const out = [];
  for (const p of paths) {
    const segs = p.split('/');
    for (let i = 1; i <= segs.length; i++) {
      const sub = segs.slice(0, i).join('/');
      const keys = pathKeys(sub);
      const prev = keys.map((k) => seen.get(k)).find((v) => v !== undefined && v !== sub);
      for (const k of keys) if (!seen.has(k)) seen.set(k, sub);
      if (prev !== undefined) {
        out.push(`${prev} 与 ${sub}`);
        break;
      }
    }
  }
  return out;
}

// 这些字段一旦出现就给出明确原因，而不是笼统的「未知字段」
const FORBIDDEN = {
  providerId: '不允许 providerId（只写 modelId 和 thinking）',
  instructionFileId: '不允许 instructionFileId（全局指令文件不能发布）',
  env: '不允许写 env 的值，只能用 envKeys 列出键名',
  headers: '不允许写 header 的值，只能用 headerKeys 列出键名',
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function checkKeys(errs, where, obj, allowed) {
  for (const k of Object.keys(obj)) {
    if (allowed.includes(k)) continue;
    errs.push(`${where}: ${FORBIDDEN[k] ?? `不认识的字段 "${k}"`}`);
  }
}

function checkStr(errs, where, v, min, max, re) {
  if (typeof v !== 'string') return errs.push(`${where}: 必须是字符串`);
  // 按 UTF-16 码元计数，与客户端的 .length 一致
  const n = v.length;
  if (n < min || n > max) return errs.push(`${where}: 长度须在 ${min}–${max} 之间（当前 ${n}）`);
  if (re && !re.test(v)) errs.push(`${where}: 格式不合法 ${JSON.stringify(v)}`);
}

// 去掉首尾空白后不能为空（与客户端一致）
function checkNotBlank(errs, where, v) {
  if (typeof v === 'string' && v.length && !v.trim()) errs.push(`${where}: 不能只有空白`);
}

function checkHttps(errs, where, v) {
  const before = errs.length;
  checkStr(errs, where, v, 1, 500);
  if (errs.length > before) return;
  // 字面上必须以 https:// 开头：URL 解析会容忍前导空格、大写协议和 https:x.com 这类写法
  if (!v.startsWith('https://')) {
    return errs.push(`${where}: 必须以 https:// 开头 ${JSON.stringify(v)}`);
  }
  let u;
  try {
    u = new URL(v);
  } catch {
    return errs.push(`${where}: 不是合法 URL ${JSON.stringify(v)}`);
  }
  if (u.protocol !== 'https:' || u.username || u.password) {
    errs.push(`${where}: 必须是不带凭据的 https:// 地址`);
  }
}

function checkIso(errs, where, v) {
  if (typeof v !== 'string' || !ISO_RE.test(v) || Number.isNaN(Date.parse(v))) {
    errs.push(`${where}: 必须是 ISO 时间`);
  }
}

// 数组：最多 max 项，每项用 check 校验；unique 为 true 时不允许重复的字符串
function checkList(errs, where, v, max, check, unique = true) {
  if (!Array.isArray(v)) return errs.push(`${where}: 必须是数组`);
  if (v.length > max) errs.push(`${where}: 最多 ${max} 项（当前 ${v.length}）`);
  const seen = new Set();
  v.forEach((item, i) => {
    check(item, `${where}[${i}]`);
    if (unique && typeof item === 'string') {
      if (seen.has(item)) errs.push(`${where}[${i}]: 重复的 ${JSON.stringify(item)}`);
      seen.add(item);
    }
  });
}

export const isRoleId = (v) => typeof v === 'string' && v.length <= 64 && ROLE_ID_RE.test(v);
// 版本号会拼进包路径，含 .. 的直接拒绝；长度上限与客户端一致
export const isVersion = (v) =>
  typeof v === 'string' && v.length <= 64 && !v.includes('..') && VERSION_RE.test(v);
export const isSkillDir = (v) =>
  typeof v === 'string' && SKILL_DIR_RE.test(v) && entryNameProblem(v) === null;

// 相对 POSIX 路径：只含安全字符，不以 / 开头，不含 .. 子串（与客户端 isSafeMarketPath 一致）、. 或空段
export function isValidPath(p) {
  if (typeof p !== 'string' || !PATH_RE.test(p) || p.startsWith('/') || p.includes('..')) {
    return false;
  }
  return p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

// 本机路径：以 . / \ ~ 开头、含盘符（如 C: 或 --x=C:\a）、或以 file: 开头
export function isLocalPath(arg) {
  return (
    /^[./\\~]/.test(arg) || /(^|[^A-Za-z0-9])[A-Za-z]:([\\/]|$)/.test(arg) || /^file:/i.test(arg)
  );
}

function checkModel(errs, where, m) {
  if (!isObj(m)) return errs.push(`${where}: 必须是对象`);
  checkKeys(errs, where, m, ['modelId', 'thinking']);
  checkStr(errs, `${where}.modelId`, m.modelId, 1, 200);
  if (m.thinking === undefined) return;
  if (
    typeof m.thinking !== 'string' ||
    !(THINKING_LEVELS.includes(m.thinking) || THINKING_RE.test(m.thinking))
  ) {
    errs.push(`${where}.thinking: 取值不合法 ${JSON.stringify(m.thinking)}`);
  }
}

function checkKeyNames(errs, where, v) {
  checkList(errs, where, v, 200, (k, w) => {
    if (typeof k !== 'string' || !KEY_NAME_RE.test(k)) {
      errs.push(`${w}: 键名不合法 ${JSON.stringify(k)}（只写键名，不写值）`);
    }
  });
}

function checkMcp(errs, where, s) {
  if (!isObj(s)) return errs.push(`${where}: 必须是对象`);
  const before = errs.length;
  checkStr(errs, `${where}.name`, s.name, 1, 64);
  if (errs.length === before && CONTROL_RE.test(s.name)) {
    errs.push(`${where}.name: 不能含控制字符`);
  }
  if (s.transport === 'stdio') {
    checkKeys(errs, where, s, ['name', 'transport', 'command', 'args', 'envKeys']);
    if (!MCP_COMMANDS.includes(s.command)) {
      errs.push(`${where}.command: 只能是 npx 或 uvx（当前 ${JSON.stringify(s.command)}）`);
    }
    if (s.args !== undefined) {
      checkList(
        errs,
        `${where}.args`,
        s.args,
        MAX_LIST,
        (a, w) => {
          const b = errs.length;
          checkStr(errs, w, a, 0, 500);
          if (errs.length === b && isLocalPath(a)) {
            errs.push(`${w}: 不能是本机路径 ${JSON.stringify(a)}`);
          }
          // 参数允许重复（如 npx -p a -p b），契约不要求去重
        },
        false
      );
    }
    if (s.envKeys !== undefined) checkKeyNames(errs, `${where}.envKeys`, s.envKeys);
  } else if (s.transport === 'http' || s.transport === 'sse') {
    checkKeys(errs, where, s, ['name', 'transport', 'url', 'headerKeys']);
    checkHttps(errs, `${where}.url`, s.url);
    if (s.headerKeys !== undefined) checkKeyNames(errs, `${where}.headerKeys`, s.headerKeys);
  } else {
    errs.push(`${where}.transport: 只能是 stdio、http 或 sse`);
  }
}

// 插件来源：market:<id> / npm:<包名>[@<版本或标签>] / git:https://…
export function checkPluginSource(src) {
  if (typeof src !== 'string') return '必须是字符串';
  if (src.startsWith('market:')) {
    const id = src.slice(7);
    return id.length <= 64 && PLUGIN_ID_RE.test(id) ? null : `插件市场 id 不合法 ${src}`;
  }
  if (src.startsWith('npm:')) {
    const spec = src.slice(4);
    const at = spec.indexOf('@', 1); // 作用域包名以 @ 开头，从第 2 个字符起找版本分隔符
    const name = at < 0 ? spec : spec.slice(0, at);
    const ver = at < 0 ? null : spec.slice(at + 1);
    if (name.length > 214 || !NPM_NAME_RE.test(name)) return `npm 包名不合法 ${src}`;
    if (ver !== null && !NPM_SPEC_RE.test(ver)) return `npm 版本或标签不合法 ${src}`;
    return null;
  }
  if (src.startsWith('git:')) {
    const e = [];
    checkHttps(e, 'x', src.slice(4));
    if (e.length) return `git 地址必须是 https:// 且不超过 500 字符：${src}`;
    // 客户端 parseRemotePluginSource 拒绝含空白的来源，也拒绝没有仓库路径的地址
    if (/[\s\0]/.test(src)) return `git 地址不能含空白字符：${JSON.stringify(src)}`;
    if (new URL(src.slice(4)).pathname.length <= 1) return `git 地址缺少仓库路径：${src}`;
    return null;
  }
  return `来源只能是 market:、npm: 或 git:https://（当前 ${JSON.stringify(src)}）`;
}

// 校验 role.json；dirName 是它所在的 roles/<目录> 名
export function validateRole(r, dirName) {
  const errs = [];
  const w = `roles/${dirName}/role.json`;
  if (!isObj(r)) return [`${w}: 必须是对象`];
  checkKeys(errs, w, r, [
    'schemaVersion',
    'id',
    'version',
    'name',
    'description',
    'author',
    'changelog',
    'role',
  ]);
  if (r.schemaVersion !== 1) errs.push(`${w}: schemaVersion 必须是 1`);
  if (!isRoleId(r.id)) errs.push(`${w}: id 不是合法的市场 id ${JSON.stringify(r.id)}`);
  else if (r.id !== dirName) errs.push(`${w}: id ${r.id} 与目录名 ${dirName} 不一致`);
  if (!isVersion(r.version)) errs.push(`${w}: version 不合法 ${JSON.stringify(r.version)}`);
  checkStr(errs, `${w}: name`, r.name, 1, 60);
  checkNotBlank(errs, `${w}: name`, r.name);
  if (r.description !== undefined) checkStr(errs, `${w}: description`, r.description, 0, 1000);
  checkStr(errs, `${w}: author`, r.author, 1, 100);
  checkNotBlank(errs, `${w}: author`, r.author);
  if (r.changelog !== undefined) checkStr(errs, `${w}: changelog`, r.changelog, 0, 2000);

  const role = r.role;
  if (!isObj(role)) {
    errs.push(`${w}: role 必须是对象`);
    return errs;
  }
  const rw = `${w}: role`;
  checkKeys(errs, rw, role, [
    'systemPrompt',
    'tools',
    'approvalMode',
    'model',
    'skills',
    'mcpServers',
    'plugins',
  ]);
  if (role.systemPrompt !== undefined) {
    if (typeof role.systemPrompt !== 'string') errs.push(`${rw}.systemPrompt: 必须是字符串`);
    else if (Buffer.byteLength(role.systemPrompt, 'utf8') > MAX_SYSTEM_PROMPT_BYTES) {
      errs.push(`${rw}.systemPrompt: 超过 64 KB`);
    }
  }
  if (!TOOLS.includes(role.tools)) errs.push(`${rw}.tools: 只能是 ${TOOLS.join(' / ')}`);
  if (!APPROVAL_MODES.includes(role.approvalMode)) {
    errs.push(`${rw}.approvalMode: 只能是 ${APPROVAL_MODES.join(' / ')}`);
  }
  if (role.model !== undefined) checkModel(errs, `${rw}.model`, role.model);
  if (role.skills !== undefined) {
    checkList(errs, `${rw}.skills`, role.skills, MAX_LIST, (s, iw) => {
      if (isSkillDir(s)) return;
      const why =
        (typeof s === 'string' && SKILL_DIR_RE.test(s) && entryNameProblem(s)) ||
        '只能含字母、数字、. _ -，长度 1–64';
      errs.push(`${iw}: 技能目录名不合法 ${JSON.stringify(s)}：${why}`);
    });
  }
  if (role.mcpServers !== undefined) {
    checkList(errs, `${rw}.mcpServers`, role.mcpServers, MAX_LIST, (s, iw) =>
      checkMcp(errs, iw, s)
    );
    if (Array.isArray(role.mcpServers)) {
      const names = role.mcpServers.map((s) => s?.name).filter((n) => typeof n === 'string');
      const dup = names.find((n, i) => names.indexOf(n) !== i);
      if (dup !== undefined) errs.push(`${rw}.mcpServers: 名称 ${JSON.stringify(dup)} 重复`);
    }
  }
  if (role.plugins !== undefined) {
    checkList(errs, `${rw}.plugins`, role.plugins, MAX_LIST, (p, iw) => {
      if (!isObj(p)) return errs.push(`${iw}: 必须是对象`);
      checkKeys(errs, iw, p, ['source']);
      const msg = checkPluginSource(p.source);
      if (msg) errs.push(`${iw}.source: ${msg}`);
    });
    if (Array.isArray(role.plugins)) {
      const srcs = role.plugins.map((p) => p?.source);
      const dup = srcs.find((s, i) => typeof s === 'string' && srcs.indexOf(s) !== i);
      if (dup !== undefined) errs.push(`${rw}.plugins: 来源 ${dup} 重复`);
    }
  }
  return errs;
}

export function validateRevoked(list) {
  const errs = [];
  if (!Array.isArray(list)) return ['revoked.json: 必须是数组'];
  for (const [i, r] of list.entries()) {
    const w = `revoked.json[${i}]`;
    if (!isObj(r)) {
      errs.push(`${w}: 必须是对象`);
      continue;
    }
    checkKeys(errs, w, r, ['id', 'versions', 'reason']);
    if (!isRoleId(r.id)) errs.push(`${w}.id: 不是合法的市场 id`);
    if (r.versions !== 'all') {
      if (!Array.isArray(r.versions) || r.versions.length === 0) {
        errs.push(`${w}.versions: 必须是 "all" 或非空版本号数组`);
      } else {
        checkList(errs, `${w}.versions`, r.versions, 1000, (v, vw) => {
          if (!isVersion(v)) errs.push(`${vw}: 版本号不合法`);
        });
      }
    }
    checkStr(errs, `${w}.reason`, r.reason, 0, 200);
  }
  return errs;
}

function checkFileRef(errs, where, ref, max) {
  if (!isObj(ref)) return errs.push(`${where}: 必须是对象`);
  checkKeys(errs, where, ref, ['path', 'sha256', 'size']);
  if (!isValidPath(ref.path)) errs.push(`${where}.path: 路径不合法`);
  if (typeof ref.sha256 !== 'string' || !SHA256_RE.test(ref.sha256)) {
    errs.push(`${where}.sha256: 必须是 64 位小写 hex`);
  }
  // 客户端会丢弃 size <= 0 的版本，这里同样要求至少 1 字节
  if (!Number.isSafeInteger(ref.size) || ref.size < 1 || ref.size > max) {
    errs.push(`${where}.size: 必须是 1–${max} 的整数`);
  }
}

// 校验 roles-index.json；versionCompare 用于检查版本从新到旧排列
export function validateIndex(idx, versionCompare) {
  const errs = [];
  if (!isObj(idx)) return ['roles-index.json: 必须是对象'];
  checkKeys(errs, 'index', idx, ['schemaVersion', 'sequence', 'generatedAt', 'roles', 'revoked']);
  if (idx.schemaVersion !== 1) errs.push('index.schemaVersion: 必须是 1');
  if (!Number.isSafeInteger(idx.sequence) || idx.sequence < 1) {
    errs.push('index.sequence: 必须是正整数');
  }
  checkIso(errs, 'index.generatedAt', idx.generatedAt);
  errs.push(...validateRevoked(idx.revoked).map((e) => e.replace('revoked.json', 'index.revoked')));
  if (!Array.isArray(idx.roles)) {
    errs.push('index.roles: 必须是数组');
    return errs;
  }
  const ids = new Set();
  for (const [i, r] of idx.roles.entries()) {
    const w = `index.roles[${i}]`;
    if (!isObj(r)) {
      errs.push(`${w}: 必须是对象`);
      continue;
    }
    checkKeys(errs, w, r, ['id', 'name', 'description', 'author', 'versions']);
    if (!isRoleId(r.id)) errs.push(`${w}.id: 不是合法的市场 id`);
    else if (ids.has(r.id)) errs.push(`${w}.id: ${r.id} 重复`);
    ids.add(r.id);
    checkStr(errs, `${w}.name`, r.name, 1, 60);
    checkNotBlank(errs, `${w}.name`, r.name);
    checkStr(errs, `${w}.description`, r.description, 0, 1000);
    checkStr(errs, `${w}.author`, r.author, 1, 100);
    checkNotBlank(errs, `${w}.author`, r.author);
    if (!Array.isArray(r.versions) || r.versions.length === 0) {
      errs.push(`${w}.versions: 必须是非空数组`);
      continue;
    }
    for (const [j, v] of r.versions.entries()) {
      const vw = `${w}.versions[${j}]`;
      if (!isObj(v)) {
        errs.push(`${vw}: 必须是对象`);
        continue;
      }
      checkKeys(errs, vw, v, [
        'version',
        'commit',
        'changelog',
        'publishedAt',
        'package',
        'readme',
      ]);
      if (!isVersion(v.version)) errs.push(`${vw}.version: 版本号不合法`);
      if (typeof v.commit !== 'string' || !COMMIT_RE.test(v.commit)) {
        errs.push(`${vw}.commit: 必须是 40 位 hex`);
      }
      checkStr(errs, `${vw}.changelog`, v.changelog, 0, 2000);
      checkIso(errs, `${vw}.publishedAt`, v.publishedAt);
      checkFileRef(errs, `${vw}.package`, v.package, MAX_PACKAGE_SIZE);
      if (v.readme !== undefined) checkFileRef(errs, `${vw}.readme`, v.readme, MAX_README_SIZE);
      const prev = r.versions[j - 1];
      if (
        versionCompare &&
        j > 0 &&
        isVersion(prev?.version) &&
        isVersion(v.version) &&
        versionCompare(prev.version, v.version) <= 0
      ) {
        errs.push(`${vw}.version: versions 必须按版本从新到旧排列且不重复`);
      }
    }
  }
  return errs;
}
