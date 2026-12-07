/**
 * 频道页「相关好物 · 广告」的固定品类词映射。
 *
 * 为什么不用用户搜索词 / 频道 slug：
 * - 搜索页 q 是用户原文，直传物料接口有滥用面（无限词量打 TOP 接口、敏感词导流），
 *   且隐私政策声明搜索词不用于广告画像；
 * - 频道 slug 是来源名（xianbaoku / weibo-search …）而非品类语义，不能稳定映射。
 * 这里只接受 post-categories.ts 的白名单品类 key，输出固定推广词；
 * 未命中返回空字符串，调用方据此不渲染广告位（零请求）。
 */
const CATEGORY_KEYWORDS: Record<string, string> = {
  food: "零食",
  baby: "母婴用品",
  appliance: "小家电",
  digital: "数码配件",
  home: "家居收纳",
  beauty: "美妆护肤",
};

/** 固定品类 → 固定推广词；未知品类返回空串（不发起任何物料请求）。 */
export function materialKeywordForCategory(category: string | undefined | null): string {
  if (typeof category !== "string") return "";
  const key = category.trim().toLowerCase();
  return CATEGORY_KEYWORDS[key] ?? "";
}
