import { createHmac, randomBytes } from "node:crypto";
import { all, getStore, insert, one, persist, run, runReturningOne, runWithChanges } from "./db";
import { convertAndStoreAffiliateLinks, INGEST_AFFILIATE_BUDGET_MS } from "./affiliate-store.ts";
import { getCommentLinksByCommentIds } from "./comment-link-store";
import { cached, invalidateReadCache } from "./cache";
import { classifyTraffic, makeVisitorKey, recordStat, todayStamp } from "./stat";
import { classifyClickHuman, crawlerBrand, isExcludedStatIp } from "./stat-collect";
import { classifyDevice, classifyRegion, maskIpLabel } from "./stat-dimensions";
import { userEmailHmac, type UserOpAudit } from "./user-account.ts";
import { categoryKeywords } from "./post-categories";
import { buildMatchQuery, FTS_WEIGHTS, isFtsReady } from "./fts";
import { stamp, stampMinutesAgo } from "./format";
import { isStorableImage } from "./post-images";
import { isAllowedUrl } from "./allowlist.ts";
import { isJdShortLink } from "./jd-union-pure.ts";
import {
  OFFICIAL_RANK_CHANNEL_SLUG,
  OFFICIAL_RANK_SOURCE_NAME,
  OFFICIAL_RANK_TOP_N,
} from "./official-rank.ts";
import { CJX8_SOURCE_EXCLUDE_SQL } from "./dedupe-cjx8.ts";
import { rankByDiscount, type DiscountCandidate, type RankedDeal } from "./discount";
import {
  lowPriceCandidatePredicate,
  rankLowestPrices as rankLowestPricesPure,
  type LowPriceCandidate,
  type RankedLowPrice,
} from "./price-rank";
import { isNonJdUpstreamAffiliateLink, linkLabel } from "./shop-link.ts";
import { EMPTY_FILTERS, MAX_PLATFORM, postFilterCacheKey, type PostFilters } from "./post-filters";
import { LIST_POSTS_MAX_PAGE } from "./paging.ts";
import type { PushRule } from "./push-rules";
import type {
  Activity,
  AdSlot,
  ChannelWithCount,
  CommentRow,
  FeedPost,
  PostDetail,
  PostImage,
  PushChannel,
  RankWindow,
  Source,
  SourceRun,
} from "./types";

// 相关子查询在本数据量下比「聚合 JOIN」更快（实测 0.75ms vs 0.95ms / 192 行）：
// 有 (post_id, status) 索引时每次是 O(1) 回表，而聚合 JOIN 要全表 GROUP BY。
// 数据量过百万后再改为计数器列（写时更新），而不是每次聚合。
const feedSelect = (extra = "") => `
  SELECT p.*,${extra}
    c.name AS channel_name, c.prefix AS channel_prefix,
    c.color AS channel_color, c.slug AS channel_slug,
    p.monetizable AS monetizable,
    (SELECT COUNT(*) FROM comments cm WHERE cm.post_id = p.id AND cm.status = 'published') AS comment_count,
    (SELECT IFNULL(SUM(l.clicks), 0) FROM post_links l WHERE l.post_id = p.id) AS clicks,
    (SELECT IFNULL(SUM(l.clicks_clean), 0) FROM post_links l WHERE l.post_id = p.id) AS clicks_clean
  FROM posts p
  JOIN channels c ON c.id = p.channel_id
`;
const FEED_SELECT = feedSelect();

/**
 * 每页条数对齐对标站（cjx8 首页 50 条）——线报是「扫一眼」场景，
 * 一屏给足信息量比多次翻页更重要。列表单行只有 40px 高，50 条约 2000px。
 */
export const PAGE_SIZE = 50;

/** 累计点击含口径切换前的历史数据：只做标注，不回滚旧值。 */
export const CLICK_COUNTER_HISTORICAL_NOTE =
  "累计点击含 2026-12-03 15:03 UTC 前历史口径（当时未排除后台来源）";

/** 前台与热榜主展示的干净点击口径；历史累计值保留但不作为主展示值。 */
export const CLICK_COUNTER_CLEAN_NOTE =
  "自干净口径启用后（v34/v35/v36 迁移），仅统计非本地/私网且非后台白名单来源的点击";

// 自动失效评分的隐藏阈值从 post-validity 单一来源导入并转出，避免脚本与列表漂移。
import { INVALID_HIDE_SCORE } from "./post-validity";
export { INVALID_HIDE_SCORE };

/**
 * 列表排序统一构造：NULL 价永远排最后，置顶帖仍在最前。
 * 默认（latest）把「有我方转链、能拿佣金」的帖子排在普通帖之前，组内仍按发布时间/ id 倒序；
 * 显式价格排序与全文检索分别保留价格 / hits.score 作主键，转链只作次级键，
 * 不覆盖用户主动选择的排序语义。FTS 沿用 fts_rank 自算分，不引入 SQL bm25() 函数。
 */
const PRICE_ORDER = {
  priceAsc: `CASE WHEN p.price IS NULL THEN 1 ELSE 0 END ASC, p.price ASC`,
  priceDesc: `CASE WHEN p.price IS NULL THEN 1 ELSE 0 END ASC, p.price DESC`,
} as const;

const MONETIZABLE_ORDER = "p.monetizable DESC";

function postOrderBy(sort: PostFilters["sort"], fts = false): string {
  const price = sort === "priceAsc" || sort === "priceDesc" ? PRICE_ORDER[sort] : "";
  if (fts) {
    return `p.is_pinned DESC${price ? `, ${price}` : ""}, hits.score DESC, ${MONETIZABLE_ORDER}, p.published_at DESC, p.id DESC`;
  }
  if (price) {
    return `p.is_pinned DESC, ${price}, ${MONETIZABLE_ORDER}, p.published_at DESC, p.id DESC`;
  }
  return `p.is_pinned DESC, ${MONETIZABLE_ORDER}, p.published_at DESC, p.id DESC`;
}

/** LIKE 通配符转义：用户输入的 % / _ / \ 必须当字面量，配合 SQL 里的 ESCAPE '\' */
function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (m) => `\\${m}`);
}

export async function getChannels(): Promise<ChannelWithCount[]> {
  return cached("channels", 10_000, () =>
    all<ChannelWithCount>(`
    SELECT c.*,
      (SELECT COUNT(*) FROM posts p WHERE p.channel_id = c.id AND p.status = 'published') AS post_count
    FROM channels c
    WHERE c.is_active = 1
    ORDER BY c.sort ASC, c.id ASC
  `)
  );
}

export async function getChannelBySlug(slug: string) {
  return one<ChannelWithCount>(
    `SELECT c.*,
      (SELECT COUNT(*) FROM posts p WHERE p.channel_id = c.id AND p.status = 'published') AS post_count
     FROM channels c WHERE c.slug = ?`,
    [slug]
  );
}

/** 平台下拉的可选项来自真实数据，避免写死一组常量后新平台永远筛不到 */
export async function getPlatforms(): Promise<string[]> {
  return cached("platforms", 30_000, async () => {
    const rows = await all<{ platform: string }>(
      `SELECT DISTINCT platform FROM posts
        WHERE status = 'published' AND platform <> ''
        ORDER BY platform ASC LIMIT 50`
    );
    // 与 parsePostFilters 的截断上限保持一致：下拉里不出现「点了也筛不中」的超长平台名
    return rows.map((row) => row.platform).filter((name) => name.length <= MAX_PLATFORM);
  });
}

export async function listPosts(opts: {
  slug?: string;
  page?: number;
  pageSize?: number;
  q?: string;
  filters?: PostFilters;
  /** true = 连已过期的一起返回（归档/后台巡检用）；默认隐藏高置信过期帖 */
  includeExpired?: boolean;
  /**
   * true = 剔除 cjx8 官方接口源帖（机读出口专用：RSS / facts.json）。
   * 页面列表不得开启——页面展示不受 cjx8 数据保护影响，只有批量机读出口剔除。
   */
  excludeCjx8?: boolean;
}): Promise<{ items: FeedPost[]; total: number; page: number; pages: number }> {
  // 关键词进缓存键前先截断：否则 `/search?q=很长的串` 每个变体都会生成一个永不命中的键
  const q = (opts.q ?? "").trim().slice(0, 40);
  const filters = opts.filters ?? EMPTY_FILTERS;
  // 页码先封顶 + 取整再进缓存键：否则 `?page=2.5` / `?page=999999` / 缺省 1 会各自占一份
  // 相同语义的缓存，也与 listPostsUncached 的 OFFSET 口径保持同一真值。
  const page = Math.min(Math.max(1, Math.floor(opts.page ?? 1)), LIST_POSTS_MAX_PAGE);
  // 筛选维度必须进缓存键，否则「只看京东」和「全部」会命中同一份列表
  const key = `posts:${opts.slug ?? ""}:${q}:${page}:${opts.pageSize ?? PAGE_SIZE}:${postFilterCacheKey(filters)}:${opts.includeExpired ? "all" : "live"}:${opts.excludeCjx8 ? "nc" : ""}`;
  return cached(key, 5_000, () => listPostsUncached({ ...opts, page, q, filters }));
}

async function listPostsUncached(opts: {
  slug?: string;
  page?: number;
  pageSize?: number;
  q?: string;
  filters?: PostFilters;
  includeExpired?: boolean;
  excludeCjx8?: boolean;
}): Promise<{ items: FeedPost[]; total: number; page: number; pages: number }> {
  const pageSize = opts.pageSize ?? PAGE_SIZE;
  const filters = opts.filters ?? EMPTY_FILTERS;
  // 页码封顶 + 取整：`?page=999999` 会产生巨大 OFFSET 并让 COUNT(*) 白跑；
  // `page=2.5` 会让 OFFSET 变成小数，SQLite 截断后与相邻页重叠（页面层虽已 floor，这里再防一层）
  const page = Math.min(Math.max(1, Math.floor(opts.page ?? 1)), LIST_POSTS_MAX_PAGE);
  const where: string[] = ["p.status = 'published'"];
  const params: unknown[] = [];
  // 已过期不默认展示（方案 §8.2）：只隐藏「高置信过期」，低置信（confidence=1）不写时间也不隐藏。
  // expires_at 是站点墙钟分钟字符串，与 stamp() 同口径可安全字符串比较。
  const liveCutoff = stamp();
  if (!opts.includeExpired) {
    where.push("(p.expires_at = '' OR p.expiry_confidence <> 2 OR p.expires_at > ?)");
    params.push(liveCutoff);
    // 自动失效评分（scripts/score-post-validity.mjs 每日计算）：≥阈值不默认展示。
    // 与「过期」双轨：过期靠文本解析，评分还能覆盖评论失效、超期、无图等信号。
    where.push("p.invalid_score < ?");
    params.push(INVALID_HIDE_SCORE);
  }

  // slug 是下面 where 里唯一引用 c 别名的条件（其余筛选全是 p.* 列）：count 查询不带
  // JOIN channels（见下方注释），因此单独拎出，由 items / count 两条 SQL 各自承载同一语义。
  const slugFilter = opts.slug ? " AND c.slug = ?" : "";
  if (opts.q) {
    const term = opts.q.trim().slice(0, 40);
    const match = buildMatchQuery(term);
    // 冷启动（关掉调度器时）库是懒加载的，索引在 createStore 里才建好；
    // 这里先确保 store 就绪，否则第一次搜索会误判「索引不可用」而走 LIKE
    if (match) await getStore();
    // FTS 分支会直接 return，绕过下面的筛选条件；带筛选时必须改走 LIKE + 参数化 WHERE，
    // 保证「搜索 + 筛选」组合的条件不被静默丢弃（正确性优先于全文索引的排序质量）。
    // 2026-11-16 扫描 H1：slug（频道内搜索）此前不在 hasPostFilters 里，会被 FTS 分支
    // 静默丢掉——searchByFts 的 SQL 只带 p.status='published'，没有 c.slug 条件。
    // 生产当前无 slug+q 组合调用点，属潜在缺陷；这里显式挡住以防未来接上频道内搜索。
    // 排序不阻止 FTS：postOrderBy(sort, true) 已支持在命中集上按价格排。
    // 只有 FTS 无法表达的筛选维度（平台/价格区间/时间段/券/频道）才回退 LIKE。
    const ftsUnsupportedFilter =
      filters.category !== "" ||
      filters.platform !== "" ||
      filters.minPrice !== null ||
      filters.maxPrice !== null ||
      filters.dateFrom !== "" ||
      filters.dateTo !== "" ||
      filters.coupon ||
      filters.hideAds;
    if (match && isFtsReady() && !ftsUnsupportedFilter && !opts.slug) {
      try {
        const hit = await searchByFts(
          match,
          page,
          pageSize,
          filters.sort,
          opts.includeExpired ? "" : liveCutoff
        );
        return {
          items: hit.items,
          total: hit.total,
          page,
          // pages 必须与封顶后的 page 同一口径：否则 total>10000 时分页器按未夹取的
          // pages 渲染出 201+ 页，点击后又被 page 夹回 200，深页永远不可达（2026-11-17 扫描 H1）。
          pages: Math.min(LIST_POSTS_MAX_PAGE, Math.max(1, Math.ceil(hit.total / pageSize))),
        };
      } catch (err) {
        console.error("[search] 全文检索失败，回退 LIKE：", err);
      }
    }
    // LIKE 里的 % 和 _ 必须转义：否则 `q=%` 就是全表匹配，且无法走索引
    where.push(
      "(p.title LIKE ? ESCAPE '\\' OR p.content LIKE ? ESCAPE '\\' OR p.platform LIKE ? ESCAPE '\\')"
    );
    const like = `%${escapeLike(term)}%`;
    params.push(like, like, like);
  }

  // 服务端筛选：状态来自 URL query，全部参数化，不拼字符串进 SQL
  // 品类是关键词 OR 匹配（标题/正文/平台三处），关键词来自白名单常量，值用 ? 绑定。
  // 无关键词的合法 key 也不会放宽成「全部」——此时不匹配任何行，避免假实现。
  if (filters.category) {
    const keywords = categoryKeywords(filters.category);
    const ors = keywords.flatMap(() => [
      "p.title LIKE ? ESCAPE '\\'",
      "p.content LIKE ? ESCAPE '\\'",
      "p.platform LIKE ? ESCAPE '\\'",
    ]);
    if (ors.length === 0) {
      where.push("0 = 1");
    } else {
      where.push(`(${ors.join(" OR ")})`);
      const pattern = keywords.map((kw) => `%${escapeLike(kw)}%`);
      for (const p of pattern) params.push(p, p, p);
    }
  }
  if (filters.platform) {
    where.push("p.platform = ?");
    params.push(filters.platform);
  }
  if (filters.minPrice !== null) {
    where.push("p.price >= ?");
    params.push(filters.minPrice);
  }
  if (filters.maxPrice !== null) {
    where.push("p.price <= ?");
    params.push(filters.maxPrice);
  }
  // 时间段按发布时间（站点时区裸字符串）过滤：含首尾整天，日期已由 parsePostFilters 校验成 YYYY-MM-DD
  if (filters.dateFrom !== "" || filters.dateTo !== "") {
    // 空串在仅 dateTo 的字典序比较里会满足 <= 被误带入，只要有日期条件就显式排除
    where.push("p.published_at <> ''");
    if (filters.dateFrom !== "") {
      where.push("p.published_at >= ?");
      params.push(`${filters.dateFrom} 00:00:00`);
    }
    if (filters.dateTo !== "") {
      where.push("p.published_at <= ?");
      params.push(`${filters.dateTo} 23:59:59`);
    }
  }
  if (filters.coupon) where.push("p.coupon <> ''");
  if (filters.hideAds) where.push("p.is_ad = 0");
  // cjx8 数据保护（2026-12-31）：机读出口不批量再出口 cjx8 官方接口源帖
  if (opts.excludeCjx8) where.push(CJX8_SOURCE_EXCLUDE_SQL);

  const whereSql = `WHERE ${where.join(" AND ")}`;
  // count 查询不用 JOIN channels：FEED_SELECT（items）需要 c.* 列，count 只用 JOIN 做过滤语义
  // ——「channel_id 必须有对应频道（+ slug 命中）」。生产 50 万行实测该 JOIN 让规划器对每条
  // published 帖逐行回表探测 channels（COUNT_PUBLISHED 394-533ms/600 行日志 56 次）。
  // 改写为 EXISTS 半连接，计数与原 INNER JOIN 完全同口径（孤儿帖两条路径都会排除）。
  // slug 过滤只允许出现在 EXISTS 子查询里（c.slug）：count 查询 FROM 里没有 channels，
  // 外层引用 c.slug 会直接报 no such column；slug 命中即蕴含频道存在，无需再补存在性探测。
  // 改写后规划器以 posts 为驱动表走 (status 前缀) 索引（本机 EXPLAIN 命中
  // idx_posts_status_platform），channels 探测只发生在候选行上，不再与 50 万行 JOIN 逐行回表叠加。
  // slug 参数放最后：两条 SQL 里 slug 占位符都在其余筛选占位符之后（items 里再往后是 LIMIT/OFFSET）。
  if (opts.slug) params.push(opts.slug);
  const totalRow = await one<{ c: number }>(
    `SELECT COUNT(*) AS c FROM posts p ${whereSql}
     ${
       opts.slug
         ? "AND EXISTS (SELECT 1 FROM channels c WHERE c.id = p.channel_id AND c.slug = ?)"
         : "AND EXISTS (SELECT 1 FROM channels c WHERE c.id = p.channel_id)"
     }`,
    params
  );
  const total = Number(totalRow?.c ?? 0);
  // 与封顶后的 page（上限 200）同口径，避免分页器渲染不可达的 201+ 页（2026-11-17 扫描 H1）
  const pages = Math.min(LIST_POSTS_MAX_PAGE, Math.max(1, Math.ceil(total / pageSize)));

  const items = await all<FeedPost>(
    `${FEED_SELECT} ${whereSql}${slugFilter}
     ORDER BY ${postOrderBy(filters.sort)}
     LIMIT ? OFFSET ?`,
    [...params, pageSize, (page - 1) * pageSize]
  );

  return { items, total, page, pages };
}

