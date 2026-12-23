import { insert, one } from "./db";
import {
  COMMENT_AFFILIATE_BUDGET_MS,
  convertPendingCommentLinks,
  storeCommentLinkCandidates,
} from "./comment-link-store";

/**
 * 上游评论落库（含评论正文链接）。
 *
 * 表结构与索引见 migrations v3（comments_upstream_source）：
 * - `source` 区分本站（'site'）与来源站（'ixbk' 等），详情页据此打「原帖」标签；
 * - `source_id` 是来源站评论的稳定指纹，靠部分唯一索引 (post_id, source, source_id) 去重；
 * - `created_at` 用**来源站时间**而不是抓取时间，否则每次重抓都会顶到评论区最前面。
 *
 * 评论正文不更新（改写用户已看到的讨论比留旧更糟），但正文里的链接会写入
 * comment_links（按 `[链接]` 占位槽保存）并统一转链：已存在的旧评论也会补写缺失的
 * 链接行，供存量回补复用。
 */
export type UpstreamCommentInput = {
  author: string;
  /** YYYY-MM-DD HH:mm:ss（来源站时间） */
  createdAt: string;
  content: string;
  quote?: string;
  sourceId: string;
  /** 正文里按出现顺序提取的原始链接（与 content 中 `[链接]` 占位一一对应） */
  links?: string[];
};

export async function saveUpstreamComments(
  postId: number,
  source: string,
  list: UpstreamCommentInput[] | undefined
): Promise<number> {
  if (!postId || !source || !list?.length) return 0;
  let added = 0;
  const touchedCommentIds: number[] = [];
  for (const c of list) {
    if (!c.sourceId || !c.content || !c.createdAt) continue;
    // 先查后插：db.insert() 用 last_insert_rowid()，INSERT OR IGNORE 被忽略时
    // 返回的是上一次的 rowid（非 0），没法据此判断「是否真的插入了」
    let commentId = 0;
    const exists = await one<{ id: number }>(
      `SELECT id FROM comments WHERE post_id = ? AND source = ? AND source_id = ?`,
      [postId, source, c.sourceId]
    );
    if (exists) {
      commentId = Number(exists.id);
    } else {
      // OR IGNORE 兜并发：两个进程同时补同一帖时唯一索引会挡住第二条
      const id = await insert(
        `INSERT OR IGNORE INTO comments (post_id, author, content, status, created_at, source, source_id, quote)
         VALUES (?, ?, ?, 'published', ?, ?, ?, ?)`,
        [postId, c.author.slice(0, 40), c.content, c.createdAt, source, c.sourceId, c.quote ?? ""]
      );
      if (id) added += 1;
      // 并发下 INSERT 可能被忽略，重新查一次拿到确定的行 id 再挂评论链接
      const saved = await one<{ id: number }>(
        `SELECT id FROM comments WHERE post_id = ? AND source = ? AND source_id = ?`,
        [postId, source, c.sourceId]
      );
      commentId = Number(saved?.id ?? 0);
    }
    if (!commentId) continue;
    const urls = Array.isArray(c.links) ? c.links : [];
    if (urls.length) {
      await storeCommentLinkCandidates(commentId, postId, urls);
      touchedCommentIds.push(commentId);
    }
  }
  // 同一帖的评论链接合并成一次转链（显式单帖预算；未配置平台零请求）
  if (touchedCommentIds.length) {
    await convertPendingCommentLinks({
      postId,
      commentIds: touchedCommentIds,
      budgetMs: COMMENT_AFFILIATE_BUDGET_MS,
    });
  }
  return added;
}
