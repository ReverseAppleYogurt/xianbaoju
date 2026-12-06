import crypto from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { resolveCookieSecure, sessionTtlMs } from "./cookie-secure";
import { getUser } from "./queries";
import { decodeUserSession, encodeUserSession } from "./session-token";

const COOKIE = "zh_user";

const g = globalThis as unknown as { __zhxbUserSecret?: string };

/**
 * 用户会话签名密钥。
 *
 * 旧实现是 `USER_SECRET || ADMIN_SECRET || "zhxb-dev-secret"`：两个环境变量都没配时，
 * 任何人都能离线算出 `hex(HMAC("zhxb-dev-secret", "1.<exp>")).slice(0,32)`，
 * 伪造任意 uid 的登录态（读别人的收藏与已读）。缺失时改为进程内随机密钥。
 */
function secret(): string {
  const configured = process.env.USER_SECRET?.trim() || process.env.ADMIN_SECRET?.trim();
  if (configured) return configured;

  if (!g.__zhxbUserSecret) {
    g.__zhxbUserSecret = crypto.randomBytes(32).toString("base64url");
    console.error(
      "[安全] 未设置 USER_SECRET / ADMIN_SECRET，已生成本次进程的临时随机密钥（重启后用户需要重新获取验证码登录）"
    );
  }
  return g.__zhxbUserSecret;
}

function sign(payload: string): string {
  return crypto.createHmac("sha256", secret()).update(payload).digest("hex").slice(0, 32);
}

/** 读取本次请求的真实协议（判定逻辑见 cookie-secure.ts，纯函数可单测） */
async function requestIsHttps(): Promise<boolean> {
  const h = await headers();
  return resolveCookieSecure(h.get("x-forwarded-proto"), process.env.NODE_ENV);
}

/** 仅在 Server Action / Route Handler 中调用 */
export async function setUserCookie(userId: number) {
  // 寿命随协议变化：https 14 天；纯 http 12 小时（明文链路下缩短被劫持窗口）
  const secure = await requestIsHttps();
  const ttl = sessionTtlMs(secure);
  // 从库里取当前 epoch 而不是信任调用方：重置密码后新签发的 cookie 必须带上新版本
  const user = await getUser(userId);
  if (!user) return;
  const payload = encodeUserSession(userId, Date.now() + ttl, Number(user.auth_epoch ?? 0));
  const jar = await cookies();
  jar.set(COOKIE, `${payload}.${sign(payload)}`, {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/",
    maxAge: Math.floor(ttl / 1000),
  });
}

export async function clearUserCookie() {
  const jar = await cookies();
  jar.delete(COOKIE);
}

export async function currentUser() {
  const jar = await cookies();
  const raw = jar.get(COOKIE)?.value;
  if (!raw) return null;

  // 4 段 = <userId>.<expiresAt>.<epoch>.<sig>；旧版 3 段 cookie 一律失效
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const sig = parts[3];
  const payload = parts.slice(0, 3).join(".");
  const expected = sign(payload);
  if (sig.length !== expected.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  } catch {
    return null;
  }
  const session = decodeUserSession(payload);
  if (!session || session.expiresAt < Date.now()) return null;
  const user = await getUser(session.userId);
  // 密码重置会 +1；版本不一致即吊销，旧设备上的会话不能继续使用
  if (!user || Number(user.auth_epoch ?? 0) !== session.epoch) return null;
  return user;
}

/** 用户写操作的 CSRF 边界：Server Action 内部必须再鉴权一次，不能只靠页面渲染层 */
export async function requireUserAction() {
  const user = await currentUser();
  if (!user) redirect("/login?next=/settings/account");

  const h = await headers();
  const host = (h.get("host") ?? "").toLowerCase();
  const origin = h.get("origin");
  let badOrigin = false;
  if (origin && origin !== "null") {
    try {
      badOrigin = Boolean(host && new URL(origin).host.toLowerCase() !== host);
    } catch {
      badOrigin = true;
    }
  }
  const fetchSite = h.get("sec-fetch-site");
  if (badOrigin || (fetchSite && !["same-origin", "same-site", "none"].includes(fetchSite))) {
    redirect("/settings/account?error=origin");
  }
  return user;
}
