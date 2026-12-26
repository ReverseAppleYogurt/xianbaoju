/** 详情页便捷分享的纯函数集合：不触碰 DOM / 网络，SSR 安全。 */
import { SITE_QR_URL, siteQrDataUrl } from "./site-qr.ts";

/** 仅接受正整数 postId，返回基于 SITE_QR_URL 的本条线报分享链接；非法返回 ""。 */
export function postShareUrl(postId: number): string {
  if (!Number.isSafeInteger(postId) || postId <= 0) return "";
  return new URL(`p/${postId}`, SITE_QR_URL).toString();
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

/** 为本条线报生成内联 SVG data URL；postId 非法时返回 ""，不渲染破图。 */
export function postQrDataUrl(postId: number): string {
  const url = postShareUrl(postId);
  return url ? siteQrDataUrl(url) : "";
}
