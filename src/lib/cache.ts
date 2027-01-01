type Entry = { value: unknown; expiresAt: number; staleUntil: number };

const g = globalThis as unknown as {
  __zhxbCache?: Map<string, Entry>;
  __zhxbCacheInflight?: Map<string, Promise<unknown>>;
  __zhxbCacheGen?: number;
};

function store(): Map<string, Entry> {
  if (!g.__zhxbCache) g.__zhxbCache = new Map();
  return g.__zhxbCache;
}

function inflight(): Map<string, Promise<unknown>> {
  if (!g.__zhxbCacheInflight) g.__zhxbCacheInflight = new Map();
  return g.__zhxbCacheInflight;
}

/** 每次失效自增：查询期间发生失效时，旧结果不得写回覆盖新缓存 */
function generation(): number {
  return g.__zhxbCacheGen ?? 0;
}

/**
 * SWR 默认宽限：TTL 过期（或被 markStaleCache 标记）后仍可立即回旧值的时长。
 * 下限 15s 保证「采集入库瞬间到达的访客」不扛全量重建；上限 120s 兜住
 * 旁路进程（回填/运维脚本直写库）不经本进程失效链的最大陈旧窗口。
 */
function defaultStaleMs(ttlMs: number): number {
  return Math.min(Math.max(ttlMs * 4, 15_000), 120_000);
}

/**
 * 后台刷新（stale-while-revalidate 的 revalidate 段）：
 * 与硬未命中同一套 in-flight 去重与 generation 守卫，失败时静默保留旧值。
 */
function refreshInBackground<T>(
  key: string,
  fn: () => Promise<T>,
  ttlMs: number,
  staleMs: number,
  map: Map<string, Entry>,
  running: Map<string, Promise<unknown>>
): Promise<T> {
  const gen = generation();
  // 用容器持有 task，避免 TS2454（闭包内引用尚未完成初始化的 const）
  const holder: { task?: Promise<T> } = {};
  const task = (async () => {
    try {
      const value = await Promise.resolve().then(fn);
      if (generation() === gen) {
        const t = Date.now();
        map.set(key, { value, expiresAt: t + ttlMs, staleUntil: t + staleMs });
      }
      return value;
    } catch (err) {
      // 刷新失败只影响新鲜度：旧值仍在宽限期内，下个访问会再次触发刷新。
      // 这里必须 rethrow：硬未命中路径可能正等待同一 task（running 登记），
      // 静默吞掉会让等待方拿到 undefined；void 调用侧用 .catch 挂接，避免 unhandledRejection。
      console.error(`[cache] 后台刷新失败（保留旧值）: ${key}`, err);
      throw err;
    } finally {
      if (holder.task && running.get(key) === holder.task) running.delete(key);
    }
  })();
  holder.task = task;
  running.set(key, task);
  return task;
}

/**
 * 进程内短 TTL 缓存（stale-while-revalidate）：只用于「读多写少」的列表/排行类查询。
 * 同一 key 并发未命中时只执行一次 fn（in-flight 去重），避免冷启动瞬间打穿到 SQL；
 * TTL 过期后优先立即回旧值并在后台单飞刷新，访客不再阻塞在整次重算上
 * （2027-01-01 生产实测：过期后的首个请求要硬扛 ~1.8s 全页重建）。
 * 需要严格新鲜度的调用方传 { staleMs: 0 } 回退为「过期即阻塞重算」。
 */
export async function cached<T>(
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
  opts?: { staleMs?: number }
): Promise<T> {
  const staleMs = opts?.staleMs ?? defaultStaleMs(ttlMs);
  const map = store();
  const now = Date.now();
  const hit = map.get(key);
  if (hit) {
    if (hit.expiresAt > now) return hit.value as T;
    if (staleMs > 0 && hit.staleUntil > now) {
      const running = inflight();
      if (!running.has(key)) {
        void refreshInBackground(key, fn, ttlMs, staleMs, map, running).catch(() => {});
      }
      return hit.value as T;
    }
  }

  const running = inflight();
  const pending = running.get(key);
  if (pending) return pending as Promise<T>;

  const gen = generation();
  const holder: { task?: Promise<T> } = {};
  const task = (async () => {
    try {
      // 推到微任务执行 fn：同步抛错时 finally 才会晚于 holder.task/running.set，
      // 否则登记不会被删除，该 key 会永久缓存 rejected promise。
      const value = await Promise.resolve().then(fn);
      // 失效期间完成的旧查询不能把陈旧值重新写进缓存（含 in-flight 回写）
      if (generation() === gen) {
        const t = Date.now();
        map.set(key, { value, expiresAt: t + ttlMs, staleUntil: t + staleMs });
      }
      if (map.size > 500) {
        const cutoff = Date.now();
        for (const [k, v] of map) if (v.staleUntil <= cutoff) map.delete(k);
      }
      return value;
    } finally {
      // 只删自己的登记：失效可能已清空 in-flight 并让新任务重新占用同一个 key，
      // 无条件 delete 会把新任务的去重登记删掉，导致并发重复执行 fn。
      if (holder.task && running.get(key) === holder.task) running.delete(key);
    }
  })();

  holder.task = task;
  running.set(key, task);
  return task;
}

/**
 * 按 key 前缀失效。key 约定形如 `posts:...` / `rank:1h` / `channels` / `activities` / `ads`。
 * 点击类写入（pv/转链）不应该清掉 posts 列表缓存，否则一次点击就把所有读缓存打穿。
 */
export function invalidateCache(prefix: string) {
  g.__zhxbCacheGen = generation() + 1;
  const map = store();
  const running = inflight();
  const matches = (k: string) => k === prefix || k.startsWith(prefix);
  if (!prefix) {
    map.clear();
    running.clear();
    return;
  }
  for (const k of map.keys()) if (matches(k)) map.delete(k);
  for (const k of running.keys()) if (matches(k)) running.delete(k);
}

/** 内容变更后全清：保守兜底，保持既有调用方行为不变 */
export function invalidateReadCache() {
  invalidateCache("");
}
