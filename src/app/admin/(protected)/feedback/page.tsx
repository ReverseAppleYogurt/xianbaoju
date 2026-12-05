import { getPostsByIds, listPendingFeedbackReports } from "@/lib/queries";
import { shortStamp } from "@/lib/format";
import { resolveFeedbackAction } from "../../actions";

export const dynamic = "force-dynamic";

export const metadata = { robots: { index: false, follow: false } };

export default async function AdminFeedback() {
  const reports = await listPendingFeedbackReports(100);
  const titles = new Map(
    (
      await getPostsByIds(
        reports.map((r) => r.post_id),
        ["published", "draft"]
      )
    ).map((p) => [p.id, p.title])
  );
  const rows = reports.map((report) => ({ report, title: titles.get(report.post_id) ?? "" }));

  return (
    <>
      <div className="section-title" style={{ marginTop: 0 }}>
        失效举报
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0, marginLeft: 10 }}>
          同一帖满 2 位不同用户提交「举报失效 /
          反馈」后自动转入后台待审核队列；可在此一键撤下，或到帖子管理中复核后通过
        </span>
      </div>

      {rows.length === 0 ? (
        <div className="empty" style={{ padding: "30px 10px" }}>
          暂无待处理的线报失效举报。
        </div>
      ) : (
        <div className="panel" style={{ padding: "4px 16px" }}>
          {rows.map(({ report, title }, index) => (
            <div
              key={report.id}
              style={{
                padding: "14px 0",
                borderBottom: index === rows.length - 1 ? "none" : "var(--border)",
              }}
            >
              <div
                style={{ fontSize: 14, fontWeight: 600, lineHeight: 1.6, wordBreak: "break-word" }}
              >
                {title ? `#${report.post_id} ${title}` : `#${report.post_id}（已不可见）`}
              </div>
              <div style={{ fontSize: 13, lineHeight: 1.8, wordBreak: "break-word" }}>
                {report.content}
              </div>
              <div className="dim" style={{ fontSize: 11, marginTop: 4 }}>
                {shortStamp(report.created_at)}
                {` · ${report.reporter_count ?? 0} 人反馈`}
                {report.contact ? ` · 联系：${report.contact}` : ""}
              </div>
              <div className="actions" style={{ marginTop: 8 }}>
                <form action={resolveFeedbackAction}>
                  <input type="hidden" name="feedbackId" value={report.id} />
                  <input type="hidden" name="postId" value={report.post_id} />
                  <button className="mini-btn" type="submit">
                    确认失效并撤下
                  </button>
                </form>
                <a className="mini-btn" href="/admin" target="_blank" rel="noreferrer">
                  去人工审核 ↗
                </a>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
