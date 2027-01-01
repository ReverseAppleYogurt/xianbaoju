import * as cheerio from "cheerio";
import { convertAndStoreAffiliateLinks, INGEST_AFFILIATE_BUDGET_MS } from "./affiliate-store.ts";
import { all, flushNow, run } from "./db";
import { fetchText } from "./fetchers";
import { detailHtmlToText } from "./detail-html";
import { IXBK_COMMENT_SOURCE, parseIxbkComments } from "./ixbk-comments";
import { syncCjx8Comments } from "./cjx8-comment-sync";
import { saveUpstreamComments } from "./upstream-comments";
import { tryLock } from "./lock";

/**
 * 存量帖正文/评论补全（线报酷）。
 *
 * 为什么需要它：采集时的详情页抓取有上限（detailLimit）与偶发失败，一旦帖子入库，
 * 下一轮会被 knownUrls 过滤掉，不会再有机会抓详情 —— 表现为正文永久等于标题、
 * 评论区永久 0 条（2026-11-15 用户反馈的那条乔丹卫衣）。这里对「正文疑似缺失」的
 * 存量帖做一次限速回访，把正文与上游评论补齐。
 *
 * 边界：
 * - 只认 https://news.ixbk.net/ 的详情页（解析器只实现了这一站的结构）；
 * - 只补不覆盖：新正文必须比旧正文更长才写，避免把详情页的残缺容器盖掉完整正文；
 * - 每轮条数与间隔由调用方控制（默认 10 条 / 400ms），不做后台常驻循环。
 */
export type BackfillResult = {
  ok: boolean;
  reason?: string;
  scanned: number;
  updated: number;
  comments: number;
  failed: number;
};

const IXBK_DETAIL_HOST = "news.ixbk.net";
const TITLE_FALLBACK_MAX = 20;
/**
 * 批量补全游标（`published_at|id`）。
 *
 * 没有游标时，`WHERE content = title OR length(content) <= 20` 每次都会挑到同一批最新帖：
 * 「正文真的只有一两句」的帖补完仍然 ≤20 字，于是永远排在队首，后面更老的帖一条都轮不到
 * （2026-11-15 线上实测第二批起 scanned=50 / updated=0，原地打转）。
 * 游标按 (published_at, id) 递减滚动；扫到底（不足 limit 条）后清空，下一轮从头开始。
 */
const CURSOR_KEY = "detail_backfill_cursor";

async function readCursor(): Promise<{ at: string; id: number } | null> {
  const rows = await all<{ v: string }>("SELECT v FROM channels_meta WHERE k = ?", [CURSOR_KEY]);
  const raw = rows[0]?.v ?? "";
  const m = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\|(\d+)$/.exec(raw);
  return m ? { at: m[1], id: Number(m[2]) } : null;
}

async function writeCursor(at: string, id: number): Promise<void> {
  await run("INSERT OR REPLACE INTO channels_meta (k, v) VALUES (?, ?)", [
    CURSOR_KEY,
    `${at}|${id}`,
  ]);
}

async function clearCursor(): Promise<void> {
  await run("DELETE FROM channels_meta WHERE k = ?", [CURSOR_KEY]);
}

export async function backfillIxbkDetails(
  opts: {
    limit?: number;
    delayMs?: number;
    postId?: number;
    /** 定向一批帖子（修复污染正文这类已知范围的数据） */
    postIds?: number[];
    /** 允许用更短的干净正文覆盖旧正文：仅用于修复已被污染的数据，默认关闭 */
    force?: boolean;
  } = {}
): Promise<BackfillResult> {
  const limit = Math.min(Math.max(Math.floor(Number(opts.limit ?? 10) || 10), 1), 50);
  const delay = Math.max(0, Number(opts.delayMs ?? 400) || 0);
  const release = tryLock("ixbk-detail-backfill");
  if (!release) {
    return {
      ok: false,
      reason: "已有补全任务在执行",
      scanned: 0,
      updated: 0,
      comments: 0,
      failed: 0,
    };
  }

  const result: BackfillResult = { ok: true, scanned: 0, updated: 0, comments: 0, failed: 0 };
  try {
    // 定向补单帖/一批帖：用户报某条内容缺失、或修复已知范围的问题数据时，
    // 不必等批量补齐轮次排到它
    const postId = Math.floor(Number(opts.postId ?? 0));
    const postIds = (opts.postIds ?? [])
      .map((n) => Math.floor(Number(n)))
      .filter((n) => n > 0)
      .slice(0, 50);
    const columns = "SELECT id, source_url, content, title, published_at FROM posts";
    const scope = `status = 'published' AND source_url LIKE ?`;
    const host = `https://${IXBK_DETAIL_HOST}/%`;

    type Row = {
      id: number;
      source_url: string;
      content: string;
      title: string;
      published_at: string;
    };
    let rows: Row[];
    if (postId) {
      rows = await all<Row>(`${columns} WHERE id = ? AND ${scope}`, [postId, host]);
    } else if (postIds.length) {
      rows = await all<Row>(
        `${columns} WHERE ${scope} AND id IN (${postIds.map(() => "?").join(",")})`,
        [host, ...postIds]
      );
    } else {
      const cursor = await readCursor();
      rows = cursor
        ? await all<Row>(
            `${columns} WHERE ${scope}
               AND (content = title OR length(trim(content)) <= ?)
               AND (published_at < ? OR (published_at = ? AND id < ?))
             ORDER BY published_at DESC, id DESC
             LIMIT ?`,
            [host, TITLE_FALLBACK_MAX, cursor.at, cursor.at, cursor.id, limit]
          )
        : await all<Row>(
            `${columns} WHERE ${scope}
               AND (content = title OR length(trim(content)) <= ?)
             ORDER BY published_at DESC, id DESC
             LIMIT ?`,
            [host, TITLE_FALLBACK_MAX, limit]
          );
      // 走到底（本批不足 limit）就清空游标，下一轮重新从最新开始
      const last = rows[rows.length - 1];
      if (last && rows.length >= limit) await writeCursor(last.published_at, last.id);
      else await clearCursor();
    }

    for (const row of rows) {
      result.scanned += 1;
      try {
        const html = await fetchText(row.source_url);
        const body = detailHtmlToText(firstHtml(html, ".article-content"), row.source_url);
        // 默认只补不覆盖：详情页容器取空/取残时保留原正文。
        // force 用于修复「正文被宽容器污染」这类已知数据（干净正文反而更短）。
        const old = String(row.content ?? "");
        if (body && (opts.force === true || body.length > old.length)) {
          await run(`UPDATE posts SET content = ? WHERE id = ?`, [body, row.id]);
          result.updated += 1;
          // 正文刚变完整，这里补一次转链（单帖仍是 5s 预算，只跑这一轮）。
          // 失败只降级：评论与下一条帖不受影响。
          await convertAndStoreAffiliateLinks({
            postId: row.id,
            content: body,
            // autolink 兜底挂链要按标题判断价格模式/黑名单/关键词（见 src/lib/autolink.ts）
            title: row.title,
            extraUrls: [row.source_url],
            budgetMs: INGEST_AFFILIATE_BUDGET_MS,
          });
        }
        const comments = parseIxbkComments(html);
        if (comments.length) {
          result.comments += await saveUpstreamComments(row.id, IXBK_COMMENT_SOURCE, comments);
        }
      } catch (err) {
        result.failed += 1;
        console.warn(
          JSON.stringify({
            event: "detail_backfill_failed",
            postId: row.id,
            url: row.source_url,
            reason: err instanceof Error ? err.message : String(err),
          })
        );
      }
      if (delay) await new Promise((r) => setTimeout(r, delay));
    }
  } finally {
    release();
    await flushNow();
  }

  return result;
}

