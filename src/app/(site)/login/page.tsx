import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { currentUser } from "@/lib/user-auth";
import { sendCodeAction, verifyCodeAction } from "./actions";

export const metadata: Metadata = { title: "登录", robots: { index: false } };
export const dynamic = "force-dynamic";

const ERRORS: Record<string, string> = {
  email: "邮箱格式不正确",
  code: "验证码格式不对（6 位数字）",
  invalid: "验证码错误或已过期",
  create: "创建账号失败，请重试",
  rate: "操作太频繁，请 10 分钟后再试",
  smtp: "站点未配置邮件服务，暂时无法发送验证码，请联系管理员",
  send: "验证码邮件发送失败，请稍后重试或联系管理员",
};

/** 只允许站内路径，杜绝 //evil.com 这类协议相对跳转 */
function safeNext(raw: string | undefined): string {
  const v = (raw ?? "").trim();
  if (!v.startsWith("/")) return "/";
  if (v.startsWith("//") || v.startsWith("/\\")) return "/";
  if (/[\u0000-\u001f\u007f]/.test(v)) return "/";
  return v;
}

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{
    email?: string;
    sent?: string;
    dev?: string;
    error?: string;
    next?: string;
  }>;
}) {
  const user = await currentUser();
  if (user) redirect("/favorites");

  const sp = await searchParams;
  const email = sp.email ?? "";
  const next = safeNext(sp.next);

  return (
    <div className="login-wrap">
      <div className="login-card">
        <h1>登录线报局</h1>
        <p>邮箱验证码登录，无需密码。登录后可收藏线报、跨端同步已读。</p>

        {sp.error ? <div className="notice warn">{ERRORS[sp.error] ?? "操作失败"}</div> : null}

        {sp.sent ? (
          <div className="notice">
            {sp.dev
              ? "验证码已生成：开发模式下未配置 SMTP，请查看服务器控制台日志（10 分钟内有效）"
              : "验证码已生成，请查收邮件（10 分钟内有效）"}
          </div>
        ) : null}

        {!sp.sent ? (
          <form action={sendCodeAction}>
            <div className="field">
              <label htmlFor="email">邮箱</label>
              <input
                id="email"
                name="email"
                type="email"
                defaultValue={email}
                placeholder="you@example.com"
                required
              />
            </div>
            <button className="btn btn-primary" type="submit" style={{ width: "100%" }}>
              获取验证码
            </button>
          </form>
        ) : (
          <form action={verifyCodeAction}>
            <input type="hidden" name="email" value={email} />
            <input type="hidden" name="next" value={next} />
            <div className="field">
              <label htmlFor="code">验证码</label>
              <input
                id="code"
                name="code"
                inputMode="numeric"
                pattern="\d{6}"
                maxLength={6}
                placeholder="6 位数字"
                required
                autoFocus
              />
            </div>
            <button className="btn btn-primary" type="submit" style={{ width: "100%" }}>
              登录
            </button>
            <p style={{ marginTop: 12, textAlign: "center" }}>
              <a href="/login" style={{ color: "var(--color-primary)", fontSize: 12 }}>
                换个邮箱
              </a>
            </p>
          </form>
        )}
      </div>
    </div>
  );
}
