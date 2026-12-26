/**
 * 帖文失效判定与原因文案（纯函数，单一真值源）。
 *
 * 与列表/搜索默认隐藏口径一致（见 queries.ts 与 post-validity.ts）：
 * - invalid_score >= INVALID_HIDE_SCORE（50）直接判失效；
 * - 或「高置信过期」（expiry_confidence === 2 且 expires_at 已过）。
 * 站点墙钟字符串（YYYY-MM-DD HH:mm）可直接按字典序比较，不做时区换算。
 * 不读 DB、不碰 DOM，SSR 与客户端组件都能安全调用。
 */
import { stamp } from "./format.ts";
import { INVALID_HIDE_SCORE } from "./post-validity.ts";

export type PostValidityRow = {
  expires_at?: string;
  expiry_confidence?: number;
  invalid_score?: number;
  invalid_reason?: string;
};

/** 当前站点墙钟（分钟精度，与 expires_at 同格式，与 stamp() 同口径） */
function siteNow(): string {
  return stamp().slice(0, 16);
}

function isHighConfidenceExpired(row: PostValidityRow, now: string): boolean {
  const expiresAt = (row.expires_at ?? "").trim();
  return row.expiry_confidence === 2 && expiresAt !== "" && expiresAt <= now;
}

export function isPostInvalid(row: PostValidityRow, now?: string): boolean {
  const current = now ?? siteNow();
  return (row.invalid_score ?? 0) >= INVALID_HIDE_SCORE || isHighConfidenceExpired(row, current);
}

const REASON_LABELS: Record<string, string> = {
  source_dead: "源站失效",
  expired: "已过活动期",
  comment_dead: "评论反馈已失效",
  stale: "长期未更新",
  no_image: "缺少图片",
};

/** 失效原因文案：按 invalid_reason 逗号顺序取首个已知码（兼容 comment_dead:3 这类带计数的写法） */
export function describeInvalidReason(row: PostValidityRow, now?: string): string {
  const current = now ?? siteNow();
  if (!isPostInvalid(row, current)) return "";

  const reason = row.invalid_reason ?? "";
  for (const part of reason.split(",")) {
    const code = part.trim().split(":")[0];
    const label = REASON_LABELS[code];
    if (label) return label;
  }
  return isHighConfidenceExpired(row, current) ? "已过活动期" : "已失效";
}
