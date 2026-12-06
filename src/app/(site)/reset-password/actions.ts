"use server";

import { randomInt } from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import {
  consumeLoginCode,
  findUserByEmail,
  invalidateResetCodes,
  resetUserPassword,
  saveLoginCode,
} from "@/lib/queries";
import { clearUserCookie } from "@/lib/user-auth";
import {
  checkResetSendLimit,
  checkResetVerifyLimit,
  penalizeResetVerifyFail,
} from "@/lib/login-limits";
import { mailConfigured, sendPasswordResetCode } from "@/lib/mail";
import { clientIp } from "@/lib/req";
import { insecureDevAllowed } from "@/lib/security-config";
import { verifyCaptchaFromFormData } from "@/lib/captcha-challenge-server";
import {
  checkCaptchaBackoff,
  checkCaptchaSubjectBackoff,
  clearCaptchaFailures,
  clearCaptchaSubjectFailures,
  recordCaptchaFailure,
  recordCaptchaSubjectFailure,
} from "@/lib/captcha-backoff";
import { hashPassword, passwordProblem } from "@/lib/password";
import { resolveCookieSecure } from "@/lib/cookie-secure";
import {
  PENDING_EMAIL_TTL_MS,
  RESET_EMAIL_COOKIE,
  decodePendingEmail,
  encodePendingEmail,
  isMaskedEmail,
} from "@/lib/pending-email";

const EMAIL_RE =
  /^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+\.[^\s@\u0000-\u001f\u007f]+$/;

function normalizeEmail(raw: FormDataEntryValue | null): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase();
}

function maskEmail(email: string): string {
  const value = String(email ?? "").trim();
  const at = value.indexOf("@");
  if (at <= 0) return "";
  const domain = value.slice(at + 1);
  if (!domain || !domain.includes(".")) return "";
  return `${value.slice(0, Math.min(2, at))}***@${domain}`;
}

/** 回跳只带掩码邮箱，真实邮箱留在签名 cookie 里 */
function backTo(email: string, extra = ""): string {
  const mail = email ? `email=${encodeURIComponent(maskEmail(email))}` : "";
  const query = [mail, extra.replace(/^&/, "")].filter(Boolean).join("&");
  return `/reset-password${query ? `?${query}` : ""}`;
}

async function resolveResetEmail(raw: FormDataEntryValue | null): Promise<string> {
  const jar = await cookies();
  const fromCookie = decodePendingEmail(jar.get(RESET_EMAIL_COOKIE)?.value);
  if (fromCookie) return fromCookie;
  const fromForm = normalizeEmail(raw);
  return fromForm && !isMaskedEmail(fromForm) ? fromForm : "";
}

async function setResetPendingEmail(email: string) {
  const h = await headers();
  const secure = resolveCookieSecure(h.get("x-forwarded-proto"), process.env.NODE_ENV);
  const jar = await cookies();
  jar.set(RESET_EMAIL_COOKIE, encodePendingEmail(email, Date.now() + PENDING_EMAIL_TTL_MS), {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/reset-password",
    maxAge: Math.floor(PENDING_EMAIL_TTL_MS / 1000),
  });
}

async function clearResetPendingEmail() {
  const jar = await cookies();
  // 设置时限定 path=/reset-password，删除必须带同一 path
  jar.delete({ name: RESET_EMAIL_COOKIE, path: "/reset-password" });
}

/** 与登录页同口径：返回 true 表示本次提交必须拒绝 */
async function captchaRejected(formData: FormData, ip: string, email: string): Promise<boolean> {
  const local = ip === "local" || ip === "unknown";
  const blocked = local ? checkCaptchaSubjectBackoff(email) : checkCaptchaBackoff(ip, email);
  if (blocked.blocked) return true;

  const decision = await verifyCaptchaFromFormData(formData);
  if (local) {
    if (decision.ok) clearCaptchaSubjectFailures(email);
    else recordCaptchaSubjectFailure(email);
  } else if (decision.ok) {
    clearCaptchaFailures(ip, email);
  } else {
    recordCaptchaFailure(ip, email);
  }
  return !decision.ok;
}

