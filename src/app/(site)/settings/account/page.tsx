import type { Metadata } from "next";
import { redirect } from "next/navigation";
import AccountExportButton from "@/components/account-export-button";
import { countUserRows, getUser, listUserOps } from "@/lib/queries";
import { currentUser } from "@/lib/user-auth";
import { displayAccountLabel, oauthEmailProvider } from "@/lib/oauth-identity";
import { deleteAccountAction } from "./actions";

export const metadata: Metadata = {
  title: "账号与隐私",
  robots: { index: false, follow: false },
};
export const dynamic = "force-dynamic";

const ERRORS: Record<string, string> = {
  origin: "请求来源校验失败，请从本站页面重新提交。",
  rate: "操作过于频繁，请稍后再试。",
  confirm: "请输入与账号一致的邮箱地址。",
  internal: "操作失败，请稍后重试或联系管理员。",
};

export default async function AccountPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; ok?: string }>;
}) {
  const session = await currentUser();
  if (!session) redirect("/login?next=/settings/account");
  const [user, counts, ops, sp] = await Promise.all([
    getUser(session.id),
    countUserRows(session.id, session.email),
    listUserOps(session.id, 20),
    searchParams,
  ]);
  if (!user) redirect("/login?next=/settings/account");
  // 第三方账号的 @oauth.local 是占位地址，不是用户邮箱，页面不展示原值
  const oauthAccount = oauthEmailProvider(user.email) !== null;

  return (
    <div className="wrap narrow">
      <h1>账号与隐私</h1>
      <p className="dim">
        账号：{displayAccountLabel(user.email)} · 昵称：{user.nickname}
      </p>
      {oauthAccount ? (
        <p className="dim">
          第三方登录账号没有邮箱，无法用邮箱找回密码；删除账号时按提示输入「删除」即可。
        </p>
      ) : null}
      {sp.error ? <p className="notice warn">{ERRORS[sp.error] ?? "操作失败。"}</p> : null}
      {sp.ok === "1" ? <p className="notice ok">数据导出已生成。</p> : null}

      <section className="card">
        <h2>我的数据</h2>
        <ul>
          <li>收藏：{counts.favorites} 条</li>
          <li>已读标记：{counts.readMarks} 条</li>
          <li>推送规则：{counts.pushRules} 条</li>
          <li>推送订阅：{counts.pushSubscriptions} 条</li>
          <li>推送通道：{counts.pushChannels} 条</li>
          <li>邮件订阅：{counts.emailSubscription ? "已订阅" : "未订阅"}</li>
        </ul>
        <AccountExportButton />
      </section>

      <section className="card">
        <h2>操作记录</h2>
        {ops.length ? (
          <ul>
            {ops.map((op, i) => (
              <li key={i}>
                {String(op.operation)} · {String(op.status)} · {String(op.created_at)}
              </li>
            ))}
          </ul>
        ) : (
          <p className="dim">暂无导出或删除记录。</p>
        )}
      </section>

      <section className="card">
        <h2>删除账号</h2>
        <p className="dim">
          删除后账号、收藏、已读、推送规则/订阅/通道与登录码会被移除；匿名评论、统计明细与备份副本按既有保留期处理。
          邮件订阅与账号独立，默认保留，勾选后一并删除。
        </p>
        <form action={deleteAccountAction} className="stack">
          {oauthAccount ? (
            <>
              <label htmlFor="confirmEmail">请输入「删除」二字以确认</label>
              <input
                id="confirmEmail"
                name="confirmEmail"
                type="text"
                required
                autoComplete="off"
              />
            </>
          ) : (
            <>
              <label htmlFor="confirmEmail">请输入当前邮箱以确认</label>
              <input
                id="confirmEmail"
                name="confirmEmail"
                type="email"
                required
                autoComplete="off"
              />
            </>
          )}
          <label>
            <input type="checkbox" name="includeEmailSubscription" />
            同时删除该邮箱的邮件订阅
          </label>
          <button className="btn btn-danger" type="submit">
            永久删除账号数据
          </button>
        </form>
      </section>
    </div>
  );
}
