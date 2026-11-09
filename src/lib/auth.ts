import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cookies } from "next/headers";
import { securityConfigIssues } from "./security-config";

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
  const dir = path.dirname(
    path.resolve(process.env.DB_PATH?.trim() || path.join(process.cwd(), "data", "zhxb.db"))
  );
  const file = path.join(dir, ".admin-password");

  const configured = readEnv("ADMIN_PASSWORD");
  if (configured) {
    // 配置了正式口令后清掉历史临时口令文件，避免运维误用过期值
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* 文件不存在或无权限都忽略 */
    }
    return configured;
  }

  // 生产环境绝不回退到 README 里公开的 zihai2026（那等于公网后台默认口令）。
  // 改为本次进程随机密码并写入 600 权限文件；重启即失效。
  if (process.env.NODE_ENV === "production") {
    if (!g.__zhxbAdminPassword) {
      g.__zhxbAdminPassword = crypto.randomBytes(9).toString("base64url");
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, `${g.__zhxbAdminPassword}\n`, { mode: 0o600 });
        try {
          fs.chmodSync(file, 0o600);
        } catch {
          /* Windows 上 chmod 可能无效，不阻断 */
        }
        console.error(
          `[安全] 未设置 ADMIN_PASSWORD，已生成一次性后台密码并写入 ${file}（权限 600，重启失效；请尽快配置 ADMIN_PASSWORD）`
        );
      } catch (err) {
        // 写文件失败才退回日志；明确标注这行含凭据，避免被当作普通日志转发
        console.error(
          `[安全] 未设置 ADMIN_PASSWORD，一次性后台密码：${g.__zhxbAdminPassword}（此行含凭据，请勿转发；写文件失败：${String(err)}）`
        );
      }
    }
    return g.__zhxbAdminPassword;
  }

  return "zihai2026";
}

function sessionEpoch(): string {
  return process.env.ADMIN_SESSION_EPOCH?.trim() || "1";
}

function sign(payload: string): string {
  return crypto
    .createHmac("sha256", secret())
    .update(`admin:${payload}:${sessionEpoch()}`)
    .digest("base64url");
}

/**
 * 令牌自带过期时间；改 ADMIN_SECRET 或 ADMIN_SESSION_EPOCH 都可立即全量失效。
 * 后者用于「只吊销会话、不换签名密钥」的场景（如怀疑 cookie 泄露）。
 */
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

/** 生产环境启动自检：委托 security-config，避免文案与实现漂移 */
export function securityWarnings(): string[] {
  return securityConfigIssues().map((issue) => issue.message);
}
