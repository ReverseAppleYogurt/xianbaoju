type Entry = { value: unknown; expiresAt: number };

const g = globalThis as unknown as {
  __zhxbCache?: Map<string, Entry>;
  __zhxbCacheInflight?: Map<string, Promise<unknown>>;
};

function store(): Map<string, Entry> {
  if (!g.__zhxbCache) g.__zhxbCache = new Map();
  return g.__zhxbCache;
}

function inflight(): Map<string, Promise<unknown>> {
  if (!g.__zhxbCacheInflight) g.__zhxbCacheInflight = new Map();
  return g.__zhxbCacheInflight;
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

  const task = (async () => {
    try {
      const value = await fn();
      map.set(key, { value, expiresAt: Date.now() + ttlMs });
      if (map.size > 500) {
        const cutoff = Date.now();
        for (const [k, v] of map) if (v.expiresAt <= cutoff) map.delete(k);
      }
      return value;
    } finally {
      // 失败的 promise 不能留在表里，否则后续请求会一直拿到同一个错误
      running.delete(key);
    }
  })();

  running.set(key, task);
  return task;
}

/**
 * 按 key 前缀失效。key 约定形如 `posts:...` / `rank:1h` / `channels` / `activities` / `ads`。
 * 点击类写入（pv/转链）不应该清掉 posts 列表缓存，否则一次点击就把所有读缓存打穿。
 */
export function invalidateCache(prefix: string) {
  const map = store();
  if (!prefix) {
    map.clear();
    return;
  }
  for (const k of map.keys()) {
    if (k === prefix || k.startsWith(prefix)) map.delete(k);
  }
}

/** 内容变更后全清：保守兜底，保持既有调用方行为不变 */
export function invalidateReadCache() {
  store().clear();
}
