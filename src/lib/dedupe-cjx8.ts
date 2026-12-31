/**
 * cjx8 优先去重：重复内容只保留 cjx8 官方接口来源的帖子。
 *
 * 口径与入库去重完全一致（30 字短标题 + 0.82 三元组 Jaccard + 价格差 <=15% +
 * 标题数字集合交叉），不引入新阈值；来源判据只用锚定的 cjx8 帖子页 URL，
 * 不依赖 source_name（cjx8 官方接口按作者回传名称，会随博主变化）。
 */
import { duplicateScore, normalize, prepareTitle, type PreparedTitle } from "./dedupe.ts";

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

/**
 * SQL 层的 cjx8 源排除谓词：机读出口（RSS / /api/feed / rank / facts.json 等）
 * 不把 cjx8 官方接口提供的数据批量再出口（2026-12-31 cjx8 站长保护请求）。
 * 与 isCjx8SourceUrl 同口径锚定 /post/：LIKE 是全串匹配，`http%://` 同时覆盖
 * http/https 与 ASCII 大小写变体。注意 `%` 可跨段匹配——URL 任意位置内嵌
 * `://cjx8.com/post/` 的行也会被剔除（过删而非漏剔，防护场景 fail-closed 可接受；
 * JS 判据 isCjx8SourceUrl 保持严格锚定）。cjx8.com.evil.com 后缀仿冒不匹配。
 * 引用列必须带 p. 别名。
 */
export const CJX8_SOURCE_EXCLUDE_SQL =
  "(p.source_url IS NULL OR p.source_url = '' OR (p.source_url NOT LIKE 'http%://cjx8.com/post/%' AND p.source_url NOT LIKE 'http%://www.cjx8.com/post/%'))";

/** 历史库与入库都按 30 字短标题比对（按码点截断，emoji 不被切半），保证两侧口径相同 */
export function cjx8DedupeTitle(title: string): string {
  return Array.from(String(title ?? ""))
    .slice(0, 30)
    .join("");
}

export function cjx8DedupeKey(title: string): string {
  return normalize(cjx8DedupeTitle(title));
}

export type PreparedCjx8Candidate = {
  id: number;
  title: string;
  price: number | null;
  source_url: string;
  prepared: PreparedTitle;
};

export function prepareCjx8Candidate(post: {
  id: number;
  title: string;
  price?: number | null;
  source_url?: string | null;
}): PreparedCjx8Candidate {
  return {
    id: post.id,
    title: String(post.title ?? ""),
    price: post.price == null ? null : Number(post.price),
    source_url: String(post.source_url ?? ""),
    prepared: prepareTitle(cjx8DedupeTitle(post.title)),
  };
}

export type Cjx8DuplicateMatch = { id: number; score: number; source_url: string };

/**
 * 返回所有与 target 高置信重复的候选（按相似度降序、id升序稳定排序）。
 * target 只预处理一次；候选使用已预处理的 prepared，避免重复归一化/三元组计算。
 */
export function findCjx8DuplicateMatchesPrepared(
  target: { title: string; price?: number | null },
  candidates: readonly PreparedCjx8Candidate[]
): Cjx8DuplicateMatch[] {
  const targetPrep = prepareTitle(cjx8DedupeTitle(target.title));
  const targetPrice = target.price ?? null;
  const matches: Cjx8DuplicateMatch[] = [];
  for (const c of candidates) {
    const score = duplicateScore(targetPrep, c.prepared, targetPrice, c.price);
    if (score !== null && score >= CJX8_DEDUPE_THRESHOLD) {
      matches.push({ id: c.id, score, source_url: c.source_url });
    }
  }
  return matches.sort((a, b) => b.score - a.score || a.id - b.id);
}

export function findCjx8DuplicateMatches(
  target: { title: string; price?: number | null },
  candidates: readonly Cjx8DedupePost[]
): Cjx8DuplicateMatch[] {
  return findCjx8DuplicateMatchesPrepared(target, candidates.map(prepareCjx8Candidate));
}

export type Cjx8DuplicatePlan = { deleteIds: number[]; keepId?: number };

/** 由命中列表决定删除/保留：cjx8 优先保留，非 cjx8 命中在入站为 cjx8 时删除 */
export function resolveCjx8DuplicateMatches(
  incomingIsCjx8: boolean,
  matches: readonly { id: number; source_url: string }[]
): Cjx8DuplicatePlan {
  const cjx8Match = matches.find((m) => isCjx8SourceUrl(m.source_url));
  const nonCjx8Ids = matches.filter((m) => !isCjx8SourceUrl(m.source_url)).map((m) => m.id);
  if (incomingIsCjx8 && !cjx8Match) return { deleteIds: nonCjx8Ids };
  return {
    deleteIds: incomingIsCjx8 ? nonCjx8Ids : [],
    keepId: cjx8Match?.id ?? matches[0]?.id,
  };
}

export type Cjx8DedupeIndex = Map<string, PreparedCjx8Candidate[]>;

/** 只收 cjx8 来源且归一化短标题非空的帖子，按 cjx8DedupeKey 分桶 */
export function addCjx8DedupePosts(index: Cjx8DedupeIndex, posts: readonly Cjx8DedupePost[]): void {
  for (const post of posts) {
    if (!isCjx8SourceUrl(post.source_url)) continue;
    const key = cjx8DedupeKey(post.title);
    if (!key) continue;
    const prepared = prepareCjx8Candidate(post);
    const bucket = index.get(key);
    if (bucket) bucket.push(prepared);
    else index.set(key, [prepared]);
  }
}

export function buildCjx8DedupeIndex(posts: readonly Cjx8DedupePost[]): Cjx8DedupeIndex {
  const index: Cjx8DedupeIndex = new Map();
  addCjx8DedupePosts(index, posts);
  return index;
}

export function matchCjx8DedupeIndex(
  target: Cjx8DedupePost,
  index: Cjx8DedupeIndex
): Cjx8DuplicateMatch[] {
  const key = cjx8DedupeKey(target.title);
  if (!key) return [];
  const bucket = index.get(key);
  if (!bucket) return [];
  return findCjx8DuplicateMatchesPrepared(
    { title: target.title, price: target.price ?? null },
    bucket
  );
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
