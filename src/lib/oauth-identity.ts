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

/** 昵称长度上限（平台昵称可能很长，页面只展示前 40 字） */
const NAME_MAX = 40;
const PROVIDER_TAG: Record<OAuthProvider, string> = { qq: "QQ", weibo: "微博" };

/**
 * 平台昵称只做空值与长度校验：昵称由平台签发，不是本站注册名，
 * 不能用站内保留字名单把它整段丢掉（否则用户永远只能叫「微博用户」）。
 */
export function oauthNameCandidate(raw: string): string | null {
  const value = String(raw ?? "").trim();
  return value ? value.slice(0, NAME_MAX) : null;
}

/**
 * 命中站内保留字/违规词时不丢弃昵称，改为追加平台标记（如「线报局（微博）」）：
 * 既保留用户在平台上的身份，又不会与本站官方身份混淆。
 */
export function oauthDisplayName(provider: OAuthProvider, raw: string): string {
  const fallback = provider === "qq" ? "QQ 用户" : "微博用户";
  const candidate = oauthNameCandidate(raw);
  if (!candidate) return fallback;
  if (!findNameProblem(candidate)) return candidate;
  return `${candidate.slice(0, NAME_MAX)}（${PROVIDER_TAG[provider]}）`;
}

/** 昵称是否需要平台标记（用于日志分类，不回显昵称本身） */
export function oauthNameTagged(provider: OAuthProvider, raw: string): boolean {
  const candidate = oauthNameCandidate(raw);
  return Boolean(candidate && findNameProblem(candidate));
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
  return provider === "qq" ? "QQ 登录" : "微博登录";
}