/** 增量：比 since 更新的线报（用于 /api/feed 机读出口） */
export async function listNewer(since: number, slug?: string, limit = PAGE_SIZE) {
  // 与列表同口径：已过期/自动判定失效的帖不再推给前端（补采的老帖常是过期内容）
  const where = [
    "p.status = 'published'",
    "p.id > ?",
    "(p.expires_at = '' OR p.expiry_confidence <> 2 OR p.expires_at > ?)",
    "p.invalid_score < ?",
    // cjx8 数据保护（2026-12-31）：listNewer 唯一调用方是 /api/feed 机读出口，恒剔除 cjx8 源帖
    CJX8_SOURCE_EXCLUDE_SQL,
  ];
  const params: unknown[] = [since, stamp(), INVALID_HIDE_SCORE];
  if (slug) {
    where.push("c.slug = ?");
    params.push(slug);
  }
  return all<FeedPost>(`${FEED_SELECT} WHERE ${where.join(" AND ")} ORDER BY p.id DESC LIMIT ?`, [
    ...params,
    limit,
  ]);
}

/** 按 id 批量取已发布帖的展示字段（后台统计页按 target_id 拼标题，避免逐条 getPost 的 N+1） */
export async function getPostsByIds(
  ids: number[],
  statuses: string[] = ["published"]
): Promise<{ id: number; title: string; channelSlug: string }[]> {
  const unique = [...new Set(ids.filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 100);
  if (!unique.length || !statuses.length) return [];
  const marks = unique.map(() => "?").join(",");
  const statusMarks = statuses.map(() => "?").join(",");
  const rows = await all<{ id: number; title: string; channelSlug: string }>(
    `SELECT p.id, p.title, c.slug AS channelSlug
       FROM posts p LEFT JOIN channels c ON c.id = p.channel_id
      WHERE p.id IN (${marks}) AND p.status IN (${statusMarks})`,
    [...unique, ...statuses]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    title: String(r.title ?? ""),
    channelSlug: String(r.channelSlug ?? ""),
  }));
}

export async function getPost(id: number): Promise<PostDetail | undefined> {
  // 只暴露已发布帖：草稿/未审核内容此前可通过 /p/{id} 以 200 被抓并输出 canonical，
  // 造成搜索引擎收录未审核内容（SEO 审计 M1）。详情与 metadata 共用同一查询，一处收口。
  const post = await one<PostDetail>(`${FEED_SELECT} WHERE p.id = ? AND p.status = 'published'`, [
    id,
  ]);
  if (!post) return undefined;
  // 已转链的推广链接必须排在最前：详情页主按钮取 partitionCtaLinks 的 primary[0]
  // （src/app/(site)/p/[id]/page.tsx 的 post-actions 段），
  // 之前按 id ASC 排序会让晚写入的转链行永远排第二 → 三平台转链在页面上完全不可见。
  post.links = await all<PostDetail["links"][number]>(
    `SELECT id, label, target_url, provider, clicks, clicks_clean, is_broken, checked_at
     FROM post_links WHERE post_id = ?
     ORDER BY CASE WHEN provider <> '' THEN 0 ELSE 1 END, id ASC`,
    [id]
  );
  // 详情页「有效转链」只算跳向我方推广链的干净点击：原文/聚合站点击对收益无意义
  const monetized = await one<{ n: number }>(
    `SELECT IFNULL(SUM(clicks_clean), 0) AS n FROM post_links WHERE post_id = ? AND provider <> ''`,
    [id]
  );
  post.clicks_monetized = Number(monetized?.n ?? 0);

  const rows = await all<PostImage>(
    `SELECT id, url, width, height, sort, source FROM post_images
      WHERE post_id = ? AND status = 'ok'
      ORDER BY sort ASC, id ASC LIMIT 9`,
    [id]
  );
  const images = rows.filter((row) => isStorableImage(row.url));
  // 老帖只有 posts.image：回退成单元素图集，详情页无需分支。
  // 必须走和 post_images 相同的安全校验，否则 http / data: / 内网 IP 会从这条旁路进入页面。
  const legacyOk = isStorableImage(post.image);
  post.images = images.length
    ? images
    : legacyOk
      ? [{ id: 0, url: post.image, width: 0, height: 0, sort: 0, source: "legacy" }]
      : [];
  return post;
}

export async function getComments(postId: number, limit = 200): Promise<CommentRow[]> {
  // 热门帖评论会无限增长：只取最近 limit 条（倒序取完再翻回正序，保持「旧在上」的阅读习惯）
  const rows = await all<CommentRow>(
    `SELECT * FROM comments WHERE post_id = ? AND status = 'published'
     ORDER BY created_at DESC, id DESC LIMIT ?`,
    [postId, limit]
  );
  rows.reverse();
  // 评论正文内链接（独立表 comment_links，不影响 post_links / 主 CTA）
  const linksByComment = await getCommentLinksByCommentIds(rows.map((row) => Number(row.id)));
  for (const row of rows) {
    row.links = linksByComment.get(Number(row.id)) ?? [];
  }
  return rows;
}

export async function getRelated(postId: number, channelId: number, limit = 6) {
  return all<FeedPost>(
    `${FEED_SELECT} WHERE p.status = 'published' AND p.channel_id = ? AND p.id <> ?
       AND (p.expires_at = '' OR p.expiry_confidence <> 2 OR p.expires_at > ?)
       AND p.invalid_score < ?
     ORDER BY p.published_at DESC LIMIT ?`,
    [channelId, postId, stamp(), INVALID_HIDE_SCORE, limit]
  );
}

/**
 * 「相关好物 · 广告」位（TbMaterialPicks）的数据源：官方热榜频道里
 * 京东 / 淘宝 / 拼多多三平台各自当前 TOP1..TOP3 的最新已发布帖（最多 3×3=9 条）。
 *
 * 口径：
 * - 只看 official-rank 频道、source_name=线报局 · 官方热榜、status=published，
 *   并沿用列表的过期/自动失效过滤（expires_at / invalid_score < INVALID_HIDE_SCORE）；
 * - 标题前缀 `...TOP<n>｜` 给出榜单名次（buildOfficialRankTitle 生成），rank 只取 1..TOP_N；
 * - 同一平台同一 rank 跨批次可能有多条（去重窗口内未重复的批次）：按 published_at、id 倒序
 *   先遇到的即最新一条；再去重窗口里被跳过的 rank 由上一批同名次兜底；
 * - 输出顺序固定为 京东 → 淘宝 → 拼多多，平台内 TOP1 → TOP3。
 */
export type OfficialRankTopPick = {
  id: number;
  title: string;
  platform: string;
  price: number | null;
  image: string;
  rank: number;
};

export const OFFICIAL_RANK_PICK_PLATFORMS = ["京东", "淘宝", "拼多多"] as const;
const OFFICIAL_RANK_PICK_CACHE_KEY = "official-rank:top3";
const OFFICIAL_RANK_PICK_SCAN_LIMIT = 300;

/** 从官方热榜标题前缀 `xxxTOP<n>｜...` 解析名次；解析不到或越界返回 0（调用方丢弃） */
export function parseOfficialRankTitleRank(title: string): number {
  const match = /TOP(\d+)[｜|]/.exec(typeof title === "string" ? title : "");
  if (!match) return 0;
  const rank = Number(match[1]);
  if (!Number.isInteger(rank) || rank < 1 || rank > OFFICIAL_RANK_TOP_N) return 0;
  return rank;
}

export async function getOfficialRankTopPicks(): Promise<OfficialRankTopPick[]> {
  return cached(OFFICIAL_RANK_PICK_CACHE_KEY, 30_000, async () => {
    const now = stamp();
    const rows = await all<{
      id: number;
      title: string;
      platform: string;
      price: number | null;
      image: string | null;
    }>(
      `SELECT p.id, p.title, p.platform, p.price, p.image
         FROM posts p
         JOIN channels c ON c.id = p.channel_id
        WHERE c.slug = ? AND p.source_name = ? AND p.status = 'published'
          AND (p.expires_at = '' OR p.expiry_confidence <> 2 OR p.expires_at > ?)
          AND p.invalid_score < ?
          AND p.platform IN (?, ?, ?)
        ORDER BY p.published_at DESC, p.id DESC
        LIMIT ?`,
      [
        OFFICIAL_RANK_CHANNEL_SLUG,
        OFFICIAL_RANK_SOURCE_NAME,
        now,
        INVALID_HIDE_SCORE,
        ...OFFICIAL_RANK_PICK_PLATFORMS,
        OFFICIAL_RANK_PICK_SCAN_LIMIT,
      ]
    );
    const picked = new Map<string, Map<number, OfficialRankTopPick>>();
    for (const row of rows) {
      const rank = parseOfficialRankTitleRank(row.title);
      if (!rank) continue;
      const byRank = picked.get(row.platform) ?? new Map<number, OfficialRankTopPick>();
      if (byRank.has(rank)) continue;
      byRank.set(rank, {
        id: Number(row.id),
        title: row.title,
        platform: row.platform,
        price: row.price === null || row.price === undefined ? null : Number(row.price),
        image: row.image ?? "",
        rank,
      });
      picked.set(row.platform, byRank);
    }
    const out: OfficialRankTopPick[] = [];
    for (const platform of OFFICIAL_RANK_PICK_PLATFORMS) {
      const byRank = picked.get(platform);
      if (!byRank) continue;
      for (let rank = 1; rank <= OFFICIAL_RANK_TOP_N; rank++) {
        const item = byRank.get(rank);
        if (item) out.push(item);
      }
    }
    return out;
  });
}

const WINDOW_MINUTES: Record<RankWindow, number> = { "1h": 60, "3h": 180, "6h": 360 };

export async function rankPosts(window: RankWindow = "1h", opts?: { excludeCjx8?: boolean }) {
  const since = stampMinutesAgo(WINDOW_MINUTES[window]);
  // excludeCjx8 必须进缓存键：/api/rank 机读出口与页面热榜不能共用同一份缓存
  return cached(
    `rank:${window}:${since.slice(0, 16)}:${opts?.excludeCjx8 ? "nc" : ""}`,
    15_000,
    () => rankPostsUncached(window, since, opts?.excludeCjx8 ?? false)
  );
}

function rankPostsUncached(window: RankWindow, since: string, excludeCjx8 = false) {
  return all<{
    id: number;
    title: string;
    hot: number;
    pv: number;
    pv_clean: number;
    channel_prefix: string;
    channel_color: string;
    channel_name: string;
    window_clicks: number;
    window_clicks_clean: number;
    score: number;
  }>(
    // window_clicks / window_clicks_clean 由窗口内 link_clicks 一次聚合（GROUP BY post_id）后 LEFT JOIN：
    // 旧写法每行跑 3 次相关子查询，其中 clean COUNT 还在 SELECT 里重复写了两遍。
    // 口径不变：window_clicks 计全部点击、window_clicks_clean 仅 is_clean=1、score 公式不变。
    // 生产不跑 ANALYZE，无 sqlite_stat1 时自动计划会选旧 idx_clicks_post_time 全索引扫描；
    // 用 INDEXED BY 固定走开机必执行段建的 (created_at, post_id, is_clean) 覆盖索引。
    `SELECT p.id, p.title, p.hot, p.pv, p.pv_clean,
            c.prefix AS channel_prefix, c.color AS channel_color, c.name AS channel_name,
            IFNULL(w.window_clicks, 0) AS window_clicks,
            IFNULL(w.window_clicks_clean, 0) AS window_clicks_clean,
            IFNULL(w.window_clicks_clean, 0) * 3 + p.hot * 2 + p.pv_clean * 0.02 AS score
     FROM posts p JOIN channels c ON c.id = p.channel_id
     LEFT JOIN (
       SELECT post_id,
              COUNT(*) AS window_clicks,
              SUM(CASE WHEN is_clean = 1 THEN 1 ELSE 0 END) AS window_clicks_clean
         FROM link_clicks INDEXED BY idx_clicks_rank_window
        WHERE created_at >= ?
        GROUP BY post_id
     ) w ON w.post_id = p.id
     WHERE p.status = 'published'
       AND (p.expires_at = '' OR p.expiry_confidence <> 2 OR p.expires_at > ?)
       AND p.invalid_score < ?
       ${excludeCjx8 ? `AND ${CJX8_SOURCE_EXCLUDE_SQL}` : ""}
     ORDER BY score DESC
     LIMIT 20`,
    [since, stamp(), INVALID_HIDE_SCORE]
  );
}

