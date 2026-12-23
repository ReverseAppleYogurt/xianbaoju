/**
 * 评论正文的安全渲染（纯函数）：转义纯文本 + 按 slot 还原 `[链接]` 占位。
 *
 * 安全模型与正文 html.ts 一致：先全量转义再做白名单校验，链接目标必须过
 * allowedExternalUrl（静态白名单）。评论链接不写 post_links、不参与主 CTA，
 * 因此渲染层直接输出已转链的 target_url（未转链且原链在白名单内时回落原链）。
 */
import { isAllowedUrl } from "./allowlist.ts";
import { COMMENT_LINK_PLACEHOLDER } from "./comment-links.ts";
import { escapeHtml } from "./html.ts";

export type CommentRenderLink = {
  slot: number;
  raw_url: string;
  target_url: string;
  provider: string;
  label: string;
};

const PLACEHOLDER_RE = /\[链接\]/g;
const LONG_RAW_URL_CHARS = 60;

function anchorText(link: CommentRenderLink, href: string): string {
  const provider = String(link.provider ?? "").trim();
  const label = String(link.label ?? "").trim();
  if (provider && label) return label;
  const raw = String(link.raw_url ?? "").trim() || href;
  if (raw.length <= LONG_RAW_URL_CHARS) return raw;
  return `${raw.slice(0, LONG_RAW_URL_CHARS)}…`;
}

function renderLink(link: CommentRenderLink | undefined): string {
  if (!link) return escapeHtml(COMMENT_LINK_PLACEHOLDER);
  const raw = String(link.raw_url ?? "").trim();
  const target = String(link.target_url ?? "").trim();
  // 库内数据是外部输入：输出前再过一次白名单；非法/空目标不生成可点击链接
  const href =
    target && isAllowedUrl(target, []) ? target : raw && isAllowedUrl(raw, []) ? raw : "";
  if (!href) return escapeHtml(COMMENT_LINK_PLACEHOLDER);
  const sponsored = Boolean(String(link.provider ?? "").trim());
  const rel = sponsored ? "nofollow sponsored noopener noreferrer" : "nofollow noopener noreferrer";
  return `<a class="comment-link" href="${escapeHtml(href)}" target="_blank" rel="${rel}">${escapeHtml(
    anchorText(link, href)
  )}</a>`;
}

/** 把评论正文渲染为安全 HTML：文本逐段转义，`[链接]` 按出现顺序对应 link.slot */
export function renderCommentContent(
  content: string,
  links?: readonly CommentRenderLink[]
): string {
  const text = String(content ?? "");
  if (!text) return "";
  const bySlot = new Map<number, CommentRenderLink>();
  for (const link of links ?? []) {
    const slot = Number(link.slot);
    if (Number.isInteger(slot) && slot >= 0 && !bySlot.has(slot)) bySlot.set(slot, link);
  }
  let out = "";
  let last = 0;
  let slot = 0;
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    const start = match.index ?? 0;
    out += escapeHtml(text.slice(last, start));
    out += renderLink(bySlot.get(slot));
    slot += 1;
    last = start + match[0].length;
  }
  out += escapeHtml(text.slice(last));
  return out;
}
