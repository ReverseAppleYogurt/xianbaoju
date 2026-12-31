/**
 * 淘宝 / 京东 / 拼多多 官方联盟榜单 → 本站「官方热榜」线报。
 *
 * 数据来源（2026-12-31 生产网关实测可用，见 artifacts/official-rank-20261231/probe*-out.json）：
 * - 京东：jd.union.open.goods.jingfen.query（eliteId=129 高佣金榜单，按 commissionShare 降序），
 *   逐条用 jd.union.open.promotion.common.get（sceneId 取 config.sceneId，默认 1；subUnionId=official_rank
 *   归因位，只传 pid 会 2001215）把 materialUrl（jingfen 详情页）转成
 *   我方 union-click.jd.com 推广链。
 * - 淘宝：taobao.tbk.dg.material.optional.upgrade（关键词物料搜索，返回 publish_info.income_rate /
 *   income_info.commission_amount / coupon_share_url / click_url；网关 sort 实测不生效，本地按佣金比例排序）。
 * - 拼多多：pdd.ddk.goods.recommend.get（channel_type=2 实时热销榜，pid + custom_parameters），
 *   取 goods_sign 逐个调 pdd.ddk.goods.promotion.url.generate 生成我方 mobile.yangkeduo.com 推广链。
 *
 * 本模块只做「纯解析 + 选取 + 取链 + 文案」，不碰 DB；网关配置由调用方注入
 * （readOfficialRankConfigs / tbKeywords 会读 process.env），便于单测离线复放真实响应；入库与节流在 official-rank-publish.ts。
 * 安全红线：网关地址/密钥只来自既有 read*UnionConfig；日志与错误文案绝不回显密钥、签名、
 * 完整推广链接；推广链必须 https 且过白名单域名校验。
 */
import crypto from "node:crypto";

import { allowedExternalUrl } from "./allowlist.ts";
import { normalize } from "./dedupe.ts";
import { stamp } from "./format.ts";
import {
  buildPromotionParams,
  formatJdTimestamp,
  parseClickUrl,
  readJdUnionConfig,
  signParams,
  type JdUnionConfig,
} from "./jd-union.ts";
import {
  buildPddCustomParameters,
  buildPddParams,
  readPddUnionConfig,
  type PddUnionConfig,
} from "./pdd-union.ts";
import {
  formatTopTimestamp,
  readTbUnionConfig,
  signTopParams,
  type TbUnionConfig,
} from "./tb-union.ts";

export type OfficialPlatform = "jd" | "tb" | "pdd";

export const OFFICIAL_RANK_CHANNEL_SLUG = "official-rank";
export const OFFICIAL_RANK_SOURCE_NAME = "线报局 · 官方热榜";
export const OFFICIAL_RANK_TOP_N = 3;
export const OFFICIAL_RANK_TTL_HOURS = 24;
/** 相似标题兜底窗口：与 TTL 同值但语义独立（24h 内同款只发一条，2026-12-31 用户指令） */
export const OFFICIAL_RANK_DEDUPE_HOURS = 24;
export const OFFICIAL_RANK_TITLE_MAX = 120;

const PLATFORM_NAMES: Record<OfficialPlatform, string> = {
  jd: "京东",
  tb: "淘宝",
  pdd: "拼多多",
};

const JD_OFFICIAL_ELITE = 129;
/**
 * 京东转链归因位：promotion.common.get 只传 pid 实测业务码 2001215
 * 「pid的第一段与您的unionId不能相同」，必须走 subUnionId（与 ingest 的 post_<id> 同路）。
 */
export const JD_OFFICIAL_SUB_UNION_ID = "official_rank";
export const JD_OFFICIAL_LIST_NAME = "京东热销榜";
export const TB_OFFICIAL_LIST_NAME = "淘宝热销精选";
export const PDD_OFFICIAL_LIST_NAME = "拼多多热销榜";
export const TB_OFFICIAL_DEFAULT_KEYWORDS = ["纸巾", "洗衣液", "零食", "牛奶"] as const;

const MAX_CANDIDATES_TO_LINK = 4;
const DEFAULT_FETCH_TIMEOUT_MS = 4_000;
const TB_KEYWORD_DELAY_MS = 600;

/** 入榜商品（已带我方推广链），rank 为同平台内 1..TOP_N */
export type OfficialRankItem = {
  platform: OfficialPlatform;
  provider: OfficialPlatform;
  rank: number;
  listName: string;
  key: string;
  title: string;
  price: number | null;
  couponPrice: number | null;
  commissionRate: number | null;
  commissionAmount: number | null;
  image: string;
  productUrl: string;
  promoUrl: string;
  shopName: string;
  salesTip: string;
};

