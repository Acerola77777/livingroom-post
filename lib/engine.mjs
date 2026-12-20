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
import {
  isInQuietHours,
  checkRateLimit,
  pruneSentTimestamps,
  computeNextUnblockDelayMs,
  MonotonicRateGuard,
} from './quiet.mjs';
import {
  createEmptyState,
  loadMemberState,
  saveMemberState,
  appendPauseLog,
  readFileFingerprint,
  formatLocalTime,
  resolveRealDirPath,
} from './state.mjs';
import { createAdapterRegistry, dispatchNotification } from './adapters.mjs';
import { acquireMemberLock, acquireMemberLocks, inspectMemberLock } from './lock.mjs';

// Node setTimeout 32-bit signed int 上限为 2,147,483,647 ms，超过会静默退化为 1ms；此处保留安全余量分段调度
export const MAX_SAFE_TIMEOUT_MS = 2_147_483_000;
const MAX_UNSTABLE_RETRIES = 6;

/**
 * 分段安全长定时器：突破 Node setTimeout 24.85 天 32 位溢出上限，永不退化为 1ms。
 */
export function scheduleLongTimeout(fn, delayMs) {
  let cancelled = false;
  let timer = null;
  let remainingMs = Math.max(0, Number.isFinite(Number(delayMs)) ? Number(delayMs) : 0);

  const arm = () => {
    if (cancelled) return;
    const slice = Math.min(remainingMs, MAX_SAFE_TIMEOUT_MS);
    remainingMs = Math.max(0, remainingMs - slice);
    timer = setTimeout(() => {
      timer = null;
      if (cancelled) return;
      if (remainingMs > 0) {
        arm();
      } else {
        fn();
      }
    }, slice);
  };

  arm();

  return {
    cancel() {
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

function sleep(ms, signal = null) {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let handle = null;
    const onAbort = () => {
      if (handle) {
        handle.cancel();
        handle = null;
      }
      resolve();
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    handle = scheduleLongTimeout(() => {
      handle = null;
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);
  });
}

function sameDirPath(a, b) {
  const ra = path.resolve(a || '');
  const rb = path.resolve(b || '');
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isRootPauseFileEvent(relPath, config) {
  if (!config.general.pauseFile) return false;
  const norm = normalizeRelPath(relPath);
  const pauseNorm = normalizeRelPath(config.general.pauseFile);
  return norm.toLowerCase() === pauseNorm.toLowerCase();
}

function getPauseLogDisplayPath(config) {
  const defaultRel = '.post-state/watcher-paused.log';
  if (!config.stateDir || !config.iniDir) return defaultRel;
  if (config.stateRootDir && sameDirPath(config.stateDir, config.stateRootDir)) {
    return defaultRel;
  }
  const rel = normalizeRelPath(path.relative(config.iniDir, path.join(config.stateDir, 'watcher-paused.log')));
  return rel && !rel.startsWith('..') ? rel : path.join(config.stateDir, 'watcher-paused.log');
}

/**
 * 递归扫描客厅，仅返回白名单成员后缀匹配且未被忽略的文件。
 * 严格子目录部署时自动剪枝 scriptDir；根目录部署时仅排除工具自身清单与 .post-state/。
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
 * 精细区分文件状态：'ready' | 'missing' | 'unstable' | 'aborted'
 * - ENOENT / ENOTDIR / 非普通文件 -> 'missing'（直接出队，绝不形成无限重试）
 * - 0 字节 / size 或 mtime 变化 / 瞬时占用 -> 'unstable'（供有限退避重试）
 * - signal 中止 -> 'aborted'（立刻退出，绝不继续进入投递）
 */
export async function checkFileStability(
  absPath,
  stabilityDelayMs = 150,
  { monoNow = () => performance.now(), signal = null } = {}
) {
  if (signal?.aborted) return { status: 'aborted' };
  let s1;
  try {
    s1 = await stat(absPath);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { status: 'missing' };
    }
    return { status: 'unstable' };
  }
  if (!s1.isFile()) return { status: 'missing' };
  if (s1.size <= 0) return { status: 'unstable' };

  if (stabilityDelayMs > 0) {
    const startMono = monoNow();
    if (signal?.aborted) return { status: 'aborted' };
    await sleep(stabilityDelayMs, signal);
    if (signal?.aborted) return { status: 'aborted' };
    const elapsed = monoNow() - startMono;
    if (signal?.aborted) return { status: 'aborted' };
    if (elapsed < stabilityDelayMs) {
      const remaining = Math.ceil(stabilityDelayMs - elapsed);
      if (remaining > 0) {
        await sleep(remaining, signal);
        if (signal?.aborted) return { status: 'aborted' };
      }
    }
    let s2;
    try {
      s2 = await stat(absPath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return { status: 'missing' };
      }
      return { status: 'unstable' };
    }
    if (!s2.isFile()) return { status: 'missing' };
    if (s2.size <= 0) return { status: 'unstable' };
    if (s1.size !== s2.size || s1.mtimeMs !== s2.mtimeMs) return { status: 'unstable' };
  }

  if (signal?.aborted) return { status: 'aborted' };
  return { status: 'ready' };
}

/**
 * 核验文件非空且稳定（兼容导出接口，返回 boolean）
 */
export async function isFileReadyAndStable(
  absPath,
  stabilityDelayMs = 150,
  { monoNow = () => performance.now(), signal = null } = {}
) {
  const res = await checkFileStability(absPath, stabilityDelayMs, { monoNow, signal });
  return res.status === 'ready';
}

export function printStartupBanner(config, targetMembers, log = console.log) {
  const names = targetMembers.map((m) => `${m.id}(${m.client})`).join(', ');
  log(`[livingroom-post] targets:   ${names}`);
  log(`[livingroom-post] watching:  ${config.general.roomDir}  (room_dir = ${config.general.roomDirRaw})`);
  log(`[livingroom-post] state_dir: ${config.stateDir}`);
}

/**
 * 确保成员账本存在；首次启动按 baseline_on_start 建账不推送。
 * 若检测到 roomDir 或其底层实际目标路径（roomRealDir，含目录联接/符号链接迁移）发生变更，
 * 同样按 baseline_on_start 安全重建基线以防全量误轰炸。
 * dryRun = true 时严守演练承诺，仅在内存中构造状态、绝不落盘修改账本。
 */
export async function ensureMemberBaseline({
  config,
  targetMember,
  log = console.log,
  forceRebuild = false,
  dryRun = false,
  signal = null,
  memoryStateMap = null,
}) {
  const currentRealDir = resolveRealDirPath(config.general.roomDir);

  if (dryRun && memoryStateMap && memoryStateMap.has(targetMember.id) && !forceRebuild) {
    const cached = memoryStateMap.get(targetMember.id);
    const cachedRealChanged =
      Boolean(cached.roomRealDir) && !sameDirPath(cached.roomRealDir, currentRealDir);
    if (!cachedRealChanged) {
      return {
        initialized: false,
        dryRun: true,
        roomChanged: false,
        currentRealDir,
        count: Object.keys(cached.seen).length,
        state: cached,
      };
    }
  }

  const loaded = await loadMemberState(config.stateDir, targetMember.id);
  const logicalChanged =
    loaded.exists &&
    Boolean(loaded.state.roomDir) &&
    !sameDirPath(loaded.state.roomDir, config.general.roomDir);
  const realChanged =
    loaded.exists &&
    Boolean(loaded.state.roomRealDir) &&
    Boolean(currentRealDir) &&
    !sameDirPath(loaded.state.roomRealDir, currentRealDir);
  const roomChanged = loaded.exists && (logicalChanged || realChanged);

  if (loaded.exists && !roomChanged && !forceRebuild) {
    if (!loaded.state.roomRealDir && currentRealDir) {
      loaded.state.roomRealDir = currentRealDir;
      // 旧账本首次回填 roomRealDir 时在非 dry-run 模式下立即持久化，确保后续联接迁移检测立刻生效
      if (!dryRun) {
        await saveMemberState(config.stateDir, targetMember.id, loaded.state);
      }
    }
    if (dryRun && memoryStateMap) {
      memoryStateMap.set(targetMember.id, loaded.state);
    }
    return {
      initialized: false,
      dryRun,
      roomChanged: false,
      currentRealDir,
      count: Object.keys(loaded.state.seen).length,
      state: loaded.state,
    };
  }

  const state = createEmptyState(
    targetMember.id,
    config.general.roomDir,
    currentRealDir
  );
  if (roomChanged) {
    const oldDesc = realChanged
      ? `${loaded.state.roomDir} [real: ${loaded.state.roomRealDir}]`
      : loaded.state.roomDir;
    const newDesc = realChanged
      ? `${config.general.roomDir} [real: ${currentRealDir}]`
      : config.general.roomDir;
    log(`[${targetMember.id}] warning: room_dir changed (${oldDesc} -> ${newDesc}), re-evaluating baseline`);
  }

  if (config.general.baselineOnStart || forceRebuild) {
    const allFiles = await walkRoomFiles(config);
    let count = 0;
    for (const f of allFiles) {
      if (signal?.aborted) {
        return { initialized: false, aborted: true, dryRun, roomChanged, currentRealDir, count, state };
      }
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
    if (!dryRun) {
      await saveMemberState(config.stateDir, targetMember.id, state);
    } else if (memoryStateMap) {
      memoryStateMap.set(targetMember.id, state);
    }
    log(
      `[${targetMember.id}] baseline${dryRun ? ' (DRY-RUN)' : ''}: ` +
      `${loaded.exists ? '重建基线' : 'state 不存在'} -> 建账 ${count} 个历史文件，不推送`
    );
    return { initialized: true, dryRun, roomChanged, currentRealDir, count, state };
  }

  if (!dryRun) {
    await saveMemberState(config.stateDir, targetMember.id, state);
  } else if (memoryStateMap) {
    memoryStateMap.set(targetMember.id, state);
  }
  log(`[${targetMember.id}] baseline${dryRun ? ' (DRY-RUN)' : ''}: baseline_on_start = false -> 建立空账本`);
  return { initialized: true, dryRun, roomChanged, currentRealDir, count: 0, state };
}

/**
 * 针对单个目标成员，处理一批候选文件（或全量扫描增量）以及既有积压。
 */
export async function processTargetBatch({
  config,
  targetMember,
  candidateRelPaths = null,
  excludeRelPaths = null,
  forceVerifyRelPaths = null,
  now = null,
  nowFn = null,
  dryRun = false,
  stabilityDelayMs = 150,
  adapters = createAdapterRegistry(),
  monotonicRateGuard = null,
  monoNow = () => performance.now(),
  signal = null,
  memoryStateMap = null,
  log = console.log,
}) {
  if (signal?.aborted) {
    return { action: 'aborted', targetId: targetMember.id, archived: [], deliverables: [], backlog: [], unstablePaths: [] };
  }

  // 分离扫描时间、策略判定时间与投递提交时间；兼容静态 now 与动态 nowFn 两种时钟注入
  const getNow =
    typeof nowFn === 'function'
      ? () => nowFn()
      : now !== null && now !== undefined
        ? () => now
        : () => new Date();

  const baselineRes = await ensureMemberBaseline({ config, targetMember, log, dryRun, signal, memoryStateMap });
  if (baselineRes.aborted || signal?.aborted) {
    return { action: 'aborted', targetId: targetMember.id, archived: [], deliverables: [], backlog: [], unstablePaths: [] };
  }
  const { state } = baselineRes;
  const excludeSet = excludeRelPaths ? new Set(Array.from(excludeRelPaths, (p) => normalizeRelPath(p))) : null;
  const forceVerifySet = forceVerifyRelPaths ? new Set(Array.from(forceVerifyRelPaths, (p) => normalizeRelPath(p))) : null;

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
  const seenUpdates = Object.create(null);

  for (const item of candidates) {
    if (signal?.aborted) {
      return { action: 'aborted', targetId: targetMember.id, archived, deliverables: [], backlog: [...state.backlog], unstablePaths };
    }
    const prev = state.seen[item.relPath];
    // 全量兜底扫描快路径：已见过且 size/mtimeMs 完全未变的冷文件直接秒过（显式排队变更路径强制校验 sha256）
    if (candidateRelPaths === null && prev && !(forceVerifySet && forceVerifySet.has(item.relPath))) {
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

    const stability = await checkFileStability(item.absPath, stabilityDelayMs, { monoNow, signal });
    if (stability.status === 'aborted') {
      return { action: 'aborted', targetId: targetMember.id, archived, deliverables: [], backlog: [...state.backlog], unstablePaths };
    }
    if (stability.status === 'missing') {
      // 文件已被删除，直接出队不进入 unstablePaths
      continue;
    }
    if (stability.status !== 'ready') {
      unstablePaths.push(item.relPath);
      continue;
    }

    let fp;
    try {
      fp = await readFileFingerprint(item.absPath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        continue;
      }
      unstablePaths.push(item.relPath);
      continue;
    }

    if (signal?.aborted) {
      return { action: 'aborted', targetId: targetMember.id, archived, deliverables: [], backlog: [...state.backlog], unstablePaths };
    }

    if (prev && prev.sha256 === fp.sha256) {
      continue;
    }

    const scanNow = getNow();
    const basename = path.posix.basename(item.relPath);
    const priority = parseEnvelopePriority(fp.content, basename, config.general.urgentPrefix);
    const seenEntry = {
      sha256: fp.sha256,
      size: fp.size,
      mtimeMs: fp.mtimeMs,
      updatedAt: scanNow.toISOString(),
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
    await saveMemberState(config.stateDir, targetMember.id, state, { nowMs: getNow().getTime() });
    log(`[${targetMember.id}] archive: 仅归档 ${archived.length} 条（不唤醒）`);
  }

  if (signal?.aborted) {
    return { action: 'aborted', targetId: targetMember.id, archived, deliverables: [], backlog: [...state.backlog], unstablePaths };
  }

  // 若既无新件也无积压，直接返回
  if (deliverables.length === 0 && state.backlog.length === 0) {
    return { action: 'noop', targetId: targetMember.id, archived, deliverables: [], backlog: [], unstablePaths };
  }

  // 策略判定时刻取稳定性等待完成后的最新时间（防止跨 23:00 边界仍沿用批次开始时间）
  const policyNow = getNow();
  const hasUrgent = deliverables.some((d) => d.priority === 'urgent');
  const pausedByFlag = !config.general.enabled;
  const pausedByFile = isPauseFilePresent(config);
  const inQuiet = isInQuietHours(policyNow, config.general.quietHours);
  const monoRateCheck = monotonicRateGuard ? monotonicRateGuard.check() : { allowed: true, reason: null };
  const rateCheck = checkRateLimit(state.sentTimestamps, policyNow.getTime(), {
    maxPerHour: config.general.maxPerHour,
    maxPerDay: config.general.maxPerDay,
    clockHighWaterMs: state.clockHighWaterMs,
    monotonicRateGuard,
  });

  let blockReason = null;
  if (pausedByFlag) {
    blockReason = 'disabled';
  } else if (pausedByFile) {
    blockReason = `pause_file(${config.general.pauseFile})`;
  } else if (inQuiet && !hasUrgent) {
    blockReason = `quiet_hours(${config.general.quietHoursRaw})`;
  } else if (!monoRateCheck.allowed) {
    blockReason = monoRateCheck.reason;
  } else if (!rateCheck.allowed) {
    blockReason = rateCheck.reason;
  }

  if (blockReason) {
    if (deliverables.length > 0) {
      const detectedTime = formatLocalTime(policyNow);
      const detectedAt = policyNow.toISOString();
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
        await saveMemberState(config.stateDir, targetMember.id, state, { nowMs: policyNow.getTime() });
      }
      log(`[${targetMember.id}] deferred (${blockReason}): 积压 ${deliverables.length} 条（累计 ${state.backlog.length} 条）`);
      return {
        action: 'deferred',
        reason: blockReason,
        targetId: targetMember.id,
        archived,
        deliverables,
        backlog: [...state.backlog],
        sentTimestamps: [...state.sentTimestamps],
        clockHighWaterMs: state.clockHighWaterMs ?? null,
        unstablePaths,
        roomChanged: baselineRes.roomChanged,
      };
    }
    return {
      action: 'blocked_backlog_waiting',
      reason: blockReason,
      targetId: targetMember.id,
      archived,
      deliverables: [],
      backlog: [...state.backlog],
      sentTimestamps: [...state.sentTimestamps],
      clockHighWaterMs: state.clockHighWaterMs ?? null,
      unstablePaths,
      roomChanged: baselineRes.roomChanged,
    };
  }

  // 不可逆投递前的最终中止校验
  if (signal?.aborted) {
    return { action: 'aborted', targetId: targetMember.id, archived, deliverables: [], backlog: [...state.backlog], unstablePaths };
  }

  // 允许投递：把积压清单 + 本批 deliverables 合并成 1 条通知发出
  const backlogToReport = [...state.backlog];
  const deliveryNow = getNow();
  const delivery = await dispatchNotification({
    adapters,
    targetMember,
    items: deliverables,
    backlog: backlogToReport,
    backlogReport: config.general.backlogReport,
    pauseLogDisplayPath: getPauseLogDisplayPath(config),
    roomDir: config.general.roomDir,
    now: deliveryNow,
    dryRun,
  });

  // 严格校验适配器投递结果：显式返回失败或非合法结构时绝不提交账本、绝不清积压
  const deliverySucceeded = Boolean(delivery && typeof delivery === 'object' && delivery.delivered === true);
  if (!deliverySucceeded) {
    const failReason =
      (delivery && typeof delivery === 'object' && typeof delivery.reason === 'string' && delivery.reason) ||
      'adapter_returned_not_delivered';
    log(`[${targetMember.id}] delivery failed (${failReason}): 保留未读指纹与积压待重试`);
    return {
      action: 'delivery_failed',
      reason: failReason,
      targetId: targetMember.id,
      archived,
      deliverables,
      backlog: [...state.backlog],
      delivery: delivery ?? null,
      unstablePaths,
    };
  }

  // 投递已真实发生 -> 必须完成一致性账本提交（即使此刻 signal 刚触发也绝不能丢提交）
  const commitNow = getNow();
  const commitMs = commitNow.getTime();
  if (!dryRun) {
    for (const [relPath, entry] of Object.entries(seenUpdates)) {
      state.seen[relPath] = { ...entry, updatedAt: commitNow.toISOString() };
    }
    state.backlog = [];
    state.sentTimestamps = pruneSentTimestamps([...state.sentTimestamps, commitMs], commitMs, {
      clockHighWaterMs: state.clockHighWaterMs,
    });
    await saveMemberState(config.stateDir, targetMember.id, state, { nowMs: commitMs });
    if (monotonicRateGuard) {
      monotonicRateGuard.record(monoNow(), commitMs);
    }
  } else if (memoryStateMap) {
    for (const [relPath, entry] of Object.entries(seenUpdates)) {
      state.seen[relPath] = { ...entry, updatedAt: commitNow.toISOString() };
    }
    state.backlog = [];
    memoryStateMap.set(targetMember.id, state);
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
 * 滑动防抖批处理（单调时钟 + 分段安全定时器驱动）：
 * - 尊重调用方显式传入的 maxWaitMs（不再静默抬高到 graceMs）；
 * - 任意超长 graceMs / maxWaitMs 经由 scheduleLongTimeout 分段调度，永不触发 32 位定时器溢出。
 */
export class SlidingBatchDebouncer {
  constructor(graceMs, onFlush, { maxWaitMs = null, monoNow = () => performance.now() } = {}) {
    const parsedGrace = Number(graceMs);
    this.graceMs = Number.isFinite(parsedGrace) && parsedGrace > 0 ? parsedGrace : 0;
    const defaultMaxWait = this.graceMs > 0 ? Math.max(this.graceMs * 3, 25000) : 0;
    this.hasExplicitMaxWait = maxWaitMs !== null && maxWaitMs !== undefined;
    if (!this.hasExplicitMaxWait) {
      this.maxWaitMs = Number.isFinite(defaultMaxWait) ? defaultMaxWait : this.graceMs;
    } else {
      const parsedMax = Number(maxWaitMs);
      if (!Number.isFinite(parsedMax) || parsedMax < 0) {
        throw new Error(`maxWaitMs 必须为非负有限数字，当前为：${maxWaitMs}`);
      }
      this.maxWaitMs = parsedMax;
    }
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
      this.timer.cancel();
      this.timer = null;
    }
    if (this.maxTimer) {
      this.maxTimer.cancel();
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
      this.timer.cancel();
      this.timer = null;
    }

    let nextGraceDelay = this.graceMs;
    if (this.hasExplicitMaxWait && this.maxWaitMs === 0) {
      this._flushNow();
      return;
    }
    if (this.maxWaitMs > 0) {
      const elapsed = Math.max(0, nowMono - this.batchStartMono);
      const remainingMax = Math.max(0, this.maxWaitMs - elapsed);
      if (remainingMax <= 0) {
        this._flushNow();
        return;
      }
      nextGraceDelay = Math.min(this.graceMs, remainingMax);
      if (!this.maxTimer) {
        this.maxTimer = scheduleLongTimeout(() => {
          this._flushNow();
        }, remainingMax);
      }
    }

    this.timer = scheduleLongTimeout(() => {
      this._flushNow();
    }, nextGraceDelay);
  }

  close() {
    this.closed = true;
    if (this.timer) {
      this.timer.cancel();
      this.timer = null;
    }
    if (this.maxTimer) {
      this.maxTimer.cancel();
      this.maxTimer = null;
    }
    this.batchStartMono = null;
    this.lastEventMono = null;
    this.pending.clear();
  }
}

export function selectTargetMembers(config, targetMemberId = null) {
  if (targetMemberId) {
    const m = Object.hasOwn(config.members, targetMemberId) ? config.members[targetMemberId] : null;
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
 * 2) 先建立 fs.watch 缓冲监听，再执行断线补扫（彻底消除补扫到注册监听间的漏信窗口）；
 * 3) 开启滑动宽限期 + 暂停/静默/限流到期主动补报 + 轻量兜底核对；
 * 4) 中止时等待在途批次结束再统一释放成员锁，绝不提前释锁或丢通知正文。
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

  let watcher = null;
  const closeWatcherSafe = () => {
    if (watcher) {
      const w = watcher;
      watcher = null;
      try {
        w.close();
      } catch {
        // ignore
      }
    }
  };

  try {
    printStartupBanner(config, [targetMember], log);
    const memoryStateMap = dryRun ? new Map() : null;
    const baseRes = await ensureMemberBaseline({ config, targetMember, log, dryRun, signal, memoryStateMap });
    if (baseRes.aborted || signal?.aborted) {
      return { action: 'aborted', targetId: targetMember.id };
    }

    // 先建立 watcher 并开启初始化事件缓冲，再做初始补扫，彻底消除漏信窗口
    let initializing = true;
    let stopping = false;
    const bufferedPaths = new Set();
    let bufferedPauseChange = false;
    let onLivePath = null;
    let onLivePauseChange = null;

    watcher = watch(config.general.roomDir, { recursive: true }, (_eventType, filename) => {
      if (!filename || stopping) return;
      const relPath = normalizeRelPath(String(filename));
      if (isRootPauseFileEvent(relPath, config)) {
        if (initializing) {
          bufferedPauseChange = true;
        } else if (onLivePauseChange) {
          onLivePauseChange();
        }
        return;
      }
      const absPath = path.resolve(config.general.roomDir, relPath);
      if (shouldIgnorePath({ absPath, relPath, config })) return;
      const author = matchAuthorBySuffix(relPath, config.members);
      if (!author || author.id === targetMember.id) return;
      if (initializing) {
        bufferedPaths.add(relPath);
      } else if (onLivePath) {
        onLivePath(relPath);
      }
    });
    watcher.on('error', (err) => {
      log(`[${targetMember.id}] watcher error: ${err.message}`);
    });

    // 启动先补扫一次（兜底断线期间的新条与到期积压）
    const initial = await processTargetBatch({
      config,
      targetMember,
      candidateRelPaths: null,
      nowFn,
      dryRun,
      stabilityDelayMs,
      adapters,
      signal,
      monoNow,
      memoryStateMap,
      log,
    });
    if (initial.action === 'delivered') {
      closeWatcherSafe();
      return initial;
    }
    if (initial.action === 'aborted' || signal?.aborted) {
      closeWatcherSafe();
      return { action: 'aborted', targetId: targetMember.id };
    }

    return await new Promise((resolve, reject) => {
      let settled = false;
      let busy = false;
      let inFlight = null;
      let deliveredResult = null;
      let queuedPaths = new Set();
      let queuedFullScan = false;
      let fallbackTimer = null;
      let backlogTimer = null;
      let retryTimers = new Set();
      const unstableRetries = new Map();
      let debouncer = null;
      const graceMs = config.general.graceSeconds * 1000;
      const pollIntervalMs = config.general.fallbackPollSeconds > 0 ? config.general.fallbackPollSeconds * 1000 : 0;
      let lastPollMono = monoNow();

      const stopInputs = () => {
        stopping = true;
        if (debouncer) {
          debouncer.close();
          debouncer = null;
        }
        if (fallbackTimer) {
          fallbackTimer.cancel();
          fallbackTimer = null;
        }
        if (backlogTimer) {
          backlogTimer.cancel();
          backlogTimer = null;
        }
        for (const rt of retryTimers) {
          rt.cancel();
        }
        retryTimers.clear();
        closeWatcherSafe();
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const finish = (res) => {
        if (settled) return;
        settled = true;
        stopInputs();
        resolve(res);
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        stopInputs();
        reject(err);
      };

      const onAbort = () => {
        if (settled) return;
        stopInputs();
        if (inFlight) {
          inFlight
            .catch(() => {})
            .finally(() => {
              if (!settled) {
                finish(deliveredResult || { action: 'aborted', targetId: targetMember.id });
              }
            });
          return;
        }
        finish({ action: 'aborted', targetId: targetMember.id });
      };

      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const scheduleUnblockIfNeeded = (res) => {
        if (stopping || settled) return;
        if (backlogTimer) {
          backlogTimer.cancel();
          backlogTimer = null;
        }
        if (
          (res.action === 'deferred' || res.action === 'blocked_backlog_waiting') &&
          Array.isArray(res.backlog) &&
          res.backlog.length > 0
        ) {
          const delay = computeNextUnblockDelayMs({
            now: nowFn(),
            quietRange: config.general.quietHours,
            sentTimestamps: res.sentTimestamps || [],
            clockHighWaterMs: res.clockHighWaterMs ?? null,
            maxPerHour: config.general.maxPerHour,
            maxPerDay: config.general.maxPerDay,
            blockReason: res.reason,
          });
          if (delay !== null && Number.isFinite(delay)) {
            backlogTimer = scheduleLongTimeout(() => {
              backlogTimer = null;
              if (stopping || settled) return;
              const exclude = debouncer && debouncer.pending.size > 0 ? Array.from(debouncer.pending) : null;
              Promise.resolve(flushBatch(null, { excludeRelPaths: exclude })).catch(() => {});
            }, delay);
          }
        }
      };

      const scheduleUnstableRetries = (paths) => {
        if (stopping || settled || !Array.isArray(paths) || paths.length === 0) return;
        for (const p of paths) {
          const count = (unstableRetries.get(p) || 0) + 1;
          if (count > MAX_UNSTABLE_RETRIES) {
            log(`[${targetMember.id}] unstable retry limit reached (${MAX_UNSTABLE_RETRIES}), pausing retry for: ${p}`);
            continue;
          }
          unstableRetries.set(p, count);
          const backoffMs = Math.max(graceMs, Math.min(5000, 150 * Math.pow(2, count - 1)));
          const rt = scheduleLongTimeout(() => {
            retryTimers.delete(rt);
            if (!stopping && !settled && debouncer) {
              debouncer.add(p);
            }
          }, backoffMs);
          retryTimers.add(rt);
        }
      };

      const flushBatch = async (batchOrNull, { excludeRelPaths = null, forceVerifyRelPaths = null } = {}) => {
        if (stopping || settled) return;
        if (busy) {
          if (batchOrNull === null) {
            queuedFullScan = true;
          } else if (Array.isArray(batchOrNull)) {
            for (const p of batchOrNull) queuedPaths.add(p);
          }
          return;
        }
        busy = true;
        const run = (async () => {
          try {
            const res = await processTargetBatch({
              config,
              targetMember,
              candidateRelPaths: batchOrNull,
              excludeRelPaths,
              forceVerifyRelPaths,
              nowFn,
              dryRun,
              stabilityDelayMs,
              adapters,
              signal,
              monoNow,
              memoryStateMap,
              log,
            });
            if (res.action === 'delivered') {
              deliveredResult = res;
              finish(res);
              return;
            }
            if (res.action === 'aborted') {
              return;
            }
            if (Array.isArray(batchOrNull)) {
              const unstableSet = new Set(res.unstablePaths || []);
              for (const p of batchOrNull) {
                if (!unstableSet.has(p)) unstableRetries.delete(p);
              }
            }
            scheduleUnblockIfNeeded(res);
            scheduleUnstableRetries(res.unstablePaths);
          } catch (err) {
            fail(err);
          } finally {
            busy = false;
            inFlight = null;
          }
        })();
        inFlight = run;
        await run;

        if (!stopping && !settled) {
          if (queuedFullScan) {
            queuedFullScan = false;
            const forcedPaths = queuedPaths.size > 0 ? Array.from(queuedPaths) : null;
            queuedPaths.clear();
            const pendingNow = debouncer && debouncer.pending.size > 0 ? Array.from(debouncer.pending) : null;
            Promise.resolve(flushBatch(null, { excludeRelPaths: pendingNow, forceVerifyRelPaths: forcedPaths })).catch(() => {});
          } else if (queuedPaths.size > 0 && debouncer) {
            const next = Array.from(queuedPaths);
            queuedPaths.clear();
            for (const p of next) debouncer.add(p);
          }
        }
      };

      debouncer = new SlidingBatchDebouncer(graceMs, flushBatch, { monoNow });

      onLivePath = (relPath) => {
        unstableRetries.delete(relPath);
        if (debouncer && !stopping && !settled) {
          debouncer.add(relPath);
        }
      };
      onLivePauseChange = () => {
        if (stopping || settled) return;
        if (!isPauseFilePresent(config)) {
          const exclude = debouncer && debouncer.pending.size > 0 ? Array.from(debouncer.pending) : null;
          Promise.resolve(flushBatch(null, { excludeRelPaths: exclude })).catch(() => {});
        }
      };

      initializing = false;

      scheduleUnblockIfNeeded(initial);
      scheduleUnstableRetries(initial.unstablePaths);
      for (const p of bufferedPaths) {
        debouncer.add(p);
      }
      bufferedPaths.clear();
      if (bufferedPauseChange && !isPauseFilePresent(config)) {
        const exclude = debouncer.pending.size > 0 ? Array.from(debouncer.pending) : null;
        Promise.resolve(flushBatch(null, { excludeRelPaths: exclude })).catch(() => {});
      }

      const scheduleNextFallback = () => {
        if (stopping || settled || pollIntervalMs <= 0) return;
        const elapsed = Math.max(0, monoNow() - lastPollMono);
        const delay = Math.max(10, pollIntervalMs - Math.min(elapsed, pollIntervalMs));
        fallbackTimer = scheduleLongTimeout(async () => {
          fallbackTimer = null;
          if (stopping || settled) return;
          lastPollMono = monoNow();
          if (!busy) {
            const exclude = debouncer && debouncer.pending.size > 0 ? Array.from(debouncer.pending) : null;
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
    closeWatcherSafe();
    if (lockHandle) {
      lockHandle.release();
    }
  }
}

/**
 * 常驻守望（DSH / 多目标模式）：持续监听并通过适配器推送，直到 signal 中止。
 * 先建监听缓冲再跑初始补扫、支持暂停解除与积压到期自动补报、中止时严格等在途批次结束后才释放成员锁。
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

  let watcher = null;
  const closeWatcherSafe = () => {
    if (watcher) {
      const w = watcher;
      watcher = null;
      try {
        w.close();
      } catch {
        // ignore
      }
    }
  };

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

    const memoryStateMap = dryRun ? new Map() : null;
    for (const targetMember of targets) {
      if (signal?.aborted) {
        return { action: 'stopped' };
      }
      const baseRes = await ensureMemberBaseline({ config, targetMember, log, dryRun, signal, memoryStateMap });
      if (baseRes.aborted || signal?.aborted) {
        return { action: 'stopped' };
      }
    }

    // 先建立 watcher 缓冲初始化期间到达的新文件事件，再做初始补扫，消除漏信窗口
    let initializing = true;
    let stopping = false;
    const bufferedPaths = new Set();
    let bufferedPauseChange = false;
    let onLivePath = null;
    let onLivePauseChange = null;
    let boundRealDir = resolveRealDirPath(config.general.roomDir);

    const attachRoomWatcher = () => {
      closeWatcherSafe();
      boundRealDir = resolveRealDirPath(config.general.roomDir);
      watcher = watch(config.general.roomDir, { recursive: true }, (_eventType, filename) => {
        if (!filename || stopping) return;
        const relPath = normalizeRelPath(String(filename));
        if (isRootPauseFileEvent(relPath, config)) {
          if (initializing) {
            bufferedPauseChange = true;
          } else if (onLivePauseChange) {
            onLivePauseChange();
          }
          return;
        }
        const absPath = path.resolve(config.general.roomDir, relPath);
        if (shouldIgnorePath({ absPath, relPath, config })) return;
        const author = matchAuthorBySuffix(relPath, config.members);
        if (!author) return;
        if (!targets.some((t) => t.id !== author.id)) return;
        if (initializing) {
          bufferedPaths.add(relPath);
        } else if (onLivePath) {
          onLivePath(relPath);
        }
      });
      watcher.on('error', (err) => {
        log(`[livingroom-post] watcher error: ${err.message}`);
      });
    };

    attachRoomWatcher();

    const initialUnstable = new Set();
    const initialResults = [];
    for (const targetMember of targets) {
      if (signal?.aborted) {
        closeWatcherSafe();
        return { action: 'stopped' };
      }
      const initRes = await processTargetBatch({
        config,
        targetMember,
        candidateRelPaths: null,
        nowFn,
        dryRun,
        stabilityDelayMs,
        adapters,
        monotonicRateGuard: monoGuards.get(targetMember.id),
        monoNow,
        signal,
        memoryStateMap,
        log,
      });
      if (initRes.action === 'aborted') {
        closeWatcherSafe();
        return { action: 'stopped' };
      }
      initialResults.push(initRes);
      if (Array.isArray(initRes.unstablePaths)) {
        for (const p of initRes.unstablePaths) initialUnstable.add(p);
      }
      if (onResult && initRes.action !== 'noop') onResult(initRes);
    }

    if (signal?.aborted) {
      closeWatcherSafe();
      return { action: 'stopped' };
    }

    return await new Promise((resolve) => {
      let settled = false;
      let busy = false;
      let inFlight = null;
      let queuedPaths = new Set();
      let queuedFullScan = false;
      let fallbackTimer = null;
      let backlogTimer = null;
      const retryTimers = new Set();
      const unstableRetries = new Map();
      let debouncer = null;
      const graceMs = config.general.graceSeconds * 1000;
      const pollIntervalMs = config.general.fallbackPollSeconds > 0 ? config.general.fallbackPollSeconds * 1000 : 0;
      let lastPollMono = monoNow();

      const stopInputs = () => {
        stopping = true;
        if (debouncer) {
          debouncer.close();
          debouncer = null;
        }
        if (fallbackTimer) {
          fallbackTimer.cancel();
          fallbackTimer = null;
        }
        if (backlogTimer) {
          backlogTimer.cancel();
          backlogTimer = null;
        }
        for (const rt of retryTimers) {
          rt.cancel();
        }
        retryTimers.clear();
        closeWatcherSafe();
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      const finishStopped = () => {
        if (settled) return;
        settled = true;
        stopInputs();
        resolve({ action: 'stopped' });
      };

      const onAbort = () => {
        if (settled) return;
        stopInputs();
        if (inFlight) {
          inFlight
            .catch(() => {})
            .finally(() => {
              finishStopped();
            });
          return;
        }
        finishStopped();
      };

      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const memberUnblockDeadlines = new Map();

      const rearmBacklogTimerFromMap = () => {
        if (backlogTimer) {
          backlogTimer.cancel();
          backlogTimer = null;
        }
        if (stopping || settled || memberUnblockDeadlines.size === 0) return;
        const nowM = monoNow();
        let soonestDelay = null;
        for (const deadlineM of memberUnblockDeadlines.values()) {
          const d = Math.max(50, Math.ceil(deadlineM - nowM));
          soonestDelay = soonestDelay === null ? d : Math.min(soonestDelay, d);
        }
        if (soonestDelay !== null) {
          backlogTimer = scheduleLongTimeout(() => {
            backlogTimer = null;
            if (stopping || settled) return;
            const exclude = debouncer && debouncer.pending.size > 0 ? Array.from(debouncer.pending) : null;
            Promise.resolve(flushBatch(null, { excludeRelPaths: exclude })).catch(() => {});
          }, soonestDelay);
        }
      };

      const scheduleUnblockFromResults = (results) => {
        if (stopping || settled) return;
        const nowM = monoNow();
        // 按成员增量更新：单成员发生异常未进入 results 时，绝不取消其既有补报定时器！
        for (const res of results) {
          if (
            (res.action === 'deferred' || res.action === 'blocked_backlog_waiting') &&
            Array.isArray(res.backlog) &&
            res.backlog.length > 0
          ) {
            const delay = computeNextUnblockDelayMs({
              now: nowFn(),
              quietRange: config.general.quietHours,
              sentTimestamps: res.sentTimestamps || [],
              clockHighWaterMs: res.clockHighWaterMs ?? null,
              maxPerHour: config.general.maxPerHour,
              maxPerDay: config.general.maxPerDay,
              monotonicRateGuard: monoGuards.get(res.targetId) || null,
              blockReason: res.reason,
            });
            if (delay !== null && Number.isFinite(delay)) {
              memberUnblockDeadlines.set(res.targetId, nowM + delay);
            } else {
              memberUnblockDeadlines.delete(res.targetId);
            }
          } else if (res.action === 'delivered' || res.action === 'noop') {
            memberUnblockDeadlines.delete(res.targetId);
          }
        }
        rearmBacklogTimerFromMap();
      };

      const scheduleUnstableRetries = (paths) => {
        if (stopping || settled || !paths || paths.size === 0) return;
        for (const p of paths) {
          const count = (unstableRetries.get(p) || 0) + 1;
          if (count > MAX_UNSTABLE_RETRIES) {
            log(`[livingroom-post] unstable retry limit reached (${MAX_UNSTABLE_RETRIES}), pausing retry for: ${p}`);
            continue;
          }
          unstableRetries.set(p, count);
          const backoffMs = Math.max(graceMs, Math.min(5000, 150 * Math.pow(2, count - 1)));
          const rt = scheduleLongTimeout(() => {
            retryTimers.delete(rt);
            if (!stopping && !settled && debouncer) {
              debouncer.add(p);
            }
          }, backoffMs);
          retryTimers.add(rt);
        }
      };

      const flushBatch = async (batchOrNull, { excludeRelPaths = null, forceVerifyRelPaths = null } = {}) => {
        if (stopping || settled) return;
        if (busy) {
          if (batchOrNull === null) {
            queuedFullScan = true;
          } else if (Array.isArray(batchOrNull)) {
            for (const p of batchOrNull) queuedPaths.add(p);
          }
          return;
        }
        busy = true;
        const batchUnstable = new Set();
        const batchResults = [];
        const run = (async () => {
          try {
            // 检测运行期间目录联接/符号链接目标是否已切换，若是则自动重绑 watcher
            const liveRealDir = resolveRealDirPath(config.general.roomDir);
            if (!sameDirPath(liveRealDir, boundRealDir)) {
              log(`[livingroom-post] warning: room_dir realpath changed during watch (${boundRealDir} -> ${liveRealDir}), rebinding watcher`);
              try {
                attachRoomWatcher();
              } catch (rebindErr) {
                log(`[livingroom-post] watcher rebind error: ${rebindErr.message}`);
              }
            }
            for (const targetMember of targets) {
              if (stopping || settled || signal?.aborted) break;
              try {
                const res = await processTargetBatch({
                  config,
                  targetMember,
                  candidateRelPaths: batchOrNull,
                  excludeRelPaths,
                  forceVerifyRelPaths,
                  nowFn,
                  dryRun,
                  stabilityDelayMs,
                  adapters,
                  monotonicRateGuard: monoGuards.get(targetMember.id),
                  monoNow,
                  signal,
                  memoryStateMap,
                  log,
                });
                if (res.action === 'aborted') break;
                batchResults.push(res);
                if (Array.isArray(res.unstablePaths) && res.unstablePaths.length > 0) {
                  for (const p of res.unstablePaths) batchUnstable.add(p);
                }
                if (onResult && res.action !== 'noop') onResult(res);
              } catch (err) {
                log(`[${targetMember.id}] error: ${err.message}`);
              }
            }
            if (Array.isArray(batchOrNull)) {
              for (const p of batchOrNull) {
                if (!batchUnstable.has(p)) unstableRetries.delete(p);
              }
            }
            scheduleUnblockFromResults(batchResults);
            scheduleUnstableRetries(batchUnstable);
          } finally {
            busy = false;
            inFlight = null;
          }
        })();
        inFlight = run;
        await run;

        if (!stopping && !settled) {
          if (queuedFullScan) {
            queuedFullScan = false;
            const forcedPaths = queuedPaths.size > 0 ? Array.from(queuedPaths) : null;
            queuedPaths.clear();
            const pendingNow = debouncer && debouncer.pending.size > 0 ? Array.from(debouncer.pending) : null;
            Promise.resolve(flushBatch(null, { excludeRelPaths: pendingNow, forceVerifyRelPaths: forcedPaths })).catch(() => {});
          } else if (queuedPaths.size > 0 && debouncer) {
            const next = Array.from(queuedPaths);
            queuedPaths.clear();
            for (const p of next) debouncer.add(p);
          }
        }
      };

      debouncer = new SlidingBatchDebouncer(graceMs, flushBatch, { monoNow });

      onLivePath = (relPath) => {
        unstableRetries.delete(relPath);
        if (debouncer && !stopping && !settled) {
          debouncer.add(relPath);
        }
      };
      onLivePauseChange = () => {
        if (stopping || settled) return;
        if (!isPauseFilePresent(config)) {
          const exclude = debouncer && debouncer.pending.size > 0 ? Array.from(debouncer.pending) : null;
          Promise.resolve(flushBatch(null, { excludeRelPaths: exclude })).catch(() => {});
        }
      };

      initializing = false;

      scheduleUnblockFromResults(initialResults);
      scheduleUnstableRetries(initialUnstable);
      for (const p of bufferedPaths) {
        debouncer.add(p);
      }
      bufferedPaths.clear();
      if (bufferedPauseChange && !isPauseFilePresent(config)) {
        const exclude = debouncer.pending.size > 0 ? Array.from(debouncer.pending) : null;
        Promise.resolve(flushBatch(null, { excludeRelPaths: exclude })).catch(() => {});
      }

      const scheduleNextFallback = () => {
        if (stopping || settled || pollIntervalMs <= 0) return;
        const elapsed = Math.max(0, monoNow() - lastPollMono);
        const delay = Math.max(10, pollIntervalMs - Math.min(elapsed, pollIntervalMs));
        fallbackTimer = scheduleLongTimeout(async () => {
          fallbackTimer = null;
          if (stopping || settled) return;
          lastPollMono = monoNow();
          if (!busy) {
            const exclude = debouncer && debouncer.pending.size > 0 ? Array.from(debouncer.pending) : null;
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
    closeWatcherSafe();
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
      ? checkRateLimit(state.sentTimestamps, now.getTime(), {
          maxPerHour: config.general.maxPerHour,
          maxPerDay: config.general.maxPerDay,
          clockHighWaterMs: state.clockHighWaterMs,
        })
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
    roomRealDir: config.general.roomRealDir,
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
