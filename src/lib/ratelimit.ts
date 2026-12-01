type Bucket = { hits: number[]; windowMs: number };

/** 进程内限流桶硬上限：防止随机 key 把 Map 撑到无限大 */
export const RATE_LIMIT_MAP_CAP = 10_000;

const g = globalThis as unknown as {
  __zhxbRl?: Map<string, Bucket>;
  __zhxbRlLruEvictions?: number;
  __zhxbRlLruWarnAt?: number;
};

const LRU_WARN_INTERVAL_MS = 60_000;

function store(): Map<string, Bucket> {
  if (!g.__zhxbRl) g.__zhxbRl = new Map();
  return g.__zhxbRl;
}

/** 只读快照：全活跃桶触发的 LRU 淘汰累计数，不含按窗口清理的过期桶。 */
export function rateLimitTrimStats(): { lruEvictions: number } {
  return { lruEvictions: g.__zhxbRlLruEvictions ?? 0 };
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
 * 按桶自己的窗口清过期项；仍超上限时按访问顺序淘汰最旧的桶。
 * 当前正在写的桶必须保留，否则新请求反而会被自己的淘汰逻辑挤掉。
 */
function trimStore(map: Map<string, Bucket>, currentKey: string, now: number): void {
  if (map.size <= RATE_LIMIT_MAP_CAP) return;

  for (const [key, bucket] of map) {
    // 按「该桶自己的窗口」判断，不能用当前调用的 windowMs：
    // 否则 60s 的调用会把 1h 窗口的登录/发码桶提前清掉。
    if (!bucket.hits.length || now - bucket.hits[bucket.hits.length - 1] > bucket.windowMs) {
      map.delete(key);
    }
  }
  if (map.size <= RATE_LIMIT_MAP_CAP) return;

  let evicted = 0;
  for (const key of map.keys()) {
    if (map.size <= RATE_LIMIT_MAP_CAP) break;
    if (key === currentKey) continue;
    map.delete(key);
    evicted += 1;
  }
  if (!evicted) return;

  // 只统计上面的全活跃桶 LRU 淘汰；第一段按桶自身窗口清过期桶不进计数
  const total = (g.__zhxbRlLruEvictions ?? 0) + evicted;
  g.__zhxbRlLruEvictions = total;
  const lastWarnAt = g.__zhxbRlLruWarnAt ?? 0;
  if (now - lastWarnAt > LRU_WARN_INTERVAL_MS) {
    g.__zhxbRlLruWarnAt = now;
    console.warn(`[ratelimit] LRU 淘汰 ${evicted} 个桶（累计 ${total} 个）；建议按 key 空间分桶`);
  }
}

/** Map.set 已存在的 key 不改变顺序，显式 delete+set 才算一次访问 */
function writeBucket(map: Map<string, Bucket>, key: string, bucket: Bucket, now: number): void {
  map.delete(key);
  map.set(key, bucket);
  trimStore(map, key, now);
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
    writeBucket(map, key, bucket, now);
    return {
      ok: false,
      remaining: 0,
      retryAfter: Math.max(1, Math.ceil((w - (now - oldest)) / 1000)),
    };
  }

  bucket.hits.push(now);
  writeBucket(map, key, bucket, now);

  return { ok: true, remaining: cap - bucket.hits.length, retryAfter: 0 };
}
