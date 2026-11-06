import type { Metadata } from "next";
import { loginAction } from "../actions";

export const metadata: Metadata = { title: "后台登录", robots: { index: false } };

export default async function AdminLoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;

  return (
    <div className="login-wrap">
      <form className="login-card" action={loginAction}>
        <h1>线报局 · 后台</h1>
        <p>请输入部署时在 ADMIN_PASSWORD 中配置的后台密码。</p>

        {error ? (
          <div className="notice warn" style={{ marginBottom: 12 }}>
            {error === "rate" ? "尝试过于频繁，请 10 分钟后再试。" : "密码不正确，请重试。"}
          </div>
        ) : null}

        <div className="field">
          <label htmlFor="password">管理密码</label>
          <input id="password" name="password" type="password" autoFocus required />
        </div>

        <button className="btn btn-primary" type="submit" style={{ width: "100%" }}>
          登录后台
        </button>
      </form>
    </div>
  );
}
