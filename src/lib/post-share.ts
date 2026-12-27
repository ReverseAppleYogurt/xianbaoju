/** 详情页便捷分享的纯函数集合：不触碰 DOM / 网络，SSR 安全。 */
import { withEntryUtm } from "./share.ts";
import { SITE_QR_URL, siteQrDataUrl } from "./site-qr.ts";

/** 非五平台分享入口的 source 白名单：仅允许字母数字、下划线与连字符。 */
const ENTRY_SOURCE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

/**
 * 仅接受正整数 postId，返回基于 SITE_QR_URL 的本条线报分享链接；非法返回 ""。
 * 缺省 source 时保持无查询参数形态；传入合法 source 时追加 UTM 三参数
 * （utm_source=source / utm_medium=post / utm_campaign=share）。
 */
export function postShareUrl(postId: number, source?: string): string {
  if (!Number.isSafeInteger(postId) || postId <= 0) return "";
  const base = new URL(`p/${postId}`, SITE_QR_URL).toString();
  const raw = String(source ?? "").trim();
  return ENTRY_SOURCE_RE.test(raw) ? withEntryUtm(base, raw, "post") : base;
}

/** 安全 trim 标题：剔除控制字符并收拢首尾空白。 */
function safeTitle(title: string): string {
  if (typeof title !== "string") return "";
  return title.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
}

/** 仅 http/https URL 有效，非法时 url/text 均为 ""，标题仍做安全 trim。 */
export function buildSystemShareText(
  title: string,
  url: string
): { title: string; text: string; url: string } {
  const cleanTitle = safeTitle(title);
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { title: cleanTitle, text: "", url: "" };
    }
    return { title: cleanTitle, text: cleanTitle, url: parsed.toString() };
  } catch {
    return { title: cleanTitle, text: "", url: "" };
  }
}

/** 为本条线报生成内联 SVG data URL；可选 source 透传给 postShareUrl 写入 UTM；postId 非法时返回 ""，不渲染破图。 */
export function postQrDataUrl(postId: number, source?: string): string {
  const url = postShareUrl(postId, source);
  return url ? siteQrDataUrl(url) : "";
}
