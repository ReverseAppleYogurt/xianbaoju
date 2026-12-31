/**
 * 自动轮询去重：worker 主通道按间隔扫描存量已发布帖，把与官方接口来源帖高置信重复的
 * 非官方帖按既有「官方来源优先」策略物理删除。
 *
 * - 判据全部来自 ./dedupe-cjx8.ts（同一谓词 / 同一索引 / 同一删除原因），不引入新阈值；
 * - 删除只走 queries.deletePost（8 张子表 + posts + deleted_fingerprints 同事务）；
 * - 分页有界（每页 2000 条），单轮删除条数有上限（默认 200，最大 500）；
 * - 默认关闭（AUTO_DEDUPE_ENABLED 必须严格为 "1"），节流状态存 channels_meta 的
 *   auto_dedupe:last_run，跨实例生效；模块内不保留任何可变缓存；
 * - dryRun 零写入（不删帖、不写节流标记）。
 */
import { all, one, run } from "./db.ts";
import {
  addCjx8DedupePosts,
  CJX8_DELETE_REASON,
  isCjx8SourceUrl,
  isDeletableNonCjx8Duplicate,
  matchCjx8DedupeIndex,
} from "./dedupe-cjx8.ts";
import { parseStamp, stamp } from "./format.ts";
import { tryLock } from "./lock.ts";
import { deletePost } from "./queries.ts";

export const AUTO_DEDUPE_LAST_RUN_KEY = "auto_dedupe:last_run";
const AUTO_DEDUPE_LOCK = "auto-dedupe";
const PAGE_SIZE = 2000;
const DEFAULT_INTERVAL_MIN = 360;
const MIN_INTERVAL_MIN = 5;
const DEFAULT_DELETE_CAP = 200;
const MAX_DELETE_CAP = 500;
const POST_COLUMNS = "id, title, price, source_url, source_name, status, is_pinned, is_ad";

type StoredPostRow = {
  id: number;
  title: string;
  price: number | null;
  source_url: string | null;
  source_name: string | null;
  status: string | null;
  is_pinned: number | null;
  is_ad: number | null;
};

type AutoDedupeTarget = { id: number; cjx8_id: number; score: number };

export type AutoDedupeResult = {
  ranAt: string;
  dryRun: boolean;
  scanned: number;
  cjx8Indexed: number;
  candidates: number;
  deleted: number;
  failed: number;
  throttled?: boolean;
};

/** 自动去重总开关：只有去空白后严格等于 "1" 才算开启，默认关闭（fail-closed） */
export function autoDedupeEnabled(): boolean {
  return String(process.env.AUTO_DEDUPE_ENABLED ?? "").trim() === "1";
}

/** 自动去重间隔（分钟）：默认 360；非法/空回退 360；向下取整并最小 5 分钟 */
export function autoDedupeIntervalMinutes(): number {
  const raw = process.env.AUTO_DEDUPE_INTERVAL_MIN;
  if (!raw || !raw.trim()) return DEFAULT_INTERVAL_MIN;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_INTERVAL_MIN;
  return Math.max(MIN_INTERVAL_MIN, Math.floor(parsed));
}

function resolveDeleteCap(limit: unknown): number {
  const n = Number(limit);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_DELETE_CAP;
  return Math.min(MAX_DELETE_CAP, Math.max(1, Math.floor(n)));
}

async function readPublishedPage(afterId: number): Promise<StoredPostRow[]> {
  return all<StoredPostRow>(
    `SELECT ${POST_COLUMNS} FROM posts
      WHERE status = 'published' AND id > ?
      ORDER BY id ASC LIMIT ?`,
    [afterId, PAGE_SIZE]
  );
}

/**
 * 删前 TOCTOU 复核：重新读取帖子当前状态，必须仍为 published、仍可删、且仍命中官方索引。
 * 帖子状态/置顶/广告/标题可能在扫描之后被并发改动，删除前必须逐条确认。
 */
export async function confirmAutoDedupeTarget(
  id: number,
  index: Parameters<typeof addCjx8DedupePosts>[0]
): Promise<boolean> {
  const row = await one<StoredPostRow>(
    `SELECT ${POST_COLUMNS} FROM posts WHERE id = ? AND status = 'published'`,
    [id]
  );
  if (!row || !isDeletableNonCjx8Duplicate(row)) return false;
  return matchCjx8DedupeIndex(row, index).length > 0;
}

/**
 * 扫描全部 published 帖并清理与官方来源帖重复的非官方帖。
 * 两遍分页扫描：第一遍建官方来源索引，第二遍找候选并（非 dryRun 时）逐条复核删除。
 */
