import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, rename, unlink, appendFile, stat } from 'node:fs/promises';
import path from 'node:path';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 同目录 .tmp + rename 无锁原子写（Windows 瞬时占用重试 3 次，失败清临时文件）
 */
export async function atomicWriteFile(targetPath, content) {
  const dir = path.dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const rand = Math.random().toString(16).slice(2, 8);
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${rand}`;
  await writeFile(tmpPath, content, 'utf8');

  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await rename(tmpPath, targetPath);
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
  try {
    await unlink(tmpPath);
  } catch {
    // ignore cleanup failure
  }
  throw lastErr;
}

export function getMemberStatePath(stateDir, memberId) {
  const safeId = memberId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(stateDir, `state-${safeId}.json`);
}

export function createEmptyState(memberId, roomDir) {
  const now = new Date().toISOString();
  return {
    version: 1,
    memberId,
    roomDir: path.resolve(roomDir),
    createdAt: now,
    updatedAt: now,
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
  return {
    exists: true,
    filePath,
    state: {
      version: parsed.version || 1,
      memberId: parsed.memberId || memberId,
      roomDir: parsed.roomDir || '',
      createdAt: parsed.createdAt || new Date().toISOString(),
      updatedAt: parsed.updatedAt || new Date().toISOString(),
      seen: parsed.seen && typeof parsed.seen === 'object' ? parsed.seen : {},
      sentTimestamps: Array.isArray(parsed.sentTimestamps) ? parsed.sentTimestamps : [],
      backlog: Array.isArray(parsed.backlog) ? parsed.backlog : [],
    },
  };
}

export async function saveMemberState(stateDir, memberId, state) {
  const filePath = getMemberStatePath(stateDir, memberId);
  state.updatedAt = new Date().toISOString();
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
