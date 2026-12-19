import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

/**
 * 成员级 PID 锁冲突异常（code = 'ELOCKED'）
 */
export class MemberLockConflictError extends Error {
  constructor({ memberId, lockPath, holderPid, holderStartedAt, reason }) {
    const pidPart = holderPid ? `PID=${holderPid}` : '未知 PID';
    const sincePart = holderStartedAt ? `，启动于 ${holderStartedAt}` : '';
    super(
      `成员 "${memberId}" 已有运行中的小邮差实例（${pidPart}${sincePart}，锁文件：${lockPath}），拒绝重复启动。`
    );
    this.name = 'MemberLockConflictError';
    this.code = 'ELOCKED';
    this.memberId = memberId;
    this.lockPath = lockPath;
    this.holderPid = holderPid ?? null;
    this.holderStartedAt = holderStartedAt ?? null;
    this.reason = reason || 'locked';
  }
}

export function sanitizeMemberLockId(memberId) {
  return String(memberId || '').replace(/[^a-zA-Z0-9._-]/g, '_');
}

/**
 * 成员独立锁文件路径：.post-state/lock-<memberId>.pid
 * 严禁使用全局单锁，保证 --for alice 与 --for bob 并行零冲突。
 * 若外部绕过 config 校验直接传入含非 [A-Za-z0-9._-] 字符的原始 ID，落入合法 ID 绝不可能包含的 `~` 独立命名空间
 * （lock-<safeId>~<sha256_12>.pid），确保非法 ID 哈希分支与任意合法 [A-Za-z0-9._-]+ ID 在数学上永不相交。
 */
export function getMemberLockPath(stateDir, memberId) {
  const rawId = String(memberId ?? '');
  const safeId = sanitizeMemberLockId(rawId);
  if (!rawId || !safeId) {
    throw new Error(`无效的成员 ID，无法构造锁路径：${memberId}`);
  }
  if (safeId !== rawId) {
    const hash12 = createHash('sha256').update(rawId, 'utf8').digest('hex').slice(0, 12);
    return path.join(stateDir, `lock-${safeId}~${hash12}.pid`);
  }
  return path.join(stateDir, `lock-${safeId}.pid`);
}

/**
 * 严格校验进程命令行是否属于指定成员的小邮差进程：
 * 1) 必须包含 livingroom-post（防止 OS PID 复用误认其他无关程序）
 * 2) 若命令行带 --for，则最后一个 --for 值必须精确等于 memberId（防 --for sisi 误认 nana、防 nana2 误匹配 nana）
 * 3) 若命令行不带 --for，仅允许锁记录 mode === 'watch' 且命令行确为常驻 watch（非 watch-once）的多目标进程
 */
