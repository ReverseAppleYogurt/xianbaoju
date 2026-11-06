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

/** 提取纯文本（用于 tooltip / 摘要） */
export function plainText(text: string, max = 320): string {
  const normalized = (text ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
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
  return t.length > max ? `${t.slice(0, max)}…` : t;
}
