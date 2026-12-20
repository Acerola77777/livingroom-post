import { performance } from 'node:perf_hooks';

/**
 * 静默期（支持跨午夜，如 23:00-08:00）与滑动窗口限流熔断检查
 */

function parseClockToMinutes(clockStr) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(clockStr.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

export function parseQuietHours(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s || ['off', 'none', 'false', 'disabled'].includes(s.toLowerCase())) {
    return null;
  }
  const parts = s.split('-');
  if (parts.length !== 2) {
    throw new Error(`quiet_hours 格式无效，期望 HH:MM-HH:MM 或 off，当前为：${raw}`);
  }
  const startMin = parseClockToMinutes(parts[0]);
  const endMin = parseClockToMinutes(parts[1]);
  if (startMin === null || endMin === null) {
    throw new Error(`quiet_hours 时间无效，期望 00:00-23:59，当前为：${raw}`);
  }
  return { raw: s, startMin, endMin };
}

export function isInQuietHours(date, quietRange) {
  if (!quietRange) return false;
  const { startMin, endMin } = quietRange;
  if (startMin === endMin) return false;
  const nowMin = date.getHours() * 60 + date.getMinutes();
  if (startMin < endMin) {
    return nowMin >= startMin && nowMin < endMin;
  }
  // 跨午夜区间，例如 23:00-08:00
  return nowMin >= startMin || nowMin < endMin;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// 允许保留的未来时间戳跨度上限（防墙钟回拨误丢限流记录，同时过滤极端坏数据）
const MAX_FUTURE_CLOCK_ROLLBACK_MS = 7 * DAY_MS;

export function pruneSentTimestamps(timestamps, nowMs, { clockHighWaterMs = null } = {}) {
  const dayAgo = nowMs - DAY_MS;
  const maxAllowedFuture = Math.max(nowMs + 60_000, clockHighWaterMs || 0, nowMs + MAX_FUTURE_CLOCK_ROLLBACK_MS);
  return (timestamps || []).filter(
    (ts) => typeof ts === 'number' && Number.isFinite(ts) && ts >= dayAgo && ts <= maxAllowedFuture
  );
}

export function checkRateLimit(
  sentTimestamps,
  nowMs,
  { maxPerHour, maxPerDay, clockHighWaterMs = null, monotonicRateGuard = null } = {}
) {
  const recent = pruneSentTimestamps(sentTimestamps, nowMs, { clockHighWaterMs });
  const hourAgo = nowMs - HOUR_MS;
  const monoResolvedWall = monotonicRateGuard ? monotonicRateGuard.getResolvedWallTimestamps() : null;

  let countHour = 0;
  let countDay = 0;
  for (const ts of recent) {
    // 若本常驻进程的单调时钟守护已完整追踪该笔发送，则始终以真实单调年龄为准（防墙钟回拨后重入窗口重复计数）；
    // 否则（重启/独立 scan/跨进程回拨）保守计入最近窗口，绝不因回拨丢弃限流记录！
    if (monoResolvedWall && monoResolvedWall.has(ts)) {
      const monoAge = monoResolvedWall.get(ts);
      if (monoAge < DAY_MS) countDay += 1;
      if (monoAge < HOUR_MS) countHour += 1;
      continue;
    }
    countDay += 1;
    if (ts >= hourAgo) {
      countHour += 1;
    }
  }

  if (countHour >= maxPerHour) {
    return {
      allowed: false,
      reason: `rate_limit_hour (${countHour}/${maxPerHour})`,
      countHour,
      countDay,
    };
  }
  if (countDay >= maxPerDay) {
    return {
      allowed: false,
      reason: `rate_limit_day (${countDay}/${maxPerDay})`,
      countHour,
      countDay,
    };
  }
  return { allowed: true, reason: null, countHour, countDay };
}

/**
 * 计算下一次静默期或限流窗口自然解封的等待毫秒数（供零轮询模式主动调度积压补报）。
 * 调度前重新核验当前阻塞是否已经解除：若恰好跨过解封时刻，直接返回短延迟 50ms 立即补扫，绝不推到次日或失调度。
 */
export function computeNextUnblockDelayMs({
  now = new Date(),
  quietRange = null,
  sentTimestamps = [],
  clockHighWaterMs = null,
  maxPerHour = Infinity,
  maxPerDay = Infinity,
  monotonicRateGuard = null,
  blockReason = '',
} = {}) {
  const reason = String(blockReason || '');
  const nowMs = now.getTime();

  if (reason.startsWith('quiet_hours') && quietRange) {
    if (!isInQuietHours(now, quietRange)) {
      return 50;
    }
    const nowSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
    const endSec = quietRange.endMin * 60;
    let deltaSec = endSec - nowSec;
    if (deltaSec <= 0) deltaSec += 24 * 3600;
    return Math.max(50, deltaSec * 1000 - now.getMilliseconds() + 50);
  }

  if (reason.startsWith('monotonic_rate_limit_') && monotonicRateGuard) {
    const nowMono = monotonicRateGuard.monoNow();
    const recent = monotonicRateGuard.prune(nowMono);
    if (reason.startsWith('monotonic_rate_limit_hour')) {
      const inHour = recent.filter((t) => t >= nowMono - HOUR_MS).sort((a, b) => a - b);
      if (inHour.length < maxPerHour) return 50;
      const releaseAt = inHour[inHour.length - maxPerHour] + HOUR_MS;
      return Math.max(50, Math.ceil(releaseAt - nowMono) + 50);
    }
    if (recent.length < maxPerDay) return 50;
    const sorted = [...recent].sort((a, b) => a - b);
    const releaseAt = sorted[sorted.length - maxPerDay] + DAY_MS;
    return Math.max(50, Math.ceil(releaseAt - nowMono) + 50);
  }

  if (reason.startsWith('rate_limit_')) {
    const recent = pruneSentTimestamps(sentTimestamps, nowMs, { clockHighWaterMs }).sort((a, b) => a - b);
    if (reason.startsWith('rate_limit_hour')) {
      const inHour = recent.filter((ts) => ts >= nowMs - HOUR_MS);
      if (inHour.length < maxPerHour) return 50;
      const oldestRelevant = inHour[inHour.length - maxPerHour];
      return Math.max(50, Math.ceil(oldestRelevant + HOUR_MS - nowMs) + 50);
    }
    if (recent.length < maxPerDay) return 50;
    const oldestRelevant = recent[recent.length - maxPerDay];
    return Math.max(50, Math.ceil(oldestRelevant + DAY_MS - nowMs) + 50);
  }

  return null;
}

/**
 * 进程内单调时钟限流守护（基于 performance.now()）：
 * 跨重启持久化仍由 state-*.json 的墙钟时间戳负责；本守护叠加在常驻进程内，
 * 防止系统时钟回拨（NTP 校时 / 休眠唤醒）绕过墙钟限流引发乒乓互推。
 */
export class MonotonicRateGuard {
  constructor({ maxPerHour, maxPerDay, monoNow = () => performance.now() } = {}) {
    this.maxPerHour = Number(maxPerHour) || Infinity;
    this.maxPerDay = Number(maxPerDay) || Infinity;
    this.monoNow = monoNow;
    this.sentMonoMs = [];
    this.sentRecords = [];
  }

  prune(nowMono = this.monoNow()) {
    const dayAgo = nowMono - DAY_MS;
    const recordKeepCutoff = nowMono - MAX_FUTURE_CLOCK_ROLLBACK_MS;
    this.sentMonoMs = this.sentMonoMs.filter((t) => typeof t === 'number' && t >= dayAgo && t <= nowMono + 1000);
    this.sentRecords = this.sentRecords.filter(
      (r) => typeof r.mono === 'number' && r.mono >= recordKeepCutoff && r.mono <= nowMono + 1000
    );
    return this.sentMonoMs;
  }

  record(nowMono = this.monoNow(), wallMs = null) {
    this.prune(nowMono);
    this.sentMonoMs.push(nowMono);
    if (typeof wallMs === 'number' && Number.isFinite(wallMs)) {
      this.sentRecords.push({ mono: nowMono, wallMs });
    }
  }

  getResolvedWallTimestamps(nowMono = this.monoNow()) {
    const map = new Map();
    for (const r of this.sentRecords) {
      const age = Math.max(0, nowMono - r.mono);
      const prev = map.get(r.wallMs);
      if (prev === undefined || age < prev) {
        map.set(r.wallMs, age);
      }
    }
    return map;
  }

  check(nowMono = this.monoNow()) {
    const recent = this.prune(nowMono);
    const hourAgo = nowMono - HOUR_MS;
    const countHour = recent.filter((t) => t >= hourAgo).length;
    const countDay = recent.length;

    if (countHour >= this.maxPerHour) {
      return {
        allowed: false,
        reason: `monotonic_rate_limit_hour (${countHour}/${this.maxPerHour})`,
        countHour,
        countDay,
      };
    }
    if (countDay >= this.maxPerDay) {
      return {
        allowed: false,
        reason: `monotonic_rate_limit_day (${countDay}/${this.maxPerDay})`,
        countHour,
        countDay,
      };
    }
    return { allowed: true, reason: null, countHour, countDay };
  }
}
