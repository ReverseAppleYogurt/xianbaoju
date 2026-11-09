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

/** XML 1.0 不允许的码点；RSS / sitemap 必须过滤，否则整份文档不可解析 */
const XML_ILLEGAL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

function dropLoneSurrogates(text: string): string {
  let out = "";
  for (const ch of text) {
    // for...of 按码点迭代：合法 emoji 是长度 2 的字符串，孤立代理项长度为 1
    if (ch.length === 1) {
      const code = ch.charCodeAt(0);
      if (code >= 0xd800 && code <= 0xdfff) continue;
    }
    out += ch;
  }
  return out;
}

/** HTML 转义 + XML 合法字符清洗，供 RSS / sitemap 的所有插值统一使用 */
export function escapeXml(input: string): string {
  return escapeHtml(dropLoneSurrogates(String(input ?? ""))).replace(XML_ILLEGAL_RE, "");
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
 *
 * 刻意不用正则 lookbehind：html.ts 会随 client component 进浏览器 bundle，
 * Safari < 16.4 解析 lookbehind 会直接抛 SyntaxError，整页脚本挂掉。
 */
function stripLoneSurrogates(text: string): string {
  // 快路径：绝大多数文本没有孤立代理项，先扫描再决定是否重建
  let dirty = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else {
        dirty = true;
        break;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      dirty = true;
      break;
    }
  }
  if (!dirty) return text;

  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      // 合法代理对原样保留；孤立高位丢弃
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i] + text[i + 1];
        i++;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      // 普通字符保留；孤立低位丢弃
      out += text[i];
    }
  }
  return out;
}

/** 按 UTF-16 码元截断，但不把 emoji / 数学字母等代理对切一半 */
function truncateUtf16(text: string, max: number): string {
  const safe = stripLoneSurrogates(text);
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
