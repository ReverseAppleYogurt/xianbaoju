import crypto from "node:crypto";
import * as cheerio from "cheerio";
import { stripTags } from "./html.ts";
import {
  COMMENT_LINK_PLACEHOLDER,
  MAX_COMMENT_LINKS,
  countCommentLinkSlots,
  extractCommentUrls,
} from "./comment-links.ts";

/**
 * 解析 cjx8 详情页的评论区（`.comment-item`）。
 *
 * 结构示例：
 *   <div class="comment-item">
 *     <div class="comment-avatar">冲</div>
 *     <div>
 *       <div class="comment-info">冲冲冲 <i class="tag tag-blue">作者</i> <span class="comment-time">11-09 20:20</span></div>
 *       <div class="comment-content"><p>蹲蹲链接</p></div>
 *     </div>
 *   </div>
 * 引用形态：<blockquote>冲冲冲：蹲蹲链接</blockquote><p>补在主楼啦</p>
 *
 * 纯函数，不做网络与数据库；时间缺失或内容为空的条目直接丢弃，不用抓取时间顶替。
 */
export type ParsedComment = {
  author: string;
  createdAt: string;
  content: string;
  quote: string;
  isAuthor: boolean;
  sourceId: string;
  /**
   * 正文里按 `[链接]` 占位顺序对齐的原始链接（索引 = slot）。
   * 空串表示该占位内没有可提取的合法 URL，保留占位以维持后续槽位对齐。
   */
  links: string[];
};

const MAX_CONTENT = 500;
const CN_OFFSET_MS = 8 * 3600_000;

/** 评论来源标识：写入 comments.source，详情页据此打「原帖」标签与免责说明 */
export const CJX8_COMMENT_SOURCE = "cjx8";

/**
 * 只认帖子页地址。
 *
 * 抓评论要按 `source_url` 回访帖子页，而 `source_url` 来自上游数据，
 * 必须在这里卡死形态：主机名精确匹配 cjx8.com，路径 `/post/<纯数字>`，
 * 避免「cjx8.com.evil.com」这类后缀仿冒或把任意 URL 变成请求入口。
 */
const CJX8_POST_RE = /^https?:\/\/(?:www\.)?cjx8\.com\/post\/\d+(?:[/?#]|$)/i;

export function isCjx8PostUrl(url: unknown): boolean {
  return CJX8_POST_RE.test(String(url ?? "").trim());
}

/**
 * 正文清洗 + 链接提取：内容规则与 normCommentText 完全一致（指纹稳定），
 * 额外按 `[链接]` 占位顺序提取原始 URL。占位由 `https?://\S+` 生成，
 * 这里逐 token 对齐提取：token 内没有合法 URL 时留空串占位，保证后续 slot 不漂移。
 */
function normalizeComment(raw: string): { content: string; links: string[] } {
  const stripped = stripTags(raw ?? "").replace(/\u00a0/g, " ");
  const content = stripped
    .replace(/https?:\/\/\S+/gi, COMMENT_LINK_PLACEHOLDER)
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, "1**********")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_CONTENT);
  const slots = Math.min(countCommentLinkSlots(content), MAX_COMMENT_LINKS);
  let links: string[] = [];
  if (slots > 0) {
    links = [];
    for (const match of stripped.matchAll(/https?:\/\/\S+/gi)) {
      links.push(extractCommentUrls(match[0])[0] ?? "");
      if (links.length >= slots) break;
    }
  }
  return { content, links };
}

/**
 * 去标签/折叠空白/限长，并做最小 PII 处理：
 * 评论区常出现「加微信」「看链接」，展示为纯文本虽不可点击，但仍不该原样上屏。
 */
export function normCommentText(raw: string): string {
  return normalizeComment(raw).content;
}

/** 解析评论正文并同时返回其中出现的原始链接（与 `[链接]` 占位顺序一致） */
export function parseCommentText(raw: string): { content: string; links: string[] } {
  return normalizeComment(raw);
}

