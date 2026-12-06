import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * 发码后回跳只带掩码邮箱（PII 不进 URL / 历史 / Referer），
 * 真实邮箱暂存在一次性签名 cookie 中，供 verifyCodeAction / registerAction 取回。
 *
 * 这里只放纯函数：不引入 next/headers，便于 node:test 直接覆盖篡改/过期/掩码用例。
 */
export const PENDING_EMAIL_COOKIE = "zh_pending_mail";
/** 找回密码的邮箱票据单独存放，path 限定 /reset-password，与 /login 的票据互不覆盖 */
export const RESET_EMAIL_COOKIE = "zh_reset_mail";
export const PENDING_EMAIL_TTL_MS = 10 * 60 * 1000;

const g = globalThis as unknown as { __zhxbPendingMailSecret?: string };

function secret(): string {
  const configured = process.env.USER_SECRET?.trim() || process.env.ADMIN_SECRET?.trim();
  if (configured) return configured;
  if (!g.__zhxbPendingMailSecret) {
    g.__zhxbPendingMailSecret = randomBytes(32).toString("base64url");
  }
  return g.__zhxbPendingMailSecret;
}

function sign(payload: string): string {
  return createHmac("sha256", secret()).update(payload).digest("hex").slice(0, 32);
}

/** 分隔符 `|` 会被 encodeURIComponent 编码，故可用于切分 payload */
export function encodePendingEmail(email: string, expiresAt: number): string {
  const payload = `${encodeURIComponent(email.trim().toLowerCase())}|${expiresAt}`;
  return `${payload}|${sign(payload)}`;
}

/** 签名/过期/格式任一不成立即返回空串，绝不把可疑值交给消费验证码的逻辑 */
export function decodePendingEmail(raw: string | undefined, now = Date.now()): string {
  if (!raw) return "";
  const parts = raw.split("|");
  if (parts.length !== 3) return "";
  const [encoded, expRaw, sig] = parts;
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || exp <= now) return "";
  const payload = `${encoded}|${expRaw}`;
  const expected = sign(payload);
  if (sig.length !== expected.length) return "";
  try {
    if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return "";
    const email = decodeURIComponent(encoded).trim().toLowerCase();
    return email && !email.includes("|") ? email : "";
  } catch {
    return "";
  }
}

/** 掩码邮箱（如 sh***@qq.com）只用于展示，绝不能作为查验证码的 key */
export function isMaskedEmail(value: string): boolean {
  // 与 maskEmail() 输出结构严格一致：<1~2 位本地片段>***<域名>，避免误伤本地名真含 *** 的邮箱
  return /^[^@]{1,2}\*\*\*@[^@]+\.[^@]+$/.test(value);
}
