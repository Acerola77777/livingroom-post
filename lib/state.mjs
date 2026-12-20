import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile, rename, unlink, appendFile, stat } from 'node:fs/promises';
import path from 'node:path';

export const MAX_MEMBER_ID_LENGTH = 64;
const WINDOWS_RESERVED_BASENAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

export function isReservedMemberIdName(id) {
  const s = String(id || '').trim();
  if (!s || s === '.' || s === '..') return true;
  if (s.endsWith('.') || s.endsWith(' ')) return true;
  const stem = s.split('.')[0].toLowerCase();
  return WINDOWS_RESERVED_BASENAMES.has(stem);
}

/**
 * 统一成员文件名编码（供 lock 与 state 共同使用，确保两者身份映射 100% 一致）：
 * - 常规洁净小写 ASCII ID（[a-z0-9._-]+、长度 <= 64、非 Windows 保留名）直接原样返回（如 nana -> lock-nana.pid / state-nana.json）；
 * - 含大写字母、特殊字符、非 ASCII、超长或保留名的 ID 统一落入 `~<sha256_12>` 独立命名空间，
 *   确保在 Windows 大小写不敏感 NTFS 下也不发生折叠撞锁/撞账本，且永不超出 255 字符路径分量上限。
 */
export function encodeMemberFileKey(memberId) {
  const rawId = String(memberId ?? '');
  if (!rawId) {
    throw new Error(`无效的成员 ID，无法构造文件路径：${memberId}`);
  }
  const isCleanLower =
    /^[a-z0-9._-]+$/.test(rawId) &&
    rawId.length <= MAX_MEMBER_ID_LENGTH &&
    !isReservedMemberIdName(rawId);
  if (isCleanLower) {
    return rawId;
  }
  const safePrefix = rawId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48) || 'member';
  const hash12 = createHash('sha256').update(rawId, 'utf8').digest('hex').slice(0, 12);
  return `${safePrefix}~${hash12}`;
}

export function resolveRealDirPath(dirPath) {
  const resolved = path.resolve(dirPath || '');
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 同目录 .tmp + rename 无锁原子写（Windows 瞬时占用重试 3 次；无论写入还是重命名失败均在 finally 中清理临时文件）
 */
export async function atomicWriteFile(targetPath, content, { fsOps = null } = {}) {
  const ops = {
    mkdir: fsOps?.mkdir || mkdir,
    writeFile: fsOps?.writeFile || writeFile,
    rename: fsOps?.rename || rename,
    unlink: fsOps?.unlink || unlink,
  };
  const dir = path.dirname(targetPath);
  await ops.mkdir(dir, { recursive: true });
  const rand = Math.random().toString(16).slice(2, 8);
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${rand}`;
  let committed = false;

  try {
    await ops.writeFile(tmpPath, content, 'utf8');

    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await ops.rename(tmpPath, targetPath);
        committed = true;
        return;
      } catch (err) {
        lastErr = err;
        if (attempt < 3 && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
          await sleep(40 * (attempt + 1));
          continue;
        }
        break;
      }
    }
    throw lastErr;
  } finally {
    if (!committed) {
      try {
        await ops.unlink(tmpPath);
      } catch {
        // ignore cleanup failure (e.g. ENOENT if writeFile failed before creation)
      }
    }
  }
}

export function getMemberStatePath(stateDir, memberId) {
  const fileKey = encodeMemberFileKey(memberId);
  return path.join(stateDir, `state-${fileKey}.json`);
}

export function createEmptyState(memberId, roomDir, roomRealDir = null) {
  const now = new Date();
  const nowIso = now.toISOString();
  const resolvedRoom = path.resolve(roomDir);
  return {
    version: 1,
    memberId,
    roomDir: resolvedRoom,
    roomRealDir: roomRealDir ? path.resolve(roomRealDir) : resolveRealDirPath(resolvedRoom),
    createdAt: nowIso,
    updatedAt: nowIso,
    clockHighWaterMs: now.getTime(),
    seen: {},
    sentTimestamps: [],
    backlog: [],
  };
}

export async function loadMemberState(stateDir, memberId) {
  const filePath = getMemberStatePath(stateDir, memberId);
  if (!existsSync(filePath)) {
    return { exists: false, filePath, state: null };
  }
  const raw = await readFile(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  const sentTimestamps = Array.isArray(parsed.sentTimestamps) ? parsed.sentTimestamps : [];
  const parsedHighWater = Number.isFinite(parsed.clockHighWaterMs) ? parsed.clockHighWaterMs : null;
  const maxSent = sentTimestamps.reduce((acc, ts) => (typeof ts === 'number' && Number.isFinite(ts) && ts > acc ? ts : acc), 0);
  const updatedMs = parsed.updatedAt ? Date.parse(parsed.updatedAt) : NaN;
  const inferredHighWater = Math.max(
    parsedHighWater ?? 0,
    maxSent,
    Number.isFinite(updatedMs) ? updatedMs : 0
  );
  return {
    exists: true,
    filePath,
    state: {
      version: parsed.version || 1,
      memberId: parsed.memberId || memberId,
      roomDir: parsed.roomDir || '',
      roomRealDir: typeof parsed.roomRealDir === 'string' ? parsed.roomRealDir : '',
      createdAt: parsed.createdAt || new Date().toISOString(),
      updatedAt: parsed.updatedAt || new Date().toISOString(),
      clockHighWaterMs: inferredHighWater > 0 ? inferredHighWater : null,
      seen: parsed.seen && typeof parsed.seen === 'object' ? parsed.seen : {},
      sentTimestamps,
      backlog: Array.isArray(parsed.backlog) ? parsed.backlog : [],
    },
  };
}

export async function saveMemberState(stateDir, memberId, state, { nowMs = Date.now() } = {}) {
  const filePath = getMemberStatePath(stateDir, memberId);
  state.updatedAt = new Date(nowMs).toISOString();
  const prevHigh = Number.isFinite(state.clockHighWaterMs) ? state.clockHighWaterMs : 0;
  const maxSent = Array.isArray(state.sentTimestamps)
    ? state.sentTimestamps.reduce((acc, ts) => (typeof ts === 'number' && Number.isFinite(ts) && ts > acc ? ts : acc), 0)
    : 0;
  state.clockHighWaterMs = Math.max(prevHigh, maxSent, nowMs);
  await atomicWriteFile(filePath, JSON.stringify(state, null, 2) + '\n');
  return filePath;
}

export async function appendPauseLog(stateDir, memberId, message) {
  await mkdir(stateDir, { recursive: true });
  const logPath = path.join(stateDir, 'watcher-paused.log');
  const ts = formatLocalTimestamp(new Date());
  await appendFile(logPath, `[${ts}] [${memberId}] ${message}\n`, 'utf8');
  return logPath;
}

export async function readFileFingerprint(absPath) {
  const info = await stat(absPath);
  const buf = await readFile(absPath);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return {
    size: info.size,
    mtimeMs: info.mtimeMs,
    sha256,
    content: buf.toString('utf8'),
  };
}

export function formatLocalTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

export function formatLocalTime(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
