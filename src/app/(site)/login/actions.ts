"use server";

import { randomInt } from "node:crypto";
import { redirect } from "next/navigation";
import { consumeLoginCode, createUser, findUserByEmail, saveLoginCode } from "@/lib/queries";
import { setUserCookie } from "@/lib/user-auth";
import { rateLimit } from "@/lib/ratelimit";
import { checkSendCodeLimit } from "@/lib/login-limits";
import { mailConfigured, sendLoginCode } from "@/lib/mail";
import { clientIp } from "@/lib/req";

/** 控制字符不属于 \s，必须显式排除，否则等价地址变体可绕开按邮箱计数的桶 */
const EMAIL_RE =
  /^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+\.[^\s@\u0000-\u001f\u007f]+$/;

/**
 * 只允许站内路径作为登录后跳转目标。
 * 仅判断 startsWith("/") 会放行 "//evil.com"（协议相对 URL）造成开放重定向。
 */
function safeNext(raw: string): string {
  const v = raw.trim();
  if (!v.startsWith("/")) return "/";
  if (v.startsWith("//") || v.startsWith("/\\")) return "/";
  // 过滤控制字符，避免 CRLF / 头注入类载荷
  if (/[\u0000-\u001f\u007f]/.test(v)) return "/";
  return v;
}

function normalizeEmail(raw: FormDataEntryValue | null): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase();
}

export async function sendCodeAction(formData: FormData) {
  const email = normalizeEmail(formData.get("email"));
  if (!EMAIL_RE.test(email)) {
    redirect("/login?error=email");
  }

  const ip = await clientIp();
  if (!checkSendCodeLimit(ip, email)) {
    redirect("/login?error=rate");
  }

  // CSPRNG：Math.random() 不是密码学安全的随机源，6 位验证码不该由它生成
  const code = String(randomInt(100000, 1000000));
  await saveLoginCode(email, code);

  // 配了 SMTP 就必须真的把信发出去：不发而只跳 ?sent=1 会让用户一直等一封永远不来的邮件
  if (mailConfigured()) {
    // redirect() 靠抛 NEXT_REDIRECT 实现，放在 try 内会被自己的 catch 吞掉：
    // 邮件已发出却跳 ?error=send，用户反复点击会重复发信并耗尽限流配额。
    try {
      await sendLoginCode(email, code);
    } catch (err) {
      console.error("[login] 验证码邮件发送失败", err);
      redirect("/login?error=send");
    }
    redirect(`/login?sent=1&email=${encodeURIComponent(email)}`);
  }

  // 安全：验证码一旦进入 URL 就等于「知道邮箱即可登录任意账号」。
  // 生产环境必须配置 SMTP_HOST，绝不回显；开发环境只打印到服务端控制台。
  if (process.env.NODE_ENV === "production") {
    console.error("[login] 生产环境未配置 SMTP_HOST，无法发送验证码，已拒绝登录请求");
    redirect("/login?error=smtp");
  }

  console.warn(`[login] 开发模式（未配置 SMTP_HOST）${email} 验证码：${code}`);
  redirect(`/login?sent=1&email=${encodeURIComponent(email)}&dev=console`);
}

export async function verifyCodeAction(formData: FormData) {
  const ip = await clientIp();
  const perIp = ip !== "local";
  if (
    (perIp && !rateLimit(`login-verify:${ip}`, 10, 10 * 60_000).ok) ||
    !rateLimit("login-verify:__global", 120, 10 * 60_000).ok
  ) {
    redirect("/login?error=rate");
  }

  const email = normalizeEmail(formData.get("email"));
  const code = String(formData.get("code") ?? "").trim();
  const next = String(formData.get("next") ?? "/");

  if (!EMAIL_RE.test(email) || !/^\d{6}$/.test(code)) {
    redirect(`/login?error=code&email=${encodeURIComponent(email)}`);
  }
  const ok = await consumeLoginCode(email, code);
  if (!ok) {
    // 只统计**失败**尝试：若在校验前无条件扣桶，攻击者乱填 10 次就能把受害者的
    // 正确验证码挡在门外，等于把刚修掉的「配额锁死」又引回验证链路。
    if (!rateLimit(`login-verify:email:${email}`, 10, 10 * 60_000).ok) {
      redirect("/login?error=rate");
    }
    redirect(`/login?error=invalid&email=${encodeURIComponent(email)}`);
  }

  let user = await findUserByEmail(email);
  if (!user) {
    const nickname = email.split("@")[0].slice(0, 16);
    const id = await createUser(email, nickname);
    user = await findUserByEmail(email);
    if (!id || !user) redirect("/login?error=create");
  }

  await setUserCookie(user.id);
  redirect(safeNext(next));
}

export async function logoutAction() {
  const { clearUserCookie } = await import("@/lib/user-auth");
  await clearUserCookie();
  redirect("/");
}
