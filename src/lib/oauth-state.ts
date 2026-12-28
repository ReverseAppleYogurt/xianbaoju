import crypto from "node:crypto";
import type { OAuthProvider } from "./oauth-config";
import { safeNext } from "./safe-url";

export const OAUTH_STATE_COOKIE = "zh_oauth_state";
/** 写入与删除必须使用同一 path，否则浏览器不会删除 state cookie。 */
export const OAUTH_STATE_COOKIE_PATH = "/api/auth";
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export type OAuthState = {
  provider: OAuthProvider;
  next: string;
  expiresAt: number;
  nonce: string;
};

const g = globalThis as unknown as { __zhxbOAuthStateSecret?: string };

/** 与用户会话同口径：优先 USER_SECRET / ADMIN_SECRET，缺失时用进程内随机值 */
export function oauthStateSecret(): string {
  const configured = process.env.USER_SECRET?.trim() || process.env.ADMIN_SECRET?.trim();
  if (configured) return configured;
  if (!g.__zhxbOAuthStateSecret) {
    g.__zhxbOAuthStateSecret = crypto.randomBytes(32).toString("base64url");
  }
  return g.__zhxbOAuthStateSecret;
}

function sign(payload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex").slice(0, 32);
}

/** state 是不透明串：内容 base64url + HMAC，回调时一次性消费 */
export function encodeOAuthState(state: OAuthState, secret: string): string {
  const payload = Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

export function decodeOAuthState(raw: string, secret: string, now = Date.now()): OAuthState | null {
  const parts = String(raw ?? "").split(".");
  if (parts.length !== 2 || !parts[0] || parts[1].length !== 32) return null;
  const expected = sign(parts[0], secret);
  try {
    if (!crypto.timingSafeEqual(Buffer.from(parts[1]), Buffer.from(expected))) return null;
  } catch {
    return null;
  }
  try {
    const value = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as OAuthState;
    if (value.provider !== "qq" && value.provider !== "weibo") return null;
    if (!Number.isFinite(value.expiresAt) || value.expiresAt < now) return null;
    if (typeof value.nonce !== "string" || value.nonce.length < 16) return null;
    if (typeof value.next !== "string" || !value.next.startsWith("/")) return null;
    const next = safeNext(value.next);
    // safeNext 把非法目标一律回退到 "/"；而 "/" 本身是 start 路由生成的合法默认目标，
    // 因此只拒绝「非 "/" 输入被归一成 "/"」的协议相对/编码绕过（如 //evil.com）。
    if (next === "/" && value.next !== "/") return null;
    return { ...value, next };
  } catch {
    return null;
  }
}

export function newOAuthNonce(): string {
  return crypto.randomBytes(18).toString("base64url");
}
