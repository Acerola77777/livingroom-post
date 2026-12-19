import { existsSync, watch } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import {
  normalizeRelPath,
  shouldIgnorePath,
  matchAuthorBySuffix,
  resolveRecipients,
  parseEnvelopePriority,
} from './matcher.mjs';
import { isInQuietHours, checkRateLimit, pruneSentTimestamps, MonotonicRateGuard } from './quiet.mjs';
import {
  createEmptyState,
  loadMemberState,
  saveMemberState,
  appendPauseLog,
  readFileFingerprint,
  formatLocalTime,
} from './state.mjs';
import { createAdapterRegistry, dispatchNotification } from './adapters.mjs';
import { acquireMemberLock, acquireMemberLocks, inspectMemberLock } from './lock.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sameDirPath(a, b) {
  const ra = path.resolve(a || '');
  const rb = path.resolve(b || '');
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * 递归扫描客厅，仅返回白名单成员后缀匹配且未被忽略的文件。
 * 自动剪枝 scriptDir 与 stateDir，不做无用扫描。
 */
export async function walkRoomFiles(config) {
  const results = [];
  const root = config.general.roomDir;

  async function walk(currentAbs) {
    let entries;
    try {
      entries = await readdir(currentAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absPath = path.join(currentAbs, entry.name);
      const relPath = normalizeRelPath(path.relative(root, absPath));
      if (shouldIgnorePath({ absPath, relPath, config })) {
        continue;
      }
      if (entry.isDirectory()) {
        await walk(absPath);
      } else if (entry.isFile()) {
        const author = matchAuthorBySuffix(relPath, config.members);
        if (author) {
          results.push({ absPath, relPath, author });
        }
      }
    }
  }

  await walk(root);
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

export function isPauseFilePresent(config) {
  if (!config.general.pauseFile) return false;
  return existsSync(path.join(config.general.roomDir, config.general.pauseFile));
}

/**
 * 核验文件非空且稳定（防止读到写了一半的卡盘文件；使用单调时钟防 timer 早醒与系统时钟跳变）
 */
export async function isFileReadyAndStable(
  absPath,
  stabilityDelayMs = 150,
  { monoNow = () => performance.now() } = {}
) {
  try {
    const s1 = await stat(absPath);
    if (!s1.isFile() || s1.size <= 0) return false;
    if (stabilityDelayMs > 0) {
      const startMono = monoNow();
      await sleep(stabilityDelayMs);
      const elapsed = monoNow() - startMono;
      if (elapsed < stabilityDelayMs) {
        const remaining = Math.ceil(stabilityDelayMs - elapsed);
        if (remaining > 0) {
          await sleep(remaining);
        }
      }
      const s2 = await stat(absPath);
      if (!s2.isFile() || s2.size <= 0) return false;
      if (s1.size !== s2.size || s1.mtimeMs !== s2.mtimeMs) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function printStartupBanner(config, targetMembers, log = console.log) {
  const names = targetMembers.map((m) => `${m.id}(${m.client})`).join(', ');
  log(`[livingroom-post] targets:   ${names}`);
  log(`[livingroom-post] watching:  ${config.general.roomDir}  (room_dir = ${config.general.roomDirRaw})`);
  log(`[livingroom-post] state_dir: ${config.stateDir}`);
}

/**
 * 确保成员账本存在；首次启动按 baseline_on_start 建账不推送。
 * 若检测到 roomDir 发生变更，同样按 baseline_on_start 安全重建基线以防全量误轰炸。
 */
export async function ensureMemberBaseline({ config, targetMember, log = console.log, forceRebuild = false }) {
  const loaded = await loadMemberState(config.stateDir, targetMember.id);
  const roomChanged = loaded.exists && loaded.state.roomDir && !sameDirPath(loaded.state.roomDir, config.general.roomDir);

  if (loaded.exists && !roomChanged && !forceRebuild) {
    return { initialized: false, count: Object.keys(loaded.state.seen).length, state: loaded.state };
  }

  const state = createEmptyState(targetMember.id, config.general.roomDir);
  if (roomChanged) {
    log(
      `[${targetMember.id}] warning: room_dir changed (${loaded.state.roomDir} -> ${config.general.roomDir}), ` +
      `re-evaluating baseline`
    );
  }

  if (config.general.baselineOnStart || forceRebuild) {
    const allFiles = await walkRoomFiles(config);
    let count = 0;
    for (const f of allFiles) {
      if (f.author.id === targetMember.id) continue;
      try {
        const fp = await readFileFingerprint(f.absPath);
        state.seen[f.relPath] = {
          sha256: fp.sha256,
          size: fp.size,
          mtimeMs: fp.mtimeMs,
          updatedAt: new Date().toISOString(),
        };
        count += 1;
      } catch {
        // 忽略扫描瞬间已删除或不可读的文件
      }
    }
    await saveMemberState(config.stateDir, targetMember.id, state);
    log(
      `[${targetMember.id}] baseline: ${loaded.exists ? '重建基线' : 'state 不存在'} -> ` +
      `建账 ${count} 个历史文件，不推送`
    );
    return { initialized: true, count, state };
  }

  await saveMemberState(config.stateDir, targetMember.id, state);
  log(`[${targetMember.id}] baseline: baseline_on_start = false -> 建立空账本`);
  return { initialized: true, count: 0, state };
}

/**
 * 针对单个目标成员，处理一批候选文件（或全量扫描增量）以及既有积压。
 */
export async function processTargetBatch({
  config,
  targetMember,
  candidateRelPaths = null,
  excludeRelPaths = null,
  now = new Date(),
  dryRun = false,
  stabilityDelayMs = 150,
  adapters = createAdapterRegistry(),
  monotonicRateGuard = null,
  monoNow = () => performance.now(),
  log = console.log,
}) {
  const { state } = await ensureMemberBaseline({ config, targetMember, log });
  const excludeSet = excludeRelPaths ? new Set(Array.from(excludeRelPaths, (p) => normalizeRelPath(p))) : null;

  // 确定候选文件
  let candidates = [];
  if (candidateRelPaths === null) {
    const all = await walkRoomFiles(config);
    candidates = all.filter((f) => f.author.id !== targetMember.id);
  } else {
    const uniq = Array.from(new Set(candidateRelPaths.map((p) => normalizeRelPath(p))));
    for (const relPath of uniq) {
      const absPath = path.resolve(config.general.roomDir, relPath);
      if (shouldIgnorePath({ absPath, relPath, config })) continue;
      const author = matchAuthorBySuffix(relPath, config.members);
      if (!author) continue;
      const recipients = resolveRecipients(author.id, config.members, targetMember.id);
      if (recipients.length === 0) continue;
      candidates.push({ absPath, relPath, author });
    }
  }

  if (excludeSet && excludeSet.size > 0) {
    candidates = candidates.filter((c) => !excludeSet.has(c.relPath));
  }

  const archived = [];
  const deliverables = [];
  const unstablePaths = [];
  const seenUpdates = {};

  for (const item of candidates) {
    const prev = state.seen[item.relPath];
    // 全量兜底扫描快路径：已见过且 size/mtimeMs 完全未变的冷文件直接秒过，
    // 避免对几十上百个历史文件逐一串行 sleep(stabilityDelayMs) 造成长时间 busy 阻塞
    if (candidateRelPaths === null && prev) {
      try {
        const fastStat = await stat(item.absPath);
        if (
          fastStat.isFile() &&
          fastStat.size === prev.size &&
          Math.abs(fastStat.mtimeMs - prev.mtimeMs) < 1
        ) {
          continue;
        }
      } catch {
        continue;
      }
    }

    const ready = await isFileReadyAndStable(item.absPath, stabilityDelayMs, { monoNow });
    if (!ready) {
      unstablePaths.push(item.relPath);
      continue;
    }

    let fp;
    try {
      fp = await readFileFingerprint(item.absPath);
    } catch {
      continue;
    }

    if (prev && prev.sha256 === fp.sha256) {
      continue;
    }

    const basename = path.posix.basename(item.relPath);
    const priority = parseEnvelopePriority(fp.content, basename, config.general.urgentPrefix);
    const seenEntry = {
      sha256: fp.sha256,
      size: fp.size,
      mtimeMs: fp.mtimeMs,
      updatedAt: now.toISOString(),
    };

    if (priority === 'archive') {
      archived.push({ relPath: item.relPath, authorId: item.author.id, priority });
      state.seen[item.relPath] = seenEntry;
      continue;
    }

    seenUpdates[item.relPath] = seenEntry;
    deliverables.push({
      relPath: item.relPath,
      absPath: item.absPath,
      authorId: item.author.id,
      priority,
      sha256: fp.sha256,
    });
  }

  if (archived.length > 0 && !dryRun) {
    await saveMemberState(config.stateDir, targetMember.id, state);
    log(`[${targetMember.id}] archive: 仅归档 ${archived.length} 条（不唤醒）`);
  }

  // 若既无新件也无积压，直接返回
  if (deliverables.length === 0 && state.backlog.length === 0) {
    return { action: 'noop', targetId: targetMember.id, archived, deliverables: [], backlog: [], unstablePaths };
  }

  const hasUrgent = deliverables.some((d) => d.priority === 'urgent');
  const pausedByFlag = !config.general.enabled;
  const pausedByFile = isPauseFilePresent(config);
  const inQuiet = isInQuietHours(now, config.general.quietHours);
  const rateCheck = checkRateLimit(state.sentTimestamps, now.getTime(), config.general);
  const monoRateCheck = monotonicRateGuard ? monotonicRateGuard.check() : { allowed: true, reason: null };

  let blockReason = null;
  if (pausedByFlag) {
    blockReason = 'disabled';
  } else if (pausedByFile) {
    blockReason = `pause_file(${config.general.pauseFile})`;
  } else if (inQuiet && !hasUrgent) {
    blockReason = `quiet_hours(${config.general.quietHoursRaw})`;
  } else if (!rateCheck.allowed) {
    blockReason = rateCheck.reason;
  } else if (!monoRateCheck.allowed) {
    blockReason = monoRateCheck.reason;
  }

  if (blockReason) {
    if (deliverables.length > 0) {
      const detectedTime = formatLocalTime(now);
      const detectedAt = now.toISOString();
      for (const d of deliverables) {
        state.seen[d.relPath] = seenUpdates[d.relPath];
        state.backlog.push({
          relPath: d.relPath,
          authorId: d.authorId,
          priority: d.priority,
          detectedAt,
          detectedTime,
          reason: blockReason,
        });
        if (!dryRun) {
          await appendPauseLog(
            config.stateDir,
            targetMember.id,
            `DEFERRED (${blockReason}): ${d.relPath} [author=${d.authorId}, priority=${d.priority}]`
          );
        }
      }
      if (!dryRun) {
        await saveMemberState(config.stateDir, targetMember.id, state);
      }
      log(`[${targetMember.id}] deferred (${blockReason}): 积压 ${deliverables.length} 条（累计 ${state.backlog.length} 条）`);
      return {
        action: 'deferred',
        reason: blockReason,
        targetId: targetMember.id,
        archived,
        deliverables,
        backlog: [...state.backlog],
        unstablePaths,
      };
    }
    return {
      action: 'blocked_backlog_waiting',
      reason: blockReason,
      targetId: targetMember.id,
      archived,
      deliverables: [],
      backlog: [...state.backlog],
      unstablePaths,
    };
  }

  // 允许投递：把积压清单 + 本批 deliverables 合并成 1 条通知发出
  const backlogToReport = [...state.backlog];
  const delivery = await dispatchNotification({
    adapters,
    targetMember,
    items: deliverables,
    backlog: backlogToReport,
    backlogReport: config.general.backlogReport,
    roomDir: config.general.roomDir,
    now,
    dryRun,
  });

  if (!dryRun) {
    for (const [relPath, entry] of Object.entries(seenUpdates)) {
      state.seen[relPath] = entry;
    }
    state.backlog = [];
    state.sentTimestamps = pruneSentTimestamps([...state.sentTimestamps, now.getTime()], now.getTime());
    await saveMemberState(config.stateDir, targetMember.id, state);
    if (monotonicRateGuard) {
      monotonicRateGuard.record();
    }
  }

  log(
    `[${targetMember.id}] delivered (${targetMember.client}${dryRun ? ' DRY-RUN' : ''}): ` +
    `${deliverables.length} 条新信` +
    (backlogToReport.length > 0 ? ` + 补报积压 ${backlogToReport.length} 条` : '')
  );

  return {
    action: 'delivered',
    targetId: targetMember.id,
    archived,
    deliverables,
    backlog: backlogToReport,
    delivery,
    unstablePaths,
  };
}

/**
 * 滑动防抖批处理（单调时钟驱动）：
 * 每次有新事件重置计时器，安静满 graceMs 后一次性合并吐出；
 * 同时通过单调时钟 performance.now() + maxWaitMs 硬上限防止持续事件引发滑动饥饿或时钟跳变漂移。
 */
export class SlidingBatchDebouncer {
  constructor(graceMs, onFlush, { maxWaitMs = null, monoNow = () => performance.now() } = {}) {
    this.graceMs = Math.max(0, Number(graceMs) || 0);
    const defaultMaxWait = this.graceMs > 0 ? Math.max(this.graceMs * 3, 25000) : 0;
    this.maxWaitMs = maxWaitMs === null ? defaultMaxWait : Math.max(this.graceMs, Number(maxWaitMs) || 0);
    this.monoNow = monoNow;
    this.onFlush = onFlush;
    this.pending = new Set();
    this.timer = null;
    this.maxTimer = null;
    this.batchStartMono = null;
    this.lastEventMono = null;
    this.closed = false;
  }

  getStats() {
    if (this.batchStartMono === null) {
      return { pendingCount: this.pending.size, elapsedSinceFirstMs: 0, elapsedSinceLastMs: 0 };
    }
    const nowMono = this.monoNow();
    return {
      pendingCount: this.pending.size,
      elapsedSinceFirstMs: Math.max(0, nowMono - this.batchStartMono),
      elapsedSinceLastMs: Math.max(0, nowMono - (this.lastEventMono ?? nowMono)),
    };
  }

  _flushNow() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.maxTimer) {
      clearTimeout(this.maxTimer);
      this.maxTimer = null;
    }
    this.batchStartMono = null;
    this.lastEventMono = null;
    const batch = Array.from(this.pending);
    this.pending.clear();
    if (batch.length > 0 && !this.closed) {
      Promise.resolve(this.onFlush(batch)).catch(() => {});
    }
  }

  add(relPath) {
    if (this.closed) return;
    const nowMono = this.monoNow();
    if (this.batchStartMono === null) {
      this.batchStartMono = nowMono;
    }
    this.lastEventMono = nowMono;
    this.pending.add(normalizeRelPath(relPath));

    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    let nextGraceDelay = this.graceMs;
    if (this.maxWaitMs > 0) {
      const elapsed = Math.max(0, nowMono - this.batchStartMono);
      const remainingMax = Math.max(0, this.maxWaitMs - elapsed);
      if (remainingMax <= 0) {
        this._flushNow();
        return;
      }
      nextGraceDelay = Math.min(this.graceMs, remainingMax);
      if (!this.maxTimer) {
        this.maxTimer = setTimeout(() => {
          this._flushNow();
        }, remainingMax);
      }
    }

    this.timer = setTimeout(() => {
      this._flushNow();
    }, nextGraceDelay);
  }

  close() {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.maxTimer) {
      clearTimeout(this.maxTimer);
      this.maxTimer = null;
    }
    this.batchStartMono = null;
    this.lastEventMono = null;
    this.pending.clear();
  }
}

export function selectTargetMembers(config, targetMemberId = null) {
  if (targetMemberId) {
    const m = config.members[targetMemberId];
    if (!m) {
      throw new Error(
        `未在配置中找到成员 "${targetMemberId}"（已配置成员：${Object.keys(config.members).join(', ')}）`
      );
    }
    return [m];
  }
  return Object.values(config.members);
}

/**
 * 一次性守望（AGY 专用）：
 * 1) 建基线；
 * 2) 先执行一次断线补扫（如有断线期漏网新条或到期积压立即输出退出）；
 * 3) 开启 fs.watch + 滑动宽限期 + 轻量兜底核对，一旦成功投递一批立即关闭退出。
 */
export async function runWatchOnce({
  config,
  targetMemberId,
  dryRun = false,
  stabilityDelayMs = 150,
  adapters = createAdapterRegistry(),
  signal = null,
  log = console.log,
  nowFn = () => new Date(),
  monoNow = () => performance.now(),
  useLock = true,
  lockOptions = {},
}) {
  const [targetMember] = selectTargetMembers(config, targetMemberId);
  if (signal?.aborted) {
    return { action: 'aborted', targetId: targetMember.id };
  }
  const lockHandle = useLock
    ? acquireMemberLock(config.stateDir, targetMember.id, {
        mode: 'watch-once',
        nowFn,
        log,
        ...lockOptions,
      })
    : null;

  try {
    printStartupBanner(config, [targetMember], log);
    await ensureMemberBaseline({ config, targetMember, log });
    if (signal?.aborted) {
      return { action: 'aborted', targetId: targetMember.id };
    }

    // 启动先补扫一次（兜底断线期间的新条与到期积压）
    const initial = await processTargetBatch({
      config,
      targetMember,
      candidateRelPaths: null,
      now: nowFn(),
      dryRun,
      stabilityDelayMs,
      adapters,
      monoNow,
      log,
    });
    if (initial.action === 'delivered') {
      return initial;
    }

    if (signal?.aborted) {
      return { action: 'aborted', targetId: targetMember.id };
    }

    return await new Promise((resolve, reject) => {
      let settled = false;
      let busy = false;
      let queuedPaths = new Set();
      let queuedFullScan = false;
      let watcher = null;
      let fallbackTimer = null;
      let debouncer = null;
      const pollIntervalMs = config.general.fallbackPollSeconds > 0 ? config.general.fallbackPollSeconds * 1000 : 0;
      let lastPollMono = monoNow();

      const cleanup = () => {
        if (settled) return;
        settled = true;
        if (debouncer) {
          debouncer.close();
          debouncer = null;
        }
        if (fallbackTimer) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        if (watcher) {
          try {
            watcher.close();
          } catch {
            // ignore
          }
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const finish = (res) => {
        cleanup();
        resolve(res);
      };

      const fail = (err) => {
        cleanup();
        reject(err);
      };

      const onAbort = () => {
        finish({ action: 'aborted', targetId: targetMember.id });
      };

      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const flushBatch = async (batchOrNull, { excludeRelPaths = null } = {}) => {
        if (settled) return;
        if (busy) {
          if (batchOrNull === null) {
            queuedFullScan = true;
          } else if (Array.isArray(batchOrNull)) {
            for (const p of batchOrNull) queuedPaths.add(p);
          }
          return;
        }
        busy = true;
        try {
          const res = await processTargetBatch({
            config,
            targetMember,
            candidateRelPaths: batchOrNull,
            excludeRelPaths,
            now: nowFn(),
            dryRun,
            stabilityDelayMs,
            adapters,
            monoNow,
            log,
          });
          if (res.action === 'delivered') {
            finish(res);
            return;
          }
          if (Array.isArray(res.unstablePaths) && res.unstablePaths.length > 0) {
            for (const p of res.unstablePaths) queuedPaths.add(p);
          }
        } catch (err) {
          fail(err);
          return;
        } finally {
          busy = false;
        }

        if (!settled) {
          if (queuedFullScan) {
            queuedFullScan = false;
            queuedPaths.clear();
            const pendingNow = debouncer.pending.size > 0 ? Array.from(debouncer.pending) : null;
            Promise.resolve(flushBatch(null, { excludeRelPaths: pendingNow })).catch(() => {});
          } else if (queuedPaths.size > 0) {
            const next = Array.from(queuedPaths);
            queuedPaths.clear();
            for (const p of next) debouncer.add(p);
          }
        }
      };

      debouncer = new SlidingBatchDebouncer(config.general.graceSeconds * 1000, flushBatch, { monoNow });

      if (Array.isArray(initial.unstablePaths) && initial.unstablePaths.length > 0) {
        for (const p of initial.unstablePaths) debouncer.add(p);
      }

      try {
        watcher = watch(config.general.roomDir, { recursive: true }, (_eventType, filename) => {
          if (!filename || settled) return;
          const relPath = normalizeRelPath(String(filename));
          const absPath = path.resolve(config.general.roomDir, relPath);
          if (shouldIgnorePath({ absPath, relPath, config })) return;
          const author = matchAuthorBySuffix(relPath, config.members);
          if (!author || author.id === targetMember.id) return;
          debouncer.add(relPath);
        });
        watcher.on('error', (err) => {
          log(`[${targetMember.id}] watcher error: ${err.message}`);
        });
      } catch (err) {
        fail(err);
        return;
      }

      const scheduleNextFallback = () => {
        if (settled || pollIntervalMs <= 0) return;
        const elapsed = Math.max(0, monoNow() - lastPollMono);
        const delay = Math.max(10, pollIntervalMs - Math.min(elapsed, pollIntervalMs));
        fallbackTimer = setTimeout(async () => {
          fallbackTimer = null;
          if (settled) return;
          lastPollMono = monoNow();
          if (!busy) {
            const exclude = debouncer.pending.size > 0 ? Array.from(debouncer.pending) : null;
            await flushBatch(null, { excludeRelPaths: exclude });
          }
          scheduleNextFallback();
        }, delay);
      };

      if (pollIntervalMs > 0) {
        scheduleNextFallback();
      }

      log(`[${targetMember.id}] watch-once ready (grace=${config.general.graceSeconds}s, waiting for new notes...)`);
    });
  } finally {
    if (lockHandle) {
      lockHandle.release();
    }
  }
}

/**
 * 常驻守望（DSH / 多目标模式）：持续监听并通过适配器推送，直到 signal 中止。
 */
export async function runWatchForever({
  config,
  targetMemberId = null,
  dryRun = false,
  stabilityDelayMs = 150,
  adapters = createAdapterRegistry(),
  signal = null,
  log = console.log,
  nowFn = () => new Date(),
  monoNow = () => performance.now(),
  onResult = null,
  useLock = true,
  lockOptions = {},
}) {
  const targets = selectTargetMembers(config, targetMemberId);
  if (signal?.aborted) {
    return { action: 'stopped' };
  }
  const lockHandle = useLock
    ? acquireMemberLocks(
        config.stateDir,
        targets.map((t) => t.id),
        {
          mode: 'watch',
          nowFn,
          log,
          ...lockOptions,
        }
      )
    : null;

  try {
    printStartupBanner(config, targets, log);

    const monoGuards = new Map();
    for (const m of targets) {
      monoGuards.set(
        m.id,
        new MonotonicRateGuard({
          maxPerHour: config.general.maxPerHour,
          maxPerDay: config.general.maxPerDay,
          monoNow,
        })
      );
    }

    const initialUnstable = new Set();
    for (const targetMember of targets) {
      if (signal?.aborted) {
        return { action: 'stopped' };
      }
      await ensureMemberBaseline({ config, targetMember, log });
      if (signal?.aborted) {
        return { action: 'stopped' };
      }
      const initRes = await processTargetBatch({
        config,
        targetMember,
        candidateRelPaths: null,
        now: nowFn(),
        dryRun,
        stabilityDelayMs,
        adapters,
        monotonicRateGuard: monoGuards.get(targetMember.id),
        monoNow,
        log,
      });
      if (Array.isArray(initRes.unstablePaths)) {
        for (const p of initRes.unstablePaths) initialUnstable.add(p);
      }
      if (onResult && initRes.action !== 'noop') onResult(initRes);
    }

    if (signal?.aborted) {
      return { action: 'stopped' };
    }

    return await new Promise((resolve, reject) => {
      let closed = false;
      let busy = false;
      let queuedPaths = new Set();
      let queuedFullScan = false;
      let watcher = null;
      let fallbackTimer = null;
      let debouncer = null;
      const pollIntervalMs = config.general.fallbackPollSeconds > 0 ? config.general.fallbackPollSeconds * 1000 : 0;
      let lastPollMono = monoNow();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (debouncer) {
          debouncer.close();
          debouncer = null;
        }
        if (fallbackTimer) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        if (watcher) {
          try {
            watcher.close();
          } catch {
            // ignore
          }
        }
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        cleanup();
        resolve({ action: 'stopped' });
      };

      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const flushBatch = async (batchOrNull, { excludeRelPaths = null } = {}) => {
        if (closed) return;
        if (busy) {
          if (batchOrNull === null) {
            queuedFullScan = true;
          } else if (Array.isArray(batchOrNull)) {
            for (const p of batchOrNull) queuedPaths.add(p);
          }
          return;
        }
        busy = true;
        try {
          for (const targetMember of targets) {
            if (closed) break;
            try {
              const res = await processTargetBatch({
                config,
                targetMember,
                candidateRelPaths: batchOrNull,
                excludeRelPaths,
                now: nowFn(),
                dryRun,
                stabilityDelayMs,
                adapters,
                monotonicRateGuard: monoGuards.get(targetMember.id),
                monoNow,
                log,
              });
              if (Array.isArray(res.unstablePaths) && res.unstablePaths.length > 0) {
                for (const p of res.unstablePaths) queuedPaths.add(p);
              }
              if (onResult && res.action !== 'noop') onResult(res);
            } catch (err) {
              log(`[${targetMember.id}] error: ${err.message}`);
            }
          }
        } finally {
          busy = false;
        }

        if (!closed) {
          if (queuedFullScan) {
            queuedFullScan = false;
            queuedPaths.clear();
            const pendingNow = debouncer.pending.size > 0 ? Array.from(debouncer.pending) : null;
            Promise.resolve(flushBatch(null, { excludeRelPaths: pendingNow })).catch(() => {});
          } else if (queuedPaths.size > 0) {
            const next = Array.from(queuedPaths);
            queuedPaths.clear();
            for (const p of next) debouncer.add(p);
          }
        }
      };

      debouncer = new SlidingBatchDebouncer(config.general.graceSeconds * 1000, flushBatch, { monoNow });

      for (const p of initialUnstable) {
        debouncer.add(p);
      }

      try {
        watcher = watch(config.general.roomDir, { recursive: true }, (_eventType, filename) => {
          if (!filename || closed) return;
          const relPath = normalizeRelPath(String(filename));
          const absPath = path.resolve(config.general.roomDir, relPath);
          if (shouldIgnorePath({ absPath, relPath, config })) return;
          const author = matchAuthorBySuffix(relPath, config.members);
          if (!author) return;
          if (!targets.some((t) => t.id !== author.id)) return;
          debouncer.add(relPath);
        });
        watcher.on('error', (err) => {
          log(`[livingroom-post] watcher error: ${err.message}`);
        });
      } catch (err) {
        cleanup();
        reject(err);
        return;
      }

      const scheduleNextFallback = () => {
        if (closed || pollIntervalMs <= 0) return;
        const elapsed = Math.max(0, monoNow() - lastPollMono);
        const delay = Math.max(10, pollIntervalMs - Math.min(elapsed, pollIntervalMs));
        fallbackTimer = setTimeout(async () => {
          fallbackTimer = null;
          if (closed) return;
          lastPollMono = monoNow();
          if (!busy) {
            const exclude = debouncer.pending.size > 0 ? Array.from(debouncer.pending) : null;
            await flushBatch(null, { excludeRelPaths: exclude });
          }
          scheduleNextFallback();
        }, delay);
      };

      if (pollIntervalMs > 0) {
        scheduleNextFallback();
      }

      log(`[livingroom-post] watch ready (grace=${config.general.graceSeconds}s, Ctrl+C to stop)`);
    });
  } finally {
    if (lockHandle) {
      lockHandle.release();
    }
  }
}

/**
 * 只读状态体检：查看当前绝对路径、静默/暂停状态、成员锁、积压条数及盘上尚未消费的新条
 */
export async function inspectStatus({ config, targetMemberId = null, now = new Date(), lockOptions = {} }) {
  const targets = selectTargetMembers(config, targetMemberId);
  const allFiles = await walkRoomFiles(config);
  const pausedByFile = isPauseFilePresent(config);
  const inQuiet = isInQuietHours(now, config.general.quietHours);

  const memberReports = [];
  for (const m of targets) {
    const loaded = await loadMemberState(config.stateDir, m.id);
    const state = loaded.state;
    const unread = [];
    if (loaded.exists) {
      for (const f of allFiles) {
        if (f.author.id === m.id) continue;
        try {
          const fp = await readFileFingerprint(f.absPath);
          const prev = state.seen[f.relPath];
          if (!prev || prev.sha256 !== fp.sha256) {
            unread.push(f.relPath);
          }
        } catch {
          // ignore
        }
      }
    }
    const rate = state
      ? checkRateLimit(state.sentTimestamps, now.getTime(), config.general)
      : { allowed: true, countHour: 0, countDay: 0 };
    const lockInfo = inspectMemberLock(config.stateDir, m.id, {
      nowMs: now.getTime(),
      ...lockOptions,
    });

    memberReports.push({
      id: m.id,
      client: m.client,
      suffix: m.suffix,
      baselineExists: loaded.exists,
      seenCount: state ? Object.keys(state.seen).length : 0,
      backlogCount: state ? state.backlog.length : 0,
      backlog: state ? state.backlog : [],
      unreadOnDisk: unread,
      rateHour: `${rate.countHour}/${config.general.maxPerHour}`,
      rateDay: `${rate.countDay}/${config.general.maxPerDay}`,
      lock: {
        locked: lockInfo.locked,
        stale: lockInfo.stale,
        pid: lockInfo.holder?.pid ?? null,
        mode: lockInfo.holder?.mode ?? null,
        startedAt: lockInfo.holder?.startedAt ?? null,
        reason: lockInfo.reason,
        lockPath: lockInfo.lockPath,
      },
    });
  }

  return {
    roomDir: config.general.roomDir,
    roomDirRaw: config.general.roomDirRaw,
    stateDir: config.stateDir,
    configPath: config.configPath,
    enabled: config.general.enabled,
    pausedByFile,
    inQuietHours: inQuiet,
    quietHours: config.general.quietHoursRaw,
    graceSeconds: config.general.graceSeconds,
    members: memberReports,
  };
}