export type CollectOptions = {
  fetchImpl?: typeof fetch | undefined;
  nowMs?: number | undefined;
  fetchTimeoutMs?: number | undefined;
  /** 淘宝关键词列表；缺省读 OFFICIAL_RANK_TB_KEYWORDS（逗号分隔）或内置默认 */
  keywords?: readonly string[] | undefined;
  /** 淘宝多关键词请求间隔毫秒（默认 600，满足 TB_UNION_QPS 默认 2；测试可传 0） */
  delayMs?: number | undefined;
};

/* ---------------- 通用解析工具 ---------------- */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function num(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function str(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" ? value.trim() : "";
}

/** 协议相对 `//host/path` 补 https；京东 materialUrl 实测为无协议裸域名 `jingfen.jd.com/...`；只接受 https 且无 userinfo */
function normalizeHttps(raw: unknown): string {
  const value = str(raw);
  if (!value) return "";
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(value);
  const candidate = value.startsWith("//")
    ? `https:${value}`
    : hasScheme
      ? value
      : `https://${value}`;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:" || url.username || url.password) return "";
    return url.href;
  } catch {
    return "";
  }
}

function safeHostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** 推广链统一校验：https + 无 userinfo + 端口默认 + 白名单域名（/go 同口径） */
function validatePromoUrl(raw: string): string | null {
  const value = normalizeHttps(raw);
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.port && url.port !== "443") return null;
    if (!allowedExternalUrl(value)) return null;
    return value;
  } catch {
    return null;
  }
}