/**
 * 活动页只展示「进行中」的活动：到期即下线，不再在页面上保留「已结束 / 存档」区。
 * 产品口径（2026-11-23）：过期活动对访客没有价值，旧入口多已失效；物理删除由
 * scripts/auto-prune-activities.mjs 每日清理，页面只负责即时不展示。
 *
 * 保留 30s 缓存是为了避免每个请求都打库；活动到期后最多延迟 30s 消失，
 * 且查询用同一个 now 参数，页面渲染期间不调 Date.now()（避免 react-hooks/purity）。
 * ended 字段保留空数组以兼容既有调用方类型，不再查库。
 */
export async function getActivitiesWithState(): Promise<{ live: Activity[]; ended: Activity[] }> {
  const live = await cached("activities:all", 30_000, async () => {
    const now = stampMinutesAgo(0);
    return all<Activity>(
      `SELECT * FROM activities
        WHERE is_active = 1 AND start_at <= ? AND end_at >= ? ORDER BY id ASC`,
      [now, now]
    );
  });
  // 到期活动不再展示；缓存可能让刚过期的行多留 30s，用渲染时的 now 再过滤一次，
  // 保证「绝不展示已过期」。now 在查询层取一次，不进 React 渲染路径。
  const now = stampMinutesAgo(0);
  return { live: live.filter((a) => a.start_at <= now && a.end_at >= now), ended: [] };
}

/** 只要「当前有效」的活动（历史调用方语义不变） */
export async function getActivities(): Promise<Activity[]> {
  const { live } = await getActivitiesWithState();
  return live;
}

/**
 * 后台活动管理：列出全部活动（含下架/已过期），用于运营在 /admin/activities 巡检。
 * 不走 30s 缓存——后台改完要立刻看到自己的写入结果。
 */
export async function listActivities(limit = 200): Promise<Activity[]> {
  return all<Activity>(`SELECT * FROM activities ORDER BY id DESC LIMIT ?`, [limit]);
}

/** 后台新增活动：显式列 INSERT，official 由调用方决定（默认 0 = 非官方） */
export async function createActivity(input: {
  key: string;
  title: string;
  platform: string;
  url: string;
  color: string;
  start_at: string;
  end_at: string;
  content: string;
  code: string;
  /** 1 = 官方活动；省略时按 0（非官方）落库 */
  official?: number;
}): Promise<number> {
  return insert(
    `INSERT INTO activities
       (key, title, platform, url, color, start_at, end_at, is_active, content, code, official)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    [
      input.key,
      input.title,
      input.platform,
      input.url,
      input.color,
      input.start_at,
      input.end_at,
      input.content,
      input.code,
      input.official ? 1 : 0,
    ]
  );
}

export async function toggleActivityActive(id: number, active: boolean) {
  await run(`UPDATE activities SET is_active = ? WHERE id = ?`, [active ? 1 : 0, id]);
}

export async function toggleActivityOfficial(id: number, official: boolean) {
  await run(`UPDATE activities SET official = ? WHERE id = ?`, [official ? 1 : 0, id]);
}

export async function getStats() {
  // 6 个 COUNT/SUM 中有 3 处无 WHERE 全表扫（comments / link_clicks / post_links），
  // health / metrics / admin / llms 每次请求都会触发；套 60s 进程内缓存，
  // 写路径的 invalidateReadCache() 会立即全清，跨零点在 TTL 到期后按站点时区重算 todayStart。
  return cached("stats", 60_000, async () => {
    // 今日边界必须在 JS 侧按「站点时区」算好再作为参数传给 SQLite：
    // date('now','localtime') 吃的是进程/emscripten 的时区，而写入侧用的是
    // format.ts 的站点时区（TZ_OFFSET / SITE_TZ，默认 Asia/Shanghai）。
    // 部署机 TZ 与站点时区不一致（裸 npm start 的 UTC 机器、只设了 TZ_OFFSET 的机器）时，
    // 「今日入库」会整体偏 8 小时，跨零点尤其明显。
    const todayStart = `${stampMinutesAgo(0).slice(0, 10)} 00:00:00`;
    const row = await one<{
      posts: number;
      today: number;
      pending: number;
      comments: number;
      clicks: number;
      clicksClean: number;
    }>(
      `
    SELECT
      (SELECT COUNT(*) FROM posts WHERE status = 'published') AS posts,
      (SELECT COUNT(*) FROM posts WHERE status = 'published' AND published_at >= ?) AS today,
      (SELECT COUNT(*) FROM posts WHERE status = 'draft') AS pending,
      (SELECT COUNT(*) FROM comments) AS comments,
      (SELECT COUNT(*) FROM link_clicks) AS clicks,
      (SELECT IFNULL(SUM(clicks_clean), 0) FROM post_links) AS clicksClean
  `,
      [todayStart]
    );
    return {
      posts: Number(row?.posts ?? 0),
      today: Number(row?.today ?? 0),
      pending: Number(row?.pending ?? 0),
      comments: Number(row?.comments ?? 0),
      clicks: Number(row?.clicks ?? 0),
      clicksClean: Number(row?.clicksClean ?? 0),
    };
  });
}

/* ---------------- 失效链接 ---------------- */

export async function getLinksToCheck(limit = 25) {
  const since = stampMinutesAgo(60 * 24);
  return all<{ id: number; post_id: number; target_url: string }>(
    `SELECT id, post_id, target_url FROM post_links
     WHERE (checked_at = '' OR checked_at < ?)
     ORDER BY checked_at ASC, id ASC LIMIT ?`,
    [since, limit]
  );
}

export async function markLinkChecked(id: number, broken: boolean) {
  await run(`UPDATE post_links SET is_broken = ?, checked_at = ? WHERE id = ?`, [
    broken ? 1 : 0,
    stampMinutesAgo(0),
    id,
  ]);
}

export async function brokenLinkCount(): Promise<number> {
  const row = await one<{ c: number }>(`SELECT COUNT(*) AS c FROM post_links WHERE is_broken = 1`);
  return Number(row?.c ?? 0);
}

export async function listBrokenLinks(limit = 20) {
  return all<{
    id: number;
    post_id: number;
    target_url: string;
    checked_at: string;
    title: string;
  }>(
    `SELECT l.id, l.post_id, l.target_url, l.checked_at, p.title
     FROM post_links l JOIN posts p ON p.id = l.post_id
     WHERE l.is_broken = 1 ORDER BY l.checked_at DESC LIMIT ?`,
    [limit]
  );
}

export async function getLink(id: number) {
  return one<{
    id: number;
    post_id: number;
    target_url: string;
    clicks: number;
    provider: string;
    channel_slug: string;
  }>(
    `SELECT l.id, l.post_id, l.target_url, l.clicks, l.provider, COALESCE(c.slug, '') AS channel_slug
       FROM post_links l
       LEFT JOIN posts p ON p.id = l.post_id
       LEFT JOIN channels c ON c.id = p.channel_id
      WHERE l.id = ?`,
    [id]
  );
}

export async function trackClick(
  linkId: number,
  postId: number,
  meta?: {
    channelSlug?: string;
    path?: string;
    referer?: string | null;
    url?: URL;
    ip?: string;
    ua?: string;
  }
) {
  // 前台点击数/热榜现与访客数据统计同口径排除：命中本机/私网或 ADMIN_ALLOWED_IPS
  // 来源时三处业务写入与 recordStat 都不执行。历史累计值不可回滚，改前基线快照见
  // artifacts/click-counters-before-01f75f2.json。
  if (isExcludedStatIp(meta?.ip ?? "", process.env.ADMIN_ALLOWED_IPS)) return;

  // 派生访客键同时充当无 IP 时的行为窗口兜底键，避免空 key 把全部匿名点击合并成一桶
  const visitorKey = makeVisitorKey({
    ip: meta?.ip ?? "",
    ua: meta?.ua ?? "",
    day: todayStamp().slice(0, 10),
  });
  const { human, reason } = classifyClickHuman({
    ua: meta?.ua,
    key: meta?.ip ?? visitorKey,
  });

  const now = stampMinutesAgo(0);
  // 点击是全站最高频的写操作。这里不清读缓存：否则任何人点一次转链，
  // 列表/频道/排行缓存就全部失效并各自回源，高峰时等于没有缓存。
  // 旧列继续写、不回滚历史值；clean 列只记真人点击，供前台与热榜主展示。
  // 5 条写语句包进一次事务单次 commit：明细与 4 个计数器同生共死，
  // 中途失败要么全写入要么全回滚，不会出现「明细加了、pv 没加」的口径漂移。
  const store = await getStore();
  store.compat.raw.transaction(() => {
    const conn = store.compat.raw;
    conn
      .prepare(
        `INSERT INTO link_clicks (post_id, link_id, created_at, is_clean) VALUES (?, ?, ?, ?)`
      )
      .run(postId, linkId, now, human ? 1 : 0);
    conn.prepare(`UPDATE post_links SET clicks = clicks + 1 WHERE id = ?`).run(linkId);
    if (human) {
      conn
        .prepare(`UPDATE post_links SET clicks_clean = clicks_clean + 1 WHERE id = ?`)
        .run(linkId);
    }
    conn.prepare(`UPDATE posts SET pv = pv + 1 WHERE id = ?`).run(postId);
    if (human) {
      conn.prepare(`UPDATE posts SET pv_clean = pv_clean + 1 WHERE id = ?`).run(postId);
    }
  })();
  // 语义与原 runNoCache 外围一致：写后只落盘（延后 checkpoint），不清读缓存；
  // 事务抛错时不走到这里，库保持事务前状态。
  persist(store);

  // 追加统计事件：真人写 click（明细自动只含真人）；非真人写 crawler 旁路，
  // 供后台爬虫画像统计屏蔽量，不进 click 与 stat_daily。失败不影响跳转与计数。
  try {
    const event = human
      ? {
          kind: "click" as const,
          targetType: "post" as const,
          targetId: postId,
          path: meta?.path ?? "",
          channelSlug: meta?.channelSlug ?? "",
          visitorKey: meta?.ip ? visitorKey : "",
          ...classifyTraffic(meta?.referer ?? null, meta?.url ?? new URL("http://localhost/")),
          device: classifyDevice(meta?.ua),
          region: classifyRegion(meta?.ip),
          ipLabel: maskIpLabel(meta?.ip),
        }
      : {
          kind: "crawler" as const,
          targetType: "post" as const,
          targetId: postId,
          path: meta?.path ?? "",
          channelSlug: meta?.channelSlug ?? "",
          visitorKey: "",
          sourceType: "crawler" as const,
          source: reason === "burst" ? "Bot-Burst" : crawlerBrand(meta?.ua) || "Bot-Click",
          device: "",
          region: classifyRegion(meta?.ip),
          ipLabel: maskIpLabel(meta?.ip),
          deviceModel: "",
          deviceOs: "",
          deviceBrowser: "",
        };
    await recordStat(event, meta?.ip);
  } catch (err) {
    console.warn("trackClick: recordStat failed", err);
  }
}

export async function addComment(postId: number, author: string, content: string) {
  await insert(
    `INSERT INTO comments (post_id, author, content, status, created_at, source) VALUES (?, ?, ?, 'published', ?, 'site')`,
    [postId, author || "匿名", content, stampMinutesAgo(0)]
  );
}

/**
 * 写入一条上游评论；靠 (post_id, source, source_id) 部分唯一索引做跨轮去重。
 * 冲突时 changes=0，返回 false —— 调用方据此统计「新增 / 跳过」。
 */
export async function addUpstreamComment(input: {
  postId: number;
  author: string;
  content: string;
  source: string;
  sourceId: string;
  quote?: string;
  createdAt?: string;
  status?: string;
}): Promise<boolean> {
  // 空 sourceId 会绕开部分唯一索引，重复采集时每轮都插一条
  if (!input.sourceId) throw new Error("addUpstreamComment: sourceId 不能为空");
  const changes = await runWithChanges(
    `INSERT INTO comments (post_id, author, content, status, created_at, source, source_id, quote)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
    [
      input.postId,
      input.author || "匿名",
      input.content,
      input.status ?? "pending",
      input.createdAt ?? stampMinutesAgo(0),
      input.source,
      input.sourceId,
      input.quote ?? "",
    ]
  );
  return changes === 1;
}

export async function commentExistsRecent(postId: number, content: string, minutes = 10) {
  const row = await one<{ c: number }>(
    `SELECT COUNT(*) AS c FROM comments
     WHERE post_id = ? AND content = ? AND created_at >= ?`,
    [postId, content, stampMinutesAgo(minutes)]
  );
  return Number(row?.c ?? 0) > 0;
}

/**
 * 评论「10 分钟内同帖同内容去重 + 写入」合并成一个同步事务（CON-01）。
 * 旧写法先 await commentExistsRecent 再 await addComment，中间有 await，
 * 并发两次会各插一行；这里事务内 COUNT + INSERT 无 await，同一连接天然串行。
 * 返回 true = 本次已插入；false = 命中 10 分钟去重窗口，未写入。
 */
export async function addCommentIfNotRecent(
  postId: number,
  author: string,
  content: string,
  minutes = 10
): Promise<boolean> {
  const outcome = await addCommentIfNotRecentWithId(postId, author, content, minutes);
  return outcome.ok;
}

/**
 * 同 addCommentIfNotRecent，但同时返回新评论 id（供评论链接表 comment_links 挂载）。
 * 去重窗口内未写入时返回 { ok: false, id: 0 }。
 */
