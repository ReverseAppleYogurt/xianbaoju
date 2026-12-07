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

/**
 * 平台昵称是否可用：空值或命中站内保留字/违规词时返回 null。
 * 与 oauthDisplayName 分开，是因为「刷新已有账号昵称」只能用可用名，
 * 不能把中性回落名（微博用户）覆盖到用户已经设置过的昵称上。
 */
export function oauthNameCandidate(raw: string): string | null {
  const value = String(raw ?? "")
    .trim()
    .slice(0, 40);
  if (!value || findNameProblem(value)) return null;
  return value;
}

/** 昵称只做展示；命中站内保留字/违规词时回落中性名，不阻断登录 */
export function oauthDisplayName(provider: OAuthProvider, raw: string): string {
  const fallback = provider === "qq" ? "QQ 用户" : "微博用户";
  return oauthNameCandidate(raw) ?? fallback;
}

/**
 * 第三方账号的合成邮箱只用于满足 users.email 的 NOT NULL UNIQUE，
 * 不是用户真实邮箱，页面不得把它当账号展示。
 */
export function oauthEmailProvider(email: string): OAuthProvider | null {
  const value = String(email ?? "").trim();
  const match = /^oauth-(qq|weibo)-[0-9a-f]{24}@oauth\.local$/i.exec(value);
  return match ? (match[1].toLowerCase() as OAuthProvider) : null;
}

/** 页面展示用的账号标识：合成邮箱换成「微博登录 / QQ 登录」 */
export function displayAccountLabel(email: string): string {
  const provider = oauthEmailProvider(email);
  if (!provider) return email;
  return provider === "qq" ? "QQ 登录（未绑定邮箱）" : "微博登录（未绑定邮箱）";
}