function cleanInlineText(raw: string): string {
  return raw
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function safeNum(value: number | null): number {
  return value !== null && Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

/**
 * 按佣金比例降序选前 N 条（同比例再按佣金金额、价格降序）。
 * 没有佣金比例/金额的脏数据排到最后；负值一律过滤。
 */
export function selectOfficialRank<
  T extends {
    commissionRate: number | null;
    commissionAmount: number | null;
    price: number | null;
  },
>(items: readonly T[], limit = OFFICIAL_RANK_TOP_N): T[] {
  const want = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  if (!want) return [];
  const valid = items.filter(
    (item) =>
      (item.commissionRate === null || item.commissionRate >= 0) &&
      (item.commissionAmount === null || item.commissionAmount >= 0) &&
      (item.price === null || item.price >= 0)
  );
  return [...valid]
    .sort(
      (a, b) =>
        safeNum(b.commissionRate) - safeNum(a.commissionRate) ||
        safeNum(b.commissionAmount) - safeNum(a.commissionAmount) ||
        safeNum(b.price) - safeNum(a.price)
    )
    .slice(0, want);
}

/** 中文按码点截断，超长补 …（控制字符与 HTML 标签由 cleanInlineText 清理） */
export function truncateCodePoints(raw: string, max: number): string {
  const chars = Array.from(raw);
  if (chars.length <= max) return raw;
  if (max <= 1) return chars.slice(0, Math.max(0, max)).join("");
  return `${chars.slice(0, max - 1).join("")}…`;
}

export function officialRankDateKey(ms: number = Date.now()): string {
  return new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10).replace(/-/g, "");
}

/**
 * 商品稳定键：指纹与去重的依据。
 * - 拼多多 goodsId 联盟返回稳定，直接用；
 * - 京东 itemId 每批漂移、materialUrl 是每次变化的 jingfen 详情页（淘宝 uland e= 参数同理），
 *   改用「归一化标题（截 80 码点）+ 价格」保证同一商品跨批次键稳定。
 */
export function officialRankStableKey(
  item: Pick<OfficialRankItem, "platform" | "key" | "title" | "price">
): string {
  if (item.platform === "pdd" && item.key) return `pdd:${item.key}`;
  // 2026-12-31 用户指令：官方热榜自动内容去重（京东 itemId/转链 materialUrl 每批漂移，改用标题+价格）
  return `${item.platform}:title:${normalize(String(item.title)).slice(0, 80)}|price=${item.price ?? ""}`;
}

/** 指纹按「平台 + 东八区日期 + 商品稳定键（officialRankStableKey）」生成：同一天同一商品只发一条 */
export function buildOfficialRankFingerprint(
  platform: OfficialPlatform,
  key: string,
  nowMs: number = Date.now()
): string {
  const digest = crypto.createHash("sha1").update(key, "utf8").digest("hex").slice(0, 16);
  return `official-rank|${platform}|${officialRankDateKey(nowMs)}|${digest}`;
}

export function buildOfficialRankTitle(
  item: Pick<OfficialRankItem, "listName" | "rank" | "title">
): string {
  const prefix = `${item.listName}TOP${item.rank}｜`;
  const prefixLen = Array.from(prefix).length;
  const clean = cleanInlineText(item.title) || "官方榜单商品";
  const budget = Math.max(8, OFFICIAL_RANK_TITLE_MAX - prefixLen);
  const body = truncateCodePoints(clean, budget);
  return `${prefix}${body}`;
}

function formatMoney(value: number): string {
  return `¥${value.toFixed(2)}`;
}

export function buildOfficialRankContent(
  item: Pick<
    OfficialRankItem,
    | "platform"
    | "listName"
    | "rank"
    | "title"
    | "price"
    | "couponPrice"
    | "shopName"
    | "salesTip"
    | "promoUrl"
  >,
  opts: { nowMs?: number | undefined } = {}
): string {
  const platformName = PLATFORM_NAMES[item.platform];
  const lines: string[] = [];
  lines.push(cleanInlineText(item.title));
  lines.push("");
  lines.push(`${platformName}官方联盟榜单 · ${item.listName} · TOP${item.rank}`);
  const priceParts: string[] = [];
  if (item.price !== null && item.price >= 0) priceParts.push(`价格 ${formatMoney(item.price)}`);
  if (item.couponPrice !== null && item.couponPrice >= 0) {
    priceParts.push(`券后价 ${formatMoney(item.couponPrice)}`);
  }
  if (priceParts.length) lines.push(`价格：${priceParts.join("｜")}`);
  const extra: string[] = [];
  if (item.shopName) extra.push(`店铺：${cleanInlineText(item.shopName)}`);
  if (item.salesTip) extra.push(`销量：${cleanInlineText(item.salesTip)}`);
  if (extra.length) lines.push(extra.join("｜"));
  lines.push(
    `榜单数据来自${platformName}联盟官方接口，更新于 ${stamp(new Date(opts.nowMs ?? Date.now()))}`
  );
  // 2026-12-31 用户指令：推广链从 CTA-only 改为正文可见，末尾补「直达链接：」行
  lines.push(`直达链接：${item.promoUrl}`);
  return lines.join("\n");
}

/* ---------------- 京东 ---------------- */

type JdCandidate = {
  key: string;
  title: string;
  price: number | null;
  couponPrice: number | null;
  commissionRate: number | null;
  commissionAmount: number | null;
  image: string;
  materialUrl: string;
  productUrl: string;
  shopName: string;
  salesTip: string;
};

export type JdRankParseResult = {
  code: number | null;
  message: string;
  items: JdCandidate[];
};

export function buildJdJingfenParams(
  config: Pick<JdUnionConfig, "appKey" | "appSecret">,
  opts: {
    eliteId?: number | undefined;
    pageSize?: number | undefined;
    timestamp?: string | undefined;
    signer?: ((params: Record<string, string>, secret: string) => string) | undefined;
  } = {}
): Record<string, string> {
  const unsigned: Record<string, string> = {
    method: "jd.union.open.goods.jingfen.query",
    app_key: config.appKey,
    timestamp: opts.timestamp ?? formatJdTimestamp(Date.now()),
    format: "json",
    v: "1.0",
    sign_method: "md5",
    "360buy_param_json": JSON.stringify({
      goodsReq: {
        eliteId: opts.eliteId ?? JD_OFFICIAL_ELITE,
        pageIndex: 1,
        pageSize: opts.pageSize ?? 20,
        sortName: "commissionShare",
        sort: "desc",
      },
    }),
  };
  const signer = opts.signer ?? signParams;
  return { ...unsigned, sign: signer(unsigned, config.appSecret) };
}

export function parseJdOfficialRank(payload: unknown): JdRankParseResult {
  const root = asRecord(payload);
  if (!root) return { code: null, message: "响应不是 JSON 对象", items: [] };
  const wrapperKey = Object.keys(root).find((key) => /responce|response/i.test(key));
  const body = (wrapperKey ? asRecord(root[wrapperKey]) : null) ?? root;
  let queryResult: unknown = body.queryResult ?? body.query_result ?? null;
  if (typeof queryResult === "string") {
    try {
      queryResult = JSON.parse(queryResult) as unknown;
    } catch {
      queryResult = null;
    }
  }
  const record = asRecord(queryResult);
  if (!record) return { code: null, message: "missing queryResult", items: [] };
  const code = num(record.code);
  const message = str(record.message ?? record.msg);
  const data = Array.isArray(record.data) ? record.data : [];
  const items: JdCandidate[] = [];
  for (const entry of data) {
    const item = asRecord(entry);
    if (!item) continue;
    const title = cleanInlineText(str(item.skuName));
    const materialUrl = normalizeHttps(item.materialUrl);
    if (!title || !materialUrl) continue;
    const priceInfo = asRecord(item.priceInfo) ?? {};
    const commissionInfo = asRecord(item.commissionInfo) ?? {};
    const imageInfo = asRecord(item.imageInfo) ?? {};
    const imageList = Array.isArray(imageInfo.imageList) ? imageInfo.imageList : [];
    const firstImage = asRecord(imageList[0]);
    const image = normalizeHttps(firstImage?.url) || normalizeHttps(imageInfo.whiteImage) || "";
    const shopName = str(asRecord(item.shopInfo)?.shopName);
    const skuId = str(item.skuId);
    const key = str(item.itemId) || materialUrl;
    const price = num(priceInfo.lowestPrice) ?? num(priceInfo.price);
    const coupon = num(priceInfo.lowestCouponPrice);
    items.push({
      key,
      title,
      price,
      couponPrice: coupon !== null && coupon > 0 ? coupon : null,
      commissionRate: num(commissionInfo.commissionShare),
      commissionAmount: num(commissionInfo.commission),
      image,
      materialUrl,
      productUrl: skuId ? `https://item.jd.com/${encodeURIComponent(skuId)}.html` : materialUrl,
      shopName,
      salesTip: "",
    });
  }
  return { code, message, items };
}

export function parseJdPromotionClickUrl(payload: unknown): string | null {
  const text = JSON.stringify(payload ?? null);
  const click = parseClickUrl(text);
  if (!click) return null;
  const valid = validatePromoUrl(click);
  if (!valid) return null;
  try {
    const host = new URL(valid).hostname.toLowerCase();
    if (host !== "union-click.jd.com" && host !== "u.jd.com" && host !== "3.cn") return null;
  } catch {
    return null;
  }
  return valid;
}

export async function collectJdOfficialRank(
  config: JdUnionConfig,
  opts: CollectOptions = {}
): Promise<OfficialRankItem[]> {
  const nowMs = opts.nowMs ?? Date.now();
  const timestamp = formatJdTimestamp(nowMs);
  const payload = await postFormJson(
    config.apiUrl,
    buildJdJingfenParams(config, { timestamp, pageSize: 20 }),
    opts.fetchImpl,
    opts.fetchTimeoutMs ?? Math.max(config.timeoutMs || 0, DEFAULT_FETCH_TIMEOUT_MS)
  );
  const parsed = parseJdOfficialRank(payload);
  if (parsed.code !== 200) {
    throw new Error(
      `京东官方榜单返回 code=${parsed.code ?? "null"}：${parsed.message || "未知错误"}`.slice(
        0,
        160
      )
    );
  }
  const ranked = selectOfficialRank(parsed.items, MAX_CANDIDATES_TO_LINK);
  const out: OfficialRankItem[] = [];
  for (const candidate of ranked) {
    if (out.length >= OFFICIAL_RANK_TOP_N) break;
    let clickUrl: string | null = null;
    try {
      const promoPayload = await postFormJson(
        config.apiUrl,
        buildPromotionParams(config, candidate.materialUrl, {
          timestamp,
          subUnionId: JD_OFFICIAL_SUB_UNION_ID,
        }),
        opts.fetchImpl,
        opts.fetchTimeoutMs ?? Math.max(config.timeoutMs || 0, DEFAULT_FETCH_TIMEOUT_MS)
      );
      clickUrl = parseJdPromotionClickUrl(promoPayload);
    } catch {
      clickUrl = null;
    }
    if (!clickUrl) continue;
    out.push({
      platform: "jd",
      provider: "jd",
      rank: out.length + 1,
      listName: JD_OFFICIAL_LIST_NAME,
      key: candidate.key,
      title: candidate.title,
      price: candidate.price,
      couponPrice: candidate.couponPrice,
      commissionRate: candidate.commissionRate,
      commissionAmount: candidate.commissionAmount,
      image: candidate.image,
      productUrl: candidate.productUrl,
      promoUrl: clickUrl,
      shopName: candidate.shopName,
      salesTip: candidate.salesTip,
    });
  }
  return out;
}

/* ---------------- 淘宝 ---------------- */

type TbCandidate = {
  key: string;
  title: string;
  price: number | null;
  couponPrice: number | null;
  commissionRate: number | null;
  commissionAmount: number | null;
  image: string;
  productUrl: string;
  promoUrl: string;
  shopName: string;
  salesTip: string;
};

export type TbRankParseResult = {
  code: number | null;
  message: string;
  items: TbCandidate[];
};

export function buildTbOfficialParams(
  config: Pick<TbUnionConfig, "appKey" | "appSecret" | "adzoneId">,
  keyword: string,
  opts: {
    pageSize?: number | undefined;
    timestamp?: string | undefined;
    signer?: ((params: Record<string, string>, secret: string) => string) | undefined;
  } = {}
): Record<string, string> {
  const unsigned: Record<string, string> = {
    method: "taobao.tbk.dg.material.optional.upgrade",
    app_key: config.appKey,
    timestamp: opts.timestamp ?? formatTopTimestamp(Date.now()),
    format: "json",
    v: "2.0",
    sign_method: "md5",
    adzone_id: config.adzoneId,
    q: keyword,
    page_size: String(opts.pageSize ?? 20),
  };
  const signer = opts.signer ?? signTopParams;
  return { ...unsigned, sign: signer(unsigned, config.appSecret) };
}

function isTbPromoHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "taobao.com" || host.endsWith(".taobao.com") || host.endsWith(".tb.cn");
  } catch {
    return false;
  }
}

