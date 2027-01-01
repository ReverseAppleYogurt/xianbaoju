import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * 访客执行证明（2027-01-01）：区分「真的执行了页面 JS 的浏览器」与「只发 HTTP 请求的脚本」。
 *
 * 为什么需要：proxy 在 HTML 响应阶段就记 pageview，任何带真浏览器 UA 的脚本（curl / 无头池 /
 * 代理池）都能刷出 UV；服务端请求特征永远猜不完。这里改走「服务端签发短期 HMAC 令牌 +
 * 浏览器 JS beacon 回传」：只有拿到 proxy 下发的 HttpOnly cookie `zhxb_vc` 且令牌与本次请求
 * 派生出的 visitor_key 匹配、时间在 TTL 内的 view_confirm 事件，才算 JS 确认。
 *
 * 隐私基线：令牌只含签发时间戳（秒）与 HMAC 摘要，不含 IP/UA 原文；不落库。
 * 非安全边界：能执行 JS 的无头浏览器仍可回传，因此风险位（webdriver/零核/零屏/软件渲染）
 * 仅作统计降噪，不用于封禁。
 */

export const VISITOR_CONFIRM_COOKIE = "zhxb_vc";
export const VISITOR_CONFIRM_TTL_MS = 30 * 60_000;
const TOKEN_CLOCK_SKEW_MS = 60_000;
const VISITOR_SALT_FALLBACK = "xianbaoju-visitor-key-v1";

/** 访客键派生盐：与 stat.ts 的 makeVisitorKey 共用，避免两处盐漂移。 */
export function visitorKeySalt(): string {
  return (
    process.env.STAT_VISITOR_SALT?.trim() ||
    process.env.ADMIN_SECRET?.trim() ||
    VISITOR_SALT_FALLBACK
  );
}

function tokenMac(visitorKey: string, tsRaw: string): string {
  return createHmac("sha256", visitorKeySalt())
    .update(`pv-confirm|${visitorKey}|${tsRaw}`)
    .digest("hex")
    .slice(0, 32);
}

/** 签发短期令牌：`<unix秒 base36>.<32位 hex HMAC(visitorKey, 秒)>`。 */
export function issueVisitorToken(visitorKey: string, nowMs: number = Date.now()): string {
  if (!visitorKey) return "";
  const tsRaw = Math.max(0, Math.floor(nowMs / 1000)).toString(36);
  return `${tsRaw}.${tokenMac(visitorKey, tsRaw)}`;
}

/** 校验令牌：格式、时钟偏差（不早于未来 60s）、TTL（30 分钟）、与 visitorKey 绑定的 HMAC。 */
export function verifyVisitorToken(
  token: string | null | undefined,
  visitorKey: string,
  nowMs: number = Date.now()
): boolean {
  if (!token || !visitorKey) return false;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return false;
  const tsRaw = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  if (!/^[0-9a-z]{1,12}$/.test(tsRaw) || !/^[0-9a-f]{32}$/.test(mac)) return false;
  const issuedMs = parseInt(tsRaw, 36) * 1000;
  if (!Number.isFinite(issuedMs)) return false;
  if (nowMs - issuedMs > VISITOR_CONFIRM_TTL_MS) return false;
  if (issuedMs - nowMs > TOKEN_CLOCK_SKEW_MS) return false;
  const expect = tokenMac(visitorKey, tsRaw);
  try {
    return timingSafeEqual(Buffer.from(mac), Buffer.from(expect));
  } catch {
    return false;
  }
}

/** 客户端环境风险位（仅统计降噪，非安全边界）。 */
export const RISK_WEBDRIVER = 1;
export const RISK_NO_CPU = 2;
export const RISK_ZERO_SCREEN = 4;
export const RISK_SOFTWARE_GL = 8;
const RISK_MASK = RISK_WEBDRIVER | RISK_NO_CPU | RISK_ZERO_SCREEN | RISK_SOFTWARE_GL;

/** 客户端上报的风险位是可控输入：只接受有限非负整数并掩码到已知 4 位。 */
export function sanitizeVisitorRisk(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return 0;
  const i = Math.trunc(n);
  return i <= 0 ? 0 : i & RISK_MASK;
}

/** view_confirm 事件 extra 列的紧凑编码：`r<risk>`（如 r0 = 无风险位），供 SQL 等值过滤。 */
export function riskExtra(risk: number): string {
  return `r${sanitizeVisitorRisk(risk)}`;
}

/** extra 是否为无风险位的 JS 确认（SQL `extra = 'r0'` 的同口径纯函数）。 */
export function isCleanRiskExtra(extra: string | null | undefined): boolean {
  return (extra ?? "") === "r0";
}
