/**
 * 微博商城链接（shop.sc.weibo.com/h5/goods/index?iid=<数字>）→ 京东落地页解析。
 *
 * 背景（2026-12-31 生产探测，artifacts/weibo-shop-20261231/probe1-4.sh）：
 * 微博线报作者的拍/凑单品常带微博商城链接，无佣金。唯一无登录解析路径是**蜘蛛 UA**：
 * 1. 用蜘蛛 UA GET 商品页（不跟随重定向）→ 302 Location = 原博主的
 *    union-click.jd.com/jdc?e=&p=... 联盟链（普通 UA / 手机 UA / 带 Referer 全被挡到
 *    passport.weibo.com SSO，只有蜘蛛 UA 放行）；
 * 2. GET jdc（桌面 UA）→ 200 JS 页，`var hrl = 'https://union-click.jd.com/jda?...'`；
 * 3. no-follow GET jda（桌面 UA，Referer=jdc，不需要 h5st）→ 302 Location = 真实京东落地
 *    （item.jd.com/<数字>.html 或 pro.m.jd.com/mall/active/<活动id>/index.html），
 *    与 huodong-sync 转链同款，可走我方京东联盟 promotion.common.get 生成我方佣金链。
 *
 * 设计口径（参考 src/lib/huodong-sync.ts 的依赖注入口径）：
 * - 纯逻辑 + 可注入 fetch，**顶层禁 import db.ts**；不发请求时零副作用、不读 env；
 * - 单跳 3s 超时、总预算 10s；任何一步失败/超时都返回 {ok:false, reason}，绝不抛出；
 * - union-click / jda 中间链只作解析中介，绝不作为落库 raw_url / target_url。
 */
import { safeHost } from "./allowlist.ts";

export const SPIDER_UA =
  "Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)";
export const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/** 单跳超时；三跳合计受 TOTAL_BUDGET_MS 硬顶 */
const HOP_TIMEOUT_MS = 3_000;
const TOTAL_BUDGET_MS = 10_000;

/** 微博商品页 302 允许落到的京东联盟点击域（上游博主自己的归因链，只作解析中介） */
const UNION_REDIRECT_HOSTS: ReadonlyArray<string> = ["union-click.jd.com", "u.jd.com", "3.cn"];

export type WeiboShopLandingKind = "item" | "active" | "jd-other";

export type WeiboShopResolveOk = { ok: true; kind: WeiboShopLandingKind; landing: string };
export type WeiboShopResolveFail = { ok: false; reason: string };
export type WeiboShopResolveResult = WeiboShopResolveOk | WeiboShopResolveFail;

/** no-follow GET：只看状态码与 Location（body 不读，省流量） */
export type WeiboShopFetchNoRedirect = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal }
) => Promise<{ status: number; location?: string }>;

/** 跟随默认重定向的 GET，返回正文文本（jdc 页抽 hrl 用） */
export type WeiboShopFetchText = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal }
) => Promise<{ status: number; text: string }>;

export type WeiboShopDeps = {
  fetchNoRedirect?: WeiboShopFetchNoRedirect | undefined;
  fetchText?: WeiboShopFetchText | undefined;
  /** 外部预算信号（如 affiliate.ts 的整轮 8s 预算）；与单跳 3s 超时取更早到期者 */
  signal?: AbortSignal | undefined;
};

/** host 恰为 shop.sc.weibo.com 才算微博商城链接：子域伪装（shop.sc.weibo.com.evil.com）不匹配 */
export function isWeiboShopUrl(raw: string): boolean {
  const host = safeHost(String(raw ?? "").trim());
  return host === "shop.sc.weibo.com";
}

/**
 * 京东落地页分类：https 形态与 jd-union.ts 的 extractJdMaterialId / shortlink.ts 的
 * isJdLandingPage 对齐——item(.m).jd.com/<数字>.html（另保留既有 item.m.jd.com/product/<数字>
 * 历史 item 形态）→ item；pro(.m).jd.com/mall/active/<活动id>/ → active；
 * 其余 *.jd.com 路径 → jd-other；非 https / 非京东域返回 null（fail）。
 */
export function classifyJdLanding(
  raw: string
): { kind: WeiboShopLandingKind; landing: string } | null {
  let url: URL;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!/(^|\.)jd\.com$/.test(host)) return null;
  const path = url.pathname;
  if (/^\/(?:\d{6,20})\.html(?:\/|$)/i.test(path) && /^item(?:\.m)?\.jd\.com$/.test(host)) {
    return { kind: "item", landing: url.toString() };
  }
  if (/^\/product\/\d{6,20}/i.test(path) && /^item\.m\.jd\.com$/.test(host)) {
    return { kind: "item", landing: url.toString() };
  }
  if (/^\/mall\/active\/[A-Za-z0-9_-]{6,64}\//i.test(path) && /^pro(?:\.m)?\.jd\.com$/.test(host)) {
    return { kind: "active", landing: url.toString() };
  }
  return { kind: "jd-other", landing: url.toString() };
}

/**
 * 落地 URL 参数清洗：去掉 daogou_uid / pcdk / utm_* / cu 等上游归因参数
 * （保留 sku / q / 活动 id 等定位参数），去掉 hash。解析失败原样返回。
 */
const LANDING_DROP_KEYS: ReadonlyArray<string> = ["daogou_uid", "pcdk", "cu"];

export function cleanJdLanding(raw: string): string {
  let url: URL;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    return String(raw ?? "");
  }
  for (const key of [...url.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith("utm_") || LANDING_DROP_KEYS.includes(lower)) {
      url.searchParams.delete(key);
    }
  }
  url.hash = "";
  return url.toString();
}

