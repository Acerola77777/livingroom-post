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

export function pruneSentTimestamps(timestamps, nowMs) {
  const dayAgo = nowMs - 24 * 60 * 60 * 1000;
  return (timestamps || []).filter((ts) => typeof ts === 'number' && ts >= dayAgo && ts <= nowMs + 60_000);
}

export function checkRateLimit(sentTimestamps, nowMs, { maxPerHour, maxPerDay }) {
  const recent = pruneSentTimestamps(sentTimestamps, nowMs);
  const hourAgo = nowMs - 60 * 60 * 1000;
  const countHour = recent.filter((ts) => ts >= hourAgo).length;
  const countDay = recent.length;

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
  }

  prune(nowMono = this.monoNow()) {
    const dayAgo = nowMono - 24 * 60 * 60 * 1000;
    this.sentMonoMs = this.sentMonoMs.filter((t) => typeof t === 'number' && t >= dayAgo && t <= nowMono + 1000);
    return this.sentMonoMs;
  }

  record(nowMono = this.monoNow()) {
    this.prune(nowMono);
    this.sentMonoMs.push(nowMono);
  }

  check(nowMono = this.monoNow()) {
    const recent = this.prune(nowMono);
    const hourAgo = nowMono - 60 * 60 * 1000;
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
