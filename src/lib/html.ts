import { isAllowedUrl } from "./allowlist.ts";
import { isJdShortLink } from "./jd-union-pure.ts";

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const URL_RE = /(https?:\/\/[^\s<>"']+)/g;

/** 纯文本 -> 安全 HTML（保留换行、自动识别链接） */
export function renderContent(text: string): string {
  if (!text) return "";
  const blocks = text.replace(/\r\n/g, "\n").split(/\n{2,}/);
  return blocks
    .map((block) => {
      const html = escapeHtml(block)
        .replace(URL_RE, (url) => {
          const safe = url.replace(/[.,，。)]$/, "");
          // 京东上游短链不 linkify；非白名单 URL 也不生成 <a>。
          // safe 来自 escapeHtml 之后的文本，< " ' 均已是实体，返回纯文本不会引入 XSS。
          if (isJdShortLink(safe) || !isAllowedUrl(safe, [])) return safe;
          return `<a href="${safe}" target="_blank" rel="nofollow noopener noreferrer">${safe}</a>`;
        })
        .replace(/\n/g, "<br />");
      return `<p>${html}</p>`;
    })
    .join("");
}

/** 去掉 HTML 标签（RSS 摘要里常带 <p> <img>） */
export function stripTags(html: string): string {
  return (html ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 未成对的 UTF-16 代理项。HTML 属性经 UTF-8 传出时会被替换成 U+FFFD，
 * 而 RSC flight 里的 `\ud83d` 转义在浏览器里仍还原成孤立代理项；
 * 两端字符串不一致会让 React 在 hydration 时判定属性不匹配（首页 data-tooltip）。
 */
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** 按 UTF-16 码元截断，但不把 emoji / 数学字母等代理对切一半 */
function truncateUtf16(text: string, max: number): string {
  const safe = text.replace(LONE_SURROGATE_RE, "");
  if (max <= 0) return "";
  if (safe.length <= max) return safe;
  const last = safe.charCodeAt(max - 1);
  // 截到高位代理项时回退一个码元，避免输出没有配对低位的半个 emoji
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return `${safe.slice(0, end)}…`;
}

/** 提取纯文本（用于 tooltip / 摘要） */
export function plainText(text: string, max = 320): string {
  const normalized = (text ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return truncateUtf16(normalized, max);
}

/**
 * 剥掉采集模板行（「来源：…」「抓取时间：…」）。
 *
 * 历史数据（约 9900 条）在入库时把这两行拼进了正文；新的入库逻辑已不再写，
 * 但展示层仍需兼容存量。它们对悬停预览、meta description、OG 分享卡片、
 * JSON-LD 摘要都是噪声，统一在这里去掉，避免每个调用点各写一份正则。
 */
const TEMPLATE_LINE_RE = /^(?:来源|抓取时间)\s*[:：].*$/gm;

export function stripTemplateLines(text: string): string {
  return String(text ?? "").replace(TEMPLATE_LINE_RE, " ");
}

export function excerpt(text: string, max = 110): string {
  const t = plainText(stripTemplateLines(text), max + 40).replace(/\s+/g, " ");
  return truncateUtf16(t, max);
}
