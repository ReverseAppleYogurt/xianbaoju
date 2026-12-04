import { randomUUID } from "node:crypto";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { currentUser } from "@/lib/user-auth";
import { CaptchaField } from "@/components/captcha-field";
import { loginPasswordAction, registerAction, sendCodeAction, verifyCodeAction } from "./actions";
import { safeNext } from "@/lib/safe-url";

export const metadata: Metadata = { title: "登录", robots: { index: false } };
export const dynamic = "force-dynamic";

const ERRORS: Record<string, string> = {
  email: "邮箱格式不正确",
  code: "验证码格式不对（6 位数字）",
  invalid: "验证码错误或已过期",
  create: "创建账号失败，请重试",
  rate: "操作太频繁，请稍后再试",
  smtp: "站点未配置邮件服务，暂时无法发送验证码，请联系管理员",
  send: "验证码邮件发送失败，请稍后重试或联系管理员",
  captcha: "图形验证码不正确或已失效，请按新图重新输入",
  credential: "邮箱或密码不正确",
  nopwd: "该邮箱还没有设置密码：请到「注册」设置密码，或改用邮箱验证码登录",
  password: "请填写密码",
  confirm: "两次输入的密码不一致",
  exists: "该邮箱已注册，请直接登录",
  name: "该用户名包含平台保留字或不合规内容，请更换邮箱后重试",
  "pwd-blank": "请填写密码",
  "pwd-short": "密码至少 8 位",
  "pwd-long": "密码最多 128 位",
  "pwd-weak": "这个密码太常见，换一个吧",
};

type Mode = "password" | "code" | "register";

