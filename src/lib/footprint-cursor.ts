/** 足迹每页条数；页面与查询共用同一口径，避免 URL 游标和 SQL limit 漂移。 */
export const FOOTPRINT_PAGE_SIZE = 200;

export type FootprintCursor = { createdAt: string; postId: number };

const STAMP_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const ID_RE = /^[1-9]\d*$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

/**
 * 游标用 (浏览时间, 帖子 id) 二元组而不是页码：浏览会刷新时间，offset 分页会
 * 在翻页过程中让同一条记录重复或漏掉；同秒浏览靠 post_id 倒序打破平局。
 */
export function encodeCursor(cursor: FootprintCursor): string {
  if (
    !STAMP_RE.test(cursor.createdAt) ||
    !Number.isSafeInteger(cursor.postId) ||
    cursor.postId <= 0
  ) {
    throw new Error("invalid footprint cursor");
  }
  return Buffer.from(`${cursor.createdAt}|${cursor.postId}`, "utf8").toString("base64url");
}

/** 非法游标返回 null，由页面重定向回第一页；绝不把原始输入拼进 SQL。 */
export function decodeCursor(raw: string | string[] | undefined): FootprintCursor | null {
  if (typeof raw !== "string" || !raw || !B64URL_RE.test(raw)) return null;
  let decoded: string;
  try {
    decoded = Buffer.from(raw, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const parts = decoded.split("|");
  if (parts.length !== 2) return null;
  const [createdAt, id] = parts;
  if (!STAMP_RE.test(createdAt) || !ID_RE.test(id)) return null;
  const postId = Number(id);
  if (!Number.isSafeInteger(postId)) return null;
  return { createdAt, postId };
}
