import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { atomicWriteFile, formatLocalTimestamp, resolveRealDirPath } from './state.mjs';

const IN_PROCESS_PENDING_CHAINS = new Map();

function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizePendingLockKey(pendingPath) {
  const realDir = resolveRealDirPath(path.dirname(pendingPath));
  const full = path.join(realDir, path.basename(pendingPath));
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

async function withPendingWriteLock(pendingPath, fn) {
  const key = normalizePendingLockKey(pendingPath);
  const prev = IN_PROCESS_PENDING_CHAINS.get(key) || Promise.resolve();
  let releaseChain;
  const next = new Promise((resolve) => {
    releaseChain = resolve;
  });
  IN_PROCESS_PENDING_CHAINS.set(key, next);
  await prev;

  const lockPath = `${pendingPath}.lock`;
  const token = randomBytes(8).toString('hex');
  await mkdir(path.dirname(pendingPath), { recursive: true });
  const deadline = performance.now() + 2500;
  let lockAcquired = false;

  try {
    while (true) {
      try {
        const fh = await open(lockPath, 'wx');
        try {
          await fh.writeFile(JSON.stringify({ pid: process.pid, token, at: Date.now() }), 'utf8');
        } finally {
          await fh.close();
        }
        lockAcquired = true;
        break;
      } catch (err) {
        if (!err || err.code !== 'EEXIST') throw err;
        try {
          const st = await stat(lockPath);
          if (Date.now() - st.mtimeMs >= 5000) {
            await unlink(lockPath).catch(() => {});
            continue;
          }
        } catch {
          continue;
        }
        if (performance.now() >= deadline) {
          throw new Error(`等待 DSH pending 写互斥锁超时：${lockPath}`);
        }
        await sleepAsync(15);
      }
    }
    return await fn();
  } finally {
    if (lockAcquired) {
      await unlink(lockPath).catch(() => {});
    }
    releaseChain();
    if (IN_PROCESS_PENDING_CHAINS.get(key) === next) {
      IN_PROCESS_PENDING_CHAINS.delete(key);
    }
  }
}

async function readExistingPendingTs(pendingPath, readFileFn = readFile) {
  let raw = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      raw = await readFileFn(pendingPath, 'utf8');
      lastErr = null;
      break;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return null;
      }
      lastErr = err;
      if (attempt < 3 && err && (err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'EBUSY')) {
        await sleepAsync(25 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  if (lastErr) throw lastErr;
  try {
    const existing = JSON.parse(raw);
    if (existing && typeof existing === 'object' && typeof existing.ts === 'number' && Number.isFinite(existing.ts)) {
      return existing.ts;
    }
    return null;
  } catch {
    // JSON 损坏时允许覆盖恢复
    return null;
  }
}

export function formatNotificationText({
  targetMember,
  items = [],
  backlog = [],
  backlogReport = 'filenames',
  pauseLogDisplayPath = '.post-state/watcher-paused.log',
  roomDir,
  now = new Date(),
}) {
  const lines = [];

  if (backlog.length > 0) {
    if (backlogReport === 'count') {
      lines.push(`【暂停/静默期间积压 ${backlog.length} 条，详情见 ${pauseLogDisplayPath}】`);
    } else {
      lines.push(`【暂停/静默期间积压 ${backlog.length} 条】`);
      for (const b of backlog) {
        const timePart = b.detectedTime || b.detectedAt || '';
        const reasonPart = b.reason ? ` · ${b.reason}` : '';
        lines.push(`- ${b.relPath}（${timePart}${reasonPart}）`);
      }
    }
  }

  const tsStr = formatLocalTimestamp(now);
  if (items.length > 0) {
    lines.push(`【自动传信 · ${tsStr}】客厅（${roomDir}）有 ${items.length} 条新信给 ${targetMember.id}：`);
    for (const item of items) {
      const tag = item.priority === 'urgent' ? ' · 紧急' : '';
      lines.push(`- ${item.relPath}（作者：${item.authorId}${tag}）`);
    }
  } else if (backlog.length > 0) {
    lines.push(`【自动传信 · ${tsStr}】静默/暂停已解除，请查看上方积压条子（客厅：${roomDir}）。`);
  }

  lines.push('（由 livingroom-post 自动投递，请查看后按需回复）');
  return lines.join('\n');
}

/**
 * DSH 适配器：向 dsh_companion_dir/state/pending.json 无锁原子写入（.tmp + rename）
 * 严格遵循 @fish-under-sea/dsh-visual-companion 源码字段：ts / kind / text / sessionId
 *
 * 显式附带 `kind: 'letter'`：
 *   带上 `kind: 'letter'` 后渲染层可原样透传 text，不套页面授权外壳、不冒充用户确认；
 *   向后兼容不识别 kind 的旧版本。
 *
 * 上游单槽协议说明（已知边界）：
 *   真实消费端 `@fish-under-sea/dsh-visual-companion` 仅读取 `state/pending.json` 并按内存
 *   `fingerprintOf(pending)` 去重，**消费后不会删除或重命名 pending.json**，也不写消费回执。
 *   因此邮差不能以“文件尚在”推断“尚未被消费”，仍采用同目录 `.tmp + rename` 原子覆盖写，
 *   并确保新写入 `ts` 相对盘上既有 `ts` 严格递增（防同毫秒连续投递指纹冲突）；
 *   同批多信靠 `grace_seconds` 合并，极短窗口内消费端尚未读走上一批时的后写覆盖属于上游单槽协议已知限制。
 */
export async function deliverToDsh({
  targetMember,
  text,
  now = new Date(),
  dryRun = false,
  fsOps = null,
}) {
  if (!targetMember.dshCompanionDir) {
    throw new Error(
      `成员 [member.${targetMember.id}] 使用 client = DSH，但未配置 dsh_companion_dir` +
      `（请填写 @fish-under-sea/dsh-visual-companion 绑定的目录路径）`
    );
  }
  const pendingPath = path.join(targetMember.dshCompanionDir, 'state', 'pending.json');
  const readFileFn = fsOps?.readFile || readFile;

  const doWrite = async () => {
    let finalTs = now.getTime();
    if (existsSync(pendingPath)) {
      const existingTs = await readExistingPendingTs(pendingPath, readFileFn);
      if (existingTs !== null) {
        finalTs = Math.max(finalTs, existingTs + 1);
      }
    }

    const payload = {
      ts: finalTs,
      kind: 'letter',
      text,
    };
    if (targetMember.dshSessionId) {
      payload.sessionId = targetMember.dshSessionId;
    }

    if (!dryRun) {
      await atomicWriteFile(pendingPath, JSON.stringify(payload, null, 2) + '\n', { fsOps });
    }
    return {
      delivered: true,
      dryRun,
      client: 'DSH',
      targetId: targetMember.id,
      pendingPath,
      payload,
      text,
    };
  };

  if (dryRun) {
    return await doWrite();
  }
  return await withPendingWriteLock(pendingPath, doWrite);
}

/**
 * AGY 适配器：结构化输出唤醒文本（供 watch-once 优雅退出后由宿主唤醒主窗）
 */
export async function deliverToAgy({ targetMember, text, items, backlog, now = new Date(), dryRun = false }) {
  return {
    delivered: true,
    dryRun,
    client: 'AGY',
    targetId: targetMember.id,
    ts: now.getTime(),
    items,
    backlog,
    text,
  };
}

export function createAdapterRegistry(customAdapters = {}) {
  const builtIn = {
    DSH: deliverToDsh,
    AGY: deliverToAgy,
  };
  const merged = { ...builtIn };
  for (const [k, fn] of Object.entries(customAdapters)) {
    merged[k.toUpperCase()] = fn;
  }
  return merged;
}

export async function dispatchNotification({
  adapters,
  targetMember,
  items,
  backlog,
  backlogReport,
  pauseLogDisplayPath = '.post-state/watcher-paused.log',
  roomDir,
  now = new Date(),
  dryRun = false,
}) {
  const clientKey = targetMember.client.toUpperCase();
  const fn = adapters[clientKey];
  if (!fn) {
    throw new Error(
      `不支持的客户端类型 "${targetMember.client}"（成员：${targetMember.id}）。\n` +
      `livingroom-post 内置仅实测并支持 AGY 与 DSH；如需接入其他客户端，请按 lib/adapters.mjs 接口自行扩写。`
    );
  }
  const text = formatNotificationText({
    targetMember,
    items,
    backlog,
    backlogReport,
    pauseLogDisplayPath,
    roomDir,
    now,
  });
  return await fn({ targetMember, text, items, backlog, roomDir, now, dryRun });
}
