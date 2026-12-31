/**
 * 调度策略纯函数（零 DB 依赖，可被 node:test 直接 import）。
 *
 * 口径与 src/lib/scheduler.ts 的 intervalOf / dueSources 保持一致：
 * - openapi 源（type === "openapi" 或 URL 含 "/openapi/"）按分钟调度，下限 1 分钟；
 * - 其它源保持 5 分钟下限，避免后台误填 0 造成抓取风暴；
 * - 到期判定：last_run_at 为空/非法 → 到期；URL 含 "/openapi/" 的分钟快通道始终到期；
 *   其它源需 `now - last >= interval * 60_000`。
 * - 到期源按「超期倍率」降序排，同倍率按 id 升序，避免新源因 id 大而长期饿死。
 */
import { parseStamp } from "./format.ts";

export type ScheduleSourceLike = {
  type?: string | null;
  url?: string | null;
  interval_min?: number | null;
};

export type DueSourceLike = {
  id: number;
  url: string;
  type?: string | null;
  interval_min: number | null;
  last_run_at: string | null;
  is_active: number;
};

export type SelectDueOptions = {
  /** 只保留 URL 含该子串的源 */
  urlIncludes?: string;
  /** 排除 URL 含该子串的源 */
  excludeUrlIncludes?: string;
  /** 默认 true：按 interval 过滤到期；false = 只做 active/URL 过滤并保持输入顺序 */
  respectInterval?: boolean;
};

const OPENAPI_MARK = "/openapi/";
const MIN_INTERVAL_OPENAPI = 1;
const MIN_INTERVAL_DEFAULT = 5;
const LAST_ERROR_MAX = 200;

function isOpenapiSource(s: ScheduleSourceLike): boolean {
  return s.type === "openapi" || String(s.url ?? "").includes(OPENAPI_MARK);
}

/** 源的有效调度间隔（分钟）：openapi 下限 1，其它源下限 5；非法/0/NaN 先按 1 再夹下限 */
export function intervalMinutesOf(s: ScheduleSourceLike): number {
  const raw = Math.floor(Number(s.interval_min) || 1);
  return Math.max(isOpenapiSource(s) ? MIN_INTERVAL_OPENAPI : MIN_INTERVAL_DEFAULT, raw);
}

/** 从源列表挑出当前到期的源（按超期倍率降序，同倍率按 id 升序） */
export function selectDueSources<T extends DueSourceLike>(
  sources: T[],
  nowMs: number,
  opts: SelectDueOptions = {}
): T[] {
  const candidates = sources.filter((s) => {
    if (!s.is_active) return false;
    const url = String(s.url ?? "");
    if (opts.urlIncludes && !url.includes(opts.urlIncludes)) return false;
    if (opts.excludeUrlIncludes && url.includes(opts.excludeUrlIncludes)) return false;
    return true;
  });
  if (opts.respectInterval === false) return candidates.slice();

  const due: Array<{ s: T; overdue: number }> = [];
  for (const s of candidates) {
    const url = String(s.url ?? "");
    const fast = url.includes(OPENAPI_MARK);
    const last = s.last_run_at ? parseStamp(s.last_run_at).getTime() : Number.NaN;
    if (!Number.isFinite(last)) {
      // 从未跑过 / 时间戳非法：视为到期，超期倍率记为无穷大（排最前）
      due.push({ s, overdue: Number.POSITIVE_INFINITY });
      continue;
    }
    const intervalMs = intervalMinutesOf(s) * 60_000;
    // 分钟快通道始终到期（保持每分钟被主通道外/快通道捞起）；其它源需满足间隔
    if (!fast && nowMs - last < intervalMs) continue;
    due.push({ s, overdue: (nowMs - last) / intervalMs });
  }
  due.sort((a, b) => {
    if (a.overdue !== b.overdue) return b.overdue - a.overdue;
    return a.s.id - b.s.id;
  });
  return due.map((x) => x.s);
}

export type FailingSourceRunLike = {
  source_id: number;
  error?: string | null;
};

export type FailingSource = {
  id: number;
  name: string;
  consecutiveErrors: number;
  lastError: string;
};

/**
 * 连续失败源：runs 为每个源最近 N 条（新→旧，可按源分组、组内保持输入顺序）。
 * 对每个 active 源从最新一条开始数连续非空 error，达到 threshold 即列入；
 * lastError 取最新一条非空 error，截断到 200 字。
 */
export function computeFailingSources<T extends { id: number; name: string; is_active: number }>(
  sources: T[],
  runs: FailingSourceRunLike[],
  threshold = 3
): FailingSource[] {
  const limit = Math.max(1, Math.floor(Number(threshold) || 1));
  const bySource = new Map<number, FailingSourceRunLike[]>();
  for (const r of runs) {
    const id = Number(r.source_id);
    const list = bySource.get(id);
    if (list) list.push(r);
    else bySource.set(id, [r]);
  }
  const out: FailingSource[] = [];
  for (const s of sources) {
    if (!s.is_active) continue;
    const list = bySource.get(Number(s.id));
    if (!list || list.length === 0) continue;
    let consecutive = 0;
    let lastError = "";
    for (const r of list) {
      const err = String(r.error ?? "").trim();
      if (!err) break;
      consecutive++;
      if (!lastError) lastError = err.slice(0, LAST_ERROR_MAX);
    }
    if (consecutive >= limit) {
      out.push({ id: s.id, name: s.name, consecutiveErrors: consecutive, lastError });
    }
  }
  return out;
}