export function parseTbOfficialRank(payload: unknown): TbRankParseResult {
  const root = asRecord(payload);
  if (!root) return { code: null, message: "响应不是 JSON 对象", items: [] };
  const error = asRecord(root.error_response);
  if (error) {
    return {
      code: num(error.code) ?? num(error.error_code),
      message: str(error.sub_msg ?? error.msg ?? error.error_msg),
      items: [],
    };
  }
  const wrapperKey = Object.keys(root).find((key) => key.endsWith("_response"));
  const body = (wrapperKey ? asRecord(root[wrapperKey]) : null) ?? root;
  const bodyCode = num(body.code);
  if (bodyCode !== null && bodyCode !== 0 && bodyCode !== 200) {
    return {
      code: bodyCode,
      message: str(body.msg ?? body.message ?? body.sub_msg),
      items: [],
    };
  }
  const resultList = asRecord(body.result_list);
  const rawList =
    resultList && Array.isArray(resultList.map_data)
      ? resultList.map_data
      : Array.isArray(body.map_data)
        ? body.map_data
        : [];
  const items: TbCandidate[] = [];
  for (const entry of rawList) {
    const record = asRecord(entry);
    if (!record) continue;
    const basic = asRecord(record.item_basic_info) ?? record;
    const priceInfo = asRecord(record.price_promotion_info) ?? {};
    const publish = asRecord(record.publish_info) ?? record;
    const title = cleanInlineText(str(basic.title) || str(basic.short_title) || str(record.title));
    const promoRaw =
      publish.coupon_share_url || publish.click_url || record.coupon_share_url || record.click_url;
    const promoUrl = validatePromoUrl(str(promoRaw));
    if (!title || !promoUrl || !isTbPromoHost(promoUrl)) continue;
    const image = normalizeHttps(basic.pict_url ?? record.pict_url);
    const price =
      num(priceInfo.final_promotion_price) ??
      num(priceInfo.zk_final_price) ??
      num(basic.zk_final_price) ??
      num(basic.price) ??
      num(priceInfo.reserve_price);
    const income = asRecord(publish.income_info) ?? asRecord(record.income_info) ?? {};
    const numIid = str(basic.num_iid ?? record.num_iid ?? basic.item_id ?? record.item_id);
    const productUrl = /^\d{6,}$/.test(numIid)
      ? `https://item.taobao.com/item.htm?id=${numIid}`
      : promoUrl;
    const key =
      str(record.item_id) ||
      str(basic.item_id) ||
      str(basic.num_iid) ||
      crypto
        .createHash("sha1")
        .update(cleanInlineText(title).toLowerCase(), "utf8")
        .digest("hex")
        .slice(0, 16);
    items.push({
      key,
      title,
      price,
      couponPrice: null,
      commissionRate: num(publish.income_rate) ?? num(income.commission_rate),
      commissionAmount: num(income.commission_amount),
      image,
      productUrl,
      promoUrl,
      shopName: str(basic.shop_title ?? basic.nick ?? record.shop_title),
      salesTip: str(basic.tk_total_sales ?? publish.two_hour_promotion_sales ?? ""),
    });
  }
  return { code: 200, message: "", items };
}