/** 上游只有「MM-DD HH:mm」，用帖子时间/当前年份补全；解析不了返回 undefined */
export function combineCommentTime(
  raw: string,
  postPublishedAt?: string,
  now = Date.now()
): string | undefined {
  const m = /^(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})$/.exec(String(raw ?? "").trim());
  if (!m) return undefined;
  const [mo, d, h, mi] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return undefined;
  // 02-31 这类日期会被 Date.UTC 自动滚到 3 月，必须拒绝
  const probe = new Date(Date.UTC(2000, mo - 1, d));
  if (probe.getUTCMonth() !== mo - 1) return undefined;

  const cnNow = new Date(now + CN_OFFSET_MS);
  const baseYear = /^\d{4}-\d{2}-\d{2}/.test(postPublishedAt ?? "")
    ? Number(postPublishedAt!.slice(0, 4))
    : cnNow.getUTCFullYear();
  const build = (year: number) => Date.UTC(year, mo - 1, d, h, mi) - CN_OFFSET_MS;

  const anchor = postPublishedAt
    ? Date.parse(`${postPublishedAt.replace(" ", "T")}+08:00`)
    : Number.NaN;

  let ts = build(baseYear);
  // 12 月底的帖子下面出现 1 月的评论 → 次年；1 月的帖子出现 12 月的评论 → 上一年
  if (Number.isFinite(anchor) && ts < anchor - 86_400_000) ts = build(baseYear + 1);
  if (ts > now + 86_400_000) ts = build(baseYear - 1);

  const t = new Date(ts + CN_OFFSET_MS);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())} ${p(
    t.getUTCHours()
  )}:${p(t.getUTCMinutes())}:00`;
}

/** 稳定指纹：同一作者+时间+内容跨轮抓取必须命中同一条，才能靠唯一索引去重 */
export function commentFingerprint(author: string, createdAt: string, content: string): string {
  return crypto
    .createHash("sha1")
    .update(`cjx8|${author}|${createdAt}|${content}`)
    .digest("hex")
    .slice(0, 16);
}

/** 识别 WAF / 人机校验页：这类页面没有评论节点，不能当作「这帖没人评论」 */
export function looksWaf(html: string, status = 200): boolean {
  if (status === 403 || status === 429 || status === 503) return true;
  const head = (html ?? "").slice(0, 5000);
  if (
    /安全校验|人机校验|滑动验证|访问验证|Just a moment|cf-challenge|checking your browser/i.test(
      head
    )
  ) {
    return true;
  }
  return (html ?? "").length > 0 && (html ?? "").length < 2048 && /challenge|waf/i.test(head);
}

export function parseComments(
  html: string,
  opts: { postPublishedAt?: string; now?: number } = {}
): ParsedComment[] {
  const $ = cheerio.load(html ?? "");
  const out: ParsedComment[] = [];
  const seen = new Set<string>();

  $(".comment-item").each((_, el) => {
    const item = $(el);
    const info = item.find(".comment-info").first();
    const timeText = info.find(".comment-time").first().text().trim();
    const isAuthor = info.find(".tag").text().includes("作者");
    const avatar = item.children(".comment-avatar").first().text().trim();

    const nameNode = info.clone();
    nameNode.find(".tag, .comment-time, i").remove();
    const author = normCommentText(nameNode.text()).split("\n")[0] || avatar || "匿名";

    const body = item.find(".comment-content").first();
    const quoteNode = body.find("blockquote").first();
    const quote = quoteNode.length ? normCommentText(quoteNode.text()) : "";
    if (quoteNode.length) quoteNode.remove();
    const { content, links } = parseCommentText(body.text());

    const createdAt = combineCommentTime(timeText, opts.postPublishedAt, opts.now);
    if (!content || !createdAt) return;

    const key = `${author}|${createdAt}|${content}`;
    if (seen.has(key)) return;
    seen.add(key);

    out.push({
      author,
      createdAt,
      content,
      quote,
      isAuthor,
      sourceId: commentFingerprint(author, createdAt, content),
      links,
    });
  });

  return out;
}