/** 缺省实现：全局 fetch，manual = 不跟随重定向只取 Location，text = 跟随后读正文 */
function defaultFetch(mode: "manual" | "follow"): WeiboShopFetchNoRedirect | WeiboShopFetchText {
  return async (url, init) => {
    const res = await fetch(url, {
      method: "GET",
      headers: init.headers,
      redirect: mode === "manual" ? "manual" : "follow",
      signal: init.signal,
    });
    if (mode === "manual") {
      const location = res.headers.get("location") ?? undefined;
      return { status: res.status, ...(location ? { location } : {}) };
    }
    const text = await res.text().catch(() => "");
    return { status: res.status, text };
  };
}

function hostMatches(host: string, domain: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return h === domain || h.endsWith(`.${domain}`);
}

function locationHost(location: string, base: string): string {
  try {
    return new URL(location, base).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** 单跳 signal：外部预算 signal 与 3s 超时取更早到期者（Node 22 内置 AbortSignal.any） */
function hopSignal(external?: AbortSignal | undefined, remainingMs = HOP_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(1, remainingMs));
  return external ? AbortSignal.any([external, timeout]) : timeout;
}

/**
 * 三跳解析微博商城链接 → 京东落地页。
 * 任何一步失败 / 超时 / 非京东落地都返回 {ok:false, reason}，绝不抛出到调用方。
 */
export async function resolveWeiboShopLink(
  url: string,
  deps: WeiboShopDeps = {}
): Promise<WeiboShopResolveResult> {
  if (!isWeiboShopUrl(url)) return { ok: false, reason: "not_weibo_shop_url" };
  const fetchNoRedirect =
    deps.fetchNoRedirect ?? (defaultFetch("manual") as WeiboShopFetchNoRedirect);
  const fetchText = deps.fetchText ?? (defaultFetch("follow") as WeiboShopFetchText);
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  try {
    // 跳 1：蜘蛛 UA no-follow GET 商品页 → 302 到京东联盟点击域（union-click / u.jd.com / 3.cn）
    const hop1 = await fetchNoRedirect(url, {
      headers: { "User-Agent": SPIDER_UA },
      signal: hopSignal(deps.signal),
    });
    if (hop1.status < 300 || hop1.status >= 400 || !hop1.location) {
      return { ok: false, reason: `shop_no_redirect(status=${hop1.status})` };
    }
    const unionHost = locationHost(hop1.location, url);
    if (!UNION_REDIRECT_HOSTS.some((domain) => hostMatches(unionHost, domain))) {
      // 蜘蛛 UA 失效时微博会把所有 UA 挡到 passport.weibo.com SSO——已知坑，见 docs
      return { ok: false, reason: `shop_redirect_not_union(host=${unionHost || "unknown"})` };
    }
    const jdcUrl = new URL(hop1.location, url).toString();

    // 跳 2：桌面 UA GET jdc → 200 JS 页，抽 var hrl = '<jda>'
    const remaining2 = Math.min(HOP_TIMEOUT_MS, deadline - Date.now());
    if (remaining2 <= 0) return { ok: false, reason: "budget_exhausted" };
    const hop2 = await fetchText(jdcUrl, {
      headers: { "User-Agent": DESKTOP_UA },
      signal: hopSignal(deps.signal, remaining2),
    });
    if (hop2.status !== 200) {
      return { ok: false, reason: `jdc_not_ok(status=${hop2.status})` };
    }
    const hrlMatch = /var\s+hrl\s*=\s*'([^']+)'/i.exec(hop2.text ?? "");
    if (!hrlMatch?.[1]) return { ok: false, reason: "jdc_hrl_missing" };
    const jdaRaw = hrlMatch[1].trim();
    const jdaHost = locationHost(jdaRaw, jdcUrl);
    if (!hostMatches(jdaHost, "union-click.jd.com")) {
      return { ok: false, reason: `jda_not_union_click(host=${jdaHost || "unknown"})` };
    }
    const jdaUrl = new URL(jdaRaw, jdcUrl).toString();

    // 跳 3：桌面 UA + Referer=jdc，no-follow GET jda → 302 Location = 真实京东落地
    const remaining3 = Math.min(HOP_TIMEOUT_MS, deadline - Date.now());
    if (remaining3 <= 0) return { ok: false, reason: "budget_exhausted" };
    const hop3 = await fetchNoRedirect(jdaUrl, {
      headers: { "User-Agent": DESKTOP_UA, Referer: jdcUrl },
      signal: hopSignal(deps.signal, remaining3),
    });
    if (hop3.status < 300 || hop3.status >= 400 || !hop3.location) {
      return { ok: false, reason: `jda_no_redirect(status=${hop3.status})` };
    }
    const landingRaw = new URL(hop3.location, jdaUrl).toString();
    const classified = classifyJdLanding(landingRaw);
    if (!classified) {
      return {
        ok: false,
        reason: `landing_not_jd(host=${locationHost(landingRaw, jdaUrl) || "unknown"})`,
      };
    }
    return { ok: true, kind: classified.kind, landing: cleanJdLanding(classified.landing) };
  } catch (err) {
    // 只附白名单 err.name：err.message 可能带原链 / 签名 / union-click 中间链，绝不回显
    const rawName = err instanceof Error ? err.name : "";
    const safeName = /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(rawName) ? rawName : "Error";
    return { ok: false, reason: `network_error(${safeName})` };
  }
}
