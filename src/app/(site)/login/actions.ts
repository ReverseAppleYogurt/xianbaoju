"use server";

import { randomInt } from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { recordLoginStat } from "@/lib/stat";
import {
  consumeLoginCode,
  createUser,
  createUserWithPassword,
  findUserByEmail,
  saveLoginCode,
  setUserPassword,
} from "@/lib/queries";
import { clearUserCookie, setUserCookie } from "@/lib/user-auth";
import { rateLimit } from "@/lib/ratelimit";
import {
  checkPasswordLoginLimit,
  checkRegisterLimit,
  checkSendCodeLimit,
  penalizePasswordFail,
} from "@/lib/login-limits";
import { mailConfigured, sendLoginCode } from "@/lib/mail";
import { clientIp } from "@/lib/req";
import { safeNext, withNext } from "@/lib/safe-url";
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
import { DUMMY_HASH, hashPassword, passwordProblem, verifyPassword } from "@/lib/password";
import { findNameProblem } from "@/lib/content-guard";
import { resolveCookieSecure } from "@/lib/cookie-secure";
import {
  PENDING_EMAIL_COOKIE,
  PENDING_EMAIL_TTL_MS,
  decodePendingEmail,
  encodePendingEmail,
  isMaskedEmail,
} from "@/lib/pending-email";

/** 控制字符不属于 \s，必须显式排除，否则等价地址变体可绕开按邮箱计数的桶 */
const EMAIL_RE =
  /^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+\.[^\s@\u0000-\u001f\u007f]+$/;

function normalizeEmail(raw: FormDataEntryValue | null): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase();
}

/**
 * 登录页三种模式。mode 只影响「回跳到哪个表单 / 发码后停在哪一步」，
 * 不参与任何权限判断，所以取值必须显式白名单化（不能直接把 searchParams 写回 URL）。
 */
type Mode = "password" | "code" | "register";

function normalizeMode(raw: FormDataEntryValue | null): Mode {
  const value = String(raw ?? "");
  return value === "register" || value === "code" ? value : "password";
}

/** 邮箱属于 PII：回跳 URL 只带掩码，避免进入浏览器历史、访问日志与 Referer */
function maskEmail(email: string): string {
  const value = String(email ?? "").trim();
  const at = value.indexOf("@");
  if (at <= 0) return "";
  const domain = value.slice(at + 1);
  if (!domain || !domain.includes(".")) return "";
  return `${value.slice(0, Math.min(2, at))}***@${domain}`;
}

function backTo(mode: Mode, email: string, extra = ""): string {
  const base = `/login?mode=${mode}`;
  const mail = email ? `&email=${encodeURIComponent(maskEmail(email))}` : "";
  return `${base}${mail}${extra}`;
}

/**
 * 取回发码时的真实邮箱。
 *
 * 回跳 URL 只带掩码（PII 不进历史/日志），因此必须优先读签名 cookie；
 * cookie 缺失时兼容旧链接与 e2e 直接带全邮箱的 URL，但绝不接受掩码值。
 */
async function resolvePendingEmail(raw: FormDataEntryValue | null): Promise<string> {
  const jar = await cookies();
  const fromCookie = decodePendingEmail(jar.get(PENDING_EMAIL_COOKIE)?.value);
  if (fromCookie) return fromCookie;
  const fromForm = normalizeEmail(raw);
  return fromForm && !isMaskedEmail(fromForm) ? fromForm : "";
}

async function setPendingEmail(email: string) {
  const h = await headers();
  const secure = resolveCookieSecure(h.get("x-forwarded-proto"), process.env.NODE_ENV);
  const jar = await cookies();
  jar.set(PENDING_EMAIL_COOKIE, encodePendingEmail(email, Date.now() + PENDING_EMAIL_TTL_MS), {
    httpOnly: true,
    sameSite: "lax",
    secure,
    path: "/login",
    maxAge: Math.floor(PENDING_EMAIL_TTL_MS / 1000),
  });
}

async function clearPendingEmail() {
  const jar = await cookies();
  // 设置时限定 path=/login，删除必须带同一 path；只传 name 会删掉 path=/ 的同名 cookie
  jar.delete({ name: PENDING_EMAIL_COOKIE, path: "/login" });
}

/** 登录/注册成功统计（fire-and-forget）；UA 只读 header，绝不记邮箱或用户 id。 */
async function noteLogin(ip: string): Promise<void> {
  try {
    const h = await headers();
    recordLoginStat({
      ip,
      ua: h.get("user-agent") ?? "",
      // HTTPS 下浏览器按 Accept-CH 记忆后会带高熵 UA-CH 头；纯 HTTP 下为空
      hints: {
        model: h.get("sec-ch-ua-model"),
        platform: h.get("sec-ch-ua-platform"),
        platformVersion: h.get("sec-ch-ua-platform-version"),
      },
    });
  } catch {
    /* 统计失败不影响登录 */
  }
}

/**
 * 验证码校验（图形/算术共用，一次性）。
 *
 * 返回 true 表示「这次提交必须被拒绝」。
 * 委托统一 wrapper，避免登录链路与评论/反馈链路的规则漂移。
 */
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

