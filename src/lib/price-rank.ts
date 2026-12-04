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
