import crypto from "node:crypto";
import { findNameProblem } from "./content-guard";
import type { OAuthProvider } from "./oauth-config";

/** 平台 uid 只允许 URL 安全字符，杜绝把怪异字符串拼进 SQL / 邮箱 */
export function normalizeOAuthUid(raw: string): string {
  const value = String(raw ?? "").trim();
  return /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : "";
}

/**
 * 第三方账号没有邮箱，但 users.email 是 NOT NULL UNIQUE。
 * 用 provider+uid 的哈希生成不可猜测的保留地址，绝不回显平台 uid。
 */
export function oauthSyntheticEmail(provider: OAuthProvider, uid: string): string {
  const digest = crypto.createHash("sha256").update(`${provider}:${uid}`).digest("hex");
  return `oauth-${provider}-${digest.slice(0, 24)}@oauth.local`;
}

/** 昵称只做展示；命中站内保留字/违规词时回落中性名，不阻断登录 */
export function oauthDisplayName(provider: OAuthProvider, raw: string): string {
  const fallback = provider === "qq" ? "QQ 用户" : "微博用户";
  const value = String(raw ?? "")
    .trim()
    .slice(0, 40);
  if (!value || findNameProblem(value)) return fallback;
  return value;
}