export async function sendCodeAction(formData: FormData) {
  const email = normalizeEmail(formData.get("email"));
  const next = safeNext(String(formData.get("next") ?? "/"));
  const mode = normalizeMode(formData.get("mode"));
  if (!EMAIL_RE.test(email)) {
    redirect(withNext(backTo(mode, email, "&error=email"), next));
  }

  const ip = await clientIp();
  if (!checkSendCodeLimit(ip, email)) {
    redirect(withNext(backTo(mode, email, "&error=rate"), next));
  }

  // CSPRNG：Math.random() 不是密码学安全的随机源，6 位验证码不该由它生成
  const code = String(randomInt(100000, 1000000));
  await saveLoginCode(email, code);
  await setPendingEmail(email);

  const sentPath = (query: string) => withNext(`${backTo(mode, email, `&sent=1${query}`)}`, next);

  // 配了 SMTP 就必须真的把信发出去：不发而只跳 ?sent=1 会让用户一直等一封永远不来的邮件
  if (mailConfigured()) {
    // redirect() 靠抛 NEXT_REDIRECT 实现，放在 try 内会被自己的 catch 吞掉：
    // 邮件已发出却跳 ?error=send，用户反复点击会重复发信并耗尽限流配额。
    try {
      await sendLoginCode(email, code);
    } catch (err) {
      console.error("[login] 验证码邮件发送失败", {
        errorType: err instanceof Error ? err.name : "unknown",
      });
      redirect(withNext(backTo(mode, email, "&error=send"), next));
    }
    redirect(sentPath(""));
  }

  // 安全：验证码一旦进入 URL 就等于「知道邮箱即可登录任意账号」。
  // 只有显式放行的开发态才把码打到服务端控制台；NODE_ENV 误配也按生产拒绝。
  if (!insecureDevAllowed()) {
    console.error("[login] 未配置 SMTP_HOST，无法发送验证码，已拒绝登录请求");
    redirect(withNext(backTo(mode, email, "&error=smtp"), next));
  }

  console.warn(`[login] 显式放行开发态（未配置 SMTP_HOST）${maskEmail(email)} 验证码：${code}`);
  redirect(sentPath("&dev=console"));
}

export async function verifyCodeAction(formData: FormData) {
  const ip = await clientIp();
  const next = safeNext(String(formData.get("next") ?? "/"));
  const perIp = ip !== "local";
  if (
    (perIp && !rateLimit(`login-verify:${ip}`, 10, 10 * 60_000).ok) ||
    !rateLimit("login-verify:__global", 120, 10 * 60_000).ok
  ) {
    redirect(withNext("/login?mode=code&error=rate", next));
  }

  const email = await resolvePendingEmail(formData.get("email"));
  const code = String(formData.get("code") ?? "").trim();

  if (!EMAIL_RE.test(email) || !/^\d{6}$/.test(code)) {
    redirect(withNext(backTo("code", email, "&sent=1&error=code"), next));
  }
  const ok = await consumeLoginCode(email, code);
  if (!ok) {
    // 只统计**失败**尝试：若在校验前无条件扣桶，攻击者乱填 10 次就能把受害者的
    // 正确验证码挡在门外，等于把刚修掉的「配额锁死」又引回验证链路。
    if (!rateLimit(`login-verify:email:${email}`, 10, 10 * 60_000).ok) {
      redirect(withNext("/login?mode=code&error=rate", next));
    }
    redirect(withNext(backTo("code", email, "&sent=1&error=invalid"), next));
  }

  let user = await findUserByEmail(email);
  if (!user) {
    const nickname = email.split("@")[0].slice(0, 16);
    // 老账号（围栏上线前建的）仍可登录；只拦新建账号，避免把存量用户锁在门外。
    if (findNameProblem(nickname)) redirect(withNext("/login?mode=code&error=name", next));
    const id = await createUser(email, nickname);
    user = await findUserByEmail(email);
    if (!id || !user) redirect(withNext("/login?mode=code&error=create", next));
  }

  await noteLogin(ip);
  await setUserCookie(user.id);
  await clearPendingEmail();
  redirect(safeNext(next));
}

/**
 * 邮箱 + 密码登录。
 *
 * 与验证码登录并列存在，不替代：验证码登录是「没设密码/忘记密码」的兜底通道，
 * 密码登录是日常主路径。两者共用 zh_user 会话 cookie。
 */