export async function addCommentIfNotRecentWithId(
  postId: number,
  author: string,
  content: string,
  minutes = 10
): Promise<{ ok: boolean; id: number }> {
  const store = await getStore();
  const outcome = store.compat.raw.transaction(() => {
    const db = store.compat.raw;
    const row = db
      .prepare(
        `SELECT COUNT(*) AS c FROM comments
         WHERE post_id = ? AND content = ? AND created_at >= ?`
      )
      .get(postId, content, stampMinutesAgo(minutes)) as { c: number } | undefined;
    if (Number(row?.c ?? 0) > 0) return { ok: false, id: 0 };
    db.prepare(
      `INSERT INTO comments (post_id, author, content, status, created_at, source)
       VALUES (?, ?, ?, 'published', ?, 'site')`
    ).run(postId, author || "匿名", content, stampMinutesAgo(0));
    const inserted = db.prepare(`SELECT last_insert_rowid() AS id`).get() as
      { id?: number } | undefined;
    return { ok: true, id: Number(inserted?.id ?? 0) };
  })();
  if (outcome.ok) {
    persist(store);
    invalidateReadCache();
  }
  return outcome;
}

export async function listComments(limit = 100, opts: { source?: string; offset?: number } = {}) {
  const source = opts.source ?? "";
  const offset = Math.max(0, Number(opts.offset ?? 0) || 0);
  return all<CommentRow & { post_title: string }>(
    `SELECT cm.*, p.title AS post_title
     FROM comments cm LEFT JOIN posts p ON p.id = cm.post_id
     WHERE (? = '' OR cm.source = ?)
     ORDER BY cm.id DESC LIMIT ? OFFSET ?`,
    [source, source, limit, offset]
  );
}

/** 后台批量审核：一次性改多条状态（空数组直接返回，避免 IN () 语法错误） */
export async function setCommentsStatus(ids: number[], status: string) {
  const clean = ids.filter((id) => Number.isInteger(id) && id > 0);
  if (!clean.length) return;
  await run(`UPDATE comments SET status = ? WHERE id IN (${clean.map(() => "?").join(",")})`, [
    status,
    ...clean,
  ]);
}

/** 按来源整批撤下（上游评论被举报/原站删除时用） */
export async function hideCommentsBySource(source: string) {
  // pending 也要撤下，否则待审评论之后仍会被批量通过而「复活」
  await run(`UPDATE comments SET status = 'spam' WHERE source = ? AND status <> 'spam'`, [source]);
}

/* ---------------- feedback（/feedback 留言） ---------------- */

type FeedbackRow = {
  id: number;
  content: string;
  contact: string;
  page_url: string;
  post_id: number;
  status: string;
  created_at: string;
  reporter_count?: number;
};

/** 同一帖满几位不同反馈者才转人工审核（2026-12-05 用户口径：2 人及以上） */
export const FEEDBACK_TAKE_DOWN_THRESHOLD = 2;

export async function addFeedback(input: {
  content: string;
  contact: string;
  pageUrl: string;
  postId?: number;
}): Promise<number> {
  // postId 只在「已发布帖」由调用方校验后传入；这里再卡一次整数，避免脏 id 进库
  const postId = Number.isSafeInteger(input.postId) && (input.postId ?? 0) > 0 ? input.postId! : 0;
  return insert(
    `INSERT INTO feedback (content, contact, page_url, post_id, status, created_at)
     VALUES (?, ?, ?, ?, 'open', ?)`,
    [input.content, input.contact, input.pageUrl, postId, stamp()]
  );
}

/**
 * 反馈「10 分钟内同内容去重 + 写入」合并成一个同步事务（CON-01）。
 * 返回新插入的 feedback.id；命中去重窗口未写入时返回 0（调用方按重复处理）。
 */
export async function addFeedbackIfNotRecent(
  input: {
    content: string;
    contact: string;
    pageUrl: string;
    postId?: number;
  },
  minutes = 10
): Promise<number> {
  // 与 addFeedback 同一收口：只有安全的正整数 postId 才落库
  const postId = Number.isSafeInteger(input.postId) && (input.postId ?? 0) > 0 ? input.postId! : 0;
  const store = await getStore();
  const id = store.compat.raw.transaction(() => {
    const db = store.compat.raw;
    const row = db
      .prepare(`SELECT COUNT(*) AS c FROM feedback WHERE content = ? AND created_at >= ?`)
      .get(input.content, stampMinutesAgo(minutes)) as { c: number } | undefined;
    if (Number(row?.c ?? 0) > 0) return 0;
    const info = db
      .prepare(
        `INSERT INTO feedback (content, contact, page_url, post_id, status, created_at)
         VALUES (?, ?, ?, ?, 'open', ?)`
      )
      .run(input.content, input.contact, input.pageUrl, postId, stamp());
    return Number(info.lastInsertRowid ?? 0);
  })();
  if (id > 0) {
    persist(store);
    invalidateReadCache();
  }
  return id;
}

export async function listFeedback(limit = 100): Promise<FeedbackRow[]> {
  return all<FeedbackRow>(
    `SELECT id, content, contact, page_url, post_id, status, created_at
     FROM feedback ORDER BY created_at DESC, id DESC LIMIT ?`,
    [limit]
  );
}

/** 后台反馈列表：未处理且带有效 post_id 的举报；帖子已因举报转入 draft 时也要继续可见 */
export async function listPendingFeedbackReports(limit = 100): Promise<FeedbackRow[]> {
  return all<FeedbackRow>(
    `SELECT f.id, f.content, f.contact, f.page_url, f.post_id, f.status, f.created_at,
       (SELECT COUNT(*) FROM feedback_reports fr WHERE fr.post_id = f.post_id) AS reporter_count
     FROM feedback f JOIN posts p ON p.id = f.post_id
     WHERE f.status = 'open' AND f.post_id > 0 AND p.status IN ('published', 'draft')
     ORDER BY f.created_at DESC, f.id DESC LIMIT ?`,
    [limit]
  );
}

export async function setFeedbackStatus(id: number, status: string) {
  await run(`UPDATE feedback SET status = ? WHERE id = ?`, [status, id]);
}

/**
 * 用户反馈/投诉后把已发布帖原子转回人工审核队列。
 * reviewed_at 用 feedback-pending 哨兵而非时间戳：启动复检和自动审核都会跳过它，
 * 后台人工通过/驳回时会改写成正常时间戳。WHERE status='published' 保证同一帖只触发一次。
 */
export async function returnPostToManualReview(postId: number): Promise<boolean> {
  if (!Number.isSafeInteger(postId) || postId <= 0) return false;
  return (
    (await runWithChanges(
      `UPDATE posts SET status = 'draft', reviewed_at = 'feedback-pending'
        WHERE id = ? AND status = 'published'`,
      [postId]
    )) > 0
  );
}

/** 统计同一帖的不同反馈者（按 reporter_key 去重）。 */
export async function countFeedbackReporters(postId: number): Promise<number> {
  if (!Number.isSafeInteger(postId) || postId <= 0) return 0;
  const row = await one<{ c: number }>(
    "SELECT COUNT(*) AS c FROM feedback_reports WHERE post_id = ?",
    [postId]
  );
  return Number(row?.c ?? 0);
}

/**
 * 记录一次「举报失效」并判断是否达到下架阈值。
 * INSERT OR IGNORE + UNIQUE(post_id, reporter_key) 保证同一人多次举报只算一次。
 */
export async function recordFeedbackReporter(input: {
  postId: number;
  reporterKey: string;
  feedbackId?: number;
}): Promise<{ count: number; reached: boolean }> {
  const postId = Number.isSafeInteger(input.postId) && input.postId > 0 ? input.postId : 0;
  const reporterKey = String(input.reporterKey ?? "").trim();
  if (!postId || !reporterKey || reporterKey.length > 64) return { count: 0, reached: false };
  const feedbackId =
    Number.isSafeInteger(input.feedbackId) && (input.feedbackId ?? 0) > 0 ? input.feedbackId! : 0;
  await runWithChanges(
    `INSERT OR IGNORE INTO feedback_reports (post_id, reporter_key, feedback_id, created_at)
     VALUES (?, ?, ?, ?)`,
    [postId, reporterKey, feedbackId, stamp()]
  );
  const count = await countFeedbackReporters(postId);
  return { count, reached: count >= FEEDBACK_TAKE_DOWN_THRESHOLD };
}

/** 反馈提交后的唯一入口：达到 2 人阈值才把帖子转入人工审核。 */
export async function applyFeedbackReport(input: {
  postId: number;
  reporterKey: string;
  feedbackId?: number;
}): Promise<{ count: number; reached: boolean; takenDown: boolean }> {
  const verdict = await recordFeedbackReporter(input);
  const takenDown = verdict.reached ? await returnPostToManualReview(input.postId) : false;
  return { ...verdict, takenDown };
}

/**
 * 原子处理失效举报：一条 SQL 同时校验「反馈未处理 + 反馈指向该帖 + 帖仍是 published/draft」，
 * 两个 UPDATE 都带 WHERE 条件，避免检查与写入之间被并发撤下/重复点击造成越权或重复关单。
 * 返回 true 表示确实撤下了一条，false 表示已被处理或帖子状态已变。
 */
export async function resolveFeedbackReport(feedbackId: number, postId: number): Promise<boolean> {
  // 两条条件 UPDATE 放进同一同步事务：任意一条影响 0 行就整体回滚，
  // 杜绝「反馈关了但帖子没撤」的半写，也让返回值反映真实撤帖结果。
  const store = await getStore();
  const resolved = store.compat.raw.transaction(() => {
    const db = store.compat.raw;
    const feedbackChanged = db
      .prepare(
        `UPDATE feedback SET status = 'resolved'
         WHERE id = ? AND post_id = ? AND status = 'open'`
      )
      .run(feedbackId, postId).changes;
    if (!feedbackChanged) return false;
    const postChanged = db
      .prepare(
        `UPDATE posts SET status = 'trash', reviewed_at = ?
         WHERE id = ? AND status IN ('published', 'draft')`
      )
      .run(stamp(), postId).changes;
    if (!postChanged) throw new Error("反馈指向的帖子已不在 published/draft，回滚关单");
    return true;
  })();
  // 直接走 raw 事务不会经过 run/insert 的收口：撤帖会改变列表/计数，必须显式落盘 + 清读缓存，
  // 不能只依赖页面层 revalidatePath（缓存里还会继续返回已撤下的帖）。
  if (resolved) {
    persist(store);
    invalidateReadCache();
  }
  return resolved;
}

export async function recentFeedbackExists(content: string, minutes = 10): Promise<boolean> {
  const row = await one<{ c: number }>(
    `SELECT COUNT(*) AS c FROM feedback WHERE content = ? AND created_at >= ?`,
    [content, stampMinutesAgo(minutes)]
  );
  return Number(row?.c ?? 0) > 0;
}

export async function setCommentStatus(id: number, status: string) {
  await run(`UPDATE comments SET status = ? WHERE id = ?`, [status, id]);
}

export async function deleteComment(id: number) {
  await run(`DELETE FROM comment_links WHERE comment_id = ?`, [id]);
  await run(`DELETE FROM comments WHERE id = ?`, [id]);
}

/* ---------------- admin ---------------- */

export async function listAdminPosts(status?: string, limit = 60) {
  const params: unknown[] = [];
  let where = "";
  if (status) {
    where = "WHERE p.status = ?";
    params.push(status);
  }
  return all<FeedPost>(`${FEED_SELECT} ${where} ORDER BY p.published_at DESC LIMIT ?`, [
    ...params,
    limit,
  ]);
}

/**
 * 自动审核候选：只取尚未人工处理过的 draft。
 * 用户反馈转入人工的帖带 reviewed_at='feedback-pending'，必须排除，
 * 否则自动审核会在 enforce 模式下把尚未人工复核的举报帖重新自动放行。
 */
export async function listAutoReviewCandidates(limit: number) {
  return all<{
    id: number;
    title: string;
    content: string;
    source_url: string;
    platform: string;
    price: number | null;
  }>(
    `SELECT id, title, content, source_url, platform, price
       FROM posts WHERE status = 'draft' AND reviewed_at = ''
      ORDER BY published_at DESC, id DESC LIMIT ?`,
    [limit]
  );
}

export async function createPost(input: {
  channelId: number;
  title: string;
  content: string;
  platform: string;
  price?: number | null;
  coupon?: string;
  status?: string;
  isPinned?: boolean;
  linkUrl?: string;
}): Promise<number> {
  const now = stampMinutesAgo(0);
  // 后台表单的 maxLength 只是前端约束：Server Action 也必须收口到与入库一致的 120 字，
  // 否则手工构造请求能写出任意长标题，详情页 h1 与 meta 都会被撑爆。
  const title = Array.from(String(input.title ?? "").trim())
    .slice(0, 120)
    .join("");
  const id = await insert(
    `INSERT INTO posts (channel_id, title, content, source_name, source_url, platform, price, coupon,
      status, is_pinned, is_ad, hot, pv, published_at, fingerprint, created_at)
     VALUES (?, ?, ?, '线报局', '', ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)`,
    [
      input.channelId,
      title,
      input.content,
      input.platform,
      input.price ?? null,
      input.coupon ?? "",
      input.status ?? "draft",
      input.isPinned ? 1 : 0,
      now,
      `manual-${Date.now()}-${randomBytes(4).toString("hex")}`,
      now,
    ]
  );
  // 京东上游短链不落直达链接：未转链时不能把 u.jd.com / 3.cn 当成 target_url。
  // 淘宝客/多多进宝的上游归因链（s.click.taobao.com / uland / tb.cn / p.pinduoduo.com）同理：
  // 与采集侧 lib/ingest.ts 的 safeLink 同一口径（两者都排除），否则会写出一条 provider 空、
  // 文案「查看原文详情」、点 /go 又被拦回详情页的死链行。
  // 同时要求过白名单：否则后台填个站外域名，点击时被 /go 判 403，变成死按钮。
  if (
    input.linkUrl &&
    !isJdShortLink(input.linkUrl) &&
    !isNonJdUpstreamAffiliateLink(input.linkUrl) &&
    isAllowedUrl(input.linkUrl, [])
  ) {
    await insert(
      `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks) VALUES (?, ?, ?, ?, 0)`,
      // 文案按落地页域名判定（与采集侧同一规则）：后台手填微博链接不能标成「京东直达链接」
      [id, input.linkUrl, input.linkUrl, linkLabel(input.platform, input.linkUrl)]
    );
  }
  // 后台手建帖 / 演示帖同样要吃自家佣金：正文 URL 与手填链接都进转链，
  // 写库沿用归一化 UPDATE，已有原链行时原地升级；未配置凭据则零请求零写库。
  await convertAndStoreAffiliateLinks({
    postId: id,
    content: String(input.content ?? ""),
    // autolink 兜底挂链要按标题判断价格模式/黑名单/关键词（见 src/lib/autolink.ts）
    title,
    extraUrls: [input.linkUrl],
    budgetMs: INGEST_AFFILIATE_BUDGET_MS,
  });
  return id;
}