/**
 * cjx8 存量帖的评论补采。
 *
 * OpenAPI 只给标题/正文/图片，评论只存在于帖子页 `/post/<id>`，入库时若没抓到
 * （接口没有该字段、或当时 WAF 拦截），帖子就永久显示「评论（0）」。
 * 这里按 id 倒序挑「还没有 cjx8 评论」的帖子回访，天然幂等，不需要游标。
 *
 * 边界：
 * - 只认 `cjx8.com/post/<digits>`，正文与图片不动（OpenAPI 的正文质量优于详情页抓取）；
 * - 每轮条数上限 50、默认 20，条间隔 500ms：cjx8 有 WAF，扫太快会被整站拦；
 * - 与 ixbk 补全共用 tryLock 语义但用独立锁名，两条补全可以并行。
 */
export async function backfillCjx8Comments(
  opts: { limit?: number; delayMs?: number; postIds?: number[] } = {}
): Promise<BackfillResult> {
  const limit = Math.min(Math.max(Math.floor(Number(opts.limit ?? 20) || 20), 1), 50);
  const delay = Math.max(0, Number(opts.delayMs ?? 500) || 0);
  const release = tryLock("cjx8-comments-backfill");
  if (!release) {
    return {
      ok: false,
      reason: "已有补全任务在执行",
      scanned: 0,
      updated: 0,
      comments: 0,
      failed: 0,
    };
  }

  const result: BackfillResult = { ok: true, scanned: 0, updated: 0, comments: 0, failed: 0 };
  try {
    const postIds = (opts.postIds ?? [])
      .map((n) => Math.floor(Number(n)))
      .filter((n) => n > 0)
      .slice(0, 50);
    type Row = { id: number; source_url: string; published_at: string };
    const rows = postIds.length
      ? await all<Row>(
          `SELECT id, source_url, published_at FROM posts
            WHERE id IN (${postIds.map(() => "?").join(",")})
              AND source_url LIKE '%cjx8.com/post/%'`,
          postIds
        )
      : await all<Row>(
          `SELECT p.id, p.source_url, p.published_at FROM posts p
            WHERE p.status = 'published' AND p.source_url LIKE '%cjx8.com/post/%'
              AND NOT EXISTS (
                SELECT 1 FROM comments c WHERE c.post_id = p.id AND c.source = 'cjx8'
              )
            ORDER BY p.id DESC
            LIMIT ?`,
          [limit]
        );

    for (const row of rows) {
      result.scanned += 1;
      try {
        result.comments += await syncCjx8Comments(row.id, row.source_url, row.published_at);
      } catch (err) {
        result.failed += 1;
        console.warn(
          JSON.stringify({
            event: "cjx8_comments_backfill_failed",
            postId: row.id,
            url: row.source_url,
            reason: err instanceof Error ? err.message : String(err),
          })
        );
      }
      if (delay) await new Promise((r) => setTimeout(r, delay));
    }
  } finally {
    release();
    await flushNow();
  }

  return result;
}

/**
 * 取首个匹配容器的内部 HTML。
 * 必须走 cheerio 按 DOM 边界取，不能用字符串窗口截断：窗口会把后面的
 * 「本文由系统自动重新抓取更新于…」与评论区一并带进正文。
 */
function firstHtml(html: string, selector: string): string {
  const $ = cheerio.load(html ?? "");
  const node = $(selector).first();
  return node.length ? (node.html() ?? "") : "";
}
