import { createHash } from "node:crypto";
import { ipPrefix } from "./req-fingerprint.ts";

/**
 * 图形/算术验证码失败退避（U2 C3 + C5）。
 *
 * 1–2 次：只换图；3–5 次：60s 冷却；6–9 次：10 分钟；≥10 次：1 小时。
 * 两个维度同时计数：IP /24 前缀 + 目标邮箱或账号摘要。任一维度进入冷却即拒绝。
 * 原始邮箱/账号绝不进 Map key，只保留 SHA-256 前 32 位；单实例进程内状态。
 */
const HOUR = 60 * 60 * 1000;
/** 未认证请求可用随机 subject 造 key：必须有容量上界，否则 Map 会无限增长 */
const MAX_KEYS = 20_000;
const g = globalThis as unknown as { __zhxbCaptchaFail?: Map<string, number[]> };

function store(): Map<string, number[]> {
  if (!g.__zhxbCaptchaFail) g.__zhxbCaptchaFail = new Map();
  return g.__zhxbCaptchaFail;
}

/** 清掉空桶并按插入顺序淘汰最旧 key，保证未认证请求无法把进程内存打爆 */
function pruneStore(now: number): void {
  const map = store();
  for (const [key, values] of map) {
    const kept = values.filter((t) => now - t < HOUR);
    if (!kept.length) map.delete(key);
    else map.set(key, kept);
  }
  for (const key of map.keys()) {
    if (map.size <= MAX_KEYS) break;
    map.delete(key);
  }
}

export type BackoffDecision = {
  blocked: boolean;
  retryAfterSec: number;
  level: 0 | 1 | 2 | 3;
  failures: number;
};

const ALLOWED: BackoffDecision = { blocked: false, retryAfterSec: 0, level: 0, failures: 0 };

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

/** 目标账号摘要：纯函数，可在单测中断言不含原始邮箱 */
export function captchaSubjectDigest(subject: string | number | null | undefined): string {
  if (subject === null || subject === undefined) return "";
  const value = typeof subject === "number" ? `u:${subject}` : String(subject).trim().toLowerCase();
  if (!value) return "";
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function ipKey(ip: string): string {
  return `ip:${ipPrefix(ip)}`;
}

function subjectKey(subject: string | number | null | undefined): string {
  const digest = captchaSubjectDigest(subject);
  return digest ? `subj:${digest}` : "";
}

function combine(a: BackoffDecision, b: BackoffDecision): BackoffDecision {
  if (!b.blocked && b.level === 0) return a;
  if (!a.blocked && a.level === 0) return b;
  return {
    blocked: a.blocked || b.blocked,
    retryAfterSec: Math.max(a.retryAfterSec, b.retryAfterSec),
    level: Math.max(a.level, b.level) as BackoffDecision["level"],
    failures: Math.max(a.failures, b.failures),
  };
}

function decisionFor(key: string, now: number): BackoffDecision {
  return key ? backoffDecision(store().get(key) ?? [], now) : ALLOWED;
}

function recordFor(key: string, now: number): BackoffDecision {
  if (!key) return ALLOWED;
  const next = [...(store().get(key) ?? []), now].filter((t) => now - t < HOUR);
  store().set(key, next);
  pruneStore(now);
  return backoffDecision(next, now);
}

export function checkCaptchaBackoff(
  ip: string,
  subject?: string | number | null,
  now = Date.now()
): BackoffDecision {
  return combine(decisionFor(ipKey(ip), now), decisionFor(subjectKey(subject), now));
}

export function recordCaptchaFailure(
  ip: string,
  subject?: string | number | null,
  now = Date.now()
): BackoffDecision {
  return combine(recordFor(ipKey(ip), now), recordFor(subjectKey(subject), now));
}

export function clearCaptchaFailures(ip: string, subject?: string | number | null): void {
  store().delete(ipKey(ip));
  const sKey = subjectKey(subject);
  if (sKey) store().delete(sKey);
}

/** 无可信 IP（local/unknown）时只按目标维度退避，避免全站共用一个 IP 桶 */
export function checkCaptchaSubjectBackoff(
  subject: string | number | null | undefined,
  now = Date.now()
): BackoffDecision {
  return decisionFor(subjectKey(subject), now);
}

export function recordCaptchaSubjectFailure(
  subject: string | number | null | undefined,
  now = Date.now()
): BackoffDecision {
  return recordFor(subjectKey(subject), now);
}

export function clearCaptchaSubjectFailures(subject: string | number | null | undefined): void {
  const sKey = subjectKey(subject);
  if (sKey) store().delete(sKey);
}

/** 仅用于门禁自证：暴露当前桶数量，防止容量上界回退 */
export function captchaBackoffKeyCount(): number {
  return store().size;
}