const TABS: { mode: Mode; label: string }[] = [
  { mode: "password", label: "密码登录" },
  { mode: "code", label: "邮箱验证码" },
  { mode: "register", label: "注册" },
];

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{
    email?: string;
    sent?: string;
    dev?: string;
    error?: string;
    next?: string;
    mode?: string;
  }>;
}) {
  const user = await currentUser();
  if (user) redirect("/favorites");

  const sp = await searchParams;
  const email = sp.email ?? "";
  const next = safeNext(sp.next);
  // 提交失败（任何 error）后 actions.ts 的 captchaRejected 都会删掉 zh_cap cookie，
  // 旧图对应的票据已作废。给 CaptchaField 一个每次回跳都不同的 refreshKey，强制重挂载换图；
  // 否则软导航复用组件实例，用户改正密码后仍必然 error=captcha。
  // 纯用 searchParams 拼 key 不够：连续两次 error=captcha 且 email 不变时 URL 完全相同，
  // key 不变就仍会锁死；故仅在「有 error 的回跳」追加服务端 nonce。
  // 首屏（无 error）固定空串：SSR 输出里没有任何随机值，hydration 不会 mismatch。
  const captchaRefreshKey = sp.error ? `${sp.error}:${randomUUID()}` : "";
  const sent = Boolean(sp.sent);
  // 旧链接 /login?sent=1&email=... 没有 mode，按验证码模式处理，保持向后兼容
  const mode: Mode =
    sp.mode === "register"
      ? "register"
      : sp.mode === "code" || (!sp.mode && sent)
        ? "code"
        : "password";

  const link = (target: Mode) =>
    `/login?mode=${target}${next !== "/" ? `&next=${encodeURIComponent(next)}` : ""}`;

  return (
    <div className="login-wrap">
      <div className="login-card">
        <h1>{mode === "register" ? "注册线报局" : "登录线报局"}</h1>
        <p>
          {mode === "password"
            ? "邮箱 + 密码登录，需输入图形验证码。登录后可收藏线报、跨端同步已读。"
            : mode === "register"
              ? "注册需先验证邮箱，再设置密码（至少 8 位）。"
              : "邮箱验证码登录，无需密码。适合忘记密码或只想临时登录。"}
        </p>

        <nav className="login-tabs">
          {TABS.map((tab) => (
            <a
              key={tab.mode}
              href={link(tab.mode)}
              className={tab.mode === mode ? "active" : ""}
              aria-current={tab.mode === mode ? "page" : undefined}
            >
              {tab.label}
            </a>
          ))}
        </nav>

        {sp.error ? <div className="notice warn">{ERRORS[sp.error] ?? "操作失败"}</div> : null}

        {sent && (mode === "code" || mode === "register") ? (
          <div className="notice">
            {sp.dev
              ? "验证码已生成：显式放行开发态未配置 SMTP，请查看服务器控制台日志（10 分钟内有效）"
              : "验证码已生成，请查收邮件（10 分钟内有效）"}
          </div>
        ) : null}

        {mode === "password" ? (
          <form action={loginPasswordAction}>
            <input type="hidden" name="next" value={next} />
            <div className="field">
              <label htmlFor="email">邮箱</label>
              <input
                id="email"
                name="email"
                type="email"
                defaultValue={email}
                placeholder="you@example.com"
                autoComplete="username"
                required
              />
            </div>
            <div className="field">
              <label htmlFor="password">密码</label>
              <input
                id="password"
                name="password"
                type="password"
                autoComplete="current-password"
                placeholder="账号密码"
                required
              />
            </div>
            <CaptchaField refreshKey={captchaRefreshKey} />
            <button className="btn btn-primary" type="submit" style={{ width: "100%" }}>
              登录
            </button>
            <p className="login-foot">
              还没有账号？<a href={link("register")}>邮箱注册</a>
              <span className="sep">·</span>
              <a href={link("code")}>用验证码登录</a>
            </p>
          </form>
        ) : null}

        {mode === "code" && !sent ? (
          <form action={sendCodeAction}>
            <input type="hidden" name="mode" value="code" />
            <input type="hidden" name="next" value={next} />
            <div className="field">
              <label htmlFor="email">邮箱</label>
              <input
                id="email"
                name="email"
                type="email"
                defaultValue={email}
                placeholder="you@example.com"
                autoComplete="username"
                required
              />
            </div>
            <button className="btn btn-primary" type="submit" style={{ width: "100%" }}>
              获取验证码
            </button>
            <p className="login-foot">
              已设过密码？<a href={link("password")}>用密码登录</a>
            </p>
          </form>
        ) : null}

        {mode === "code" && sent ? (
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
            <p className="login-foot">
              <a href={link("code")}>换个邮箱</a>
            </p>
          </form>
        ) : null}

        {mode === "register" && !sent ? (
          <form action={sendCodeAction}>
            <input type="hidden" name="mode" value="register" />
            <input type="hidden" name="next" value={next} />
            <div className="field">
              <label htmlFor="email">邮箱</label>
              <input
                id="email"
                name="email"
                type="email"
                defaultValue={email}
                placeholder="you@example.com"
                autoComplete="username"
                required
              />
            </div>
            <button className="btn btn-primary" type="submit" style={{ width: "100%" }}>
              获取验证码
            </button>
            <p className="login-foot">
              已有账号？<a href={link("password")}>去登录</a>
            </p>
          </form>
        ) : null}

        {mode === "register" && sent ? (
          <form action={registerAction}>
            <input type="hidden" name="email" value={email} />
            <input type="hidden" name="next" value={next} />
            <div className="field">
              <label htmlFor="reg-email">邮箱</label>
              <input id="reg-email" value={email} readOnly disabled />
            </div>
            <div className="field">
              <label htmlFor="code">邮箱验证码</label>
              <input
                id="code"
                name="code"
                inputMode="numeric"
                pattern="\d{6}"
                maxLength={6}
                placeholder="6 位数字"
                required
              />
            </div>
            <div className="field">
              <label htmlFor="reg-password">设置密码</label>
              <input
                id="reg-password"
                name="password"
                type="password"
                autoComplete="new-password"
                minLength={8}
                maxLength={128}
                placeholder="至少 8 位"
                required
              />
            </div>
            <div className="field">
              <label htmlFor="reg-confirm">确认密码</label>
              <input
                id="reg-confirm"
                name="confirm"
                type="password"
                autoComplete="new-password"
                minLength={8}
                maxLength={128}
                placeholder="再输一次"
                required
              />
            </div>
            <CaptchaField refreshKey={captchaRefreshKey} />
            <button className="btn btn-primary" type="submit" style={{ width: "100%" }}>
              注册并登录
            </button>
            <p className="login-foot">
              <a href={link("register")}>换个邮箱</a>
              <span className="sep">·</span>
              <a href={link("password")}>已有账号？去登录</a>
            </p>
          </form>
        ) : null}
      </div>
    </div>
  );
}
