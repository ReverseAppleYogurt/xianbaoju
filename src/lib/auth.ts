import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cookies, headers } from "next/headers";
import { insecureDevAllowed, securityConfigIssues } from "./security-config";

const COOKIE = "zh_admin";
const DEFAULT_TTL_HOURS = 12;

/** 绝对寿命上限：即使 cookie 被续期，也不能超过此值 */
function maxSessionMs(): number {
  const raw = Number(process.env.ADMIN_SESSION_MAX_HOURS ?? 24);
  return (Number.isFinite(raw) && raw > 0 ? raw : 24) * 60 * 60 * 1000;
}

/** 会话时长可配，但必须与绝对寿命同源取小；Math.round 防止小数小时把 token 撑成 4 段 */
function ttlMs(): number {
  const raw = Number(process.env.ADMIN_SESSION_TTL_HOURS ?? DEFAULT_TTL_HOURS);
  const hours = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 24 * 7) : DEFAULT_TTL_HOURS;
  return Math.min(Math.round(hours * 60 * 60 * 1000), maxSessionMs());
}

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
  // 固定在 data/ 下：Turbopack 对动态 path.resolve(DB_PATH) 会判定「全项目 tracing」并报错
  const dir = path.join(process.cwd(), "data");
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

  // 只有显式放行的开发态才用 README 里的公开默认口令；其余（含 NODE_ENV 误配）
  // 一律生成一次性随机口令，避免把默认口令带到公网。
  if (insecureDevAllowed()) return "zihai2026";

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
  const now = Date.now();
  // payload 带签发时间：既能算绝对寿命，也能在排查时区分「旧 cookie」与「伪造」
  const payload = `${now + ttlMs()}.${now}`;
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

  const parts = raw.split(".");
  if (parts.length !== 3) return false;
  const [exp, iat, sig] = parts;
  if (!exp || !iat || !sig) return false;

  const payload = `${exp}.${iat}`;
  if (!safeEqual(sig, sign(payload))) return false;

  const expMs = Number(exp);
  const iatMs = Number(iat);
  if (!Number.isFinite(expMs) || !Number.isFinite(iatMs) || expMs <= Date.now()) return false;

  // 绝对寿命：即使 cookie 被续期，也不能超过 ADMIN_SESSION_MAX_HOURS（默认 24h）
  if (iatMs > Date.now() + 60_000) return false;
  return Date.now() - iatMs <= maxSessionMs();
}

/**
 * cookie 的 Secure 只取决于「本次请求是否真的走 https」。
 *
 * 原先写死 `NODE_ENV === "production"`：纯 http 部署（未备案只能用 IP 访问）时，
 * 浏览器会直接丢弃带 Secure 的 Set-Cookie，表现为「口令正确但一直停在登录页」。
 * `x-forwarded-proto` 由 deploy/nginx.conf 用 `$scheme` 覆盖，客户端伪造无效；
 * 没有该头（本机直连）时退回 NODE_ENV 判断，保持原有行为。
 * 注意：http 下 cookie 与口令都是明文传输，这只是让部署能用，不等于安全——应尽快上 https。
 */
async function requestIsHttps(): Promise<boolean> {
  const h = await headers();
  const proto = (h.get("x-forwarded-proto") ?? "").split(",")[0].trim().toLowerCase();
  if (proto === "https") return true;
  if (proto === "http") return false;
  return process.env.NODE_ENV === "production";
}

/** 仅在 Server Action / Route Handler 中调用 */
export async function signIn(password: string): Promise<boolean> {
  if (!safeEqual(password, adminPassword())) return false;
  const secure = await requestIsHttps();
  if (!secure) {
    console.warn(JSON.stringify({ event: "admin_cookie_insecure", reason: "plain-http" }));
  }
  const jar = await cookies();
  jar.set(COOKIE, issueToken(), {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/",
    maxAge: Math.floor(ttlMs() / 1000),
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