export async function runAutoDedupe(
  opts: {
    dryRun?: boolean;
    limit?: number;
  } = {}
): Promise<AutoDedupeResult> {
  const dryRun = opts.dryRun === true;
  const index: Parameters<typeof addCjx8DedupePosts>[0] = new Map();

  // 第一遍：按 id 游标分页，把官方接口来源帖加入去重索引
  let indexedLastId = 0;
  for (;;) {
    const rows = await readPublishedPage(indexedLastId);
    if (!rows.length) break;
    addCjx8DedupePosts(index, rows);
    indexedLastId = rows[rows.length - 1].id;
    if (rows.length < PAGE_SIZE) break;
  }
  let cjx8Indexed = 0;
  for (const bucket of index.values()) cjx8Indexed += bucket.length;

  // 第二遍：同一分页口径找出可删候选，并累计扫描数
  let scanned = 0;
  let scanLastId = 0;
  const targets: AutoDedupeTarget[] = [];
  for (;;) {
    const rows = await readPublishedPage(scanLastId);
    if (!rows.length) break;
    for (const row of rows) {
      scanned++;
      if (isCjx8SourceUrl(row.source_url)) continue;
      if (!isDeletableNonCjx8Duplicate(row)) continue;
      const matches = matchCjx8DedupeIndex(row, index);
      if (!matches.length) continue;
      targets.push({ id: row.id, cjx8_id: matches[0].id, score: matches[0].score });
    }
    scanLastId = rows[rows.length - 1].id;
    if (rows.length < PAGE_SIZE) break;
  }

  let deleted = 0;
  let failed = 0;
  if (!dryRun) {
    const deleteCap = resolveDeleteCap(opts.limit);
    for (const target of targets.slice(0, deleteCap)) {
      try {
        if (!(await confirmAutoDedupeTarget(target.id, index))) continue;
        await deletePost(target.id, { reason: CJX8_DELETE_REASON });
        deleted++;
      } catch (err) {
        failed++;
        console.warn(
          JSON.stringify({
            event: "auto_dedupe_delete_failed",
            id: target.id,
            reason: err instanceof Error ? err.message.slice(0, 160) : "unknown",
          })
        );
      }
    }
  }

  const result: AutoDedupeResult = {
    ranAt: stamp(new Date()),
    dryRun,
    scanned,
    cjx8Indexed,
    candidates: targets.length,
    deleted,
    failed,
  };
  console.warn(
    JSON.stringify({
      event: "auto_dedupe_done",
      scanned,
      cjx8Indexed,
      candidates: result.candidates,
      deleted,
      failed,
    })
  );
  return result;
}

/**
 * worker 主通道每轮末尾调用：未启用直接返回 null（零副作用）；距上次成功运行不足间隔也返回 null。
 * 并发竞争由进程内锁 auto-dedupe 兜底，抢不到锁返回 throttled=true 且不写节流标记。
 */
export async function runAutoDedupeIfDue(
  opts: {
    dryRun?: boolean;
    nowMs?: number;
  } = {}
): Promise<AutoDedupeResult | null> {
  if (!autoDedupeEnabled()) return null;
  const nowMs = opts.nowMs ?? Date.now();
  const dryRun = opts.dryRun === true;
  const intervalMs = autoDedupeIntervalMinutes() * 60_000;
  const marker = await one<{ v: string }>(`SELECT v FROM channels_meta WHERE k = ? LIMIT 1`, [
    AUTO_DEDUPE_LAST_RUN_KEY,
  ]);
  if (marker?.v) {
    const last = parseStamp(marker.v);
    const lastMs = last instanceof Date ? last.getTime() : Number.NaN;
    if (Number.isFinite(lastMs) && nowMs - lastMs < intervalMs) return null;
  }
  const release = tryLock(AUTO_DEDUPE_LOCK);
  if (!release) {
    return {
      ranAt: stamp(new Date(nowMs)),
      dryRun,
      scanned: 0,
      cjx8Indexed: 0,
      candidates: 0,
      deleted: 0,
      failed: 0,
      throttled: true,
    };
  }
  try {
    const result = await runAutoDedupe({ dryRun });
    if (!dryRun) {
      await run(
        `INSERT INTO channels_meta (k, v) VALUES (?, ?)
         ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
        [AUTO_DEDUPE_LAST_RUN_KEY, stamp(new Date(nowMs))]
      );
    }
    return result;
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: "auto_dedupe_failed",
        reason: err instanceof Error ? err.message.slice(0, 160) : "unknown",
      })
    );
    return null;
  } finally {
    release();
  }
}
