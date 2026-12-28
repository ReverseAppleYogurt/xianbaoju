/**
 * 商品落地页识别 + 按钮文案。
 *
 * 抽成独立模块的两个原因：
 *  1) ingest 落 post_links 时要优先用「正文里的真实商品页」，而不是上游聚合站页面
 *     （cjx8 / news.ixbk.net）。按钮指向聚合页时用户还要再点一次，转链收益与点击统计全失真；
 *  2) scripts/fix-link-labels.mjs 需要重算历史脏文案，必须复用同一套规则，
 *     否则脚本里复制一份规则必然与主代码漂移。
 *
 * 依赖约定：本模块不碰 db / 不发网络请求，但**经 jd-union.ts 间接依赖 node:crypto、node:net
 * 与 process.env 读取**，因此只能从服务端（page.tsx / route.ts / scripts）引用；
 * 一旦被 "use client" 组件或 middleware(edge) 引入，构建会报 Module not found: node:crypto。
 */
import { isAllowedUrl, safeHost } from "./allowlist.ts";
import { isUpstreamAffiliateUrl } from "./jd-union-pure.ts";
import { parseJdShortLinks, stripTrackingParams } from "./jd-union.ts";
import { parsePddLinks } from "./pdd-union.ts";
import { parseTbLinks } from "./tb-union.ts";

/** 只有这些域名才算「商品落地页」，其余一律是「原文」 */
const SHOP_HOSTS = [
  "jd.com",
  "3.cn",
  "taobao.com",
  "tmall.com",
  "tmall.hk",
  "tb.cn",
  "pinduoduo.com",
  "yangkeduo.com",
  "vip.com",
  "meituan.com",
  "ele.me",
  "douyin.com",
];

/**
 * 上游联盟自己的推广域：落成 target_url 等于替上游挣钱（我方 0 佣金），必须排除。
 * isUpstreamAffiliateUrl() 只认京东系（u.jd.com / 3.cn / jingfen），淘宝客与多多进宝的
 * 短链域要在这里单独挡：/go 的拦截同样只看京东系，provider 为空时会被直接放行。
 * union-click.jd.com 是京东联盟真实点击域：只拦「provider 为空的存量上游链」——
 * 本层仅影响 /go、/jump、pickShopLink、linkLabel 与 ingest fallback，都是 provider 判空之后
 * 才生效的路径，不影响联盟网关返回值校验（jd-union.ts 走 isUpstreamAffiliateUrl，
 * 我方 clickURL 落在 union-click.jd.com 时仍可正常通过 validateTargetUrl）。
 */
const UPSTREAM_AFFILIATE_HOSTS = [
  "s.click.taobao.com",
  "uland.taobao.com",
  "p.pinduoduo.com",
  "union-click.jd.com",
];
/** 淘宝客短链是整域（m.tb.cn / tb.cn / h5.tb.cn），没有「商品页」形态 */
const UPSTREAM_SHORT_DOMAINS = ["tb.cn"];

/** 域名 → 平台名：platform 缺失或与落地页不符时（微博帖子贴京东商品）用它兜底 */
const HOST_PLATFORMS: { host: string; name: string }[] = [
  { host: "jd.com", name: "京东" },
  { host: "3.cn", name: "京东" },
  { host: "taobao.com", name: "淘宝" },
  { host: "tmall.com", name: "淘宝" },
  { host: "tmall.hk", name: "淘宝" },
  { host: "tb.cn", name: "淘宝" },
  { host: "pinduoduo.com", name: "拼多多" },
  { host: "yangkeduo.com", name: "拼多多" },
  { host: "vip.com", name: "唯品会" },
  { host: "meituan.com", name: "美团" },
  { host: "ele.me", name: "饿了么" },
  { host: "douyin.com", name: "抖音" },
];

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function isShopHost(host: string): boolean {
  const h = host.toLowerCase();
  return SHOP_HOSTS.some((shop) => hostMatches(h, shop));
}

/** 纯首页/域根路径（无论带什么 utm/cu/spm 追踪参数都不是商品或活动页） */
const HOME_PATHS = new Set([
  "",
  "/",
  "/index",
  "/index.html",
  "/index.htm",
  "/default.html",
  "/default.htm",
]);

/** 只承载商城门户的域：真实商品/活动页落在 item/pro/detail/mobile 等专用子域 */
const SHOP_PORTAL_HOSTS = new Set([
  "jd.com",
  "www.jd.com",
  "m.jd.com",
  "taobao.com",
  "www.taobao.com",
  "tmall.com",
  "www.tmall.com",
  "tmall.hk",
  "www.tmall.hk",
  "vip.com",
  "www.vip.com",
  "m.vip.com",
  "pinduoduo.com",
  "www.pinduoduo.com",
  "yangkeduo.com",
  "www.yangkeduo.com",
  "meituan.com",
  "www.meituan.com",
  "ele.me",
  "www.ele.me",
  "douyin.com",
  "www.douyin.com",
]);

/** 门户域上仍算商品/活动页的路径形态（保守放行，避免误杀合法落地页） */
const PRODUCT_PATH_RE =
  /(?:\.html?|\.shtml)$|(?:^|\/)(?:goods|detail|item|product|mall\/active|active|promotion|coupon)(?:\/|$)/i;

/**
 * 官方商品/活动落地页形态判定：在 shop 域白名单内，且不是商店首页/纯域根。
 *
 * isShopHost 只按域后缀放行，会把 t.cn 等短链 302 到的 www.vip.com、www.jd.com 等
 * 商店首页当成「官方落地页」，前 8 条首页就能耗尽 AFFILIATE_MAX_LINKS 的解析/输出预算，
 * 第 9 条真正可转的商品/活动页反而零解析。这里在消费预算前按「官方域白名单 +
 * 商品/活动页形态」排除首页/纯域根；严格保留 item.jd.com、pro.jd.com/mall/active/...、
 * item.taobao.com / detail.tmall.com、mobile.yangkeduo.com 等既有有效形态。
 */