export async function loginPasswordAction(formData: FormData) {
  const email = normalizeEmail(formData.get("email"));
  const password = String(formData.get("password") ?? "");
  const next = safeNext(String(formData.get("next") ?? "/"));

  if (!EMAIL_RE.test(email)) {
    redirect(withNext(backTo("password", email, "&error=email"), next));
  }

  const ip = await clientIp();
  // 先扣 IP/全站桶，再校验图形码：否则「出图」成了唯一的成本，密码尝试本身不花配额
  if (!checkPasswordLoginLimit(ip)) {
    redirect(withNext("/login?mode=password&error=rate", next));
  }
  if (await captchaRejected(formData, ip, email)) {
    redirect(withNext(backTo("password", email, "&error=captcha"), next));
  }
  if (!password || password.length > 128) {
    redirect(withNext(backTo("password", email, "&error=password"), next));
  }

  const user = await findUserByEmail(email);
  const stored = user?.password_hash ?? "";
  // 用户不存在 / 没设密码时也跑一次同成本的 scrypt：否则「查无此人」的响应明显更快，
  // 可被用来批量判断某个邮箱是否注册过。
  const matched = await verifyPassword(password, stored || DUMMY_HASH);

  if (!user || !matched || !stored) {
    if (!penalizePasswordFail(email)) {
      redirect(withNext("/login?mode=password&error=rate", next));
    }
    // 「有账号但没密码」单独提示：这帮人是从验证码登录迁移过来的老用户，
    // 笼统报「密码错」只会让他们反复试一个根本不存在的密码。
    const error = user && !stored ? "nopwd" : "credential";
    redirect(withNext(backTo("password", email, `&error=${error}`), next));
  }

  await noteLogin(ip);
  await setUserCookie(user.id);
  redirect(safeNext(next));
}

/**
 * 注册：邮箱 + 密码 + 邮箱验证码 + 图形验证码。
 *
 * 为什么注册也要邮箱验证码：否则任何人可以拿别人的邮箱注册，之后邮箱主人
 * 想用验证码登录时会直接登进这个「被别人设过密码」的账号。
 * 已有账号但没设密码（历史验证码用户）走同一条路径补设密码，不重复建号。
 */

/** 注册失败上下文：原生 form action 用它拼 URL 错误码，客户端 action 只取 error */
type RegisterFailure = { error: string; email: string; next: string; sent: boolean };

async function handleRegister(formData: FormData): Promise<RegisterFailure> {
  const email = await resolvePendingEmail(formData.get("email"));
  const password = String(formData.get("password") ?? "");
  const confirm = String(formData.get("confirm") ?? "");
  const code = String(formData.get("code") ?? "").trim();
  const next = safeNext(String(formData.get("next") ?? "/"));
  const fail = (error: string, sent = true): RegisterFailure => ({ error, email, next, sent });

  if (!EMAIL_RE.test(email)) return fail("email", false);

  const ip = await clientIp();
  if (!checkRegisterLimit(ip)) return fail("rate", false);
  if (await captchaRejected(formData, ip, email)) return fail("captcha");

  const problem = passwordProblem(password);
  if (problem) return fail(`pwd-${problem}`);
  if (password !== confirm) return fail("confirm");
  if (!/^\d{6}$/.test(code)) return fail("code");

  // 邮箱验证码先消费：没通过邮箱验证就不该落密码（否则等同于无条件注册）；
  // 也不能在读库/判重之前提前返回，否则「该邮箱有没有账号」可被无码枚举。
  if (!(await consumeLoginCode(email, code))) {
    if (!rateLimit(`login-verify:email:${email}`, 10, 10 * 60_000).ok) return fail("rate", false);
    return fail("invalid");
  }

  const existing = await findUserByEmail(email);
  // 已设过密码 / 并发抢占失败统一走同一个提示，不暴露账号当前是哪种状态。
  if (existing?.password_hash) return fail("exists");

  const hash = await hashPassword(password);
  const nickname = email.split("@")[0].slice(0, 16);
  if (!existing && findNameProblem(nickname)) return fail("name");

  let userId = existing?.id ?? 0;
  if (existing) {
    // CAS 只允许给「无密码」账号补写；返回 false 说明并发者已写入密码，绝不签会话。
    if (!(await setUserPassword(existing.id, hash))) return fail("exists");
  } else {
    // 只有本次 INSERT 真的落行才允许签会话：OR IGNORE 命中说明并发者先注册了。
    if (!(await createUserWithPassword(email, nickname, hash))) return fail("exists");
    const created = await findUserByEmail(email);
    // 回查还要确认 hash 就是本次写入的那份，否则同样不签会话。
    if (!created || created.password_hash !== hash) return fail("exists");
    userId = created.id;
  }

  if (!userId) return fail("exists");
  await noteLogin(ip);
  await setUserCookie(userId);
  await clearPendingEmail();
  redirect(safeNext(next));
}

/** 兼容入口：保留原 registerAction 的 URL 错误码回跳语义；页面当前使用下面的 useActionState 版本 */
export async function registerAction(formData: FormData) {
  const f = await handleRegister(formData);
  redirect(
    withNext(backTo("register", f.email, `${f.sent ? "&sent=1" : ""}&error=${f.error}`), f.next)
  );
}

export type RegisterFormState = { error: string; nonce: number };

/** useActionState 路径：错误不导航，客户端表单保留已填内容，只换验证码 */
export async function registerFormAction(
  prev: RegisterFormState,
  formData: FormData
): Promise<RegisterFormState> {
  const f = await handleRegister(formData);
  return { error: f.error, nonce: prev.nonce + 1 };
}

export async function logoutAction() {
  await clearUserCookie();
  redirect("/");
}
