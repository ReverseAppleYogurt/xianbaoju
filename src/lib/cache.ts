type Entry = { value: unknown; expiresAt: number };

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
 * 进程内短 TTL 缓存：只用于「读多写少」的列表/排行类查询。
 * 同一 key 并发未命中时只执行一次 fn（in-flight 去重），避免冷启动瞬间打穿到 SQL。
 */
export async function cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const map = store();
  const now = Date.now();
  const hit = map.get(key);
  if (hit && hit.expiresAt > now) return hit.value as T;

  const running = inflight();
  const pending = running.get(key);
  if (pending) return pending as Promise<T>;

  const gen = generation();
  // 用容器持有 task，避免 TS2454（闭包内引用尚未完成初始化的 const）
  const holder: { task?: Promise<T> } = {};
  const task = (async () => {
    try {
      // 推到微任务执行 fn：同步抛错时 finally 才会晚于 holder.task/running.set，
      // 否则登记不会被删除，该 key 会永久缓存 rejected promise。
      const value = await Promise.resolve().then(fn);
      // 失效期间完成的旧查询不能把陈旧值重新写进缓存（含 in-flight 回写）
      if (generation() === gen) map.set(key, { value, expiresAt: Date.now() + ttlMs });
      if (map.size > 500) {
        const cutoff = Date.now();
        for (const [k, v] of map) if (v.expiresAt <= cutoff) map.delete(k);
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
