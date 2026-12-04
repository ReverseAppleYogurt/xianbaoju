// 只认「原价标签 + 明确到手价」成对出现的记录：库内 price 经常就是原价，猜价会直接产出假折扣。
export type DiscountCandidate = {
  id: number;
  title: string;
  content: string;
  coupon: string;
  price: number | null;
  price_flag?: string;
  published_at: string;
};

export type DealInfo = {
  originalPrice: number;
  finalPrice: number;
  ratio: number;
  percent: number;
  source: string;
};

export type RankedDeal = DiscountCandidate & DealInfo;

// 金额后面再跟数字/分隔符就说明匹配被截断了，宁可丢弃也不取半个价格。
const AMOUNT = "(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\\.[0-9]{1,2})?(?![0-9.,])";
const ORIGINAL_RE = new RegExp(
  `(?:原价|市场价|日常价|专柜价|划线价|吊牌价)\\s*[¥￥]?\\s*(${AMOUNT})`
);
const FINAL_RE = new RegExp(`(?:到手|券后|实付|折后)\\s*(?:[¥￥]\\s*)?(${AMOUNT})`);

function toAmount(raw: string | undefined): number | null {
  if (!raw) return null;
  const value = Number(raw.replace(/,/g, ""));
  return Number.isFinite(value) && value > 0 ? value : null;
}

// 拿不准就返回 null：假折扣一旦进榜，比少一条更伤用户信任。
export function parseDiscount(row: DiscountCandidate): DealInfo | null {
  if (!row || typeof row !== "object") return null;

  const title = typeof row.title === "string" ? row.title : "";
  // 正文后段常混着推荐位和历史活动，拿那里的价格会串到别的商品上。
  const content = typeof row.content === "string" ? row.content.slice(0, 4000) : "";

  const titleOriginal = ORIGINAL_RE.exec(title);
  const originalMatch = titleOriginal ?? ORIGINAL_RE.exec(content);
  if (!originalMatch) return null;
  const originalPrice = toAmount(originalMatch[1]);
  if (originalPrice === null) return null;
  const originalSource = titleOriginal ? "title" : "content";

  const titleFinal = FINAL_RE.exec(title);
  const explicitMatch = titleFinal ?? FINAL_RE.exec(content);
  if (explicitMatch) {
    // 文本里写了到手价却解析不出正数，说明这条数据本身冲突，不能退回去用库内价凑数。
    const explicitPrice = toAmount(explicitMatch[1]);
    if (explicitPrice === null) return null;
    return buildInfo(originalPrice, explicitPrice, originalSource, "explicit");
  }

  // suspect 是库内价的不可信标记；文本已给明确到手价时不受它影响。
  if (row.price_flag === "suspect") return null;
  if (typeof row.price !== "number" || !Number.isFinite(row.price) || row.price <= 0) return null;
  // 库内 price 常等于原价，这一挡能拦住「零折扣」混进榜单。
  if (row.price >= originalPrice) return null;

  return buildInfo(originalPrice, row.price, originalSource, "db_price");
}

function buildInfo(
  originalPrice: number,
  finalPrice: number,
  originalSource: string,
  finalSource: string
): DealInfo | null {
  if (!(finalPrice > 0) || !(finalPrice < originalPrice)) return null;
  if (originalPrice - finalPrice < 1) return null;
  const ratio = (originalPrice - finalPrice) / originalPrice;
  // 降幅超过九成通常是填错价或赠品，不进榜单。
  if (!(ratio > 0 && ratio <= 0.9)) return null;
  return {
    originalPrice,
    finalPrice,
    ratio,
    percent: Math.round(ratio * 1000) / 10,
    source: `${originalSource}/${finalSource}`,
  };
}

/** 纯函数：页面与 cron 共用同一口径，不碰 db/cache 才能保证结果可复现。 */
export function rankByDiscount(rows: DiscountCandidate[], limit = 20): RankedDeal[] {
  if (!Array.isArray(rows)) return [];
  const ranked: RankedDeal[] = [];
  for (const row of rows) {
    const info = parseDiscount(row);
    if (info) ranked.push({ ...row, ...info });
  }

  ranked.sort((a, b) => {
    if (a.ratio !== b.ratio) return b.ratio - a.ratio;
    // 同力度时新发布的更值得展示；id 兜底让排序结果稳定。
    if (a.published_at !== b.published_at) return a.published_at > b.published_at ? -1 : 1;
    return b.id - a.id;
  });

  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  return ranked.slice(0, max);
}
