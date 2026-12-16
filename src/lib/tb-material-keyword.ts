/**
 * 频道页「相关好物 · 广告」的固定品类词映射。
 *
 * 为什么不用用户搜索词 / 频道 slug：
 * - 搜索页 q 是用户原文，直传物料接口有滥用面（无限词量打 TOP 接口、敏感词导流），
 *   且隐私政策声明搜索词不用于广告画像；
 * - 频道 slug 是来源名（xianbaoku / weibo-search …）而非品类语义，不能稳定映射。
 * 这里只接受 post-categories.ts 的白名单品类 key，输出固定推广词；
 * 频道 slug 只用于在下方静态表里挑选一个固定品类键（原始 slug 绝不进物料接口）。
 * 未命中返回空字符串 / null，调用方据此不渲染广告位（零请求）。
 */
import { normalizeCategory } from "./post-categories.ts";

const CATEGORY_KEYWORDS: Record<string, string> = {
  food: "零食",
  baby: "母婴用品",
  appliance: "小家电",
  digital: "数码配件",
  home: "家居收纳",
  beauty: "美妆护肤",
};

/**
 * 频道 slug → 白名单品类（全部静态写死）。
 * 依据 src/lib/defaults.ts / seed.ts 中各频道描述归纳：只决定「展示哪一组固定推广词」，
 * 原始 slug 与用户输入都不会出现在物料请求参数里。
 */
const CHANNEL_CATEGORIES: Record<string, string> = {
  // defaults.ts EXTRA_CHANNELS
  xianbaoku: "home", // 公开线报站聚合源（综合日用）
  sspai: "digital", // 少数派：效率工具与数字生活
  "weibo-search": "home", // 微博搜索「线报」：综合
  wudi: "home", // 综合线报博主，整点活动与口令
  youhui: "food", // 日用百货与零食好价
  tianya: "home", // 猫超与京东日用囤货
  yaorao: "beauty", // 美妆与个护好价
  baigei: "home", // 白给/试用与免费申领
  guangmang: "food", // 食品与日用居多
  xindruila: "baby", // 母婴与家清品类好价
  maokuai: "home", // 限时券与闪购活动
  // seed.ts CHANNELS
  zhuanke: "home", // 任务、返现、银行活动
  peiqi: "home", // 红包活动与整点口令
  yaya: "home", // 日用好价为主
  pipi: "food", // 生鲜水果与百亿补贴
  "douban-mai": "home", // 买组作业，券叠加
  "douban-pin": "home", // 拼单与拼组凑单
  haoxin: "home", // 活动类偏多
  baijia: "beauty", // 美妆服饰好价
  gaibang: "home", // 白嫖与小额红包
  baicai: "home", // 民生刚需，纸品粮油为主
  mogui: "appliance", // 大额券与国补，适合家电数码
  jiang: "home", // 红包与签到类
  xixi: "home", // 拼多多机器人线报
  xiaodigu: "home", // 杂项线报与会员权益
};

/** 未指定品类 / 未知频道的默认投放组（固定白名单品类，不接受外部输入）。 */
export const DEFAULT_MATERIAL_CATEGORY = "home";

/** 物料位的一组「固定品类键 + 固定推广词」。 */
export type MaterialSlot = {
  category: string;
  keyword: string;
};

/** 固定品类 → 固定推广词；未知品类返回空串（不发起任何物料请求）。 */
export function materialKeywordForCategory(category: string | undefined | null): string {
  if (typeof category !== "string") return "";
  const key = category.trim().toLowerCase();
  return Object.hasOwn(CATEGORY_KEYWORDS, key) ? CATEGORY_KEYWORDS[key] : "";
}

/**
 * 白名单品类 → 物料位；未知/空白/非字符串一律返回 null。
 * 返回的 category 是规范化后的白名单键，可被 normalizeCategory 接受并参与 token 归因。
 */
export function materialSlotForCategory(category: string | undefined | null): MaterialSlot | null {
  if (typeof category !== "string") return null;
  const key = normalizeCategory(category.trim().toLowerCase());
  const keyword = materialKeywordForCategory(category);
  if (!key || !keyword) return null;
  return { category: key, keyword };
}

/** 默认物料位：固定返回 home 的白名单品类与推广词（每次返回新对象，防调用方误改）。 */
export function defaultMaterialSlot(): MaterialSlot {
  const slot = materialSlotForCategory(DEFAULT_MATERIAL_CATEGORY);
  // DEFAULT_MATERIAL_CATEGORY 在静态白名单内，兜底分支只用于类型收窄。
  if (slot) return slot;
  return { category: DEFAULT_MATERIAL_CATEGORY, keyword: "" };
}

/**
 * 频道页物料位：优先使用合法 category 筛选，其次查静态 slug → 品类映射，最后回退默认品类。
 * 注意：slug 只在静态表里查键，原始 slug 与用户词绝不进物料接口；
 * 返回的 category 必为 normalizeCategory 接受的白名单键（用于 /link token 归因）。
 */
export function materialSlotForChannel(
  slug: string | undefined | null,
  category?: string | undefined | null
): MaterialSlot {
  const direct = materialSlotForCategory(category);
  if (direct) return direct;

  const slugKey = typeof slug === "string" ? slug.trim().toLowerCase() : "";
  if (slugKey && Object.hasOwn(CHANNEL_CATEGORIES, slugKey)) {
    const mapped = materialSlotForCategory(CHANNEL_CATEGORIES[slugKey]);
    if (mapped) return mapped;
  }
  return defaultMaterialSlot();
}
