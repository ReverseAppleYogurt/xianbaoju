import type { FeedPost } from "./types";

/**
 * 合并已渲染列表与增量（SSE 事件 / 轮询结果），按 id 去重。
 * 置顶帖全部保留并排在最前，其余先按 monetizable（有我方转链优先）分组，
 * 组内按 published_at、id 倒序后取 pageSize 条，与首页 SQL 的 ORDER BY 保持一致。
 */
export function mergeFeedItems(
  prev: FeedPost[],
  incoming: FeedPost[],
  pageSize: number
): FeedPost[] {
  const byId = new Map<number, FeedPost>();
  for (const p of prev) byId.set(p.id, p);
  for (const p of incoming) {
    if (!byId.has(p.id)) byId.set(p.id, p);
  }

  const all = Array.from(byId.values());
  const pinned = all.filter((p) => p.is_pinned === 1);
  const normal = all
    .filter((p) => p.is_pinned !== 1)
    .sort((a, b) => {
      const am = a.monetizable ?? 0;
      const bm = b.monetizable ?? 0;
      if (am !== bm) return bm - am;
      return a.published_at < b.published_at
        ? 1
        : a.published_at > b.published_at
          ? -1
          : b.id - a.id;
    });

  return [...pinned, ...normal.slice(0, Math.max(1, pageSize))];
}
