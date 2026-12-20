import { randomBytes } from 'node:crypto';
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
import { performance } from 'node:perf_hooks';
import { encodeMemberFileKey, resolveRealDirPath } from './state.mjs';

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback busy wait if Atomics.wait is disallowed
    }
  }
}

const DEFAULT_FS_OPS = {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
};

const LOCKING_COMMANDS = new Set(['watch-once', 'watch', 'scan', 'init-baseline']);
const ACTIVE_IN_PROCESS_LOCKS = new Map();

function normalizeLockKeyPath(lockPath) {
  const realDir = resolveRealDirPath(path.dirname(lockPath));
  const resolved = path.join(realDir, path.basename(lockPath));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function registerInProcessLock(lockPath, token) {
  const key = normalizeLockKeyPath(lockPath);
  let set = ACTIVE_IN_PROCESS_LOCKS.get(key);
  if (!set) {
    set = new Set();
    ACTIVE_IN_PROCESS_LOCKS.set(key, set);
  }
  set.add(token);
}

function unregisterInProcessLock(lockPath, token) {
  const key = normalizeLockKeyPath(lockPath);
  const set = ACTIVE_IN_PROCESS_LOCKS.get(key);
  if (!set) return;
  set.delete(token);
  if (set.size === 0) {
    ACTIVE_IN_PROCESS_LOCKS.delete(key);
  }
}

function isHeldInCurrentProcess(lockPath, token) {
  if (!token) return false;
  const key = normalizeLockKeyPath(lockPath);
  const set = ACTIVE_IN_PROCESS_LOCKS.get(key);
  return Boolean(set && set.has(token));
}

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
 * 成员独立锁文件路径：.post-state/lock-<fileKey>.pid
 * 与 state.mjs 共用 encodeMemberFileKey，保证锁与账本 100% 同源映射、
 * 绝不因 Windows 大小写折叠或特殊字符碰撞，也不超过 NTFS 255 字符路径分量上限。
 */
export function getMemberLockPath(stateDir, memberId) {
  const fileKey = encodeMemberFileKey(memberId);
  return path.join(stateDir, `lock-${fileKey}.pid`);
}

function getMemberOpLockPath(lockPath) {
  return `${lockPath}.op`;
}

/**
 * 按 Windows / POSIX 兼容规则对原始命令行进行引号感知分词：
 * - 正确还原 "--for=nana"、--for="nana"、'--for=nana'、\" 转义等合法参数；
 * - 引号未闭合时返回 null（调用方可据此保守判活）。
 */
export function tokenizeCommandLine(cmdline) {
  if (typeof cmdline !== 'string') return null;
  const tokens = [];
  let current = '';
  let inToken = false;
  let quote = null;

  for (let i = 0; i < cmdline.length; i++) {
    const ch = cmdline[i];

    if (quote === '"') {
      if (ch === '\\') {
        let backslashes = 1;
        while (i + backslashes < cmdline.length && cmdline[i + backslashes] === '\\') {
          backslashes += 1;
        }
        if (i + backslashes < cmdline.length && cmdline[i + backslashes] === '"') {
          current += '\\'.repeat(Math.floor(backslashes / 2));
          if (backslashes % 2 === 1) {
            current += '"';
            i += backslashes;
          } else {
            i += backslashes - 1;
          }
          continue;
        }
        current += '\\'.repeat(backslashes);
        i += backslashes - 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === '\\') {
      let backslashes = 1;
      while (i + backslashes < cmdline.length && cmdline[i + backslashes] === '\\') {
        backslashes += 1;
      }
      if (i + backslashes < cmdline.length && cmdline[i + backslashes] === '"') {
        current += '\\'.repeat(Math.floor(backslashes / 2));
        if (backslashes % 2 === 1) {
          current += '"';
          inToken = true;
          i += backslashes;
        } else {
          inToken = true;
          i += backslashes - 1;
        }
        continue;
      }
      current += '\\'.repeat(backslashes);
      inToken = true;
      i += backslashes - 1;
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    return null;
  }
  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * 基于精确分词数组（如 Linux /proc/pid/cmdline NUL 分割 argv 或 Windows 引号分词结果）评估成员锁匹配：
 * 返回 'match' | 'mismatch'
 */
export function evaluateMemberPostmanArgs(tokens, memberId, { mode = null } = {}) {
  if (!Array.isArray(tokens) || tokens.length === 0) return 'mismatch';

  const scriptIdx = tokens.findIndex((t) => /(?:^|[\\/])livingroom-post(?:\.m?js)?$/i.test(String(t || '')));
  if (scriptIdx === -1) return 'mismatch';

  let subcommand = null;
  let hasForFlag = false;
  let lastFor = null;
  let hasHelp = false;

  for (let i = scriptIdx + 1; i < tokens.length; i++) {
    const tok = String(tokens[i] ?? '');
    if (tok === '-h' || tok === '--help') {
      hasHelp = true;
    } else if (tok === '--for') {
      hasForFlag = true;
      lastFor = i + 1 < tokens.length ? String(tokens[++i] ?? '') : '';
    } else if (tok.startsWith('--for=')) {
      hasForFlag = true;
      lastFor = tok.slice('--for='.length);
    } else if (tok === '--config') {
      if (i + 1 < tokens.length) i += 1;
    } else if (tok.startsWith('--config=') || tok === '--dry-run' || tok === '--json') {
      // known non-positional flags
    } else if (tok.startsWith('-')) {
      // unknown flag
    } else if (subcommand === null) {
      subcommand = tok.toLowerCase();
    }
  }

  if (hasHelp || !subcommand || !LOCKING_COMMANDS.has(subcommand)) {
    return 'mismatch';
  }

  if (mode && LOCKING_COMMANDS.has(String(mode).toLowerCase())) {
    if (subcommand !== String(mode).toLowerCase()) {
      return 'mismatch';
    }
  }

  if (hasForFlag) {
    return lastFor === memberId ? 'match' : 'mismatch';
  }

  if (subcommand === 'watch-once') {
    return 'mismatch';
  }
  return 'match';
}

/**
 * 评估命令行与成员锁的匹配结果：'match' | 'mismatch' | 'unparseable'
 */
export function evaluateMemberPostmanCommandLine(cmdline, memberId, { mode = null } = {}) {
  if (typeof cmdline !== 'string' || !cmdline.trim()) return 'mismatch';
  const tokens = tokenizeCommandLine(cmdline);
  if (!tokens) return 'unparseable';
  return evaluateMemberPostmanArgs(tokens, memberId, { mode });
}

/**
 * 严格校验进程命令行是否属于指定成员的小邮差进程：
 * 1) 按 Windows/POSIX 规则分词（支持 "--for=nana" 等合法引号包裹参数）；
 * 2) 必须包含 livingroom-post 且子命令为实际持锁子命令（过滤 status / help 等只读命令）；
 * 3) 若指定 mode，则实际子命令必须匹配 mode；
 * 4) 若命令行带 --for，则最后一个 --for 值必须精确等于 memberId。
 */
export function matchesMemberPostmanCommandLine(cmdline, memberId, { mode = null } = {}) {
  return evaluateMemberPostmanCommandLine(cmdline, memberId, { mode }) === 'match';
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

let cachedSelfPidCreatedAt = undefined;

/**
 * 跨平台查询指定 PID 的命令行与操作系统进程创建时间：
 * - 返回 { cmdline: string, createdAt: string | null }：成功读取（cmdline 为空串表示进程刚退出或无命令行）
 * - 返回 null：无法确认（如权限受限或超时），调用方应保守视作活锁、绝不强抢
 */
export function getProcessInfo(pid, { timeoutMs = 2500 } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return { cmdline: '', createdAt: null };

  try {
    if (process.platform === 'win32') {
      // 仅拼接纯正整数 pid，零注入风险；一次 CIM 调用同时返回 CommandLine 与 UTC CreationDate
      const psCmd =
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; ` +
        `if ($null -eq $p) { '' } else { ` +
        `$c = if ($null -ne $p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') } else { $null }; ` +
        `@{ cmdline = [string]$p.CommandLine; createdAt = $c } | ConvertTo-Json -Compress }`;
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
      const trimmed = String(out || '').trim();
      if (!trimmed) return { cmdline: '', createdAt: null };
      const parsed = JSON.parse(trimmed);
      return {
        cmdline: typeof parsed.cmdline === 'string' ? parsed.cmdline.trim() : '',
        createdAt: typeof parsed.createdAt === 'string' && parsed.createdAt ? parsed.createdAt : null,
      };
    }

    if (process.platform === 'linux') {
      const procPath = `/proc/${pid}/cmdline`;
      if (!existsSync(procPath)) return { cmdline: '', argv: [], createdAt: null };
      const rawCmd = readFileSync(procPath, 'utf8');
      const argv = rawCmd.split('\0').filter(Boolean);
      const cmdline = argv.join(' ').trim();
      let createdAt = null;
      try {
        const statText = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rparen = statText.lastIndexOf(')');
        if (rparen !== -1) {
          const fields = statText.slice(rparen + 2).split(' ');
          if (fields[19]) createdAt = `linux-startticks:${fields[19]}`;
        }
      } catch {
        // optional
      }
      return { cmdline, argv, createdAt };
    }

    const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,args='], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const trimmed = String(out || '').trim();
    if (!trimmed) return { cmdline: '', createdAt: null };
    const m = /^([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/.exec(trimmed);
    if (m) {
      return { cmdline: m[2].trim(), createdAt: m[1].trim() };
    }
    return { cmdline: trimmed, createdAt: null };
  } catch {
    return null;
  }
}

export function getCurrentProcessCreatedAt({ timeoutMs = 2500 } = {}) {
  if (cachedSelfPidCreatedAt !== undefined) {
    return cachedSelfPidCreatedAt;
  }
  const info = getProcessInfo(process.pid, { timeoutMs });
  cachedSelfPidCreatedAt = info && info.createdAt ? info.createdAt : null;
  return cachedSelfPidCreatedAt;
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
  const info = getProcessInfo(pid, { timeoutMs });
  if (info === null) return null;
  return info.cmdline;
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
      pidCreatedAt: typeof obj.pidCreatedAt === 'string' && obj.pidCreatedAt ? obj.pidCreatedAt : null,
      raw: rawText,
    };
  } catch {
    return null;
  }
}

function writeAllSync(fd, buf, ops) {
  let offset = 0;
  while (offset < buf.length) {
    const written = ops.writeSync(fd, buf, offset, buf.length - offset);
    if (!Number.isInteger(written) || written <= 0) {
      const err = new Error('锁文件写入字节数不足（short write）');
      err.code = 'ESHORTWRITE';
      throw err;
    }
    offset += written;
  }
}

function unlinkWithTransientRetrySync(filePath, ops, { maxAttempts = 4, sleepFn = sleepSync } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      ops.unlinkSync(filePath);
      return { ok: true, missing: false, error: null };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { ok: true, missing: true, error: null };
      }
      lastErr = err;
      if (
        attempt < maxAttempts - 1 &&
        err &&
        (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')
      ) {
        sleepFn(20 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  return { ok: false, missing: false, error: lastErr };
}

function createAndWriteLockFileSync(lockPath, payloadText, ops) {
  const fd = ops.openSync(lockPath, 'wx');
  const buf = Buffer.from(payloadText, 'utf8');
  let closed = false;
  try {
    writeAllSync(fd, buf, ops);
    ops.closeSync(fd);
    closed = true;
  } catch (err) {
    if (!closed) {
      try {
        ops.closeSync(fd);
      } catch {
        // ignore close error on write failure
      }
    }
    // 建锁写入异常时必须清理本次刚创建的空/半截锁文件，绝不遗留损坏锁
    unlinkWithTransientRetrySync(lockPath, ops);
    throw err;
  }
}

/**
 * 跨进程短暂操作互斥临界区（基于内核 wx 创建 lock-<key>.op）：
 * - 等待截止严格使用单调时钟 performance.now()，绝不受墙钟回拨或测试固定时钟阻塞；
 * - 尊重活跃 PID 的 .op，仅回收死 PID 或损坏超龄 .op，不再仅凭 mtime 强制剥夺活进程互斥权。
 */
function withLockOpMutex(
  opLockPath,
  fn,
  {
    ops = DEFAULT_FS_OPS,
    isPidAliveFn = isPidAlive,
    opStaleMs = 5000,
    maxWaitMs = 2000,
    sleepFn = sleepSync,
    monoNowFn = () => performance.now(),
  } = {}
) {
  const opToken = randomBytes(12).toString('hex');
  const opPayload = JSON.stringify({ pid: process.pid, token: opToken, createdAt: Date.now() }) + '\n';
  const monoDeadline = monoNowFn() + maxWaitMs;
  let acquired = false;

  while (true) {
    try {
      createAndWriteLockFileSync(opLockPath, opPayload, ops);
      acquired = true;
      break;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw err;
      }

      if (monoNowFn() >= monoDeadline) {
        const timeoutErr = new Error(`等待锁操作互斥区超时：${opLockPath}`);
        timeoutErr.code = 'ELOCKOPTIMEOUT';
        throw timeoutErr;
      }

      // 检查是否残留死进程或损坏超龄 opLock；若持有人 PID 仍存活，绝不凭 mtime 强删！
      try {
        const st = ops.statSync(opLockPath);
        const raw = ops.readFileSync(opLockPath, 'utf8');
        let staleOp = false;
        let parsed = null;
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = null;
        }
        if (parsed && Number.isInteger(parsed.pid) && parsed.pid > 0) {
          if (parsed.pid !== process.pid && !isPidAliveFn(parsed.pid)) {
            staleOp = true;
          }
        } else if (Date.now() - st.mtimeMs >= opStaleMs) {
          staleOp = true;
        }

        if (staleOp) {
          try {
            if (ops.readFileSync(opLockPath, 'utf8') === raw) {
              ops.unlinkSync(opLockPath);
              continue;
            }
          } catch {
            // already removed or replaced
          }
        }
      } catch (inspectErr) {
        if (inspectErr && inspectErr.code === 'ENOENT') {
          continue;
        }
      }

      if (monoNowFn() >= monoDeadline) {
        const timeoutErr = new Error(`等待锁操作互斥区超时：${opLockPath}`);
        timeoutErr.code = 'ELOCKOPTIMEOUT';
        throw timeoutErr;
      }
      sleepFn(15);
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        if (ops.existsSync(opLockPath)) {
          const cur = JSON.parse(ops.readFileSync(opLockPath, 'utf8'));
          if (cur && cur.token === opToken && cur.pid === process.pid) {
            unlinkWithTransientRetrySync(opLockPath, ops, { sleepFn });
          }
        }
      } catch {
        // ignore cleanup failure on opLock
      }
    }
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
    getProcessCommandLineFn = null,
    getProcessInfoFn = null,
    staleCorruptMs = 5000,
    nowMs = Date.now(),
    fsOps = null,
  } = {}
) {
  const ops = fsOps ? { ...DEFAULT_FS_OPS, ...fsOps } : DEFAULT_FS_OPS;
  const lockPath = getMemberLockPath(stateDir, memberId);
  if (!ops.existsSync(lockPath)) {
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
    fileStat = ops.statSync(lockPath);
    rawText = ops.readFileSync(lockPath, 'utf8');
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

  // 当前进程 PID 分支：结合进程内真实持锁登记表 + OS 进程创建时间判定
  // 1) 在当前执行上下文登记表中 -> 活锁
  // 2) 不在登记表，但 pidCreatedAt 与当前 OS 进程完全一致 -> 同进程另一 worker_threads/模块实例的活锁，保守判活
  // 3) 否则 -> 上次崩溃残留、PID 恰好复用给本进程的陈旧死锁，判 stale 回收
  if (holder.pid === process.pid) {
    if (isHeldInCurrentProcess(lockPath, holder.token)) {
      return {
        exists: true,
        locked: true,
        stale: false,
        lockPath,
        holder,
        reason: 'alive_same_process',
      };
    }
    if (holder.pidCreatedAt) {
      const selfCreatedAt =
        typeof getProcessInfoFn === 'function'
          ? getProcessInfoFn(process.pid)?.createdAt || null
          : getCurrentProcessCreatedAt();
      if (selfCreatedAt && holder.pidCreatedAt === selfCreatedAt) {
        return {
          exists: true,
          locked: true,
          stale: false,
          lockPath,
          holder,
          reason: 'alive_same_process_worker',
        };
      }
    }
    return {
      exists: true,
      locked: false,
      stale: true,
      lockPath,
      holder,
      reason: 'stale_same_pid_not_held',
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

  // 进程仍存活 -> 校验进程创建时间（若有）+ 命令行/精确 argv、子命令与成员标识
  let liveCmdline = null;
  let liveArgv = null;
  let liveCreatedAt = null;
  if (typeof getProcessInfoFn === 'function') {
    const info = getProcessInfoFn(holder.pid);
    if (info === null) {
      liveCmdline = null;
    } else {
      liveCmdline = typeof info.cmdline === 'string' ? info.cmdline : '';
      liveArgv = Array.isArray(info.argv) && info.argv.length > 0 ? info.argv : null;
      liveCreatedAt = typeof info.createdAt === 'string' && info.createdAt ? info.createdAt : null;
    }
  } else if (typeof getProcessCommandLineFn === 'function') {
    liveCmdline = getProcessCommandLineFn(holder.pid);
  } else {
    const info = getProcessInfo(holder.pid);
    if (info === null) {
      liveCmdline = null;
    } else {
      liveCmdline = info.cmdline;
      liveArgv = Array.isArray(info.argv) && info.argv.length > 0 ? info.argv : null;
      liveCreatedAt = info.createdAt;
    }
  }

  if (liveCmdline === null && !liveArgv) {
    return {
      exists: true,
      locked: true,
      stale: false,
      lockPath,
      holder,
      reason: 'alive_unverifiable',
    };
  }
  if (!liveCmdline && (!liveArgv || liveArgv.length === 0)) {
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

  // 若双方均具备 OS 进程创建时间且不一致，铁证 PID 已被操作系统复用
  if (holder.pidCreatedAt && liveCreatedAt && holder.pidCreatedAt !== liveCreatedAt) {
    return {
      exists: true,
      locked: false,
      stale: true,
      lockPath,
      holder: { ...holder, liveCmdline, liveCreatedAt },
      reason: 'pid_reused_creation_time',
    };
  }

  const expectedMember = holder.memberId || memberId;
  if (expectedMember !== memberId) {
    return {
      exists: true,
      locked: false,
      stale: true,
      lockPath,
      holder: { ...holder, liveCmdline, liveCreatedAt },
      reason: 'pid_reused_or_wrong_member',
    };
  }

  const matchStatus = liveArgv
    ? evaluateMemberPostmanArgs(liveArgv, memberId, { mode: holder.mode })
    : evaluateMemberPostmanCommandLine(liveCmdline, memberId, { mode: holder.mode });
  if (matchStatus === 'match') {
    return {
      exists: true,
      locked: true,
      stale: false,
      lockPath,
      holder: { ...holder, liveCmdline, liveCreatedAt },
      reason: 'alive_verified',
    };
  }
  if (matchStatus === 'unparseable') {
    return {
      exists: true,
      locked: true,
      stale: false,
      lockPath,
      holder: { ...holder, liveCmdline, liveCreatedAt },
      reason: 'alive_unverifiable',
    };
  }

  return {
    exists: true,
    locked: false,
    stale: true,
    lockPath,
    holder: { ...holder, liveCmdline, liveCreatedAt },
    reason: 'pid_reused_or_wrong_member',
  };
}

/**
 * 原子获取单成员排他 PID 锁（内核 wx 创建 + opLock 互斥陈旧锁回收 + 互斥校验释放 + 写入失败零残留）。
 */
export function acquireMemberLock(
  stateDir,
  memberId,
  {
    mode = 'watch-once',
    cmdline = process.argv.join(' '),
    pidCreatedAt = undefined,
    isPidAliveFn = isPidAlive,
    getProcessCommandLineFn = null,
    getProcessInfoFn = null,
    staleCorruptMs = 5000,
    nowFn = () => new Date(),
    log = null,
    maxAttempts = 6,
    opStaleMs = 5000,
    opMaxWaitMs = 2000,
    fsOps = null,
    sleepFn = sleepSync,
    monoNowFn = () => performance.now(),
  } = {}
) {
  const ops = fsOps ? { ...DEFAULT_FS_OPS, ...fsOps } : DEFAULT_FS_OPS;
  ops.mkdirSync(stateDir, { recursive: true });
  const lockPath = getMemberLockPath(stateDir, memberId);
  const opLockPath = getMemberOpLockPath(lockPath);
  const token = randomBytes(16).toString('hex');
  const startedAt = nowFn().toISOString();
  const resolvedPidCreatedAt =
    pidCreatedAt !== undefined
      ? pidCreatedAt
      : getProcessCommandLineFn || getProcessInfoFn
        ? null
        : getCurrentProcessCreatedAt();
  const payloadObj = {
    pid: process.pid,
    memberId,
    mode,
    token,
    cmdline,
    startedAt,
    ...(resolvedPidCreatedAt ? { pidCreatedAt: resolvedPidCreatedAt } : {}),
  };
  const payloadText = JSON.stringify(payloadObj, null, 2) + '\n';

  const makeHandle = () => {
    registerInProcessLock(lockPath, token);
    let released = false;

    const finalizeReleased = () => {
      released = true;
      unregisterInProcessLock(lockPath, token);
      process.off('exit', onExit);
    };

    const release = () => {
      if (released) return false;
      try {
        // 释锁等待窗口略大于损坏 .op 回收期，防止孤儿损坏 .op 导致宿主提前放弃释锁而永久自锁
        const releaseWaitMs = Math.max(opMaxWaitMs, opStaleMs + 500);
        return withLockOpMutex(
          opLockPath,
          () => {
            if (released) return false;
            if (!ops.existsSync(lockPath)) {
              finalizeReleased();
              return false;
            }
            const current = parseLockPayload(ops.readFileSync(lockPath, 'utf8'));
            // 归属校验：只有 token 与 pid 完全匹配自己，才允许删除锁文件
            if (!current || current.token !== token || current.pid !== process.pid) {
              finalizeReleased();
              return false;
            }
            const unlinkRes = unlinkWithTransientRetrySync(lockPath, ops, { sleepFn });
            if (unlinkRes.ok) {
              finalizeReleased();
              return !unlinkRes.missing;
            }
            if (typeof log === 'function') {
              log(`[${memberId}] warning: failed to unlink member lock (${unlinkRes.error?.code || 'ERR'}): ${lockPath}`);
            }
            return false;
          },
          { ops, isPidAliveFn, opStaleMs, maxWaitMs: releaseWaitMs, sleepFn, monoNowFn }
        );
      } catch (relErr) {
        if (typeof log === 'function') {
          log(`[${memberId}] warning: failed to release member lock (${relErr?.code || relErr?.message}): ${lockPath}`);
        }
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
      pidCreatedAt: resolvedPidCreatedAt,
      release,
    };
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // 首次建锁、写入与失败清理统一纳入 opLock 临界区，杜绝半成品暴露及失败清理误删继任者
      let createdHandle = null;
      withLockOpMutex(
        opLockPath,
        () => {
          createAndWriteLockFileSync(lockPath, payloadText, ops);
          createdHandle = makeHandle();
        },
        { ops, isPidAliveFn, opStaleMs, maxWaitMs: opMaxWaitMs, sleepFn, monoNowFn }
      );
      if (createdHandle) return createdHandle;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw err;
      }

      const inspected = inspectMemberLock(stateDir, memberId, {
        isPidAliveFn,
        getProcessCommandLineFn,
        getProcessInfoFn,
        staleCorruptMs,
        nowMs: nowFn().getTime(),
        fsOps: ops,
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
        // 在同一跨进程 opLock 临界区内原子完成「二次比对 -> 删旧锁 -> wx 建新锁」，彻底根治回收 TOCTOU
        const expectedRaw = inspected.holder ? inspected.holder.raw : inspected.raw;
        let reclaimedHandle = null;
        let reclaimedLog = false;
        try {
          withLockOpMutex(
            opLockPath,
            () => {
              let needsUnlink = false;
              try {
                const latestRaw = ops.readFileSync(lockPath, 'utf8');
                if (latestRaw !== expectedRaw) {
                  return;
                }
                needsUnlink = true;
              } catch (readErr) {
                if (!readErr || readErr.code !== 'ENOENT') {
                  return;
                }
              }

              if (needsUnlink) {
                const unlinkRes = unlinkWithTransientRetrySync(lockPath, ops, { sleepFn });
                if (!unlinkRes.ok) {
                  return;
                }
                reclaimedLog = !unlinkRes.missing;
              }

              createAndWriteLockFileSync(lockPath, payloadText, ops);
              reclaimedHandle = makeHandle();
            },
            { ops, isPidAliveFn, opStaleMs, maxWaitMs: opMaxWaitMs, sleepFn, monoNowFn }
          );
        } catch (opErr) {
          if (opErr && opErr.code !== 'EEXIST' && opErr.code !== 'ELOCKOPTIMEOUT') {
            throw opErr;
          }
        }

        if (reclaimedHandle) {
          if (reclaimedLog && typeof log === 'function') {
            log(
              `[${memberId}] reclaimed stale lock (${inspected.reason}` +
              `${inspected.holder?.pid ? `, old_pid=${inspected.holder.pid}` : ''}): ${lockPath}`
            );
          }
          return reclaimedHandle;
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
      if (released) return true;
      let allReleased = true;
      for (let i = acquired.length - 1; i >= 0; i--) {
        try {
          const ok = acquired[i].release();
          if (!ok && existsSync(acquired[i].lockPath)) {
            allReleased = false;
          }
        } catch {
          allReleased = false;
        }
      }
      if (allReleased) {
        released = true;
      }
      return allReleased;
    },
  };
}
