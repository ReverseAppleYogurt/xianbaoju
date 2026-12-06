import { randomUUID } from "node:crypto";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import { CaptchaField } from "@/components/captcha-field";
import { RESET_EMAIL_COOKIE, decodePendingEmail } from "@/lib/pending-email";
import { requestResetAction } from "./actions";
import ResetForm from "./reset-form";

export const metadata: Metadata = { title: "找回密码", robots: { index: false } };
export const dynamic = "force-dynamic";

const ERRORS: Record<string, string> = {
  email: "邮箱格式不正确",
  code: "验证码格式不对（6 位数字）",
  invalid: "验证码错误或已过期，请重新获取",
  conflict: "该重置请求已失效，请重新获取验证码",
  rate: "操作太频繁，请稍后再试",
  smtp: "站点未配置邮件服务，暂时无法发送验证码，请联系管理员",
  send: "验证码邮件发送失败，请稍后重试或联系管理员",
  captcha: "图形验证码不正确或已失效，请按新图重新输入",
  confirm: "两次输入的密码不一致",
  "pwd-blank": "请填写密码",
  "pwd-short": "密码至少 8 位",
  "pwd-long": "密码最多 128 位",
  "pwd-weak": "这个密码太常见，换一个吧",
};

export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ email?: string; sent?: string; error?: string; dev?: string }>;
}) {
  const sp = await searchParams;
  const jar = await cookies();
  // 回跳失败时回填真实邮箱（只在本人的 httpOnly 响应里，不进 URL / 历史 / Referer）
  const pendingEmail = decodePendingEmail(jar.get(RESET_EMAIL_COOKIE)?.value);
  const captchaRefreshKey = sp.error ? `${sp.error}:${randomUUID()}` : "";
  const sent = Boolean(sp.sent) && !sp.error;

  return (
    <div className="login-wrap">
      <div className="login-card">
        <h1>找回密码</h1>
        <p>用注册邮箱接收验证码，验证通过后设置新密码。成功后所有旧登录会话都会失效。</p>

        {sp.error ? <div className="notice warn">{ERRORS[sp.error] ?? "操作失败"}</div> : null}
        {sent ? (
          <div className="notice">
            {sp.dev
              ? "验证码已生成：显式放行开发态未配置 SMTP，请查看服务器控制台日志（10 分钟内有效）"
              : "验证码已生成，请查收邮件（10 分钟内有效）"}
          </div>
        ) : null}

        {!sent ? (
          <form action={requestResetAction}>
            <div className="field">
              <label htmlFor="email">注册邮箱</label>
              <input
                id="email"
                name="email"
                type="email"
                defaultValue={pendingEmail}
                placeholder="you@example.com"
                autoComplete="username"
                required
              />
            </div>
            <CaptchaField refreshKey={captchaRefreshKey} />
            <button className="btn btn-primary" type="submit" style={{ width: "100%" }}>
              获取重置验证码
            </button>
          </form>
        ) : (
          <ResetForm errors={ERRORS} />
        )}

        <p className="login-foot">
          <a href="/login?mode=password">返回登录</a>
        </p>
      </div>
    </div>
  );
}
