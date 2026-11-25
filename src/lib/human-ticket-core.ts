import crypto from "node:crypto";
import { ipPrefix, uaClass } from "./req-fingerprint.ts";

/**
 * 人机验证通过票据 `zh_hv` 的纯逻辑（U2）。
 *
 * 校验成功后下发 10 分钟票据：HMAC(ipPrefix + uaClass + 浏览器vid + exp)，
 * 不存完整 IP/UA，也不写数据库；票据过期、跨网段或换了浏览器实例后自动重新挑战。
 */
export const HUMAN_COOKIE = "zh_hv";
export const HUMAN_VID_COOKIE = "zh_vid";
export const HUMAN_TTL_MS = 10 * 60 * 1000;

const g = globalThis as unknown as { __zhxbHumanSecret?: string };

function secret(): string {
  const configured = process.env.HUMAN_TICKET_SECRET?.trim();
  if (configured) return configured;
  if (!g.__zhxbHumanSecret) {
    g.__zhxbHumanSecret = crypto.randomBytes(32).toString("base64url");
    console.error(
      "[安全] 未设置 HUMAN_TICKET_SECRET，人机验证票据使用进程内临时密钥（多实例需显式配置）"
    );
  }
  return g.__zhxbHumanSecret;
}

function sign(payload: string): string {
  return crypto.createHmac("sha256", secret()).update(payload).digest("hex").slice(0, 32);
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function newHumanVid(): string {
  return crypto.randomUUID();
}

/** 可单测的票据生成：过期时间固定为 now + HUMAN_TTL_MS */
export function makeHumanTicket(ip: string, ua: string, vid: string, now = Date.now()): string {
  const payload = `${now + HUMAN_TTL_MS}|${ipPrefix(ip)}|${uaClass(ua)}|${vid}`;
  return `${payload}.${sign(payload)}`;
}

/** 可单测的票据校验：伪造、过期、跨网段、跨 UA/浏览器实例都拒绝 */
export function verifyHumanTicket(
  ticket: string,
  ip: string,
  ua: string,
  vid: string,
  now = Date.now()
): boolean {
  const value = String(ticket ?? "");
  const dot = value.lastIndexOf(".");
  if (dot <= 0) return false;
  const payload = value.slice(0, dot);
  const signature = value.slice(dot + 1);
  if (!safeEqual(signature, sign(payload))) return false;

  const [expRaw, expectedIp, expectedUa, expectedVid] = payload.split("|");
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || now >= exp) return false;
  if (!vid || vid !== expectedVid) return false;
  return expectedIp === ipPrefix(ip) && expectedUa === uaClass(ua);
}
