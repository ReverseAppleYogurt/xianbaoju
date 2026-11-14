import { insert, one } from "./db";

/**
 * 上游评论落库。
 *
 * 表结构与索引见 migrations v3（comments_upstream_source）：
 * - `source` 区分本站（'site'）与来源站（'ixbk' 等），详情页据此打「原帖」标签；
 * - `source_id` 是来源站评论的稳定指纹，靠部分唯一索引 (post_id, source, source_id) 去重；
 * - `created_at` 用**来源站时间**而不是抓取时间，否则每次重抓都会顶到评论区最前面。
 *
 * 只插入不更新：评论正文被来源站编辑/删除属于极少数，且改写用户已看到的讨论比留旧更糟。
 */
export type UpstreamCommentInput = {
  author: string;
  /** YYYY-MM-DD HH:mm:ss（来源站时间） */
  createdAt: string;
  content: string;
  quote?: string;
  sourceId: string;
};

export async function saveUpstreamComments(
  postId: number,
  source: string,
  list: UpstreamCommentInput[] | undefined
): Promise<number> {
  if (!postId || !source || !list?.length) return 0;
  let added = 0;
  for (const c of list) {
    if (!c.sourceId || !c.content || !c.createdAt) continue;
    // 先查后插：db.insert() 用 last_insert_rowid()，INSERT OR IGNORE 被忽略时
    // 返回的是上一次的 rowid（非 0），没法据此判断「是否真的插入了」
    const exists = await one<{ id: number }>(
      `SELECT id FROM comments WHERE post_id = ? AND source = ? AND source_id = ?`,
      [postId, source, c.sourceId]
    );
    if (exists) continue;
    // OR IGNORE 兜并发：两个进程同时补同一帖时唯一索引会挡住第二条
    const id = await insert(
      `INSERT OR IGNORE INTO comments (post_id, author, content, status, created_at, source, source_id, quote)
       VALUES (?, ?, ?, 'published', ?, ?, ?, ?)`,
      [postId, c.author.slice(0, 40), c.content, c.createdAt, source, c.sourceId, c.quote ?? ""]
    );
    if (id) added += 1;
  }
  return added;
}
