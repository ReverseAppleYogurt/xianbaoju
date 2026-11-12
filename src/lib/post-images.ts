import crypto from "node:crypto";
import net from "node:net";
import { canOptimize } from "./image-hosts.ts";

/** 头像 / 表情 / 占位图 / 站点图标：不是线报证据图，进详情页会变成噪声 */
const SKIP =
  /(face\.t\.sinajs\.cn|\/face\/|\/emotion|\/emoji|sprite|avatar|logo|placeholder|og[-_]?cover|default[-_]?cover|_web_default|timeline_card)/i;
/** gif/svg 多为表情或图标，不是高清截图 */
const TINY = /\.(gif|svg)(\?|$)/i;

function pickSrc(attrs: string): string {
  for (const key of ["data-src", "data-original", "data-lazy-src", "src"]) {
    const m = new RegExp(`${key}\\s*=\\s*["']([^"']+)["']`, "i").exec(attrs);
    // 属性值里的 &amp; 不解码会把 ?url=…&w=480 的第二个参数污染成 amp;w
    if (m) return m[1].trim().replace(/&amp;/g, "&").replace(/&#38;/g, "&");
  }
  return "";
}

/**
 * 入库 / 展示的最低门槛：https + 排除表情、占位图、图标。
 *
 * 详情页用的是原生 img（见 components/post-gallery.tsx），不走 next/image optimizer，
 * 所以图床白名单在这里不产生任何收益，只会在采集阶段永久丢掉新图床的证据图。
 * 白名单仍然只服务于 optimizer（image-hosts.ts / next.config.ts），两者从此解耦。
 */
/** 代理图容器：搜狗缩略图 / 豆瓣代理，真实图地址在 `?url=` 参数里 */
const PROXY_HOST_RE = /(^|\.)sogoucdn\.com$/i;
const PROXY_PATH_RE = /\/douban-proxy$/i;

/**
 * 代理图 → 内层原图。
 *
 * 返回 `undefined` 表示「不是代理图，调用方按原样处理」；
 * 返回 `null` 表示「是代理图但内层不可用，必须整张丢弃」——
 * 例如代理域名却缺 `url=` 参数（只有会过期的缩略图外壳），或内层不是 http(s)。
 * 内层是 http 时不丢图：退回外层 https 代理地址，它至少能正常显示。
 */
export function resolveProxiedImage(raw: string, baseUrl: string): string | null | undefined {
  const value = String(raw ?? "").trim();
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value, baseUrl || "https://example.invalid");
  } catch {
    return undefined;
  }
  const isProxy = PROXY_HOST_RE.test(url.hostname) || PROXY_PATH_RE.test(url.pathname);
  if (!isProxy) return undefined;
  let inner = url.searchParams.get("url");
  // 上游偶尔把内层地址**不编码**拼进 url=（?url=https://x/a.jpg?a=1&b=2）：
  // URLSearchParams 只能取到 &b=2 之前的半截，落库就是残链。按原始串还原完整内层地址。
  const rawTail = /[?&]url=([^\s"']+)/i.exec(value)?.[1] ?? "";
  if (rawTail && /^https?:\/\//i.test(rawTail) && rawTail.length > (inner?.length ?? 0)) {
    inner = rawTail;
  }
  // 已经是代理域名却取不到内层地址（参数缺失/被裁掉）：按无图处理，
  // 别把会过期的缩略图当成原图入库
  if (!inner) return null;
  try {
    const real = new URL(inner);
    if (real.protocol === "https:") return real.toString();
    // 内层是 http（该图床不支持 https）：外层代理地址本身是 https 且能正常显示，
    // 退回用它。整张丢弃会让这类帖永久「无图」，与「补齐图片」的目标相反。
    if (real.protocol === "http:") return url.toString();
    return null;
  } catch {
    return null;
  }
}

function isSafeImageUrl(value: string): boolean {
  const v = String(value ?? "").trim();
  if (!v || v.startsWith("data:") || SKIP.test(v) || TINY.test(v)) return false;
  try {
    const u = new URL(v);
    if (u.protocol !== "https:") return false;
    // 采集内容可控：不能让访客浏览器 / OG 抓取器去请求 IP 字面量、内网主机名或带账号密码的 URL
    if (u.username || u.password) return false;
    if (u.port && u.port !== "443") return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (net.isIP(host) !== 0) return false;
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
      return false;
    }
    return host.includes(".");
  } catch {
    return false;
  }
}

function collectImages(
  html: string,
  baseUrl: string,
  limit: number,
  accept: (url: string) => boolean
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  for (const match of (html ?? "").matchAll(/<img\b([^>]*)>/gi)) {
    const raw = pickSrc(match[1]);
    if (!raw || raw.startsWith("data:") || SKIP.test(raw) || TINY.test(raw)) continue;

    // 搜狗缩略图 / 豆瓣代理还原成内层原图：不还原就会把会过期的缩略图当证据图入库
    const proxied = resolveProxiedImage(raw, baseUrl);
    if (proxied === null) continue; // 内层不是 https：按「无图」处理，不存坏链

    let url: string;
    try {
      url = new URL(proxied ?? raw, baseUrl || "https://example.invalid").toString();
    } catch {
      continue;
    }
    // 解包后的真实地址同样要过表情/图标过滤（内层可能是 .gif）
    if (SKIP.test(url) || TINY.test(url)) continue;
    if (!accept(url) || seen.has(url)) continue;

    seen.add(url);
    out.push(url);
    if (out.length >= limit) break;
  }

  return out;
}

/** 严格模式：只收白名单图床，保留给 next/image optimizer 路径与历史调用方 */
export function extractImages(html: string, baseUrl: string, limit = 9): string[] {
  return collectImages(html, baseUrl, limit, canOptimize);
}

/** 采集入库用：只按安全门槛过滤，未知图床的证据图不再被永久丢弃 */
export function extractStorableImages(html: string, baseUrl: string, limit = 9): string[] {
  return collectImages(html, baseUrl, limit, isSafeImageUrl);
}

/** 严格模式判断：https + 白名单（历史语义不变） */
export function isUsableImage(url: string): boolean {
  return isSafeImageUrl(url) && canOptimize(url);
}

/** 采集入库与详情图集共用的展示判断，避免两处过滤口径漂移 */
export function isStorableImage(url: string): boolean {
  return isSafeImageUrl(url);
}

export function imageHash(url: string): string {
  return crypto.createHash("sha1").update(url).digest("hex").slice(0, 16);
}
