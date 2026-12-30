/**
 * cjx8 优先去重：重复内容只保留 cjx8.com 官方接口来源的帖子。
 *
 * 口径与入库去重完全一致（30 字短标题 + 0.82 三元组 Jaccard + 价格差 <=15% +
 * 标题数字集合交叉），不引入新阈值；来源判据只用锚定的 cjx8 帖子页 URL，
 * 不依赖 source_name（cjx8 官方接口按作者回传名称，会随博主变化）。
 */
import { findDuplicate, type DuplicateCandidate } from "./dedupe.ts";

export const CJX8_DEDUPE_THRESHOLD = 0.82;
export const CJX8_DELETE_REASON = "cjx8-dedupe";

export type Cjx8DedupePost = {
  id: number;
  title: string;
  price?: number | null;
  source_url?: string | null;
  source_name?: string | null;
  status?: string | null;
  is_pinned?: number | null;
  is_ad?: number | null;
};

/**
 * 只认锚定的 cjx8.com/post/<纯数字>，防 cjx8.com.evil.com 后缀仿冒。
 * 与 src/lib/cjx8-comments.ts 的 isCjx8PostUrl 同正则；这里不 import 该文件，
 * 使独立清理脚本在生产容器（无 node_modules）也能零依赖加载。
 */
const CJX8_POST_RE = /^https?:\/\/(?:www\.)?cjx8\.com\/post\/\d+(?:[/?#]|$)/i;

export function isCjx8SourceUrl(url: unknown): boolean {
  return CJX8_POST_RE.test(String(url ?? "").trim());
}

/** 历史库与入库都按 30 字短标题比对，保证两侧口径相同 */
export function cjx8DedupeTitle(title: string): string {
  return String(title ?? "").slice(0, 30);
}

/**
 * 返回所有与 target 高置信重复的候选（按相似度降序、id 升序稳定排序）。
 * 逐条调用 findDuplicate，等价于整池调用时的逐项判定，但能拿到全部命中 id。
 */
export function findCjx8DuplicateMatches(
  target: { title: string; price?: number | null },
  candidates: readonly Cjx8DedupePost[]
): Array<{ id: number; score: number; source_url: string }> {
  const key = cjx8DedupeTitle(target.title);
  const matches: Array<{ id: number; score: number; source_url: string }> = [];
  for (const c of candidates) {
    const single: DuplicateCandidate = {
      id: c.id,
      title: cjx8DedupeTitle(c.title),
      price: c.price,
    };
    const hit = findDuplicate(key, [single], CJX8_DEDUPE_THRESHOLD, {
      price: target.price ?? null,
    });
    if (hit) matches.push({ id: hit.id, score: hit.score, source_url: String(c.source_url ?? "") });
  }
  return matches.sort((a, b) => b.score - a.score || a.id - b.id);
}

/**
 * 仅这些非 cjx8 重复帖可被物理删除：置顶/广告/非 published/后台手建帖一律豁免。
 */
export function isDeletableNonCjx8Duplicate(post: Cjx8DedupePost): boolean {
  if (isCjx8SourceUrl(post.source_url)) return false;
  if (post.status && post.status !== "published") return false;
  if (post.is_pinned || post.is_ad) return false;
  if (String(post.source_name ?? "") === "线报局" || !post.source_url) return false;
  return true;
}
