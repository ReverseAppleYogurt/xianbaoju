export type LockState = { busy: boolean; since: number; owner: string };

const g = globalThis as unknown as { __zhxbLocks?: Map<string, number> };
// 单源最坏耗时：pages 5 × 15s + detail 24 × 15.25s ≈ 12.5 分钟，预算按 15 分钟计；
// STALE_MS 取 30 分钟 = 2 倍冗余。此前 10 分钟会在长任务中途提前过期，
// 导致调度器与手动触发并行抓同一源。
const STALE_MS = 30 * 60_000;

function store(): Map<string, number> {
  if (!g.__zhxbLocks) g.__zhxbLocks = new Map<string, number>();
  return g.__zhxbLocks;
}

/** 采集互斥锁：按 owner 独立加锁，调度器与手动触发互不阻塞 */
export function tryLock(owner = "ingest"): (() => void) | null {
  const locks = store();
  const now = Date.now();
  const since = locks.get(owner);

  if (since !== undefined && now - since < STALE_MS) return null;

  locks.set(owner, now);
  const stamp = now;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (locks.get(owner) === stamp) locks.delete(owner);
  };
}

/** 兼容旧调用方：返回最早加锁的那一条状态 */
export function lockState(): LockState {
  const states = lockStates();
  return states.length > 0 ? states[0] : { busy: false, since: 0, owner: "" };
}

/** 后台展示用：列出所有仍有效的锁 */
export function lockStates(): LockState[] {
  const locks = store();
  const now = Date.now();
  const states: LockState[] = [];
  for (const [owner, since] of locks) {
    if (now - since >= STALE_MS) continue;
    states.push({ busy: true, since, owner });
  }
  return states.sort((a, b) => a.since - b.since);
}
