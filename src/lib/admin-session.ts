/**
 * 后台会话令牌的纯函数校验（不依赖 next/headers），供 isAdmin() 与 proxy 共用。
 * 单独成文件是为了让 node:test 能直接加载——auth.ts 顶层 import 了 next/headers，
 * 在纯 node 环境下无法解析（与 stat-collect.ts 从 proxy 下沉的动机相同）。
 */
import crypto from "node:crypto";

export const ADMIN_COOKIE_NAME = "zh_admin";

function readEnv(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : undefined;
}

/** 绝对寿命上限：即使 cookie 被续期，也不能超过此值 */
function maxSessionMs(): number {
  const raw = Number(process.env.ADMIN_SESSION_MAX_HOURS ?? 24);
  return (Number.isFinite(raw) && raw > 0 ? raw : 24) * 60 * 60 * 1000;
}

const g = globalThis as unknown as { __zhxbEphemeralSecret?: string };

/** 与 auth.ts 共用的会话签名密钥读取逻辑（生产缺 ADMIN_SECRET 时生成本进程临时密钥） */
export function sessionSecret(): string {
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

function sessionEpoch(): string {
  return process.env.ADMIN_SESSION_EPOCH?.trim() || "1";
}

export function signSession(payload: string): string {
  return crypto
    .createHmac("sha256", sessionSecret())
    .update(`admin:${payload}:${sessionEpoch()}`)
    .digest("base64url");
}

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** 纯函数校验后台会话令牌；与 isAdmin() 同口径，proxy 用它豁免 PV 采集 */
export function verifyAdminSessionToken(raw: string | undefined): boolean {
  if (!raw) return false;
  const parts = raw.split(".");
  if (parts.length !== 3) return false;
  const [exp, iat, sig] = parts;
  if (!exp || !iat || !sig) return false;

  const payload = `${exp}.${iat}`;
  if (!safeEqual(sig, signSession(payload))) return false;

  const expMs = Number(exp);
  const iatMs = Number(iat);
  if (!Number.isFinite(expMs) || !Number.isFinite(iatMs) || expMs <= Date.now()) return false;
  if (iatMs > Date.now() + 60_000) return false;
  return Date.now() - iatMs <= maxSessionMs();
}

/** 供 auth.ts 签发了令牌时复用（payload 格式 `${exp}.${iat}`，带绝对寿命） */
export function issueSessionToken(ttlMs: number): string {
  const now = Date.now();
  const payload = `${now + ttlMs}.${now}`;
  return `${payload}.${signSession(payload)}`;
}