export function matchesMemberPostmanCommandLine(cmdline, memberId, { mode = null } = {}) {
  if (typeof cmdline !== 'string' || !cmdline.trim()) return false;
  if (!/livingroom-post/i.test(cmdline)) return false;

  const forRegex = /(?:^|\s)--for(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/gi;
  let lastFor = null;
  let hasForFlag = false;
  let m;
  while ((m = forRegex.exec(cmdline)) !== null) {
    hasForFlag = true;
    lastFor = m[1] ?? m[2] ?? m[3] ?? '';
  }

  if (hasForFlag) {
    return lastFor === memberId;
  }

  // 无 --for 参数时，仅可能是多目标 `watch`（不可能是 watch-once）
  if (mode === 'watch' && /(?:^|\s)watch(?:\s|$)/i.test(cmdline) && !/watch-once/i.test(cmdline)) {
    return true;
  }
  return false;
}

/**
 * 进程存活探测（零副作用）
 */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

/**
 * 跨平台查询指定 PID 的命令行：
 * - 返回 string：成功读取（空串表示进程刚退出或无命令行）
 * - 返回 null：无法确认（如权限受限或超时），调用方应保守视作活锁、绝不强抢
 */
export function getProcessCommandLine(pid, { timeoutMs = 2500 } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return '';
  if (pid === process.pid) {
    return process.argv.join(' ');
  }

  try {
    if (process.platform === 'win32') {
      // 仅拼接纯正整数 pid，零注入风险；使用 CIM（兼容无 WMIC 的 Win11）
      const psCmd = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`;
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psCmd],
        {
          encoding: 'utf8',
          timeout: timeoutMs,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        }
      );
      return String(out || '').trim();
    }

    if (process.platform === 'linux') {
      const procPath = `/proc/${pid}/cmdline`;
      if (!existsSync(procPath)) return '';
      return readFileSync(procPath, 'utf8').replace(/\0+/g, ' ').trim();
    }

    const out = execFileSync('ps', ['-p', String(pid), '-o', 'args='], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return String(out || '').trim();
  } catch {
    return null;
  }
}

function parseLockPayload(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  try {
    const obj = JSON.parse(rawText);
    if (!obj || typeof obj !== 'object') return null;
    const pid = Number(obj.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return {
      pid,
      memberId: typeof obj.memberId === 'string' ? obj.memberId : '',
      mode: typeof obj.mode === 'string' ? obj.mode : null,
      token: typeof obj.token === 'string' ? obj.token : '',
      cmdline: typeof obj.cmdline === 'string' ? obj.cmdline : '',
      startedAt: typeof obj.startedAt === 'string' ? obj.startedAt : '',
      raw: rawText,
    };
  } catch {
    return null;
  }
}

/**
 * 只读检查某个成员锁文件的当前状态（不修改磁盘）。
 */
export function inspectMemberLock(
  stateDir,
  memberId,
  {
    isPidAliveFn = isPidAlive,
    getProcessCommandLineFn = getProcessCommandLine,
    staleCorruptMs = 5000,
    nowMs = Date.now(),
  } = {}
) {
  const lockPath = getMemberLockPath(stateDir, memberId);
  if (!existsSync(lockPath)) {
    return {
      exists: false,
      locked: false,
      stale: false,
      lockPath,
      holder: null,
      reason: 'missing',
    };
  }

  let rawText = '';
  let fileStat = null;
  try {
    fileStat = statSync(lockPath);
    rawText = readFileSync(lockPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        exists: false,
        locked: false,
        stale: false,
        lockPath,
        holder: null,
        reason: 'missing',
      };
    }
    return {
      exists: true,
      locked: true,
      stale: false,
      lockPath,
      holder: null,
      reason: 'unreadable',
    };
  }

  const holder = parseLockPayload(rawText);
  if (!holder) {
    const ageMs = fileStat ? Math.max(0, nowMs - fileStat.mtimeMs) : 0;
    const isStaleCorrupt = ageMs >= staleCorruptMs;
    return {
      exists: true,
      locked: !isStaleCorrupt,
      stale: isStaleCorrupt,
      lockPath,
      holder: null,
      raw: rawText,
      reason: isStaleCorrupt ? 'corrupt_stale' : 'corrupt_fresh',
    };
  }

  // 同进程重复获取同一成员锁 -> 直接判活冲突（不依赖外部命令行，兼容测试进程）
  if (holder.pid === process.pid) {
    return {
      exists: true,
      locked: true,
      stale: false,
      lockPath,
      holder,
      reason: 'alive_same_process',
    };
  }

  if (!isPidAliveFn(holder.pid)) {
    return {
      exists: true,
      locked: false,
      stale: true,
      lockPath,
      holder,
      reason: 'dead_pid',
    };
  }

  // 进程仍存活 -> 必须校验命令行与成员标识，防止 OS PID 复用或跨成员误判
  const liveCmdline = getProcessCommandLineFn(holder.pid);
  if (liveCmdline === null) {
    return {
      exists: true,
      locked: true,
      stale: false,
      lockPath,
      holder,
      reason: 'alive_unverifiable',
    };
  }
  if (!liveCmdline) {
    // 读取为空时再确认一次存活，刚退出则判死，仍活着但无命令行则保守判活
    if (!isPidAliveFn(holder.pid)) {
      return {
        exists: true,
        locked: false,
        stale: true,
        lockPath,
        holder,
        reason: 'dead_pid',
      };
    }
    return {
      exists: true,
      locked: true,
      stale: false,
      lockPath,
      holder,
      reason: 'alive_unverifiable',
    };
  }

  const expectedMember = holder.memberId || memberId;
  if (
    expectedMember === memberId &&
    matchesMemberPostmanCommandLine(liveCmdline, memberId, { mode: holder.mode })
  ) {
    return {
      exists: true,
      locked: true,
      stale: false,
      lockPath,
      holder: { ...holder, liveCmdline },
      reason: 'alive_verified',
    };
  }

  return {
    exists: true,
    locked: false,
    stale: true,
    lockPath,
    holder: { ...holder, liveCmdline },
    reason: 'pid_reused_or_wrong_member',
  };
}

/**
 * 原子获取单成员排他 PID 锁（内核 wx 创建 + 陈旧/复用锁安全回收 + token 归属校验释放）。
 */
export function acquireMemberLock(
  stateDir,
  memberId,
  {
    mode = 'watch-once',
    cmdline = process.argv.join(' '),
    isPidAliveFn = isPidAlive,
    getProcessCommandLineFn = getProcessCommandLine,
    staleCorruptMs = 5000,
    nowFn = () => new Date(),
    log = null,
    maxAttempts = 4,
  } = {}
) {
  mkdirSync(stateDir, { recursive: true });
  const lockPath = getMemberLockPath(stateDir, memberId);
  const token = randomBytes(16).toString('hex');
  const startedAt = nowFn().toISOString();
  const payloadObj = {
    pid: process.pid,
    memberId,
    mode,
    token,
    cmdline,
    startedAt,
  };
  const payloadText = JSON.stringify(payloadObj, null, 2) + '\n';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeSync(fd, payloadText, null, 'utf8');
      } finally {
        closeSync(fd);
      }

      let released = false;
      const release = () => {
        if (released) return false;
        released = true;
        process.off('exit', onExit);
        try {
          if (!existsSync(lockPath)) return false;
          const current = parseLockPayload(readFileSync(lockPath, 'utf8'));
          // 归属校验：只有 token 与 pid 完全匹配自己，才允许删除锁文件
          if (current && current.token === token && current.pid === process.pid) {
            unlinkSync(lockPath);
            return true;
          }
          return false;
        } catch {
          return false;
        }
      };

      const onExit = () => {
        release();
      };
      process.on('exit', onExit);

      return {
        memberId,
        lockPath,
        pid: process.pid,
        token,
        mode,
        startedAt,
        release,
      };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw err;
      }

      const inspected = inspectMemberLock(stateDir, memberId, {
        isPidAliveFn,
        getProcessCommandLineFn,
        staleCorruptMs,
        nowMs: nowFn().getTime(),
      });

      if (!inspected.exists) {
        continue;
      }

      if (inspected.locked) {
        throw new MemberLockConflictError({
          memberId,
          lockPath,
          holderPid: inspected.holder?.pid ?? null,
          holderStartedAt: inspected.holder?.startedAt ?? null,
          reason: inspected.reason,
        });
      }

      if (inspected.stale) {
        // 二次核对内容未被第三者改写后再清理陈旧锁
        try {
          const latestRaw = readFileSync(lockPath, 'utf8');
          const expectedRaw = inspected.holder ? inspected.holder.raw : inspected.raw;
          if (latestRaw === expectedRaw) {
            unlinkSync(lockPath);
            if (typeof log === 'function') {
              log(
                `[${memberId}] reclaimed stale lock (${inspected.reason}` +
                `${inspected.holder?.pid ? `, old_pid=${inspected.holder.pid}` : ''}): ${lockPath}`
              );
            }
          }
        } catch (unlinkErr) {
          if (!unlinkErr || unlinkErr.code !== 'ENOENT') {
            // 若此刻刚好被并发占用/删除，进入下一轮重试判断
          }
        }
        continue;
      }

      throw new MemberLockConflictError({
        memberId,
        lockPath,
        holderPid: inspected.holder?.pid ?? null,
        holderStartedAt: inspected.holder?.startedAt ?? null,
        reason: inspected.reason,
      });
    }
  }

  throw new MemberLockConflictError({
    memberId,
    lockPath,
    holderPid: null,
    holderStartedAt: null,
    reason: 'lock_contention_exhausted',
  });
}

/**
 * 按字典序依次获取多成员排他锁（统一顺序防死锁；中途任一失败立即回滚已持有的全部锁）。
 */
export function acquireMemberLocks(stateDir, memberIds, opts = {}) {
  const orderedIds = Array.from(new Set(memberIds)).sort((a, b) => a.localeCompare(b));
  const acquired = [];
  try {
    for (const id of orderedIds) {
      acquired.push(acquireMemberLock(stateDir, id, opts));
    }
  } catch (err) {
    for (let i = acquired.length - 1; i >= 0; i--) {
      try {
        acquired[i].release();
      } catch {
        // ignore rollback error
      }
    }
    throw err;
  }

  let released = false;
  return {
    locks: acquired,
    release() {
      if (released) return;
      released = true;
      for (let i = acquired.length - 1; i >= 0; i--) {
        try {
          acquired[i].release();
        } catch {
          // ignore
        }
      }
    },
  };
}
