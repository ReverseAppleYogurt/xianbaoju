import crypto from "node:crypto";
import { cookies } from "next/headers";

const COOKIE = "zh_admin";
const TTL_MS = 1000 * 60 * 60 * 24 * 7;

const g = globalThis as unknown as {
  __zhxbEphemeralSecret?: string;
  __zhxbAdminPassword?: string;
};

function readEnv(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : undefined;
}

/**
 * 会话签名密钥。生产环境缺失时**不再退化成公开的硬编码常量**（那等于任何人都能伪造后台 cookie），
 * 而是生成一个仅存在于本次进程的随机密钥：后台会话在重启后失效，但不会被伪造。
 */
function secret(): string {
  const configured = readEnv("ADMIN_SECRET");
  if (configured) return configured;

  if (!g.__zhxbEphemeralSecret) {
    g.__zhxbEphemeralSecret = crypto.randomBytes(32).toString("base64url");
    console.error(
      "[安全] 未设置 ADMIN_SECRET，已生成本次进程的临时随机密钥（重启后所有后台会话失效）"
    );
  }
  return g.__zhxbEphemeralSecret;
}

export function adminPassword(): string {
  const configured = readEnv("ADMIN_PASSWORD");
  if (configured) return configured;

  // 生产环境绝不回退到 README 里公开的 zihai2026（那等于公网后台默认口令）。
  // 改为本次进程随机密码并打到服务端日志：运维从日志取，重启即失效。
  if (process.env.NODE_ENV === "production") {
    if (!g.__zhxbAdminPassword) {
      g.__zhxbAdminPassword = crypto.randomBytes(9).toString("base64url");
      console.error(
        `[安全] 未设置 ADMIN_PASSWORD，已生成一次性后台密码：${g.__zhxbAdminPassword}（重启后失效，请尽快配置 ADMIN_PASSWORD）`
      );
    }
    return g.__zhxbAdminPassword;
  }

  return "zihai2026";
}

function sign(payload: string): string {
  return crypto.createHmac("sha256", secret()).update(`admin:${payload}`).digest("base64url");
}

/** 令牌自带过期时间，泄露后最多 7 天有效（改 ADMIN_SECRET 可立即全量失效） */
function issueToken(): string {
  const payload = String(Date.now() + TTL_MS);
  return `${payload}.${sign(payload)}`;
}

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export async function isAdmin(): Promise<boolean> {
  const jar = await cookies();
  const raw = jar.get(COOKIE)?.value;
  if (!raw) return false;

  const [payload, sig] = raw.split(".");
  if (!payload || !sig) return false;
  if (!safeEqual(sig, sign(payload))) return false;
  return Number(payload) > Date.now();
}

/** 仅在 Server Action / Route Handler 中调用 */
export async function signIn(password: string): Promise<boolean> {
  if (!safeEqual(password, adminPassword())) return false;
  const jar = await cookies();
  jar.set(COOKIE, issueToken(), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: Math.floor(TTL_MS / 1000),
  });
  return true;
}

export async function signOut(): Promise<void> {
  const jar = await cookies();
  jar.delete(COOKIE);
}

/** 生产环境启动自检：用默认密钥等于没锁门 */
export function securityWarnings(): string[] {
  const warns: string[] = [];
  if (!process.env.ADMIN_PASSWORD) warns.push("未设置 ADMIN_PASSWORD（正在使用默认密码）");
  if (!process.env.ADMIN_SECRET) warns.push("未设置 ADMIN_SECRET（会话可被伪造）");
  if (!process.env.WORKER_TOKEN) warns.push("未设置 WORKER_TOKEN（采集接口复用 ADMIN_SECRET）");
  if (!process.env.IMG_PROXY_SECRET && !process.env.ADMIN_SECRET) {
    warns.push(
      "未设置 IMG_PROXY_SECRET / ADMIN_SECRET（图片代理使用进程内临时密钥；多副本必须显式配置同一密钥）"
    );
  }
  return warns;
}
