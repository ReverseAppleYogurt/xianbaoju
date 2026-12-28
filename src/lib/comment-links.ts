/**
 * 评论链接的纯函数工具（零依赖，可被解析器 / 渲染 / 单测直接 import）。
 *
 * 评论正文里的原始 URL 统一用 `[链接]` 占位：既保留上游评论既有的脱敏形态，
 * 又让「第几个占位」稳定对应 comment_links 表的 slot，渲染时按 slot 还原成可点击链接。
 */

/** 评论正文里的链接占位符（上游解析器既有形态，也是站内评论落库形态） */
export const COMMENT_LINK_PLACEHOLDER = "[链接]";

/** 单条评论最多保留的链接槽位（正文上限 200/500 字，实际远小于该值） */
export const MAX_COMMENT_LINKS = 20;

/** 站内评论落库正文上限（与历史实现一致：200 字） */
export const COMMENT_SITE_MAX_CONTENT = 200;

/** URL 字面量字符集：与 html.ts 对齐，遇到中文/全角标点即结束，避免把后续文字吞进链接 */
const COMMENT_URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/g;

/** 紧贴 URL 尾部的标点/提及符不属于链接本身 */
const URL_TRAILING_RE = /[.,;:!?'"@)\]}，。；：！？、）】》」』]+$/;

/** 用户手打的 `[链接]` 转义形态：全角括号不与占位符冲突，语义仍可读 */
const ESCAPED_LITERAL_PLACEHOLDER = "［链接］";

/** 评论正文中 `[链接]` 占位数量 */
export function countCommentLinkSlots(content: string): number {
  return (String(content ?? "").match(/\[链接\]/g) ?? []).length;
}

/** 清理从评论文字里抽出的 URL（去首尾空白与尾部标点） */
export function trimCommentUrl(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(URL_TRAILING_RE, "");
}

/** 从纯文本中按出现顺序提取 URL（与占位符顺序一一对应） */
export function extractCommentUrls(text: string): string[] {
  const out: string[] = [];
  for (const match of String(text ?? "").matchAll(COMMENT_URL_RE)) {
    const url = trimCommentUrl(match[0]);
    if (url) out.push(url);
  }
  return out;
}

/**
 * 站内评论提交前的预处理（纯函数）：
 * - `text`：去掉 URL 后的纯文字，用于「纯链接评论」拒绝与内容围栏检查；
 * - `content`：落库正文，URL 原位替换为 `[链接]` 占位，空白折叠并截断到 200 字；
 * - `urls`：与落库正文中占位槽位顺序对齐的 URL 列表（被截断掉的槽位一并裁掉）。
 */
export function prepareSiteComment(raw: string): { text: string; content: string; urls: string[] } {
  const input = String(raw ?? "");
  const text = input.replace(COMMENT_URL_RE, " ").replace(/\s+/g, " ").trim();
  const urls = extractCommentUrls(input);
  const content = input
    .replace(/\[链接\]/g, ESCAPED_LITERAL_PLACEHOLDER)
    .replace(COMMENT_URL_RE, COMMENT_LINK_PLACEHOLDER)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, COMMENT_SITE_MAX_CONTENT);
  const slots = Math.min(countCommentLinkSlots(content), MAX_COMMENT_LINKS);
  return { text, content, urls: urls.slice(0, slots) };
}