export async function setPostStatus(id: number, status: string, reviewed = false) {
  // reviewed=true 时写入 reviewed_at，标记「人工已处理」，启动期复检（defaults.ts）会跳过它，
  // 避免人工 approve/reject 的成果在下次冷启动/蓝绿切流被标题规则重新判级覆盖。
  await run(
    reviewed
      ? `UPDATE posts SET status = ?, reviewed_at = ? WHERE id = ?`
      : `UPDATE posts SET status = ? WHERE id = ?`,
    reviewed ? [status, stamp(), id] : [status, id]
  );
}

export async function togglePin(id: number, pinned: boolean) {
  await run(`UPDATE posts SET is_pinned = ? WHERE id = ?`, [pinned ? 1 : 0, id]);
}

/**
 * 物理删帖：8 张子表 + posts + 指纹黑名单同一事务内完成（ING-01）。
 * 默认把 fingerprint 记入 deleted_fingerprints，止住活跃源「删-采-删」循环；
 * 回收站彻底删除（purgeTrashedAction）传 releaseFingerprint: true 释放指纹以便重采。
 */
export async function deletePost(
  id: number,
  opts: { releaseFingerprint?: boolean; reason?: string } = {}
): Promise<void> {
  const store = await getStore();
  store.compat.raw.transaction(() => {
    const db = store.compat.raw;
    const post = db.prepare(`SELECT fingerprint FROM posts WHERE id = ?`).get(id) as
      { fingerprint?: string | null } | undefined;
    const fp = String(post?.fingerprint ?? "");
    // 先删所有子表再删 posts：库里没有外键级联（schema 只有 IF NOT EXISTS 建表），
    // 漏删子表会在库里留下永久孤儿行，持续推高每次写盘成本。
    // 八张表都以 post_id 关联（link_clicks 同时带 link_id，但 post_id 就足够定位）。
    db.prepare(`DELETE FROM link_clicks WHERE post_id = ?`).run(id);
    db.prepare(`DELETE FROM favorites WHERE post_id = ?`).run(id);
    db.prepare(`DELETE FROM read_marks WHERE post_id = ?`).run(id);
    db.prepare(`DELETE FROM push_logs WHERE post_id = ?`).run(id);
    db.prepare(`DELETE FROM post_links WHERE post_id = ?`).run(id);
    db.prepare(`DELETE FROM post_images WHERE post_id = ?`).run(id);
    db.prepare(`DELETE FROM comment_links WHERE post_id = ?`).run(id);
    db.prepare(`DELETE FROM comments WHERE post_id = ?`).run(id);
    db.prepare(`DELETE FROM posts WHERE id = ?`).run(id);
    if (fp) {
      if (opts.releaseFingerprint) {
        db.prepare(`DELETE FROM deleted_fingerprints WHERE fingerprint = ?`).run(fp);
      } else {
        db.prepare(
          `INSERT OR IGNORE INTO deleted_fingerprints (fingerprint, reason, deleted_at)
           VALUES (?, ?, ?)`
        ).run(fp, opts.reason || "admin-delete", stamp());
      }
    }
  })();
  persist(store);
  invalidateReadCache();
}

export async function createChannel(input: {
  slug: string;
  name: string;
  prefix: string;
  color: string;
  grp: string;
}) {
  const max = await one<{ m: number }>(`SELECT IFNULL(MAX(sort), 0) AS m FROM channels`);
  await insert(
    `INSERT INTO channels (slug, name, prefix, color, grp, sort, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)`,
    [input.slug, input.name, input.prefix, input.color, input.grp, Number(max?.m ?? 0) + 1]
  );
}

export async function toggleChannel(id: number, active: boolean) {
  await run(`UPDATE channels SET is_active = ? WHERE id = ?`, [active ? 1 : 0, id]);
}

/* ---------------- sources / worker ---------------- */

export async function getSources(): Promise<Source[]> {
  return all<Source>(`
    SELECT s.*, c.name AS channel_name, c.prefix AS channel_prefix,
           c.color AS channel_color, c.slug AS channel_slug
    FROM sources s JOIN channels c ON c.id = s.channel_id
    ORDER BY s.is_active DESC, s.id ASC
  `);
}

export async function getSource(id: number): Promise<Source | undefined> {
  return one<Source>(
    `SELECT s.*, c.name AS channel_name, c.prefix AS channel_prefix,
            c.color AS channel_color, c.slug AS channel_slug
     FROM sources s JOIN channels c ON c.id = s.channel_id WHERE s.id = ?`,
    [id]
  );
}

export async function createSource(input: {
  name: string;
  type: string;
  channelId: number;
  url: string;
  config: string;
  platform: string;
  intervalMin: number;
}) {
  await insert(
    `INSERT INTO sources (name, type, channel_id, url, config, platform, interval_min, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    [
      input.name,
      input.type,
      input.channelId,
      input.url,
      input.config || "{}",
      input.platform,
      input.intervalMin,
    ]
  );
}

export async function toggleSource(id: number, active: boolean) {
  await run(`UPDATE sources SET is_active = ? WHERE id = ?`, [active ? 1 : 0, id]);
}

export async function recordSourceRun(input: {
  sourceId: number;
  startedAt: string;
  finishedAt: string;
  fetched: number;
  added: number;
  skipped: number;
  error: string;
  ok: boolean;
}) {
  await insert(
    `INSERT INTO source_runs (source_id, started_at, finished_at, fetched, added, skipped, error)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      input.sourceId,
      input.startedAt,
      input.finishedAt,
      input.fetched,
      input.added,
      input.skipped,
      input.error,
    ]
  );
  await run(
    `UPDATE sources SET last_run_at = ?, total_runs = total_runs + 1, ok_runs = ok_runs + ? WHERE id = ?`,
    [input.finishedAt, input.ok ? 1 : 0, input.sourceId]
  );
}

/**
 * 清理历史明细表，控制单文件库体积。
 *
 * 为什么需要：`sql.js` 每次 `flush()` 都是**整库导出 + 全量写盘**，
 * 而 `link_clicks` / `source_runs` / `push_logs` 只增不减。库越大，每次落盘越慢、
 * 磁盘写放越大（实测 18.9MB 库、39 个源每天约 265 轮 ≈ 2GB/天写入）。
 *
 * 只删明细，不动 posts/channels/comments 这些业务数据；
 * `search_queries` 是聚合表（按 q 唯一，带 hits），不按时间删。
 */
export async function pruneOldRecords(days = 30): Promise<void> {
  const cutoff = `${stampMinutesAgo(days * 24 * 60).slice(0, 10)} 00:00:00`;
  // link_clicks 是最大的明细表（生产数百万行）：单条 DELETE 会在一个大事务里
  // 一次删完，锁与 WAL 放大都不可控。改成 rowid 分批（每批 1 万行），循环到
  // 影响行数为 0，总删除等价于 `created_at < cutoff` 全删，其余表的 prune 不变。
  for (;;) {
    const changes = await runWithChanges(
      `DELETE FROM link_clicks
       WHERE created_at < ?
         AND rowid IN (SELECT rowid FROM link_clicks WHERE created_at < ? LIMIT 10000)`,
      [cutoff, cutoff]
    );
    if (changes === 0) break;
  }
  await run(`DELETE FROM source_runs WHERE started_at < ?`, [cutoff]);
  await run(`DELETE FROM push_logs WHERE created_at < ?`, [cutoff]);
  // 验证码是明文，失效/过期后必须尽快删掉；旧实现从不清理 login_codes。
  await run(`DELETE FROM login_codes WHERE used = 1 OR expires_at < ? OR created_at < ?`, [
    stampMinutesAgo(0),
    cutoff,
  ]);
}

export async function getRecentRuns(limit = 20): Promise<SourceRun[]> {
  return all<SourceRun>(
    `SELECT r.*, s.name AS source_name FROM source_runs r
     JOIN sources s ON s.id = r.source_id
     ORDER BY r.id DESC LIMIT ?`,
    [limit]
  );
}

/**
 * 每个源最近 N 条运行记录（新→旧），供 /api/health 计算连续失败源。
 * 单次窗口函数查询避免 N+1；返回按 source_id 升序、同源内 id 降序的稳定顺序，
 * 只取 source_id/error 两列，不把错误详情之外的大字段带回路由层。
 */
export async function getRecentRunsBySource(
  limitPerSource = 5
): Promise<Array<{ source_id: number; error: string | null }>> {
  const limit = Math.max(1, Math.min(50, Math.floor(Number(limitPerSource) || 5)));
  return all<{ source_id: number; error: string | null }>(
    `SELECT source_id, error FROM (
       SELECT id, source_id, error,
              ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY id DESC) AS rn
         FROM source_runs
     ) WHERE rn <= ?
     ORDER BY source_id ASC, id DESC`,
    [limit]
  );
}

export async function getSourceHosts(): Promise<string[]> {
  const rows = await all<{ url: string }>(`SELECT url FROM sources WHERE url <> ''`);
  const hosts = new Set<string>();
  for (const row of rows) {
    try {
      hosts.add(new URL(row.url).hostname.toLowerCase());
    } catch {
      /* 忽略非法 URL */
    }
  }
  return Array.from(hosts);
}

/**
 * 全文检索：FTS4 命中 + BM25（标题 > 平台 > 正文）排序，置顶仍在前。
 *
 * 性能要害是 CTE 有没有被物化，**不是** BM25 的 JS 回调：
 * 实测（9919 条，q=「线报」命中 9534 行）
 *  - `WITH hits AS (...)`：COUNT 那条要 45~55 秒。CTE 被内联后优化器把 posts 放外层、
 *    FTS 放内层，于是 posts 的每一行都要重跑一次 MATCH + matchinfo。耗时只与 posts
 *    总行数成正比（「红包 淘宝」仅命中 523 行也要 21 秒），与命中数无关。
 *  - 加 `AS MATERIALIZED` 后 FTS 只扫一遍：COUNT 16ms、搜索整体 51ms。
 *  - 对照：9534 行全部算一遍 BM25 只要 63ms —— 打分本身不慢。
 *
 * 候选集上限（2026-12 生产 posts ≈ 48.3 万行）：宽命中查询（高频词命中数万行）原先把
 * 全部命中物化进 CTE，items 排序与 COUNT 都在全集上做，耗时随命中数线性增长
 * （实测斜率 items ≈ 4.4µs/命中、COUNT ≈ 1.0µs/命中）。现在 CTE 内部按相关性
 * score DESC 截断到 SEARCH_FTS_CANDIDATE_CAP 条候选：
 *  - COUNT 与 items 复用同一个截断后的 CTE，total 即「候选集内命中数」，与 items
 *    口径一致，不会出现「显示 N 条但翻两页就空」；
 *  - 候选被截断时页面语义为「相关性前 2000 条」，第 2000 名之后的命中进不了结果；
 *  - 命中数 ≤ CAP 时与旧的全量精确排序完全等价。
 * 代价：COUNT 分支也要算一遍 matchinfo + fts_rank（原「COUNT 不算分」的省法取消），
 * 但排序后物化只剩 CAP 行，后续 JOIN/分页成本恒定，整体仍是净收益。
 */
const SEARCH_FTS_CANDIDATE_CAP = 2000;

const FTS_HITS_CTE = `
  WITH hits AS MATERIALIZED (
    SELECT docid, fts_rank(matchinfo(posts_fts, 'pcnalx'), ?, ?, ?) AS score
    FROM posts_fts
    WHERE posts_fts MATCH ?
    ORDER BY score DESC
    LIMIT ${SEARCH_FTS_CANDIDATE_CAP}
  )
`;

export async function searchByFts(
  match: string,
  page: number,
  pageSize: number,
  sort: PostFilters["sort"],
  liveCutoff = ""
): Promise<{ items: FeedPost[]; total: number }> {
  // liveCutoff 非空时同时隐藏高置信过期帖（与 listPosts 默认口径一致）；
  // 空串表示 includeExpired，归档/巡检搜索不隐藏。
  const expirySql = liveCutoff
    ? " AND (p.expires_at = '' OR p.expiry_confidence <> 2 OR p.expires_at > ?) AND p.invalid_score < ?"
    : "";
  const expiryArg = liveCutoff ? [liveCutoff, INVALID_HIDE_SCORE] : [];
  // 计数走同一个截断后的候选 CTE：total 即「候选集内命中数」，与 items 口径一致
  const totalRow = await one<{ c: number }>(
    `${FTS_HITS_CTE}
     SELECT COUNT(*) AS c FROM hits JOIN posts p ON p.id = hits.docid WHERE p.status = 'published'${expirySql}`,
    [...FTS_WEIGHTS, match, ...expiryArg]
  );
  const items = await all<FeedPost>(
    `${FTS_HITS_CTE}
     ${FEED_SELECT}
     JOIN hits ON hits.docid = p.id
     WHERE p.status = 'published'${expirySql}
     ORDER BY ${postOrderBy(sort, true)}
     LIMIT ? OFFSET ?`,
    [...FTS_WEIGHTS, match, ...expiryArg, pageSize, (page - 1) * pageSize]
  );
  // total 是「候选集（相关性前 CAP 条）内的命中数」：未截断时等于全库命中总数，
  // 截断时 = CAP（候选全部可展示），分页在候选集内进行。
  return { items, total: Number(totalRow?.c ?? 0) };
}

/**
 * 去重候选召回：用全文索引在全库里取最相近的标题（BM25 排序），
 * 取代「只扫最近 300 条」的暴力比对；索引不可用时回退到旧逻辑。
 */
export async function getSimilarTitles(title: string, limit = 40) {
  const match = buildMatchQuery(title);
  if (!match || !isFtsReady()) return getRecentTitles(300);
  try {
    return await all<{ id: number; title: string; price: number | null; source_url: string }>(
      `SELECT p.id, p.title, p.price, p.source_url
       FROM posts_fts JOIN posts p ON p.id = posts_fts.docid
       WHERE posts_fts MATCH ?
       ORDER BY fts_rank(matchinfo(posts_fts, 'pcnalx'), ?, ?, ?) DESC, p.id DESC
       LIMIT ?`,
      [match, ...FTS_WEIGHTS, limit]
    );
  } catch (err) {
    console.error("[dedupe] 候选召回失败，回退最近标题：", err);
    return getRecentTitles(300);
  }
}

/**
 * 去重候选池。必须带 `price`：`findDuplicate` 的「价格差 >15% 不算重复」规则
 * 依赖候选自身的价格，只给标题会让「同款更好价」在入库时被误杀。
 */
export async function getRecentTitles(limit = 300) {
  return all<{ id: number; title: string; price: number | null; source_url: string }>(
    `SELECT id, title, price, source_url FROM posts ORDER BY id DESC LIMIT ?`,
    [limit]
  );
}

