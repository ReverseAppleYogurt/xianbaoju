"use server";

import { redirect } from "next/navigation";
import { consumeLoginCode, createUser, findUserByEmail, saveLoginCode } from "@/lib/queries";
import { setUserCookie } from "@/lib/user-auth";
import { rateLimit } from "@/lib/ratelimit";
import { mailConfigured, sendLoginCode } from "@/lib/mail";
import { clientIp } from "@/lib/req";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
  const ip = await clientIp();
  // 未配 TRUST_PROXY 时 ip 恒为 "local"，per-IP 桶会退化成「全站 6 次/10 分钟」：
  // 一个人就能锁死全站登录。这种部署只保留全站桶（90 次/10 分钟）。
  const perIp = ip !== "local";
  if (
    (perIp && !rateLimit(`login-send:${ip}`, 6, 10 * 60_000).ok) ||
    !rateLimit("login-send:__global", 90, 10 * 60_000).ok
  ) {
    redirect("/login?error=rate");
  }

  const email = normalizeEmail(formData.get("email"));
  if (!EMAIL_RE.test(email)) {
    redirect("/login?error=email");
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  await saveLoginCode(email, code);

  // 配了 SMTP 就必须真的把信发出去：不发而只跳 ?sent=1 会让用户一直等一封永远不来的邮件
  if (mailConfigured()) {
    try {
      await sendLoginCode(email, code);
      redirect(`/login?sent=1&email=${encodeURIComponent(email)}`);
    } catch (err) {
      console.error("[login] 验证码邮件发送失败", err);
      redirect("/login?error=send");
    }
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