function tbKeywords(opts: CollectOptions): string[] {
  if (opts.keywords && opts.keywords.length) {
    return opts.keywords.map((k) => k.trim()).filter(Boolean);
  }
  const raw = typeof process !== "undefined" ? (process.env.OFFICIAL_RANK_TB_KEYWORDS ?? "") : "";
  const fromEnv = raw
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  return fromEnv.length ? fromEnv : [...TB_OFFICIAL_DEFAULT_KEYWORDS];
}

export async function collectTbOfficialRank(
  config: TbUnionConfig,
  opts: CollectOptions = {}
): Promise<OfficialRankItem[]> {
  const fetchImpl = opts.fetchImpl;
  const timeout = opts.fetchTimeoutMs ?? Math.max(config.timeoutMs || 0, DEFAULT_FETCH_TIMEOUT_MS);
  const keywords = tbKeywords(opts);
  const delayMs = opts.delayMs ?? TB_KEYWORD_DELAY_MS;
  const all: TbCandidate[] = [];
  const seen = new Set<string>();
  let successCount = 0;
  let lastError = "";
  for (let index = 0; index < keywords.length; index++) {
    const keyword = keywords[index];
    if (index > 0 && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    try {
      const payload = await postFormJson(
        config.apiUrl,
        buildTbOfficialParams(config, keyword, { pageSize: 20 }),
        fetchImpl,
        timeout
      );
      const parsed = parseTbOfficialRank(payload);
      if (parsed.code !== 200) {
        lastError = `淘宝官方榜单返回 code=${parsed.code ?? "null"}：${parsed.message || "未知错误"}`;
        continue;
      }
      successCount++;
      for (const item of parsed.items) {
        if (seen.has(item.promoUrl) || seen.has(`key:${item.key}`)) continue;
        seen.add(item.promoUrl);
        seen.add(`key:${item.key}`);
        all.push(item);
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : "淘宝官方榜单请求失败";
    }
  }
  if (successCount === 0 && !all.length) {
    throw new Error((lastError || "淘宝官方榜单请求失败").slice(0, 160));
  }
  return selectOfficialRank(all, OFFICIAL_RANK_TOP_N).map((candidate, index) => ({
    platform: "tb",
    provider: "tb",
    rank: index + 1,
    listName: TB_OFFICIAL_LIST_NAME,
    key: candidate.key,
    title: candidate.title,
    price: candidate.price,
    couponPrice: candidate.couponPrice,
    commissionRate: candidate.commissionRate,
    commissionAmount: candidate.commissionAmount,
    image: candidate.image,
    productUrl: candidate.productUrl,
    promoUrl: candidate.promoUrl,
    shopName: candidate.shopName,
    salesTip: candidate.salesTip,
  }));
}

/* ---------------- 拼多多 ---------------- */

type PddCandidate = {
  key: string;
  goodsId: string;
  goodsSign: string;
  title: string;
  price: number | null;
  couponPrice: number | null;
  commissionRate: number | null;
  commissionAmount: number | null;
  image: string;
  productUrl: string;
  shopName: string;
  salesTip: string;
};

export type PddRankParseResult = {
  code: number | null;
  message: string;
  items: PddCandidate[];
};

function pddWrapper(payload: unknown): {
  code: number | null;
  message: string;
  body: Record<string, unknown> | null;
} {
  const root = asRecord(payload);
  if (!root) return { code: null, message: "响应不是 JSON 对象", body: null };
  const error = asRecord(root.error_response);
  if (error) {
    return {
      code: num(error.error_code),
      message: str(error.sub_msg ?? error.error_msg),
      body: null,
    };
  }
  const wrapperKey = Object.keys(root).find((key) => key !== "error_response");
  if (!wrapperKey) return { code: null, message: "missing response wrapper", body: null };
  return { code: 0, message: "", body: asRecord(root[wrapperKey]) };
}

export function buildPddRecommendParams(
  config: Pick<PddUnionConfig, "clientId" | "clientSecret" | "pid">,
  opts: {
    channelType?: number | undefined;
    pageSize?: number | undefined;
    timestamp?: string | undefined;
    signer?: ((params: Record<string, string>, secret: string) => string) | undefined;
  } = {}
): Record<string, string> {
  const biz: Record<string, string> = {
    pid: config.pid,
    custom_parameters: buildPddCustomParameters(),
    channel_type: String(opts.channelType ?? 2),
    page: "1",
    page_size: String(opts.pageSize ?? 20),
  };
  return buildPddParams(config as PddUnionConfig, "pdd.ddk.goods.recommend.get", biz, {
    timestamp: opts.timestamp,
    signer: opts.signer,
  });
}

export function buildPddPromotionParams(
  config: Pick<PddUnionConfig, "clientId" | "clientSecret" | "pid">,
  goodsSign: string,
  opts: {
    timestamp?: string | undefined;
    signer?: ((params: Record<string, string>, secret: string) => string) | undefined;
  } = {}
): Record<string, string> {
  const biz: Record<string, string> = {
    p_id: config.pid,
    goods_sign_list: JSON.stringify([goodsSign]),
    generate_short_url: "true",
    custom_parameters: buildPddCustomParameters(),
  };
  return buildPddParams(config as PddUnionConfig, "pdd.ddk.goods.promotion.url.generate", biz, {
    timestamp: opts.timestamp,
    signer: opts.signer,
  });
}

export function parsePddOfficialRank(payload: unknown): PddRankParseResult {
  const wrapper = pddWrapper(payload);
  if (!wrapper.body) return { code: wrapper.code, message: wrapper.message, items: [] };
  const rawList = Array.isArray(wrapper.body.list)
    ? wrapper.body.list
    : Array.isArray(wrapper.body.goods_list)
      ? wrapper.body.goods_list
      : [];
  const items: PddCandidate[] = [];
  for (const entry of rawList) {
    const item = asRecord(entry);
    if (!item) continue;
    const title = cleanInlineText(str(item.goods_name));
    const goodsSign = str(item.goods_sign);
    const goodsId = str(item.goods_id);
    if (!title || !goodsSign) continue;
    const priceCents = num(item.min_group_price) ?? num(item.price);
    const price = priceCents !== null && priceCents >= 0 ? priceCents / 100 : null;
    const couponCents = num(item.coupon_discount);
    const couponPrice =
      priceCents !== null && couponCents !== null && couponCents > 0 && couponCents < priceCents
        ? (priceCents - couponCents) / 100
        : null;
    // promotion_rate 单位千分之几（90 = 9%），换算成百分比
    const ratePerMille = num(item.promotion_rate);
    const commissionRate = ratePerMille !== null && ratePerMille >= 0 ? ratePerMille / 10 : null;
    const commissionAmount =
      price !== null && ratePerMille !== null && ratePerMille >= 0
        ? Math.round(price * (ratePerMille / 1000) * 100) / 100
        : null;
    const thumb = normalizeHttps(item.goods_thumbnail_url);
    const fullImage = normalizeHttps(item.goods_image_url);
    // 优先 pddpic（图床白名单，可走 next/image）；yangkeduo 仅作兜底
    const image =
      [thumb, fullImage].find((url) => /(^|\.)pddpic\.com$/i.test(safeHostOf(url))) ??
      (thumb || fullImage);
    items.push({
      key: goodsId || goodsSign,
      goodsId,
      goodsSign,
      title,
      price,
      couponPrice,
      commissionRate,
      commissionAmount,
      image,
      productUrl: goodsId
        ? `https://mobile.yangkeduo.com/goods.html?goods_id=${encodeURIComponent(goodsId)}`
        : "",
      shopName: str(item.mall_name),
      salesTip: str(item.realtime_sales_tip) || str(item.sales_tip),
    });
  }
  return { code: 0, message: "", items };
}

export function parsePddPromotionUrl(payload: unknown): string | null {
  const wrapper = pddWrapper(payload);
  if (!wrapper.body) return null;
  const list = Array.isArray(wrapper.body.goods_promotion_url_list)
    ? wrapper.body.goods_promotion_url_list
    : [];
  for (const entry of list) {
    const record = asRecord(entry);
    if (!record) continue;
    for (const candidate of [record.mobile_url, record.url, record.short_url]) {
      const valid = validatePromoUrl(str(candidate));
      if (!valid) continue;
      try {
        const host = new URL(valid).hostname.toLowerCase();
        if (host.endsWith(".yangkeduo.com") || host.endsWith(".pinduoduo.com")) return valid;
      } catch {
        /* try next candidate */
      }
    }
  }
  return null;
}

export async function collectPddOfficialRank(
  config: PddUnionConfig,
  opts: CollectOptions = {}
): Promise<OfficialRankItem[]> {
  const nowMs = opts.nowMs ?? Date.now();
  const timestamp = String(Math.floor(nowMs / 1000));
  const timeout = opts.fetchTimeoutMs ?? Math.max(config.timeoutMs || 0, DEFAULT_FETCH_TIMEOUT_MS);
  const payload = await postFormJson(
    config.apiUrl,
    buildPddRecommendParams(config, { timestamp }),
    opts.fetchImpl,
    timeout
  );
  const parsed = parsePddOfficialRank(payload);
  if (parsed.code !== 0) {
    throw new Error(
      `拼多多官方榜单返回 code=${parsed.code ?? "null"}：${parsed.message || "未知错误"}`.slice(
        0,
        160
      )
    );
  }
  const ranked = selectOfficialRank(parsed.items, MAX_CANDIDATES_TO_LINK);
  const out: OfficialRankItem[] = [];
  for (const candidate of ranked) {
    if (out.length >= OFFICIAL_RANK_TOP_N) break;
    let promoUrl: string | null = null;
    try {
      const promoPayload = await postFormJson(
        config.apiUrl,
        buildPddPromotionParams(config, candidate.goodsSign, { timestamp }),
        opts.fetchImpl,
        timeout
      );
      promoUrl = parsePddPromotionUrl(promoPayload);
    } catch {
      promoUrl = null;
    }
    if (!promoUrl) continue;
    out.push({
      platform: "pdd",
      provider: "pdd",
      rank: out.length + 1,
      listName: PDD_OFFICIAL_LIST_NAME,
      key: candidate.key,
      title: candidate.title,
      price: candidate.price,
      couponPrice: candidate.couponPrice,
      commissionRate: candidate.commissionRate,
      commissionAmount: candidate.commissionAmount,
      image: candidate.image,
      productUrl: candidate.productUrl || promoUrl,
      promoUrl,
      shopName: candidate.shopName,
      salesTip: candidate.salesTip,
    });
  }
  return out;
}

/* ---------------- 请求 ---------------- */

async function postFormJson(
  url: string,
  params: Record<string, string>,
  fetchImpl: typeof fetch | undefined,
  timeoutMs: number
): Promise<unknown> {
  const doFetch = fetchImpl ?? fetch;
  const res = await doFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(Math.max(1_000, timeoutMs)),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`网关 HTTP ${res.status}`);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("网关响应不是合法 JSON");
  }
}