/**
 * 某个源已经入库过的 URL 集合。
 *
 * 翻页采集时先按它把老条目剃掉：否则 `maxPerAuthor` 的配额会被「第一页那些早就入库的帖子」吃光，
 * 排在更深的页里的博主（天涯花花）永远轮不到。
 */
// 说明：posts 表没有 source_id 列（见 schema.ts），只能按 source_name 匹配；
// 若未来加列，两个 getSourcePost* 都应改成按 source_id 过滤（同名源被改名后旧帖会漏匹配）。
export async function getSourcePostUrls(sourceName: string, limit = 5000): Promise<Set<string>> {
  // 旧上限 800 在 3000+ 条的大源上会漏掉最老的已入库条目：翻页采集时那些老帖
  // 被当成新帖重新走一遍抓取/去重。提到 5000 覆盖全部历史。
  const rows = await all<{ source_url: string }>(
    `SELECT source_url FROM posts WHERE source_name = ? AND source_url <> ''
     ORDER BY id DESC LIMIT ?`,
    [sourceName, limit]
  );
  return new Set(rows.map((r) => r.source_url));
}

/**
 * 某个源已入库的标题列表（前置过滤用）。
 *
 * 论坛源（赚客吧/小嘀咕/豆瓣）的置顶/bump 帖会反复以**新 URL** 出现，仅按 URL
 * 过滤拦不住：它们先占满 limit 配额，再在入库前被语义去重杀掉，跳过率高达 71-94%。
 * 标题集合让抓取层在扣作者配额之前就把这类帖子剃掉。
 */
export async function getSourcePostTitles(sourceName: string, limit = 800): Promise<string[]> {
  const rows = await all<{ title: string }>(
    `SELECT title FROM posts WHERE source_name = ? AND status = 'published'
     ORDER BY id DESC LIMIT ?`,
    [sourceName, limit]
  );
  return rows.map((r) => r.title);
}

/** 同源同 URL 的条目已入库时返回帖子 id（采集侧据此跳过，并可顺手做频道归位） */
export async function getPostIdByFingerprint(fp: string): Promise<number | undefined> {
  const row = await one<{ id: number }>(`SELECT id FROM posts WHERE fingerprint = ?`, [fp]);
  return row ? Number(row.id) : undefined;
}

/**
 * 删除指纹黑名单：物理删掉的帖在这里留 fingerprint，入库前命中即跳过。
 * 表由 migration v42 建；老库尚未迁移或读库失败一律当「不在名单」（返回 false），
 * 不能因为黑名单查询失败就阻断正常采集。
 */
export async function isDeletedFingerprint(fp: string): Promise<boolean> {
  if (!fp) return false;
  try {
    const row = await one<{ fingerprint: string }>(
      `SELECT fingerprint FROM deleted_fingerprints WHERE fingerprint = ?`,
      [fp]
    );
    return !!row;
  } catch {
    return false;
  }
}

/* ---------------- ads ---------------- */

export async function getActiveAds(): Promise<AdSlot[]> {
  return cached("ads", 30_000, () => {
    const now = stampMinutesAgo(0);
    return all<AdSlot>(
      `SELECT * FROM ad_slots WHERE is_active = 1 AND start_at <= ? AND end_at >= ? ORDER BY position ASC LIMIT 3`,
      [now, now]
    );
  });
}

export async function listAds(): Promise<AdSlot[]> {
  return all<AdSlot>(`SELECT * FROM ad_slots ORDER BY id DESC LIMIT 50`);
}

export async function createAd(input: {
  title: string;
  description: string;
  url: string;
  position: number;
}) {
  const now = stampMinutesAgo(0);
  await insert(
    `INSERT INTO ad_slots (title, description, url, position, start_at, end_at, is_active)
     VALUES (?, ?, ?, ?, ?, ?, 1)`,
    [input.title, input.description, input.url, input.position, now, stampMinutesAgo(-60 * 24 * 30)]
  );
}

export async function toggleAd(id: number, active: boolean) {
  await run(`UPDATE ad_slots SET is_active = ? WHERE id = ?`, [active ? 1 : 0, id]);
}

/* ---------------- push ---------------- */

export async function getPushChannels(): Promise<PushChannel[]> {
  return all<PushChannel>(`SELECT * FROM push_channels ORDER BY id DESC`);
}

export async function getEnabledPushChannels(): Promise<PushChannel[]> {
  return all<PushChannel>(`SELECT * FROM push_channels WHERE enabled = 1 ORDER BY id ASC`);
}

export async function createPushChannel(input: { name: string; type: string; config: string }) {
  await insert(
    `INSERT INTO push_channels (user_id, name, type, config, enabled, created_at)
     VALUES (0, ?, ?, ?, 1, ?)`,
    [input.name, input.type, input.config, stampMinutesAgo(0)]
  );
}

export async function togglePushChannel(id: number, enabled: boolean) {
  await run(`UPDATE push_channels SET enabled = ?, fail_count = 0 WHERE id = ?`, [
    enabled ? 1 : 0,
    id,
  ]);
}

export async function deletePushChannel(id: number) {
  await run(`DELETE FROM push_channels WHERE id = ?`, [id]);
}

export async function bumpPushFail(id: number, disable: boolean) {
  // 在途 dispatchPost 对已停用通道发送失败时不能把 enabled 复活为 1：
  // 失败只累增 fail_count；致命错误仅自动停用，绝不主动启用。
  await run(
    `UPDATE push_channels SET fail_count = fail_count + ?${disable ? ", enabled = 0" : ""} WHERE id = ?`,
    [disable ? 100 : 1, id]
  );
}

export async function logPush(input: {
  channelId: number;
  postId: number;
  type: string;
  status: string;
  detail: string;
}) {
  await insert(
    `INSERT INTO push_logs (channel_id, post_id, type, status, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      input.channelId,
      input.postId,
      input.type,
      input.status,
      input.detail.slice(0, 300),
      stampMinutesAgo(0),
    ]
  );
}

export async function getPushLogs(limit = 30) {
  return all<{
    id: number;
    type: string;
    status: string;
    detail: string;
    created_at: string;
    name: string;
  }>(
    `SELECT l.*, c.name FROM push_logs l LEFT JOIN push_channels c ON c.id = l.channel_id
     ORDER BY l.id DESC LIMIT ?`,
    [limit]
  );
}

export async function getPushSubscriptions() {
  return all<{
    id: number;
    user_id: number;
    endpoint: string;
    p256dh: string;
    auth: string;
    quiet_start: string;
    quiet_end: string;
    merge_window_sec: number;
  }>(
    `SELECT id, user_id, endpoint, p256dh, auth, quiet_start, quiet_end, merge_window_sec
     FROM push_subscriptions`
  );
}

/** 用户级免打扰与合并窗口偏好：只允许更新匿名或本人订阅，不能越权改他人设备 */
export async function updatePushSubscriptionPreferences(input: {
  endpoint: string;
  userId: number;
  quietStart: string;
  quietEnd: string;
  mergeWindowSec: number;
}): Promise<boolean> {
  const changes = await runWithChanges(
    `UPDATE push_subscriptions SET quiet_start=?, quiet_end=?, merge_window_sec=?
     WHERE endpoint=? AND (user_id=0 OR user_id=?)`,
    [input.quietStart, input.quietEnd, input.mergeWindowSec, input.endpoint, input.userId]
  );
  return changes > 0;
}

/** 通道近期成功推送的帖子标题/价格，供通道级同类合并判断 */
export async function getRecentPushedPosts(
  channelId: number,
  since: string,
  limit = 40
): Promise<Array<{ id: number; title: string; price: number | null; created_at: string }>> {
  return all<{ id: number; title: string; price: number | null; created_at: string }>(
    `SELECT l.post_id AS id, p.title, p.price, l.created_at
     FROM push_logs l JOIN posts p ON p.id = l.post_id
     WHERE l.channel_id = ? AND l.status = 'ok' AND l.post_id > 0 AND l.created_at >= ?
     ORDER BY l.id DESC LIMIT ?`,
    [channelId, since, limit]
  );
}

/** 订阅归属校验：登录态不能把已绑定他人的 endpoint 改绑到自己名下 */
export async function getPushSubscriptionOwner(endpoint: string) {
  return one<{ user_id: number }>(
    `SELECT user_id FROM push_subscriptions WHERE endpoint = ? LIMIT 1`,
    [endpoint]
  );
}

export async function savePushSubscription(input: {
  endpoint: string;
  p256dh: string;
  auth: string;
  userId: number;
}) {
  // 不能用 INSERT OR REPLACE：REPLACE 是 DELETE+INSERT，匿名重订阅（userId=0）
  // 会把已登录用户绑定的订阅抹成 user_id=0，分发时查不到该用户的规则 → 全站全量推送。
  // 匿名请求也不得替换密钥，否则拿到 endpoint 的人可以劫持/瘫痪别人的推送。
  await insert(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET
       user_id = CASE WHEN excluded.user_id > 0 THEN excluded.user_id ELSE push_subscriptions.user_id END,
       p256dh  = CASE WHEN excluded.user_id > 0 THEN excluded.p256dh  ELSE push_subscriptions.p256dh END,
       auth    = CASE WHEN excluded.user_id > 0 THEN excluded.auth    ELSE push_subscriptions.auth END`,
    [input.userId, input.endpoint, input.p256dh, input.auth, stampMinutesAgo(0)]
  );
}

/**
 * 关闭浏览器推送时删除服务端订阅记录。
 * user_id=0 的匿名订阅允许删除；已绑定订阅只允许归属本人删除，
 * 否则拿到 endpoint 的人就能让别人的设备静默掉线。
 */
export async function deletePushSubscription(endpoint: string, userId: number) {
  await run(`DELETE FROM push_subscriptions WHERE endpoint = ? AND (user_id = 0 OR user_id = ?)`, [
    endpoint,
    userId,
  ]);
}

/* ---------------- user push rules ---------------- */

/**
 * 仅后台展示/统计用，**不要用于推送分发**：
 * 分发必须用 getAllPushRules，否则「用户把规则全部暂停」会被误判成「从未配置」。
 */
export async function getEnabledPushRules(): Promise<PushRule[]> {
  return all<PushRule>(
    `SELECT id, user_id, kind, value, min_price, enabled, created_at
       FROM push_rules WHERE enabled = 1 ORDER BY user_id, id`
  );
}

/**
 * 推送分发专用：返回**包含已暂停**的全部规则。
 *
 * 不能只取 enabled=1：用户把规则全部暂停后，查询结果为空，
 * shouldNotify 会把它当成「从未配置」而继续推全站，与 UI 承诺相反。
 */
export async function getAllPushRules(): Promise<PushRule[]> {
  return all<PushRule>(
    `SELECT id, user_id, kind, value, min_price, enabled, created_at
       FROM push_rules ORDER BY user_id, id`
  );
}

export async function getPushRules(userId: number): Promise<PushRule[]> {
  return all<PushRule>(
    `SELECT id, user_id, kind, value, min_price, enabled, created_at
       FROM push_rules WHERE user_id = ? ORDER BY id`,
    [userId]
  );
}

export async function findPushRule(userId: number, kind: string, value: string) {
  return one<PushRule>(
    `SELECT id, user_id, kind, value, min_price, enabled, created_at
       FROM push_rules WHERE user_id = ? AND kind = ? AND value = ? LIMIT 1`,
    [userId, kind, value]
  );
}

/**
 * 唯一索引 (user_id, kind, value) 上做 upsert：
 * 用户重复添加同一条规则时按「更新门槛 + 重新启用」处理，而不是静默忽略，
 * 否则调低/调高最低价必须先去删一条，容易以为没生效。
 */
export async function addPushRule(input: {
  userId: number;
  kind: string;
  value: string;
  minPrice: number | null;
}) {
  await insert(
    `INSERT INTO push_rules (user_id, kind, value, min_price, enabled, created_at)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT(user_id, kind, value)
     DO UPDATE SET min_price = excluded.min_price, enabled = 1`,
    [input.userId, input.kind, input.value, input.minPrice, stampMinutesAgo(0)]
  );
}

export async function deletePushRule(userId: number, id: number) {
  // user_id 参与 WHERE：即便 id 猜对，也只能删自己的规则
  await run(`DELETE FROM push_rules WHERE id = ? AND user_id = ?`, [id, userId]);
}

export async function togglePushRule(userId: number, id: number, enabled: boolean) {
  await run(`UPDATE push_rules SET enabled = ? WHERE id = ? AND user_id = ?`, [
    enabled ? 1 : 0,
    id,
    userId,
  ]);
}

/* ---------------- users ---------------- */

export type UserRow = {
  id: number;
  email: string;
  nickname: string;
  role: string;
  created_at: string;
  /** 空串 = 该账号没设过密码（仅验证码登录创建的老账号），不能用它做校验 */
  password_hash?: string;
  /** 会话版本；密码重置时 +1，旧 cookie 的 epoch 不匹配即失效 */
  auth_epoch?: number;
};

export async function findUserByEmail(email: string) {
  return one<UserRow>(`SELECT * FROM users WHERE email = ?`, [email]);
}

export async function getUser(id: number) {
  return one<UserRow>(`SELECT * FROM users WHERE id = ?`, [id]);
}

export async function createUser(email: string, nickname: string) {
  // 同一邮箱并发首登时两个请求都可能查不到用户，OR IGNORE 避免第二个直接 500
  return insert(
    `INSERT OR IGNORE INTO users (email, nickname, role, created_at) VALUES (?, ?, 'user', ?)`,
    [email, nickname, stampMinutesAgo(0)]
  );
}

/* ---------------- 第三方登录绑定 ---------------- */

/**
 * 平台侧改名后，下次登录用可用昵称刷新本地展示名（回落的中性名不会走到这里）。
 * 只改昵称一列，不触碰密码/角色/会话版本。
 */
export async function updateUserNickname(userId: number, nickname: string) {
  return runWithChanges(`UPDATE users SET nickname = ? WHERE id = ? AND nickname <> ?`, [
    nickname,
    userId,
    nickname,
  ]);
}

export type OAuthBindingRow = {
  id: number;
  user_id: number;
  provider: string;
  provider_uid: string;
  created_at: string;
};

export async function findOAuthBinding(provider: string, providerUid: string) {
  return one<OAuthBindingRow>(
    `SELECT id, user_id, provider, provider_uid, created_at
     FROM user_oauth WHERE provider = ? AND provider_uid = ?`,
    [provider, providerUid]
  );
}

/** 并发回调时只允许一个请求写下绑定；返回 false 时调用方必须重新查绑定 */
export async function createOAuthBinding(
  userId: number,
  provider: string,
  providerUid: string
): Promise<boolean> {
  const changes = await runWithChanges(
    `INSERT OR IGNORE INTO user_oauth (user_id, provider, provider_uid, created_at)
     VALUES (?, ?, ?, ?)`,
    [userId, provider, providerUid, stampMinutesAgo(0)]
  );
  return changes === 1;
}

