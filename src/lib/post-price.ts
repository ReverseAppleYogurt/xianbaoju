/**
 * 价格可信度判定（纯函数，零依赖，便于单测与回填脚本复用）。
 *
 * 背景（2026-11-24 生产实测）：`SELECT price FROM posts` 有 74 条 > 10000 元，
 * 最大 811293.33——原文是「RAB 睿坡 Electron Pro ... QDB-811293.33元包邮」，
 * `extractPrice()` 把货号当成了价格。这类值会把「价格从低到高」排序首位占满。
 *
 * 设计取舍：
 * - **不改写价格数值**，只打标记。线上价格是采集结果，静默改写会让「原价/到手价」失焦；
 *   是否隐藏、是否排除排序，由展示层按标记决定（下一批次）。
 * - 只做两类判断：`high`（真高价商品，如车/表/整箱）与 `suspect`（疑似货号误解析）。
 *   宁可漏标也不误杀正常好价——这是本项目「宁可漏，不可错」的一贯口径。
 */

export type PriceFlag = "" | "high" | "suspect";

/** 超过这个值只可能是高端商品，正常日用线报不会出现 */
export const HIGH_PRICE = 10_000;
/** 超过这个值几乎必然是货号/型号误解析（实测最大 811293.33 即此类） */
export const ABSURD_PRICE = 100_000;

/**
 * 十万级以上的**真实**高价品类白名单：汽车、房产、名表、金条、整箱囤货等。
 * 命中即视为 `high`，不再按「离谱金额」判 suspect——否则沃尔沃 391900、劳力士 121859
 * 这类真实价格会被误伤（线上确实存在）。
 */
const HIGH_VALUE_RE =
  /(车|SUV|MPV|房|别墅|表|腕表|劳力士|欧米茄|百达翡丽|卡地亚|金条|金饰|黄金|铂金|钻|整箱|吨|显卡|相机|镜头|无人机|钢琴)/i;

/**
 * 从标题里抽出「字母-数字」形态的货号/型号金额（如 QDB-811293.33、HC083103 不算）。
 * 只取连字符后紧邻的数字串，避免把「拍2件」「500ml」当货号。
 */
export function skuAmounts(title: string): number[] {
  const out: number[] = [];
  const re = /[A-Za-z][-_](\d{3,}(?:\.\d{1,2})?)/g;
  for (const m of String(title ?? "").matchAll(re)) {
    const value = Number(m[1]);
    if (Number.isFinite(value) && value > 0) out.push(value);
  }
  return out;
}

/**
 * 判定一个已解析出的价格是否可信。
 *
 * @param price 解析后的价格（元）
 * @param title 标题（用于识别货号上下文）
 */
export function flagForPrice(price: number | null | undefined, title = ""): PriceFlag {
  if (price === null || price === undefined) return "";
  if (!Number.isFinite(price) || price <= 0) return "";

  // 标题里存在与价格数值相等的「型号-数字」串 → 基本可以确定是货号
  const sku = skuAmounts(title);
  if (sku.some((value) => Math.abs(value - price) < 0.005)) return "suspect";

  // 高价品类（车/房/表/金条/整箱…）先放行，避免把真实价格误判成脏数据
  const highValue = HIGH_VALUE_RE.test(title);
  if (price >= HIGH_PRICE && highValue) return "high";

  // 离谱金额且不属于高价品类：视为解析错误
  if (price > ABSURD_PRICE) return "suspect";

  // 万元级以上：真商品（车/表/整箱/家电），标记但不否定
  if (price >= HIGH_PRICE) return "high";

  return "";
}

/** 对外的一次性结果，便于日志与回填报告使用 */
export type PriceVerdict = { price: number | null; flag: PriceFlag; reason: string };

export function judgePrice(price: number | null | undefined, title = ""): PriceVerdict {
  const flag = flagForPrice(price, title);
  const value = price === null || price === undefined || !Number.isFinite(price) ? null : price;
  const reason =
    flag === "suspect"
      ? "疑似货号/型号或离谱金额"
      : flag === "high"
        ? "万元级以上高端商品"
        : value === null
          ? "无有效价格"
          : "正常";
  return { price: value, flag, reason };
}
