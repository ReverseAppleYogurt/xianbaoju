/**
 * 列表筛选参数的解析与序列化。
 *
 * 交互设计：筛选状态全部放在 URL query 里，页面仍是 Server Component 直出，
 * 表单是无 JS 的 GET，因此链接可分享、可收藏、翻页不丢条件，搜索引擎也不会
 * 看到需要执行脚本才有内容的空壳。这里保持纯函数，便于单测覆盖边界值。
 */
import { normalizeCategory } from "./post-categories.ts";

export type PostFilters = {
  category: string;
  platform: string;
  minPrice: number | null;
  maxPrice: number | null;
  /** YYYY-MM-DD（站点时区），空串 = 不限制；含首尾整天，解析时已校验真实日历日期 */
  dateFrom: string;
  dateTo: string;
  coupon: boolean;
  hideAds: boolean;
  showExpired: boolean;
  hideDuplicates: boolean;
  sort: "latest" | "priceAsc" | "priceDesc";
};

export const EMPTY_FILTERS: PostFilters = Object.freeze({
  category: "",
  platform: "",
  minPrice: null,
  maxPrice: null,
  dateFrom: "",
  dateTo: "",
  coupon: false,
  hideAds: false,
  showExpired: false,
  hideDuplicates: false,
  sort: "latest",
});

/**
 * 频道 RSS 的 listPosts 参数（单一真值，供单测锁定口径）。
 * 与全站 RSS 同口径：hideAds 必须下推到 SQL 的 `p.is_ad = 0`，先过滤再取 30 条；
 * 不能「先取 30 条再在内存里过滤」（那样输出不足 30 条且 total 口径不一致）。
 * 放在 lib 而不是 route.ts：Next.js Route 文件不允许导出非路由符号（next build 会报错）。
 */
export function channelRssFeedOptions(slug: string) {
  return {
    slug,
    pageSize: 30,
    filters: { ...EMPTY_FILTERS, hideAds: true },
  };
}

const MAX_PRICE = 1_000_000;
/** 与 getPlatforms() 的口径必须一致，否则真实平台名会被截断到永远筛不中 */
export const MAX_PLATFORM = 60;

type RawParams = Record<string, string | string[] | undefined>;

function first(raw: RawParams, key: string): string {
  const value = raw[key];
  if (Array.isArray(value)) return value[0] ?? "";
  return typeof value === "string" ? value : "";
}

/** 非法/负数一律按「不限制」；超上限封顶，但不做四舍五入，避免 0.001 被舍成 0 */
function price(raw: string): number | null {
  if (!raw.trim()) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.min(value, MAX_PRICE);
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * 只接受真实的 YYYY-MM-DD 日历日期：Date 会把 2026-02-31 静默归一化成 03-03，
 * 这里逐个字段校验，非法一律按「不限制」而不是把一个错日期下推成 SQL 条件。
 */
function dateOnly(raw: string): string {
  const value = raw.trim();
  const m = DATE_RE.exec(value);
  if (!m) return "";
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return "";
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && leap ? 29 : DAYS_IN_MONTH[month - 1];
  if (day > maxDay) return "";
  return value;
}

export function parsePostFilters(raw: RawParams): PostFilters {
  const platform = first(raw, "platform")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, MAX_PLATFORM);

  let minPrice = price(first(raw, "minPrice"));
  let maxPrice = price(first(raw, "maxPrice"));
  // 用户把下限填得比上限大时交换，而不是返回空结果让人以为没数据
  if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) {
    [minPrice, maxPrice] = [maxPrice, minPrice];
  }

  let dateFrom = dateOnly(first(raw, "dateFrom"));
  let dateTo = dateOnly(first(raw, "dateTo"));
  // 与价格区间同口径：起止填反时交换，而不是返回空结果让人以为没数据
  if (dateFrom !== "" && dateTo !== "" && dateFrom > dateTo) {
    [dateFrom, dateTo] = [dateTo, dateFrom];
  }

  const sort = first(raw, "sort");
  return {
    category: normalizeCategory(first(raw, "category")),
    platform,
    minPrice,
    maxPrice,
    dateFrom,
    dateTo,
    coupon: first(raw, "coupon") === "1",
    hideAds: first(raw, "hideAds") === "1",
    showExpired: first(raw, "showExpired") === "1",
    hideDuplicates: first(raw, "hideDuplicates") === "1",
    // 白名单：非法/缺省一律 latest；first() 天然兼容 string[]
    sort: sort === "priceAsc" || sort === "priceDesc" ? sort : "latest",
  };
}

export function hasPostFilters(filters: PostFilters): boolean {
  return (
    filters.category !== "" ||
    filters.platform !== "" ||
    filters.minPrice !== null ||
    filters.maxPrice !== null ||
    filters.dateFrom !== "" ||
    filters.dateTo !== "" ||
    filters.coupon ||
    filters.hideAds ||
    filters.showExpired ||
    filters.hideDuplicates ||
    filters.sort !== "latest"
  );
}

/** 生成可拼进分页 base 的 query（不含 page，分页组件自己管） */
export function postFilterQuery(filters: PostFilters, q?: string): string {
  const params = new URLSearchParams();
  if (q) params.set("q", q);
  if (filters.category) params.set("category", filters.category);
  if (filters.platform) params.set("platform", filters.platform);
  if (filters.minPrice !== null) params.set("minPrice", String(filters.minPrice));
  if (filters.maxPrice !== null) params.set("maxPrice", String(filters.maxPrice));
  if (filters.dateFrom) params.set("dateFrom", filters.dateFrom);
  if (filters.dateTo) params.set("dateTo", filters.dateTo);
  if (filters.coupon) params.set("coupon", "1");
  if (filters.hideAds) params.set("hideAds", "1");
  if (filters.showExpired) params.set("showExpired", "1");
  if (filters.hideDuplicates) params.set("hideDuplicates", "1");
  if (filters.sort !== "latest") params.set("sort", filters.sort);
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** 缓存键必须包含全部筛选维度，否则不同条件会命中同一份列表 */
export function postFilterCacheKey(filters: PostFilters): string {
  return `${filters.category}:${filters.platform}:${filters.minPrice ?? ""}:${filters.maxPrice ?? ""}:${filters.dateFrom}:${filters.dateTo}:${filters.coupon ? 1 : 0}:${filters.hideAds ? 1 : 0}:${filters.sort}:${filters.showExpired ? 1 : 0}:${filters.hideDuplicates ? 1 : 0}`;
}