/* ---------------- 配置 / 入口 ---------------- */

export type OfficialRankConfigs = {
  jd: JdUnionConfig | null;
  tb: TbUnionConfig | null;
  pdd: PddUnionConfig | null;
};

export function readOfficialRankConfigs(): OfficialRankConfigs {
  return {
    jd: readJdUnionConfig(),
    tb: readTbUnionConfig({ allowMissingMethod: true }),
    pdd: readPddUnionConfig(),
  };
}

export type PlatformCollectResult = {
  platform: OfficialPlatform;
  status: "ok" | "disabled" | "error";
  listName: string;
  items: OfficialRankItem[];
  error?: string | undefined;
};

export async function collectOfficialRank(
  platform: OfficialPlatform,
  configs: OfficialRankConfigs,
  opts: CollectOptions = {}
): Promise<PlatformCollectResult> {
  const listNames: Record<OfficialPlatform, string> = {
    jd: JD_OFFICIAL_LIST_NAME,
    tb: TB_OFFICIAL_LIST_NAME,
    pdd: PDD_OFFICIAL_LIST_NAME,
  };
  const config = configs[platform];
  if (!config) {
    return { platform, status: "disabled", listName: listNames[platform], items: [] };
  }
  try {
    const items =
      platform === "jd"
        ? await collectJdOfficialRank(config as JdUnionConfig, opts)
        : platform === "tb"
          ? await collectTbOfficialRank(config as TbUnionConfig, opts)
          : await collectPddOfficialRank(config as PddUnionConfig, opts);
    return { platform, status: "ok", listName: listNames[platform], items };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const safe = raw
      .replace(
        /(app_secret|app_key|secret|sign|pid|client_id|client_secret|access_token|session)=[^&\s]+/gi,
        "$1=***"
      )
      .slice(0, 160);
    return { platform, status: "error", listName: listNames[platform], items: [], error: safe };
  }
}

export function officialPlatformName(platform: OfficialPlatform): string {
  return PLATFORM_NAMES[platform];
}