/** 清理陈旧绑定；传 userId 时只删指向该用户的那条，避免误删并发重建的新绑定 */
export async function deleteOAuthBinding(
  provider: string,
  providerUid: string,
  userId?: number
): Promise<boolean> {
  const changes = await runWithChanges(
    `DELETE FROM user_oauth
     WHERE provider = ? AND provider_uid = ?${userId === undefined ? "" : " AND user_id = ?"}`,
    userId === undefined ? [provider, providerUid] : [provider, providerUid, userId]
  );
  return changes > 0;
}

/**
 * 注册：建号时就带上密码哈希。
 * OR IGNORE 与 createUser 同理（并发注册同一邮箱只落一行），但返回值必须是
 * 「本次是否真的插入」：changes===1 才代表这行是本请求写的，调用方只能在
 * 这种情况下签会话，否则会登进并发者刚建好的账号。
 */
export async function createUserWithPassword(
  email: string,
  nickname: string,
  passwordHash: string
): Promise<boolean> {
  const changes = await runWithChanges(
    `INSERT OR IGNORE INTO users (email, nickname, role, password_hash, created_at)
     VALUES (?, ?, 'user', ?, ?)`,
    [email, nickname, passwordHash, stampMinutesAgo(0)]
  );
  return changes === 1;
}

/** 给「仅验证码登录创建过」的账号补设密码（注册流程里的升级路径） */
export async function setUserPassword(userId: number, passwordHash: string): Promise<boolean> {
  // CAS：只对「仍无密码」的账号生效；并发下别人已写入密码时 changes=0，
  // 调用方必须据此拒绝签会话，不能拿自己的 hash 去登进别人的账号。
  const changes = await runWithChanges(
    `UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ''`,
    [passwordHash, userId]
  );
  return changes === 1;
}

/**
 * 找回密码：用旧哈希做 CAS 覆盖，同时递增 auth_epoch 吊销所有旧会话。
 * expectedHash 允许为空串（历史仅验证码登录的账号）；并发下旧哈希已变则拒绝写入。
 */
export async function resetUserPassword(
  userId: number,
  passwordHash: string,
  expectedHash: string
): Promise<boolean> {
  const changes = await runWithChanges(
    `UPDATE users SET password_hash = ?, auth_epoch = auth_epoch + 1
     WHERE id = ? AND password_hash = ?`,
    [passwordHash, userId, expectedHash]
  );
  return changes === 1;
}

/** 密码已改：该邮箱其余未消费的重置码全部作废，防止一个邮箱并存多个有效凭据 */
export async function invalidateResetCodes(email: string): Promise<number> {
  return runWithChanges(
    `UPDATE login_codes SET used = 1 WHERE email = ? AND purpose = 'reset' AND used = 0`,
    [email]
  );
}

/* ---------------- captchas（图形验证码票据） ---------------- */

/**
 * 落一张图形验证码票据。答案只存服务端，cookie 里只有 id。
 * 顺手清掉已用/过期的行：与 saveLoginCode 同思路，避免明文答案长期留库、表无限增长。
 */
export async function insertCaptcha(id: string, code: string, ttlMinutes = 3) {
  await run(`DELETE FROM captchas WHERE used = 1 OR expires_at < ?`, [stampMinutesAgo(0)]);
  await insert(
    `INSERT INTO captchas (id, code, expires_at, used, created_at) VALUES (?, ?, ?, 0, ?)`,
    [id, code, stampMinutesAgo(-ttlMinutes), stampMinutesAgo(0)]
  );
}

/**
 * 一次性消费图形验证码。
 *
 * 与 consumeLoginCode 同样把「选中 + 置 used」合并成一条 UPDATE，用 changes===1 判定：
 * 先 SELECT 再 UPDATE 的话，并发两个请求可以用同一张图各提交一次。
 * 无论对错都要置 used —— 否则同一张图可以被反复用来猜密码。
 */
export async function consumeCaptcha(id: string, code: string): Promise<boolean> {
  // 单条原子占坑：先无条件置 used 并读回原答案，再在内存里比对。
  // 旧实现把答案放进 WHERE，答错时靠第二条 UPDATE 兜底；两条语句之间可被并发请求插入，
  // 算术题只有 90 种答案，攻击者并发穷举能抢到正确那次（已在评审中确认）。
  const claimed = await runReturningOne<{ code: string }>(
    `UPDATE captchas SET used = 1 WHERE id = ? AND used = 0 AND expires_at >= ? RETURNING code`,
    [id, stampMinutesAgo(0)]
  );
  return claimed ? claimed.code === code : false;
}

/** 验证码用途：login 用于登录/注册，reset 只用于找回密码，互不通用 */
export type LoginCodePurpose = "login" | "reset";

// 验证码摘要密钥：与 user-auth.ts 的会话签名密钥同先例——优先环境变量，
// 两者都缺时用进程内随机值兜底（挂 globalThis，Next 重复求值模块时保持一致；
// 此时重启即作废，验证码只有 10 分钟 TTL，可接受）。
const loginCodeSecretScope = globalThis as unknown as { __zhxbLoginCodeSecret?: string };

function loginCodeSecret(): string {
  const configured = process.env.USER_SECRET?.trim() || process.env.ADMIN_SECRET?.trim();
  if (configured) return configured;

  if (!loginCodeSecretScope.__zhxbLoginCodeSecret) {
    loginCodeSecretScope.__zhxbLoginCodeSecret = randomBytes(32).toString("hex");
    console.error(
      "[安全] 未设置 USER_SECRET / ADMIN_SECRET，验证码摘要使用本次进程的临时随机密钥（重启后需重新获取验证码）"
    );
  }
  return loginCodeSecretScope.__zhxbLoginCodeSecret;
}

/**
 * 验证码落库摘要：HMAC-SHA256(email \0 code) 的 hex。
 *
 * 旧实现把 6 位验证码明文写进 login_codes：备份保留 7 天而验证码 TTL 只有 10 分钟，
 * 拿到库文件/备份的人可用有效期内明文码登录任意邮箱。改为存摘要后，
 * 库/备份泄露时验证码不可直接复用；校验时对用户提交的明文码重算同一摘要比对，API 行为不变。
 */
function loginCodeDigest(email: string, code: string): string {
  return createHmac("sha256", loginCodeSecret())
    .update(`${String(email).trim().toLowerCase()}\u0000${String(code)}`)
    .digest("hex");
}

/**
 * e2e 专用明文镜像表（login_codes_e2e_plain）。
 *
 * login_codes.code 落库为 HMAC 摘要（见 loginCodeDigest）后，Playwright spec 无法再从
 * 主表读 6 位明文码。镜像表只在 E2E_PLAIN_LOGIN_CODES=1（scripts/e2e-server.mjs 注入）
 * 时懒建并写入明文；生产/默认环境不建表、不写明文，备份泄露面与只存摘要时一致。
 * 每次写码都执行 CREATE TABLE IF NOT EXISTS：该语句对已存在的表是廉价 no-op，且刻意不
 * 缓存「已建表」标志——tests/queries.test.ts 的 freshDb() 会重建空库，缓存标志会指向
 * 已不存在的表导致 INSERT 失败。
 */
async function writePlainLoginCodeForE2e(email: string, code: string, purpose: LoginCodePurpose) {
  if (process.env.E2E_PLAIN_LOGIN_CODES !== "1") return;
  await run(
    `CREATE TABLE IF NOT EXISTS login_codes_e2e_plain (
       email TEXT NOT NULL,
       code TEXT NOT NULL,
       purpose TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`
  );
  await insert(
    `INSERT INTO login_codes_e2e_plain (email, code, purpose, created_at) VALUES (?, ?, ?, ?)`,
    [email, code, purpose, stampMinutesAgo(0)]
  );
}

export async function saveLoginCode(
  email: string,
  code: string,
  ttlMinutes = 10,
  purpose: LoginCodePurpose = "login"
) {
  // 发新码不再作废旧码：攻击者只要知道邮箱就能反复发码，把受害者刚收到的码持续置为失效。
  // 只清掉已用 / 已过期的行，避免 login_codes 无限增长；code 存的是 HMAC 摘要（见 loginCodeDigest），
  // 但失效行清得越干净，备份里残留的可指纹化数据越少。
  // 顺带清掉其它邮箱的失效码，避免验证码数据长期留库
  await run(`DELETE FROM login_codes WHERE used = 1 OR expires_at < ?`, [stampMinutesAgo(0)]);
  await insert(
    `INSERT INTO login_codes (email, code, purpose, expires_at, used, created_at)
     VALUES (?, ?, ?, ?, 0, ?)`,
    [email, loginCodeDigest(email, code), purpose, stampMinutesAgo(-ttlMinutes), stampMinutesAgo(0)]
  );
  // 摘要仍是唯一真值：镜像表只在 e2e 开关下额外写明文，不影响 consumeLoginCode 的校验路径
  await writePlainLoginCodeForE2e(email, code, purpose);
}

export async function consumeLoginCode(
  email: string,
  code: string,
  purpose: LoginCodePurpose = "login"
): Promise<boolean> {
  // 「选中 + 置 used」合并成一条 UPDATE，以 changes===1 判定消费成功。
  // 旧写法先 SELECT 再 UPDATE，并发交错下同一个码可以换两次登录。
  // purpose 进 WHERE：登录码绝不能被拿来重置密码。
  // code 列存的是 HMAC 摘要（见 loginCodeDigest），比对前对提交的明文码重算同一摘要。
  const changes = await runWithChanges(
    `UPDATE login_codes SET used = 1
     WHERE id = (
       SELECT id FROM login_codes
       WHERE email = ? AND code = ? AND purpose = ? AND used = 0 AND expires_at >= ?
       ORDER BY id DESC LIMIT 1
     ) AND used = 0`,
    [email, loginCodeDigest(email, code), purpose, stampMinutesAgo(0)]
  );
  return changes === 1;
}

export async function toggleFavorite(userId: number, postId: number): Promise<boolean> {
  // 判断 + 写入/删除必须是同一个同步事务：旧写法先 await SELECT 再 await INSERT，
  // 并发两次点击会同时看到「未收藏」并各插一行，后到者直接撞 favorites 主键 UNIQUE 报错。
  // better-sqlite3 的 transaction 回调同步执行，同一连接上天然串行，返回「切换后是否已收藏」。
  const store = await getStore();
  const favorited = store.compat.raw.transaction(() => {
    const db = store.compat.raw;
    const removed = db
      .prepare(`DELETE FROM favorites WHERE user_id = ? AND post_id = ?`)
      .run(userId, postId).changes;
    if (removed > 0) return false;
    db.prepare(`INSERT INTO favorites (user_id, post_id, created_at) VALUES (?, ?, ?)`).run(
      userId,
      postId,
      stampMinutesAgo(0)
    );
    return true;
  })();
  persist(store);
  invalidateReadCache();
  return favorited;
}

export async function isFavorited(userId: number, postId: number): Promise<boolean> {
  const row = await one<{ c: number }>(
    `SELECT COUNT(*) AS c FROM favorites WHERE user_id = ? AND post_id = ?`,
    [userId, postId]
  );
  return Number(row?.c ?? 0) > 0;
}

export async function listFavorites(userId: number, limit = 100) {
  return all<FeedPost>(
    `${FEED_SELECT} JOIN favorites f ON f.post_id = p.id AND f.user_id = ?
     WHERE p.status = 'published' ORDER BY f.created_at DESC LIMIT ?`,
    [userId, limit]
  );
}

/**
 * 浏览足迹落点：同一用户重开帖子时把时间刷到最近一次，`read_marks` 仍按
 * (user_id, post_id) 幂等去重；既有「已读变灰」只取 id，不受时间刷新影响。
 */
export async function markRead(userId: number, postId: number) {
  await run(
    `INSERT INTO read_marks (user_id, post_id, created_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id, post_id) DO UPDATE SET created_at = excluded.created_at`,
    [userId, postId, stampMinutesAgo(0)]
  );
}

/**
 * 登录用户的浏览足迹：按 (最近浏览时间, 帖子 id) 倒序，已下线/草稿帖不出现。
 * after 是上一页末条的游标，用严格元组比较翻页，避免 offset 在时间刷新后重复/漏项。
 */
export async function listFootprints(
  userId: number,
  limit = 200,
  after?: { createdAt: string; postId: number }
) {
  const params: unknown[] = [userId];
  let afterSql = "";
  if (after) {
    afterSql = `AND (r.created_at < ? OR (r.created_at = ? AND r.post_id < ?))`;
    params.push(after.createdAt, after.createdAt, after.postId);
  }
  params.push(limit);
  return all<FeedPost & { viewed_at: string }>(
    `${feedSelect("\n    r.created_at AS viewed_at,")} JOIN read_marks r ON r.post_id = p.id AND r.user_id = ?
     WHERE p.status = 'published' ${afterSql}
     ORDER BY r.created_at DESC, p.id DESC LIMIT ?`,
    params
  );
}

