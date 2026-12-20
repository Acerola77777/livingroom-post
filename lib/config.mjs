import { createHash } from 'node:crypto';
import { readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseIni, parseBool, parseNonNegativeNumber, parsePositiveInt, parseCsvList } from './ini.mjs';
import { parseQuietHours } from './quiet.mjs';
import { MAX_MEMBER_ID_LENGTH, isReservedMemberIdName, resolveRealDirPath } from './state.mjs';

export const DEFAULT_INI_FILENAME = 'livingroom-post.ini';
export const DEFAULT_IGNORE_PATTERNS = ['*.tmp', '*.tmp.*', '*.bak', '~$*', '*.log', '*.json', '*.ini'];

export function resolveFromScriptDir(scriptDir, rawPath) {
  if (!rawPath || !rawPath.trim()) {
    return path.resolve(scriptDir);
  }
  const replaced = rawPath.trim().replace(/\$\{ini_dir\}/gi, scriptDir);
  return path.resolve(scriptDir, replaced);
}

export function normalizePauseFileRelPath(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const posix = trimmed.replace(/\\/g, '/');
  const norm = path.posix.normalize(posix).replace(/^\/+/, '');
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../')) {
    return trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  }
  return norm;
}

/**
 * 计算配置对应的状态目录：
 * - 默认配置名 livingroom-post.ini -> <iniDir>/.post-state/（100% 兼容既有布局；POSIX 按大小写敏感区分）
 * - 同目录通过 --config 指定的其他文件名（如 a.ini / b.ini）-> <iniDir>/.post-state/<stem>-<hash8>/
 *   哈希基于配置所在目录的规范化 realpath 计算，防止目录别名/符号链接分裂锁与账本。
 */
export function resolveStateDirForConfig(absConfigPath) {
  const iniDir = path.dirname(absConfigPath);
  const baseRoot = path.join(iniDir, '.post-state');
  const fileName = path.basename(absConfigPath);
  const isDefaultName =
    process.platform === 'win32'
      ? fileName.toLowerCase() === DEFAULT_INI_FILENAME.toLowerCase()
      : fileName === DEFAULT_INI_FILENAME;
  if (isDefaultName) {
    return baseRoot;
  }
  const stemRaw = path.basename(absConfigPath, path.extname(absConfigPath));
  const stem = stemRaw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32) || 'config';
  const realConfigPath = path.join(resolveRealDirPath(iniDir), fileName);
  const hashInput = process.platform === 'win32' ? realConfigPath.toLowerCase() : realConfigPath;
  const hash8 = createHash('sha256').update(hashInput, 'utf8').digest('hex').slice(0, 8);
  return path.join(baseRoot, `${stem}-${hash8}`);
}

/**
 * 强制校验 scriptDir 下的 livingroom-post.ini 必须存在；
 * room_dir 遵循方案 A：默认不填即 scriptDir，填了相对路径一律相对 iniDir 解析（绝不看 cwd）；
 * .post-state 固定落在 iniDir/.post-state/（非默认文件名自动按配置名隔离子目录）。
 */
