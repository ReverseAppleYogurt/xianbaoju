/**
 * 推广短链解析器（京东 u.jd.com / 3.cn，拼多多 p.pinduoduo.com，淘宝 m.tb.cn）。
 *
 * 与 linkcheck.ts 的差异：那边只判断「失效与否」，这里必须拿到「商品落地页 URL」。
 * 实测（2026-11-08）：u.jd.com/eGeOky3 首跳是 **200 + HTML 内 JS 跳转** 到 /jda?...，
 * 再 302 到 item.jd.com/{sku}.html，继续跟会被导到 cfe.m.jd.com 的风控页。
 * 因此本解析器「一见到商品页就停」，绝不跟到风控页——既少发请求，也不会把风控页当落地页。
 *
 * 安全：入口与每一跳都过 assertPublicUrlDeep（DNS 复查），redirect 必须 manual，
 * 否则 302 到 169.254.169.254 会直接绕过字符串校验。
 */
import { assertPublicUrlDeep } from "./ssrf.ts";
import { readTextLimited } from "./read-text.ts";

const UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_HOPS = 6;
const MAX_BODY_CHARS = 20_000;

/** 京东商品/活动落地页 */
const JD_LANDING_HOST = /^(?:item|pro)(?:\.m)?\.jd\.com$/;
const JD_SKU_PATH = /^\/(?:product\/)?\d{6,20}\.html(?:\/|$)/i;
const JD_ACTIVITY_PATH = /^\/mall\/active\/[A-Za-z0-9_-]{6,64}\//i;

/**
 * u.jd.com 首跳 HTML 里藏着中间地址 `https://u.jd.com/jda?...`。
 * 只取第一处，切片后再匹配，避免 100KB 正文拖慢正则。
 */
export function extractJdaUrl(html: string): string | null {
  if (!html) return null;
  const hit = /https:\/\/u\.jd\.com\/jda\?[A-Za-z0-9_=&%.-]+/.exec(html.slice(0, MAX_BODY_CHARS));
  return hit ? hit[0] : null;
}

/** 是不是「拿到就可以停」的京东落地页 */
export function isJdLandingPage(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (!JD_LANDING_HOST.test(host)) return false;
  const path = url.pathname.toLowerCase();
  if (path.includes("risk_handler")) return false;
  return JD_SKU_PATH.test(url.pathname) || JD_ACTIVITY_PATH.test(url.pathname);
}

/** 入口不收紧端口（历史短链可能带自定义端口），只在跟随不可信跳转时收紧 */
async function safeNext(next: string, rejectNonDefaultPort = false): Promise<string | null> {
  try {
    const url = new URL(next);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    await assertPublicUrlDeep(next, undefined, { rejectNonDefaultPort });
    return next;
  } catch {
    return null;
  }
}

/**
 * 解析推广短链，返回「最像落地页」的地址：
 * - 命中商品/活动页就立刻返回（不再跟到移动端风控页）；
 * - 一路只有 PLUS 页 / 直播页 / 加密券页时，返回最后一跳，交给上层判成 unresolved/failed，
 *   这样回填脚本能打印出真实去向，而不是笼统的「解析失败」。
 *
 * 网络或 SSRF 校验失败返回 null，绝不抛错影响入库。
 */
export async function resolveShortLink(
  rawUrl: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<{ finalUrl: string } | null> {
  const start = await safeNext(rawUrl);
  if (!start) return null;

  let current = start;
  let last: string | null = null;
  // 只有「已经离开短链域」的地址才值得回传给上层判断；
  // 停在 u.jd.com/3.cn 本身说明什么都没解析出来，直接算失败。
  const fallback = (): { finalUrl: string } | null => {
    if (!last) return null;
    try {
      const host = new URL(last).hostname.toLowerCase();
      if (host === "u.jd.com" || host.endsWith(".u.jd.com")) return null;
      if (host === "3.cn" || host.endsWith(".3.cn")) return null;
    } catch {
      return null;
    }
    return { finalUrl: last };
  };

  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    // 已经在商品页：直接返回，不再跟到移动端风控页
    if (isJdLandingPage(current)) return { finalUrl: current };
    last = current;

    let res: Response;
    try {
      res = await fetchImpl(current, {
        redirect: "manual",
        headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,*/*" },
        signal,
      });
    } catch {
      return fallback();
    }

    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get("location") ?? "";
      await res.body?.cancel();
      if (!location) return fallback();
      let absolute: string;
      try {
        absolute = new URL(location, current).toString();
      } catch {
        return fallback();
      }
      const next = await safeNext(absolute, true);
      if (!next) return fallback();
      current = next;
      continue;
    }

    // 200：可能是 HTML 中转页（u.jd.com 就是这种）
    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("text/html")) {
      const html = await readTextLimited(res).catch(() => "");
      const jda = extractJdaUrl(html);
      if (!jda) return fallback();
      const next = await safeNext(jda, true);
      if (!next) return fallback();
      current = next;
      continue;
    }

    await res.body?.cancel();
    return fallback();
  }

  return fallback();
}
