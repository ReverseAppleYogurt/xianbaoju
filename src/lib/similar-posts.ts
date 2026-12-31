/**
 * 详情页「相似线报」候选（服务端）。
 *
 * 候选由 getSimilarTitles(title, 60) 从 FTS 召回，再按入库 B12 同口径
 * （价格差 >15% 跳过、similarity >= 0.82）精排，避免把同款不同价当相似内容推荐。
 */
import { prepareTitle, priceMismatch, similarityPrepared } from "./dedupe.ts";
import { getSimilarTitles } from "./queries.ts";

const MIN_SCORE = 0.82;

export async function findSimilarPosts(
  postId: number,
  title: string,
  price: number | null,
  limit = 5
): Promise<Array<{ id: number; title: string; score: number }>> {
  const candidates = await getSimilarTitles(title, 60);
  const target = prepareTitle(title);
  const hits: Array<{ id: number; title: string; score: number }> = [];

  for (const row of candidates) {
    if (row.id === postId) continue;
    if (priceMismatch(price, row.price)) continue;
    const score = similarityPrepared(target, prepareTitle(row.title));
    if (score >= MIN_SCORE) hits.push({ id: row.id, title: row.title, score });
  }

  hits.sort((a, b) => b.score - a.score || a.id - b.id);
  return hits.slice(0, limit);
}
