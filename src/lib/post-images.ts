import crypto from "node:crypto";
import { canOptimize } from "./image-hosts";

/** 头像 / 表情 / 占位图 / 站点图标：不是线报证据图，进详情页会变成噪声 */
const SKIP =
  /(face\.t\.sinajs\.cn|\/face\/|\/emotion|\/emoji|sprite|avatar|logo|placeholder|og[-_]?cover|default[-_]?cover)/i;
/** gif/svg 多为表情或图标，不是高清截图 */
const TINY = /\.(gif|svg)(\?|$)/i;

function pickSrc(attrs: string): string {
  for (const key of ["data-src", "data-original", "data-lazy-src", "src"]) {
    const m = new RegExp(`${key}\\s*=\\s*["']([^"']+)["']`, "i").exec(attrs);
    if (m) return m[1].trim();
  }
  return "";
}

/**
 * 正文 HTML → 去重后的绝对图片 URL。
 *
 * 只保留 https + `image-hosts` 白名单：白名单外的域名交给 next/image optimizer 会 400，
 * 直接原样输出又可能被图床防盗链挡掉，所以在采集侧就收敛。
 */
export function extractImages(html: string, baseUrl: string, limit = 9): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  for (const match of (html ?? "").matchAll(/<img\b([^>]*)>/gi)) {
    const raw = pickSrc(match[1]);
    if (!raw || raw.startsWith("data:") || SKIP.test(raw) || TINY.test(raw)) continue;

    let url: string;
    try {
      url = new URL(raw, baseUrl || "https://example.invalid").toString();
    } catch {
      continue;
    }
    if (!canOptimize(url)) continue;
    if (seen.has(url)) continue;

    seen.add(url);
    out.push(url);
    if (out.length >= limit) break;
  }

  return out;
}

/** 统一的「可展示图」判断：采集入库与详情查询共用，避免两处过滤口径漂移 */
export function isUsableImage(url: string): boolean {
  const value = String(url ?? "").trim();
  if (!value || value.startsWith("data:") || SKIP.test(value) || TINY.test(value)) return false;
  return canOptimize(value);
}

export function imageHash(url: string): string {
  return crypto.createHash("sha1").update(url).digest("hex").slice(0, 16);
}
