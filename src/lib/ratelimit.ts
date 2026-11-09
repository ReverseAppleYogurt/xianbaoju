type Bucket = { hits: number[]; windowMs: number };

const g = globalThis as unknown as { __zhxbRl?: Map<string, Bucket> };

function store(): Map<string, Bucket> {
  if (!g.__zhxbRl) g.__zhxbRl = new Map();
  return g.__zhxbRl;
}

/** 压测可放大倍数，但非法值（NaN / Infinity / 负数）必须回退 1，不能让限流静默 fail-open */
const MULTIPLIER_RAW = Number(process.env.RATE_LIMIT_MULTIPLIER || 1);
const MULTIPLIER = Number.isFinite(MULTIPLIER_RAW) && MULTIPLIER_RAW >= 1 ? MULTIPLIER_RAW : 1;

function effectiveLimit(limit: number): number {
  return Math.floor(limit * MULTIPLIER);
}

/**
 * 只预检、不消耗配额。多层限流必须「先全部预检、再统一扣」，
 * 否则最后一层的冷却拒绝会把前面几层的配额白白扣掉（可被用来耗尽受害者邮箱配额）。
 */
export function peekRateLimit(key: string, limit: number, windowMs: number): boolean {
  const bucket = store().get(key);
  const now = Date.now();
  const w = bucket?.windowMs ?? windowMs;
  const hits = bucket ? bucket.hits.filter((t) => now - t < w) : [];
  return hits.length < effectiveLimit(limit);
}

/**
 * 简单的进程内滑动窗口限流（单实例够用）。
 * 返回 ok=false 时调用方应拒绝请求，并可用 retryAfter 提示。
 */
export function rateLimit(
  key: string,
  limit: number,
  windowMs: number
): { ok: boolean; remaining: number; retryAfter: number } {
  const map = store();
  const cap = effectiveLimit(limit);
  const now = Date.now();
  const bucket = map.get(key) ?? { hits: [], windowMs };
  const w = bucket.windowMs;
  bucket.hits = bucket.hits.filter((t) => now - t < w);

  if (bucket.hits.length >= cap) {
    const oldest = bucket.hits[0] ?? now;
    map.set(key, bucket);
    return {
      ok: false,
      remaining: 0,
      retryAfter: Math.max(1, Math.ceil((w - (now - oldest)) / 1000)),
    };
  }

  bucket.hits.push(now);
  map.set(key, bucket);

  // 避免长期运行后 Map 膨胀
  if (map.size > 5000) {
    for (const [k, v] of map) {
      // 按「该桶自己的窗口」判断，不能用当前调用的 windowMs：
      // 否则 60s 的调用会把 1h 窗口的登录/发码桶提前清掉。
      if (!v.hits.length || now - v.hits[v.hits.length - 1] > v.windowMs) map.delete(k);
    }
  }

  return { ok: true, remaining: cap - bucket.hits.length, retryAfter: 0 };
}