export async function getReadIds(userId: number, limit = 600) {
  const rows = await all<{ post_id: number }>(
    `SELECT post_id FROM read_marks WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
    [userId, limit]
  );
  return rows.map((r) => Number(r.post_id));
}

/* ---------------- 用户数据导出/删除（U3） ---------------- */

export async function buildUserDataExport(userId: number, includeEmailSubscription = false) {
  const user = await getUser(userId);
  if (!user) return null;

  const favorites = await all<{
    postId: number;
    postTitle: string;
    postUrl: string;
    createdAt: string;
  }>(
    `SELECT p.id AS postId, p.title AS postTitle, '/p/' || p.id AS postUrl, f.created_at AS createdAt
       FROM favorites f JOIN posts p ON p.id = f.post_id WHERE f.user_id = ? ORDER BY f.created_at DESC`,
    [userId]
  );
  const readMarks = await all<{
    postId: number;
    postTitle: string;
    postUrl: string;
    createdAt: string;
  }>(
    `SELECT p.id AS postId, p.title AS postTitle, '/p/' || p.id AS postUrl, r.created_at AS createdAt
       FROM read_marks r JOIN posts p ON p.id = r.post_id WHERE r.user_id = ? ORDER BY r.created_at DESC`,
    [userId]
  );
  const pushRules = await all<Record<string, unknown>>(
    `SELECT * FROM push_rules WHERE user_id = ? ORDER BY id`,
    [userId]
  );
  const pushSubscriptions = await all<Record<string, unknown>>(
    `SELECT endpoint, p256dh, auth, created_at FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC`,
    [userId]
  );
  const pushChannels = await all<Record<string, unknown>>(
    `SELECT id, name, type, config, enabled, created_at FROM push_channels WHERE user_id = ? AND user_id > 0 ORDER BY id`,
    [userId]
  );
  const loginCodeMetadata = await all<Record<string, unknown>>(
    `SELECT id, expires_at, used, created_at FROM login_codes WHERE email = ? ORDER BY id DESC`,
    [user.email]
  );
  const operationHistory = await all<Record<string, unknown>>(
    `SELECT operation, status, created_at FROM user_ops_log WHERE user_id = ? ORDER BY id DESC LIMIT 100`,
    [userId]
  );
  const emailRow = await one<Record<string, unknown>>(
    `SELECT email, created_at, confirmed_at, unsubscribed_at${includeEmailSubscription ? ", token" : ""}
       FROM email_subscribers WHERE email = ? LIMIT 1`,
    [user.email]
  );

  return {
    schemaVersion: 1,
    generatedAt: stampMinutesAgo(0),
    user: {
      id: user.id,
      email: user.email,
      nickname: user.nickname,
      role: user.role,
      createdAt: user.created_at,
    },
    favorites,
    readMarks,
    pushRules,
    pushSubscriptions,
    pushChannels,
    loginCodeMetadata,
    operationHistory,
    emailSubscription: emailRow
      ? { present: true, ...emailRow }
      : { present: false, email: user.email },
    excluded: [
      "password_hash",
      "login_codes.code",
      "captchas.code",
      "stat_events",
      "anonymous comments/feedback",
    ],
  };
}

export async function insertUserOpLog(audit: UserOpAudit): Promise<void> {
  await run(
    `INSERT INTO user_ops_log
       (user_id, email_hmac, operation, actor, channel, mode, status, request_id, detail, export_path, backup_path, error, created_at)
     VALUES (?, ?, ?, ?, ?, 'apply', ?, ?, ?, ?, ?, ?, ?)`,
    [
      audit.userId,
      userEmailHmac(audit.email),
      audit.operation,
      audit.actor ?? "self",
      audit.channel,
      audit.status ?? "success",
      audit.requestId,
      JSON.stringify(audit.detail ?? {}),
      audit.exportPath ?? "",
      audit.backupPath ?? "",
      audit.error ?? "",
      stampMinutesAgo(0),
    ]
  );
}

export async function listUserOps(userId: number, limit = 20) {
  return all<Record<string, unknown>>(
    `SELECT operation, status, detail, created_at FROM user_ops_log WHERE user_id = ? ORDER BY id DESC LIMIT ?`,
    [userId, limit]
  );
}

export async function countUserRows(userId: number, email: string) {
  const count = async (sql: string, params: unknown[]) =>
    Number((await one<{ c: number }>(sql, params))?.c ?? 0);
  return {
    favorites: await count(`SELECT COUNT(*) AS c FROM favorites WHERE user_id = ?`, [userId]),
    readMarks: await count(`SELECT COUNT(*) AS c FROM read_marks WHERE user_id = ?`, [userId]),
    pushRules: await count(`SELECT COUNT(*) AS c FROM push_rules WHERE user_id = ?`, [userId]),
    pushSubscriptions: await count(
      `SELECT COUNT(*) AS c FROM push_subscriptions WHERE user_id = ?`,
      [userId]
    ),
    pushChannels: await count(
      `SELECT COUNT(*) AS c FROM push_channels WHERE user_id = ? AND user_id > 0`,
      [userId]
    ),
    emailSubscription: await count(`SELECT COUNT(*) AS c FROM email_subscribers WHERE email = ?`, [
      email,
    ]),
  };
}

export async function deleteUserAccount(
  userId: number,
  email: string,
  options: { includeEmailSubscription?: boolean; audit: UserOpAudit }
): Promise<Record<string, number> | null> {
  const store = await getStore();
  const result = store.compat.raw.transaction(() => {
    const db = store.compat.raw;
    const user = db
      .prepare(`SELECT id, email FROM users WHERE id = ? AND email = ?`)
      .get(userId, email) as { id: number; email: string } | undefined;
    if (!user) return null;

    const del = (sql: string, params: unknown[]) =>
      db.prepare(sql).run(...(params as never[])).changes;
    const channelIds = (
      db
        .prepare(`SELECT id FROM push_channels WHERE user_id = ? AND user_id > 0`)
        .all(userId) as Array<{ id: number }>
    ).map((r) => Number(r.id));

    const counts: Record<string, number> = {};
    counts.pushLogs = 0;
    for (let i = 0; i < channelIds.length; i += 400) {
      const chunk = channelIds.slice(i, i + 400);
      const placeholders = chunk.map(() => "?").join(",");
      counts.pushLogs += del(`DELETE FROM push_logs WHERE channel_id IN (${placeholders})`, chunk);
    }
    counts.pushChannels = del(`DELETE FROM push_channels WHERE user_id = ? AND user_id > 0`, [
      userId,
    ]);
    counts.pushSubscriptions = del(`DELETE FROM push_subscriptions WHERE user_id = ?`, [userId]);
    counts.pushRules = del(`DELETE FROM push_rules WHERE user_id = ?`, [userId]);
    counts.readMarks = del(`DELETE FROM read_marks WHERE user_id = ?`, [userId]);
    counts.favorites = del(`DELETE FROM favorites WHERE user_id = ?`, [userId]);
    counts.loginCodes = del(`DELETE FROM login_codes WHERE email = ?`, [email]);
    counts.emailSubscribers = options.includeEmailSubscription
      ? del(`DELETE FROM email_subscribers WHERE email = ?`, [email])
      : 0;
    counts.oauthBindings = del(`DELETE FROM user_oauth WHERE user_id = ?`, [userId]);
    counts.users = del(`DELETE FROM users WHERE id = ? AND email = ?`, [userId, email]);
    if (counts.users !== 1) throw new Error("USER_DELETE_CONFLICT");

    const audit = options.audit;
    db.prepare(
      `INSERT INTO user_ops_log
         (user_id, email_hmac, operation, actor, channel, mode, status, request_id, detail, created_at)
       VALUES (?, ?, 'delete', ?, ?, 'apply', ?, ?, ?, ?)`
    ).run(
      userId,
      userEmailHmac(email),
      audit.actor ?? "self",
      audit.channel,
      audit.status ?? "success",
      audit.requestId,
      JSON.stringify({ ...(audit.detail as Record<string, unknown>), tables: counts }),
      stampMinutesAgo(0)
    );
    return counts;
  })();
  persist(store);
  invalidateReadCache();
  return result;
}

/* ---------------- 自动审核审计日志 ---------------- */

export type AutoReviewLogRow = {
  id: number;
  post_id: number;
  post_title: string;
  post_content: string;
  post_source_url: string;
  action: string;
  reasons: string; // JSON 字符串，页面侧 parse
  mode: string;
  engine: string;
  signal: string; // JSON 字符串，页面侧 parse
  applied: number; // 0=shadow 只记录未执行；1=enforce 已改状态
  created_at: string;
};

export type AutoReviewLogInput = {
  postId: number;
  postTitle: string;
  postContent: string;
  postSourceUrl: string;
  action: string;
  reasons: string[];
  mode: string;
  engine: string;
  signal: object;
  applied: number;
};

/**
 * 原子写入审计日志：存在则返回 post 当前 status，不存在返回 null。
 * runner 在「判定→执行」前调用它确认目标仍是 draft，避免并发下重复处理。
 */
export async function getPostStatusForReview(id: number): Promise<string | null> {
  const row = await one<{ status: string }>(`SELECT status FROM posts WHERE id = ?`, [id]);
  return row?.status ?? null;
}

export async function listAutoReviewLogs(limit = 100): Promise<AutoReviewLogRow[]> {
  return all<AutoReviewLogRow>(
    `SELECT id, post_id, post_title, post_content, post_source_url, action, reasons,
            mode, engine, signal, applied, created_at
     FROM auto_review_log ORDER BY created_at DESC, id DESC LIMIT ?`,
    [limit]
  );
}

export async function listTrashedPosts(limit = 200): Promise<FeedPost[]> {
  return all<FeedPost>(
    `${FEED_SELECT} WHERE p.status = 'trash' ORDER BY p.published_at DESC, p.id DESC LIMIT ?`,
    [limit]
  );
}

/** 带 status='trash' 安全阀，绝不误改管理员手动 draft 或已发布帖 */
export async function restoreTrashedPost(id: number): Promise<void> {
  // 人工恢复等同于 approve：写 reviewed_at，避免下次启动复检把弱标题帖打回 draft
  await run(
    `UPDATE posts SET status = 'published', reviewed_at = ? WHERE id = ? AND status = 'trash'`,
    [stamp(), id]
  );
}

export async function countTrashedPosts(): Promise<number> {
  const row = await one<{ n: number }>(`SELECT COUNT(*) AS n FROM posts WHERE status = 'trash'`);
  return Number(row?.n ?? 0);
}

/**
 * 冷却期内已被自动审核过的 post_id（含 shadow / keep）。
 * runner 用它跳过，避免 keep/shadow 帖每轮重复判定、重复写日志、重复烧 AI 费用，
 * 以及一批 keep 草稿长期霸占 limit 名额造成「草稿饥饿」。
 */
export async function listRecentAutoReviewedIds(
  sinceMinutes: number,
  limit = 500
): Promise<Set<number>> {
  const since = stampMinutesAgo(sinceMinutes);
  // 按最近审核时间倒序取前 N 个，避免 LIMIT 截断到任意子集让老草稿反复占名额（草稿饥饿）。
  const rows = await all<{ post_id: number }>(
    `SELECT post_id FROM auto_review_log WHERE created_at >= ?
     GROUP BY post_id ORDER BY MAX(created_at) DESC LIMIT ?`,
    [since, limit]
  );
  return new Set(rows.map((r) => Number(r.post_id)));
}

export async function rankDeals(limit = 20): Promise<RankedDeal[]> {
  // 候选要读整段正文，先夹住返回条数并给 SQL 设上限，避免大库一次请求把内存打满。
  const clamped = Math.min(Math.max(1, Math.floor(Number(limit) || 0)), 50);
  const since = stampMinutesAgo(1440);
  const bucket = since.slice(0, 16);
  const rows = await cached(`deals:24h:${bucket}`, 60_000, () =>
    all<
      DiscountCandidate & { channel_prefix: string; channel_color: string; channel_name: string }
    >(
      `SELECT p.id, p.title, p.content, p.coupon, p.price, p.price_flag, p.published_at,
              c.prefix AS channel_prefix, c.color AS channel_color, c.name AS channel_name
       FROM posts p JOIN channels c ON c.id = p.channel_id
       WHERE p.status = 'published'
         AND p.published_at >= ?
         AND (p.expires_at = '' OR p.expiry_confidence <> 2 OR p.expires_at > ?)
         AND p.invalid_score < ?
       ORDER BY p.published_at DESC
       LIMIT 20000`,
      [since, stamp(), INVALID_HIDE_SCORE]
    )
  );
  return rankByDiscount(rows, clamped);
}

export async function rankLowestPrices(limit = 20): Promise<RankedLowPrice[]> {
  // 只夹住返回条数；候选集不能设 SQL LIMIT，否则按库内价或 id 截断会漏掉真正最低价。
  // 筛选条件来自 lowPriceCandidatePredicate，cron 与页面共用，避免两处榜单漂移。
  const clamped = Math.min(Math.max(1, Math.floor(Number(limit) || 0)), 50);
  const since = stampMinutesAgo(1440);
  const bucket = since.slice(0, 16);
  const rows = await cached(`low-price:24h:${bucket}`, 60_000, () =>
    all<
      LowPriceCandidate & { channel_prefix: string; channel_color: string; channel_name: string }
    >(
      `SELECT p.id, p.title, p.content, p.coupon, p.price, p.price_flag, p.published_at,
              c.prefix AS channel_prefix, c.color AS channel_color, c.name AS channel_name
       FROM posts p JOIN channels c ON c.id = p.channel_id
       WHERE ${lowPriceCandidatePredicate("p")}
       ORDER BY p.id DESC`,
      [since, stamp(), INVALID_HIDE_SCORE]
    )
  );
  return rankLowestPricesPure(rows, clamped);
}

/** 进行中活动详情（/huodong/:id 与活动元数据共用）：与 getActivitiesWithState 同时间口径 */
export async function getActivityById(id: number): Promise<Activity | undefined> {
  if (!Number.isSafeInteger(id) || id <= 0) return undefined;
  const now = stampMinutesAgo(0);
  return one<Activity>(
    `SELECT * FROM activities WHERE id = ? AND is_active = 1 AND start_at <= ? AND end_at >= ? LIMIT 1`,
    [id, now, now]
  );
}

/** sitemap / 活动页专用的进行中活动清单：复用 30s 缓存与渲染时 now 过滤，绝不返回过期活动 */
export async function getLiveActivitiesForSeo(): Promise<Activity[]> {
  return (await getActivitiesWithState()).live;
}

/**
 * 站内搜索扩展：已发布评论（正文/作者）与进行中活动（标题/正文/口令/平台）。
 * 关键词上限与 listPosts 的 q 截断口径一致；不依赖 posts_fts，不新增表。
 */
export async function searchCommentsAndActivities(
  q: string,
  limit = 20
): Promise<{
  comments: {
    id: number;
    post_id: number;
    author: string;
    content: string;
    created_at: string;
    post_title: string;
  }[];
  activities: Activity[];
}> {
  const trimmed = String(q ?? "").trim();
  if (!trimmed || trimmed.length > 40) return { comments: [], activities: [] };
  const term = escapeLike(q.trim().slice(0, 40));
  const like = `%${term}%`;
  const rowLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 20)), 100);
  const now = stampMinutesAgo(0);
  const [comments, activities] = await Promise.all([
    all<{
      id: number;
      post_id: number;
      author: string;
      content: string;
      created_at: string;
      post_title: string;
    }>(
      `SELECT cm.id, cm.post_id, cm.author, cm.content, cm.created_at, p.title AS post_title
       FROM comments cm JOIN posts p ON p.id = cm.post_id
       WHERE cm.status = 'published' AND p.status = 'published'
         AND (cm.content LIKE ? ESCAPE '\\' OR cm.author LIKE ? ESCAPE '\\')
       ORDER BY cm.created_at DESC, cm.id DESC LIMIT ?`,
      [like, like, rowLimit]
    ),
    all<Activity>(
      `SELECT * FROM activities
       WHERE is_active = 1 AND start_at <= ? AND end_at >= ?
         AND (title LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\'
           OR code LIKE ? ESCAPE '\\' OR platform LIKE ? ESCAPE '\\')
       ORDER BY id ASC LIMIT ?`,
      [now, now, like, like, like, like, rowLimit]
    ),
  ]);
  return { comments, activities };
}
