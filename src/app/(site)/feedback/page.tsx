import type { Metadata } from "next";
import { headers } from "next/headers";
import { listFeedback } from "@/lib/queries";
import { relativeTime } from "@/lib/format";
import { submitFeedbackAction } from "./actions";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "留言反馈",
  description: "线报失效、活动结束、内容纠错与功能建议，都可以在这里留言反馈。",
  alternates: { canonical: "/feedback" },
  robots: { index: false },
};

const ERRORS: Record<string, string> = {
  empty: "反馈内容不能为空，请写下具体是哪条线报、遇到了什么问题。",
  rate: "提交太频繁了，请 10 分钟后再试。",
  dup: "这条内容刚刚已经提交过，请勿重复提交。",
};

export default async function FeedbackPage({
  searchParams,
}: {
  searchParams: Promise<{ ok?: string; error?: string }>;
}) {
  const [sp, items, hdrs] = await Promise.all([searchParams, listFeedback(20), headers()]);
  const pageUrl = (hdrs.get("referer") ?? "").slice(0, 300);
  const errorText = sp.error ? (ERRORS[sp.error] ?? "提交失败，请稍后重试。") : "";

  return (
    <>
      <h1 className="sr-only">留言反馈</h1>
      <div className="section-title" style={{ marginTop: 0 }}>
        留言反馈
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          线报纠错 · 活动失效 · 功能建议
        </span>
      </div>

      <p
        style={{
          margin: "0 0 14px",
          fontSize: 13,
          lineHeight: 1.9,
          color: "var(--color-text-secondary)",
        }}
      >
        某条线报的券领不到了、活动提前结束、价格与描述对不上，或者你希望站里增加什么功能，都可以写在这里。
        请尽量写清是哪一条线报（标题、频道或大致发布时间）以及具体现象，我们照着就能复核。
        需要回音的可以留一个联系方式，可留空；这条内容会公开展示，请不要写与反馈无关的个人信息。
      </p>

      {sp.ok ? <div className="notice">已收到你的反馈，感谢补充。</div> : null}
      {errorText ? <div className="notice warn">{errorText}</div> : null}

      <form
        className="comment-form"
        action={submitFeedbackAction}
        style={{ flexDirection: "column", alignItems: "stretch" }}
      >
        <input type="hidden" name="pageUrl" value={pageUrl} />
        <div style={{ width: "100%" }}>
          <label className="sr-only" htmlFor="feedback-content">
            反馈内容
          </label>
          <textarea
            id="feedback-content"
            name="content"
            placeholder="例如：11-03 那条京东好价，券已经领不到了，打开是活动已结束。"
            required
            maxLength={500}
          />
        </div>
        <div style={{ width: "100%" }}>
          <label className="sr-only" htmlFor="feedback-contact">
            联系方式（选填）
          </label>
          <input
            id="feedback-contact"
            name="contact"
            maxLength={60}
            placeholder="联系方式（选填，邮箱/微信）"
          />
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", width: "100%" }}>
          <button className="btn btn-primary" type="submit">
            提交反馈
          </button>
        </div>
      </form>

      <div className="section-title">最近反馈</div>
      {items.length === 0 ? (
        <div className="empty" style={{ padding: "30px 10px" }}>
          还没有人留言，欢迎提出第一条建议。
        </div>
      ) : (
        <div className="panel" style={{ padding: "4px 16px" }}>
          {items.map((item, index) => (
            <div
              key={item.id}
              style={{
                padding: "12px 0",
                borderBottom: index === items.length - 1 ? "none" : "var(--border)",
              }}
            >
              <div style={{ fontSize: 13, lineHeight: 1.8, wordBreak: "break-word" }}>
                {item.content}
              </div>
              <div className="dim" style={{ fontSize: 11, marginTop: 6 }}>
                <time dateTime={item.created_at}>{relativeTime(item.created_at)}</time>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
