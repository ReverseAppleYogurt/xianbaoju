import Link from "next/link";
import { listComments } from "@/lib/queries";
import { shortStamp } from "@/lib/format";
import { approveCommentAction, deleteCommentAction, hideCommentAction } from "../../actions";

export const dynamic = "force-dynamic";

export default async function AdminComments() {
  const comments = await listComments(120);

  return (
    <>
      <div className="section-title" style={{ marginTop: 0 }}>
        评论审核
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          共 {comments.length} 条 · 前台只展示 published；带外链与 10 分钟内重复内容会被自动拦截
        </span>
      </div>

      <table className="table">
        <thead>
          <tr>
            <th style={{ width: 50 }}>ID</th>
            <th style={{ width: 150 }}>线报</th>
            <th style={{ width: 90 }}>作者</th>
            <th>内容</th>
            <th style={{ width: 120 }}>时间</th>
            <th style={{ width: 90 }}>状态</th>
            <th style={{ width: 170 }}>操作</th>
          </tr>
        </thead>
        <tbody>
          {comments.map((c) => (
            <tr key={c.id}>
              <td className="mono">{c.id}</td>
              <td>
                <Link href={`/p/${c.post_id}`} target="_blank" className="dim">
                  #{c.post_id} {c.post_title?.slice(0, 12) ?? "—"}…
                </Link>
              </td>
              <td>{c.author}</td>
              <td style={{ maxWidth: 420 }}>{c.content}</td>
              <td className="dim">{shortStamp(c.created_at)}</td>
              <td>
                <span
                  className={`tag ${
                    c.status === "published"
                      ? "tag-green"
                      : c.status === "spam"
                        ? "tag-red"
                        : "tag-orange"
                  }`}
                >
                  {c.status === "published" ? "展示中" : c.status === "spam" ? "已屏蔽" : c.status}
                </span>
              </td>
              <td className="actions">
                {c.status !== "published" && (
                  <form action={approveCommentAction.bind(null, c.id)}>
                    <button className="mini-btn" type="submit">
                      通过
                    </button>
                  </form>
                )}{" "}
                {c.status === "published" && (
                  <form action={hideCommentAction.bind(null, c.id)}>
                    <button className="mini-btn" type="submit">
                      屏蔽
                    </button>
                  </form>
                )}{" "}
                <form action={deleteCommentAction.bind(null, c.id)}>
                  <button className="mini-btn danger" type="submit">
                    删除
                  </button>
                </form>
              </td>
            </tr>
          ))}
          {comments.length === 0 && (
            <tr>
              <td colSpan={7} className="dim">
                还没有评论。
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}
