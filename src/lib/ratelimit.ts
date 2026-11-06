type Bucket = { hits: number[] };

const g = globalThis as unknown as { __zhxbRl?: Map<string, Bucket> };

function store(): Map<string, Bucket> {
  if (!g.__zhxbRl) g.__zhxbRl = new Map();
  return g.__zhxbRl;
}

/**
 * 简单的进程内滑动窗口限流（单实例够用）。
 * 返回 ok=false 时调用方应拒绝请求，并可用 retryAfter 提示。
 */
const MULTIPLIER = Math.max(1, Number(process.env.RATE_LIMIT_MULTIPLIER || 1));

export function rateLimit(
  key: string,
  limit: number,
  windowMs: number
): { ok: boolean; remaining: number; retryAfter: number } {
  const map = store();
  limit = Math.floor(limit * MULTIPLIER);
  const now = Date.now();
  const bucket = map.get(key) ?? { hits: [] };
  bucket.hits = bucket.hits.filter((t) => now - t < windowMs);

  if (bucket.hits.length >= limit) {
    const oldest = bucket.hits[0] ?? now;
    map.set(key, bucket);
    return {
      ok: false,
      remaining: 0,
      retryAfter: Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000)),
    };
  }

  bucket.hits.push(now);
  map.set(key, bucket);

  // 避免长期运行后 Map 膨胀
  if (map.size > 5000) {
    for (const [k, v] of map) {
      if (!v.hits.length || now - v.hits[v.hits.length - 1] > windowMs) map.delete(k);
    }
  }

  return { ok: true, remaining: limit - bucket.hits.length, retryAfter: 0 };
}
