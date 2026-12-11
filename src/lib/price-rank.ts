import { parseDiscount } from "./discount.ts";

export type LowPriceCandidate = {
  id: number;
  title: string;
  content: string;
  coupon: string;
  price: number | null;
  price_flag?: string;
  published_at: string;
};

export type RankedLowPrice = LowPriceCandidate & {
  finalPrice: number;
  originalPrice: number | null;
  percent: number | null;
};

/**
 * 页面与 cron 必须筛同一批候选；只返回 WHERE 片段，调用方各自决定 SELECT/JOIN。
 * 不能在候选集上设 SQL LIMIT：到手价要解析文本后才能比较，按库内价或 id 截断都会漏掉真正最低价。
 */
export function lowPriceCandidatePredicate(alias = ""): string {
  const p = alias ? `${alias}.` : "";
  return [
    `${p}status = 'published'`,
    `${p}published_at >= ?`,
    `(${p}expires_at = '' OR ${p}expiry_confidence <> 2 OR ${p}expires_at > ?)`,
    `${p}invalid_score < ?`,
    `${p}price > 0`,
    `${p}price_flag <> 'suspect'`,
  ].join("\n           AND ");
}

/** 纯函数：cron 与页面必须共用同一套过滤与排序，否则两处榜单会悄悄漂移。 */
export function rankLowestPrices(rows: LowPriceCandidate[], limit = 20): RankedLowPrice[] {
  if (!Array.isArray(rows)) return [];

  const ranked: RankedLowPrice[] = [];
  for (const row of rows) {
    // 脏数据可能连对象都不是；让坏行退榜，而不是把整轮定时任务打挂。
    if (!row || typeof row !== "object") continue;
    // price 只是有效性闸门：库内常见它就是原价，真正的券后价要靠 parseDiscount 从文本里取。
    if (
      typeof row.price !== "number" ||
      !Number.isFinite(row.price) ||
      row.price <= 0 ||
      row.price_flag === "suspect"
    ) {
      continue;
    }

    const info = parseDiscount(row);
    ranked.push({
      ...row,
      finalPrice: info ? info.finalPrice : row.price,
      originalPrice: info ? info.originalPrice : null,
      percent: info ? info.percent : null,
    });
  }

  ranked.sort((a, b) => {
    if (a.finalPrice !== b.finalPrice) return a.finalPrice - b.finalPrice;
    // 同价时优先展示力度大的；没解析出原价只是信息缺失，不是淘汰理由。
    if (a.percent !== b.percent) {
      if (a.percent === null) return 1;
      if (b.percent === null) return -1;
      return b.percent - a.percent;
    }
    if (a.published_at !== b.published_at) return a.published_at > b.published_at ? -1 : 1;
    return b.id - a.id;
  });

  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  return ranked.slice(0, max);
}

/** 日报选品输入：候选可带「可结算推广链」id（post_links.id，provider 非空且未失效） */
export type LowPriceDigestRow = LowPriceCandidate & { affiliate_link_id?: number | null };

/**
 * 外发渠道（QQ 日报）的选品：必须是「已成功转链」的候选，否则群友点开也拿不到佣金。
 * 调用方先按到手价排好序，这里只按顺序取第一条带有效推广链 id 的，不重排、不改页面口径。
 */
export function pickDigestTarget<T extends object>(
  ranked: readonly T[]
): { post: T & { affiliate_link_id?: number | null }; linkId: number } | null {
  if (!Array.isArray(ranked)) return null;
  for (const post of ranked) {
    if (!post || typeof post !== "object") continue;
    const linkId = Number((post as { affiliate_link_id?: unknown }).affiliate_link_id);
    if (Number.isSafeInteger(linkId) && linkId > 0) {
      return { post: post as T & { affiliate_link_id?: number | null }, linkId };
    }
  }
  return null;
}
