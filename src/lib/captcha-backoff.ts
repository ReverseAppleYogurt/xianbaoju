import { ipPrefix } from "./req-fingerprint.ts";

/**
 * 图形验证码失败退避（U2 C3）。
 *
 * 1–2 次：只换图；3–5 次：60s 冷却；6–9 次：10 分钟；≥10 次：1 小时。
 * 只记 /24 前缀，不存完整 IP；单实例进程内状态，多实例部署前应迁到 Redis。
 */
const HOUR = 60 * 60 * 1000;
const g = globalThis as unknown as { __zhxbCaptchaFail?: Map<string, number[]> };

function store(): Map<string, number[]> {
  if (!g.__zhxbCaptchaFail) g.__zhxbCaptchaFail = new Map();
  return g.__zhxbCaptchaFail;
}

export type BackoffDecision = {
  blocked: boolean;
  retryAfterSec: number;
  level: 0 | 1 | 2 | 3;
  failures: number;
};

export function backoffDecision(timestamps: number[], now = Date.now()): BackoffDecision {
  const recent = timestamps.filter((t) => Number.isFinite(t) && now - t < HOUR && t <= now);
  const failures = recent.length;
  const level: 0 | 1 | 2 | 3 = failures >= 10 ? 3 : failures >= 6 ? 2 : failures >= 3 ? 1 : 0;
  const windowMs = level === 3 ? HOUR : level === 2 ? 10 * 60_000 : level === 1 ? 60_000 : 0;
  const last = recent[recent.length - 1] ?? now;
  const until = last + windowMs;
  return {
    blocked: windowMs > 0 && now < until,
    retryAfterSec: Math.max(0, Math.ceil((until - now) / 1000)),
    level,
    failures,
  };
}

function key(ip: string): string {
  return ipPrefix(ip);
}

export function checkCaptchaBackoff(ip: string, now = Date.now()): BackoffDecision {
  return backoffDecision(store().get(key(ip)) ?? [], now);
}

export function recordCaptchaFailure(ip: string, now = Date.now()): BackoffDecision {
  const k = key(ip);
  const next = [...(store().get(k) ?? []), now].filter((t) => now - t < HOUR);
  store().set(k, next);
  return backoffDecision(next, now);
}

export function clearCaptchaFailures(ip: string): void {
  store().delete(key(ip));
}