export function loadConfig({ scriptDir, configPath } = {}) {
  if (!scriptDir) {
    throw new Error('缺少必填参数 scriptDir');
  }
  const absScriptDir = path.resolve(scriptDir);
  const absConfigPath = configPath ? path.resolve(configPath) : path.join(absScriptDir, DEFAULT_INI_FILENAME);
  const iniDir = path.dirname(absConfigPath);

  if (!existsSync(absConfigPath)) {
    const err = new Error(
      `未在脚本目录找到配置文件：${absConfigPath}\n` +
      `请先复制 livingroom-post.example.ini 为 ${DEFAULT_INI_FILENAME} 并按需填写成员配置。`
    );
    err.code = 'ENOENT_INI';
    throw err;
  }

  const rawText = readFileSync(absConfigPath, 'utf8');
  const parsed = parseIni(rawText);
  const g = parsed.general || Object.create(null);

  const rawRoomDir = g.room_dir ?? '';
  const roomDir = resolveFromScriptDir(iniDir, rawRoomDir);
  if (!existsSync(roomDir) || !statSync(roomDir).isDirectory()) {
    throw new Error(`配置解析出的客厅目录不存在或不是文件夹：${roomDir}（room_dir = "${rawRoomDir || '(default: scriptDir)'}"）`);
  }
  const roomRealDir = resolveRealDirPath(roomDir);

  const backlogReport = (g.backlog_report || 'filenames').trim().toLowerCase();
  if (!['filenames', 'count'].includes(backlogReport)) {
    throw new Error(`配置项 backlog_report 仅支持 filenames 或 count，当前为：${g.backlog_report}`);
  }

  const ignorePatterns = Array.from(new Set([
    ...parseCsvList(g.ignore_patterns, DEFAULT_IGNORE_PATTERNS),
    '*.tmp',
    '*.tmp.*',
  ]));

  const quietHoursRaw = g.quiet_hours === undefined ? '23:00-08:00' : g.quiet_hours;
  const quietHours = parseQuietHours(quietHoursRaw);

  const general = {
    enabled: parseBool(g.enabled, true),
    roomDir,
    roomRealDir,
    roomDirRaw: rawRoomDir || '(default: scriptDir)',
    baselineOnStart: parseBool(g.baseline_on_start, true),
    graceSeconds: parseNonNegativeNumber(g.grace_seconds, 8, 'grace_seconds'),
    quietHoursRaw,
    quietHours,
    urgentPrefix: (g.urgent_prefix ?? 'urgent-').trim(),
    pauseFile: normalizePauseFileRelPath(g.pause_file ?? 'PAUSE_WATCHER'),
    maxPerHour: parsePositiveInt(g.max_per_hour, 6, 'max_per_hour'),
    maxPerDay: parsePositiveInt(g.max_per_day, 20, 'max_per_day'),
    backlogReport,
    ignorePatterns,
    fallbackPollSeconds: parseNonNegativeNumber(g.fallback_poll_seconds, 15, 'fallback_poll_seconds'),
  };

  const members = Object.create(null);
  const seenLowerIds = new Map();
  for (const [section, body] of Object.entries(parsed)) {
    if (!section.startsWith('member.')) continue;
    const id = section.slice('member.'.length).trim();
    if (!id) {
      throw new Error(`无效的成员节名：[${section}]`);
    }
    if (!/^[A-Za-z0-9._-]+$/.test(id)) {
      throw new Error(
        `成员 ID "${id}" 含非法字符（仅允许 ASCII 字母、数字、点、下划线与连字符 [A-Za-z0-9._-]+，防止锁文件碰撞与命令行编码歧义）`
      );
    }
    if (id.length > MAX_MEMBER_ID_LENGTH) {
      throw new Error(
        `成员 ID "${id.slice(0, 24)}..." 长度超限（${id.length} > ${MAX_MEMBER_ID_LENGTH}，请缩短以防临时文件名超出 NTFS 255 字符限制）`
      );
    }
    if (isReservedMemberIdName(id)) {
      throw new Error(`成员 ID "${id}" 为系统保留文件名或非法相对路径名，请更换成员 ID`);
    }
    const lowerId = id.toLowerCase();
    if (seenLowerIds.has(lowerId)) {
      const prevId = seenLowerIds.get(lowerId);
      throw new Error(
        `成员 ID "${id}" 与 "${prevId}" 仅大小写不同，在 Windows 大小写不敏感文件系统上会引发冲突，请使用互不折叠的成员 ID`
      );
    }
    seenLowerIds.set(lowerId, id);

    const client = (body.client || '').trim().toUpperCase();
    const suffix = (body.suffix || '').trim();
    if (!client) {
      throw new Error(`成员 [${section}] 缺少必填字段 client（如 AGY 或 DSH）`);
    }
    if (!suffix) {
      throw new Error(`成员 [${section}] 缺少必填字段 suffix（如 -alice.md）`);
    }

    const dshCompanionDirRaw = (body.dsh_companion_dir || '').trim();
    const dshCompanionDir = dshCompanionDirRaw ? resolveFromScriptDir(iniDir, dshCompanionDirRaw) : '';
    const dshSessionId = (body.dsh_session_id || '').trim();

    members[id] = {
      id,
      client,
      suffix,
      dshCompanionDir,
      dshSessionId,
      raw: { ...body },
    };
  }

  if (Object.keys(members).length === 0) {
    throw new Error('配置文件中未定义任何 [member.<name>] 成员节');
  }

  return {
    scriptDir: absScriptDir,
    iniDir,
    configPath: absConfigPath,
    stateDir: resolveStateDirForConfig(absConfigPath),
    stateRootDir: path.join(iniDir, '.post-state'),
    general,
    members,
  };
}
