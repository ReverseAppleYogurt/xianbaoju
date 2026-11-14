import * as cheerio from "cheerio";
import { all, flushNow, run } from "./db";
import { fetchText } from "./fetchers";
import { detailHtmlToText } from "./detail-html";
import { IXBK_COMMENT_SOURCE, parseIxbkComments } from "./ixbk-comments";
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
    const columns = "SELECT id, source_url, content, title FROM posts";
    const scope = `status = 'published' AND source_url LIKE ?`;
    const host = `https://${IXBK_DETAIL_HOST}/%`;

    let rows: { id: number; source_url: string; content: string; title: string }[];
    if (postId) {
      rows = await all(`${columns} WHERE id = ? AND ${scope}`, [postId, host]);
    } else if (postIds.length) {
      rows = await all(
        `${columns} WHERE ${scope} AND id IN (${postIds.map(() => "?").join(",")})`,
        [host, ...postIds]
      );
    } else {
      rows = await all(
        `${columns} WHERE ${scope}
              AND (content = title OR length(trim(content)) <= ?)
            ORDER BY published_at DESC
            LIMIT ?`,
        [host, TITLE_FALLBACK_MAX, limit]
      );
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
 * 取首个匹配容器的内部 HTML。
 * 必须走 cheerio 按 DOM 边界取，不能用字符串窗口截断：窗口会把后面的
 * 「本文由系统自动重新抓取更新于…」与评论区一并带进正文。
 */
function firstHtml(html: string, selector: string): string {
  const $ = cheerio.load(html ?? "");
  const node = $(selector).first();
  return node.length ? (node.html() ?? "") : "";
}
