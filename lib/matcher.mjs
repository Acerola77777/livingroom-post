import path from 'node:path';

export function normalizeRelPath(relPath) {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function isSameOrInsideDir(candidateAbs, baseAbs) {
  const rel = path.relative(path.resolve(baseAbs), path.resolve(candidateAbs));
  if (rel === '') return true;
  if (process.platform === 'win32') {
    const low = rel.toLowerCase();
    return !low.startsWith('..') && !path.isAbsolute(rel);
  }
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function isStrictlyInsideDir(candidateAbs, baseAbs) {
  const rel = path.relative(path.resolve(baseAbs), path.resolve(candidateAbs));
  if (rel === '') return false;
  if (process.platform === 'win32') {
    const low = rel.toLowerCase();
    return !low.startsWith('..') && !path.isAbsolute(rel);
  }
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

const TOOL_OWNED_DIRS = new Set(['lib', 'test', '.post-state', '.git', 'node_modules']);
const TOOL_OWNED_ROOT_FILES = new Set([
  'livingroom-post.mjs',
  'livingroom-post.ini',
  'livingroom-post.example.ini',
  'package.json',
  'package-lock.json',
  'readme.md',
  'changelog.md',
  'license',
  'note_template.md',
  '.gitignore',
]);

function isToolOwnedPathInScriptDir(absPath, scriptDir) {
  const rel = path.relative(path.resolve(scriptDir), path.resolve(absPath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return false;
  }
  const norm = normalizeRelPath(rel);
  const parts = norm.split('/');
  const first = parts[0].toLowerCase();
  if (TOOL_OWNED_DIRS.has(first)) {
    return true;
  }
  if (parts.length === 1 && TOOL_OWNED_ROOT_FILES.has(first)) {
    return true;
  }
  return false;
}

function globToRegExp(pattern) {
  const norm = normalizeRelPath(pattern.trim());
  let out = '^';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$+?.()|[]{}'.includes(ch)) {
      out += '\\' + ch;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out, 'i');
}

export function matchesIgnorePattern(relPath, patterns = []) {
  const norm = normalizeRelPath(relPath);
  const base = path.posix.basename(norm);
  for (const pat of patterns) {
    if (!pat) continue;
    const normPat = normalizeRelPath(pat);
    const re = globToRegExp(normPat);
    if (normPat.includes('/')) {
      if (re.test(norm)) return true;
    } else {
      if (re.test(base) || re.test(norm)) return true;
    }
  }
  return false;
}

/**
 * 判断某个客厅绝对路径是否应被忽略：
 * 1) 若工具包位于客厅严格子目录内（如 LivingRoom/packages/livingroom-post），整棵跳过 scriptDir；
 *    若工具包直接放在客厅根目录（roomDir === scriptDir，README 默认部署），绝不屏蔽客厅本身，仅排除工具自身源码/文档/状态目录；
 * 2) 状态目录（stateDir 与 <iniDir>/.post-state）及生效 .ini 配置文件无条件跳过；
 * 3) 命中 ignore_patterns 跳过；
 * 4) pause_file 本身跳过。
 */
export function shouldIgnorePath({ absPath, relPath, config }) {
  if (config.stateDir && isSameOrInsideDir(absPath, config.stateDir)) {
    return true;
  }
  if (config.stateRootDir && isSameOrInsideDir(absPath, config.stateRootDir)) {
    return true;
  }
  if (config.configPath) {
    const a = path.resolve(absPath);
    const c = path.resolve(config.configPath);
    if (process.platform === 'win32' ? a.toLowerCase() === c.toLowerCase() : a === c) {
      return true;
    }
  }
  if (config.scriptDir && config.general?.roomDir) {
    if (isStrictlyInsideDir(config.scriptDir, config.general.roomDir)) {
      if (isSameOrInsideDir(absPath, config.scriptDir)) {
        return true;
      }
    } else if (isToolOwnedPathInScriptDir(absPath, config.scriptDir)) {
      return true;
    }
  }
  const norm = normalizeRelPath(relPath);
  if (config.general.pauseFile) {
    const pauseNorm = normalizeRelPath(config.general.pauseFile);
    if (norm.toLowerCase() === pauseNorm.toLowerCase()) {
      return true;
    }
  }
  return matchesIgnorePattern(norm, config.general.ignorePatterns);
}

/**
 * 严格白名单后缀匹配：仅返回匹配某个 [member.*] suffix 的作者信息；
 * 不在白名单内的文件（如普通 txt、非成员 md）一律返回 null。
 */
export function matchAuthorBySuffix(relPath, members) {
  const base = path.posix.basename(normalizeRelPath(relPath)).toLowerCase();
  for (const member of Object.values(members)) {
    if (base.endsWith(member.suffix.toLowerCase())) {
      return member;
    }
  }
  return null;
}

/**
 * 根据作者路由收件方：排除作者本人；若指定 targetMemberId，则仅保留该目标成员。
 */
export function resolveRecipients(authorId, members, targetMemberId = null) {
  const all = Object.values(members).filter((m) => m.id !== authorId);
  if (!targetMemberId) return all;
  return all.filter((m) => m.id === targetMemberId);
}

/**
 * 顶部规范信封头解析（仅扫前 20 行，防止正文结尾客气写“无需回复”误吞新问题）：
 * - 文件名以 urgent_prefix 开头 -> 'urgent'
 * - `> 状态：紧急` / `> **状态：紧急**` -> 'urgent'
 * - `> 状态：仅归档` / `> **状态：仅归档**` -> 'archive'
 * - `> 状态：需要看` 或未写 -> 'normal'
 */
export function parseEnvelopePriority(content, basename, urgentPrefix = 'urgent-') {
  if (urgentPrefix && basename.toLowerCase().startsWith(urgentPrefix.toLowerCase())) {
    return 'urgent';
  }
  const clean = (content || '').replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/).slice(0, 20);
  const headerRe = /^\s*>\s*\*{0,2}\s*(?:状态|status)\s*[：:]\s*(.+?)\s*$/i;

  for (const line of lines) {
    const m = headerRe.exec(line);
    if (!m) continue;
    const rawValue = m[1].replace(/\*/g, '').trim().toLowerCase();
    if (rawValue.includes('紧急') || rawValue.includes('加急') || rawValue.includes('urgent')) {
      return 'urgent';
    }
    if (rawValue.includes('仅归档') || rawValue.includes('归档') || rawValue.includes('archive')) {
      return 'archive';
    }
    if (rawValue.includes('需要看') || rawValue.includes('normal')) {
      return 'normal';
    }
  }
  return 'normal';
}