export function isShopProductOrActivityPage(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (!isShopHost(host)) return false;
    const path = url.pathname.replace(/\/+$/, "").toLowerCase();
    if (HOME_PATHS.has(path)) return false;
    if (SHOP_PORTAL_HOSTS.has(host) && !PRODUCT_PATH_RE.test(path)) return false;
    return true;
  } catch {
    return false;
  }
}

/** 由落地页域名推断平台名；认不出返回空串 */
export function shopPlatformOf(targetUrl: string): string {
  const host = safeHost(targetUrl);
  if (!host) return "";
  const hit = HOST_PLATFORMS.find(({ host: shop }) => hostMatches(host, shop));
  return hit?.name ?? "";
}

/** 非京东的上游归因链（淘宝客 s.click.taobao.com/uland/tb.cn、多多进宝 p.pinduoduo.com）。
 *  单独导出供入库侧使用：京东短链在 ingest 里走更窄的 isJdShortLink（7 位以上 token），
 *  不能在这里把 u.jd.com/abc 这类存量普通链接误伤。 */
export function isNonJdUpstreamAffiliateLink(rawUrl: string): boolean {
  const host = safeHost(rawUrl);
  if (!host) return false;
  // 后缀匹配：union-click.jd.com 的子域（如 promo.union-click.jd.com）同样算上游点击域
  if (UPSTREAM_AFFILIATE_HOSTS.some((domain) => hostMatches(host, domain))) return true;
  return UPSTREAM_SHORT_DOMAINS.some((domain) => hostMatches(host, domain));
}

/** 上游归因链：京东走 jd-union-pure，淘宝客/多多进宝在这里补 */
export function isUpstreamAffiliateLink(rawUrl: string): boolean {
  if (isUpstreamAffiliateUrl(rawUrl)) return true;
  return isNonJdUpstreamAffiliateLink(rawUrl);
}

/**
 * 链接按钮文案必须说清「点去哪儿」。
 * 之前统一拼 `${platform}直达链接`，导致微博原文页也标成「京东直达链接」，
 * 用户点过去发现是微博，等于文案欺诈，点击统计也失去意义。
 * 现在以**落地页域名**为准，来源平台只作兜底。
 */
export function linkLabel(platform: string | null | undefined, targetUrl: string): string {
  const host = safeHost(targetUrl);
  if (host === "weibo.com" || host.endsWith(".weibo.com")) return "查看微博原文";
  // 上游短链不是商品页：/go 会把它拦回详情页，文案不能写成「京东直达链接」
  if (isUpstreamAffiliateLink(targetUrl)) return "查看原文详情";
  const shopPlatform = shopPlatformOf(targetUrl);
  if (shopPlatform) return `${shopPlatform}直达链接`;
  if (isShopHost(host)) return `${platform || "活动"}直达链接`;
  return "查看原文详情";
}

/**
 * 主 CTA 判定：provider 非空（我方生成的推广链）或落地页是商品域且不是上游归因链。
 * 聚合站/微博/上游联盟短链一律 false —— 它们只能作为「原文」次要入口。
 * 空串/非法 URL 一律 false：脏 provider 行若 target_url 为空，不能渲染成主按钮（/go 会 403）。
 */
export function isMonetizableTarget(targetUrl: string, provider?: string | null): boolean {
  // 尾点是合法 FQDN 写法，但与 renderContent 的归一化口径保持一致，避免两处判定打架
  const host = safeHost(targetUrl).replace(/\.$/, "");
  if (!host) return false;
  if (typeof provider === "string" && provider.trim()) return true;
  if (!isShopHost(host)) return false;
  return !isUpstreamAffiliateLink(targetUrl);
}

/**
 * 从正文里挑一个「可直接点去商品页」的链接，挑不到返回 null。
 *
 * 明确排除：上游联盟归因链（u.jd.com / 3.cn / tb.cn / s.click.taobao.com / p.pinduoduo.com）、
 * 聚合站与资讯站、非白名单域名。
 * 选择顺序按**链接在正文里出现的先后**——固定「京东优先」会导致「标题讲淘宝、按钮去京东」。
 */
export function pickShopLink(content: string): string | null {
  if (typeof content !== "string" || !content) return null;

  const candidates: { index: number; rawUrl: string }[] = [];
  const collect = (rawUrl: string) => {
    const index = content.indexOf(rawUrl);
    candidates.push({ index: index < 0 ? Number.MAX_SAFE_INTEGER : index, rawUrl });
  };
  for (const hit of parseJdShortLinks(content)) collect(hit.rawUrl);
  for (const hit of parsePddLinks(content)) collect(hit.rawUrl);
  for (const hit of parseTbLinks(content)) collect(hit.rawUrl);
  candidates.sort((a, b) => a.index - b.index);

  for (const { rawUrl } of candidates) {
    if (!isAllowedUrl(rawUrl, [])) continue;
    if (isUpstreamAffiliateLink(rawUrl)) continue;
    if (!isShopHost(safeHost(rawUrl))) continue;
    // 商品页上的 utm/spm/pid 等归因参数一律剔除，避免把别人的归因带进 target_url
    const cleaned = stripTrackingParams(rawUrl);
    if (!isAllowedUrl(cleaned, [])) continue;
    if (isUpstreamAffiliateLink(cleaned)) continue;
    if (!isShopHost(safeHost(cleaned))) continue;
    return cleaned;
  }
  return null;
}