/**
 * 第一步：申请重置验证码。
 *
 * 对存在/不存在的邮箱都发同一封验证码信并走同一路径，连 SMTP 往返都不省略，
 * 避免用响应时序枚举账号（与密码登录的 DUMMY_HASH 同标准）。
 * 配了 SMTP 就必须真发，且 redirect() 必须放在 try 外（NEXT_REDIRECT 会被 catch 吞掉）。
 */
export async function requestResetAction(formData: FormData) {
  const email = normalizeEmail(formData.get("email"));
  if (!EMAIL_RE.test(email)) redirect(backTo(email, "error=email"));

  const ip = await clientIp();
  // 先过图形码再扣发码配额：否则随便填错图形码就能耗尽受害者邮箱的每小时额度
  if (await captchaRejected(formData, ip, email)) redirect(backTo(email, "error=captcha"));
  if (!checkResetSendLimit(ip, email)) redirect(backTo(email, "error=rate"));

  // purpose=reset：登录码不能重置密码，重置码也不能拿来登录
  const code = String(randomInt(100000, 1000000));
  await saveLoginCode(email, code, 10, "reset");
  await setResetPendingEmail(email);

  const sentPath = (query: string) => backTo(email, `sent=1${query}`);
  if (mailConfigured()) {
    try {
      await sendPasswordResetCode(email, code);
    } catch (err) {
      console.error("[reset] 重置验证码邮件发送失败", {
        errorType: err instanceof Error ? err.name : "unknown",
      });
      redirect(backTo(email, "error=send"));
    }
    redirect(sentPath(""));
  }

  if (!insecureDevAllowed()) {
    console.error("[reset] 未配置 SMTP_HOST，拒绝找回密码请求");
    redirect(backTo(email, "error=smtp"));
  }

  console.warn(`[reset] 显式放行开发态（未配置 SMTP_HOST）${maskEmail(email)} 重置码：${code}`);
  redirect(sentPath("&dev=console"));
}

export type ResetFormState = { error: string; nonce: number };

/**
 * 第二步：验证码 + 新密码。
 *
 * 成功路径用旧哈希做 CAS 并递增 auth_epoch；不自动签会话，统一回登录页用新密码登录。
 */
export async function resetPasswordAction(
  prev: ResetFormState,
  formData: FormData
): Promise<ResetFormState> {
  const fail = (error: string): ResetFormState => ({ error, nonce: prev.nonce + 1 });
  const email = await resolveResetEmail(formData.get("email"));
  const code = String(formData.get("code") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  const confirm = String(formData.get("confirm") ?? "");

  if (!EMAIL_RE.test(email)) return fail("email");

  const ip = await clientIp();
  if (!checkResetVerifyLimit(ip)) return fail("rate");
  if (await captchaRejected(formData, ip, email)) return fail("captcha");

  const problem = passwordProblem(password);
  if (problem) return fail(`pwd-${problem}`);
  if (password !== confirm) return fail("confirm");
  if (!/^\d{6}$/.test(code)) return fail("code");

  if (!(await consumeLoginCode(email, code, "reset"))) {
    // 只在失败后扣邮箱桶，避免乱猜把受害者的正确验证码挡在门外
    if (!penalizeResetVerifyFail(email)) return fail("rate");
    return fail("invalid");
  }

  const user = await findUserByEmail(email);
  if (!user) return fail("invalid");

  const hash = await hashPassword(password);
  if (!(await resetUserPassword(user.id, hash, user.password_hash ?? ""))) return fail("conflict");
  // 本次改密已生效：其余未消费的重置码一并作废，不能留作第二次改密的凭据
  await invalidateResetCodes(email);

  await clearResetPendingEmail();
  // 若当前浏览器还开着旧会话，重置成功后也必须退出
  await clearUserCookie();
  redirect("/login?mode=password&reset=1");
}
