import Link from "next/link";
import { listComments } from "@/lib/queries";
import { shortStamp } from "@/lib/format";
import {
  approveCommentAction,
  batchCommentAction,
  deleteCommentAction,
  hideBySourceAction,
  hideCommentAction,
} from "../../actions";

export const dynamic = "force-dynamic";
const PAGE_SIZE = 120;

export default async function AdminComments({
  searchParams,
}: {
  searchParams: Promise<{ source?: string; offset?: string }>;
}) {
  const sp = await searchParams;
  const source = sp.source === "cjx8" || sp.source === "site" ? sp.source : "";
  const offset = Math.max(0, Number(sp.offset ?? 0) || 0);
  const comments = await listComments(PAGE_SIZE, { source, offset });

  const href = (nextOffset: number) => {
    const params = new URLSearchParams();
    if (source) params.set("source", source);
    if (nextOffset > 0) params.set("offset", String(nextOffset));
    const qs = params.toString();
    return qs ? `/admin/comments?${qs}` : "/admin/comments";
  };

  return (
    <>
      <div className="section-title" style={{ marginTop: 0 }}>
        评论审核
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0 }}>
          共 {comments.length} 条 · 前台只展示 published；上游评论带「上游」标签，可批量撤下
        </span>
      </div>

      <form
        id="batch-comments"
        action={batchCommentAction}
        className="actions"
        style={{ marginBottom: 10 }}
      >
        <Link className="mini-btn" href="/admin/comments">
          全部
        </Link>
        <Link className="mini-btn" href="/admin/comments?source=site">
          本站
        </Link>
        <Link className="mini-btn" href="/admin/comments?source=cjx8">
          上游
        </Link>
        <button className="mini-btn" name="op" value="approve" type="submit">
          批量通过
        </button>
        <button className="mini-btn" name="op" value="hide" type="submit">
          批量隐藏
        </button>
      </form>
      <form action={hideBySourceAction} style={{ marginBottom: 10 }}>
        <input type="hidden" name="source" value="cjx8" />
        <button className="mini-btn danger" type="submit">
          撤下全部上游评论
        </button>
      </form>

      <table className="table">
        <thead>
          <tr>
            <th style={{ width: 34 }} />
            <th style={{ width: 50 }}>ID</th>
            <th style={{ width: 150 }}>线报</th>
            <th style={{ width: 90 }}>作者</th>
            <th style={{ width: 70 }}>来源</th>
            <th>内容</th>
            <th style={{ width: 120 }}>时间</th>
            <th style={{ width: 90 }}>状态</th>
            <th style={{ width: 170 }}>操作</th>
          </tr>
        </thead>
        <tbody>
          {comments.map((c) => (
            <tr key={c.id}>
              <td>
                <input type="checkbox" name="ids" value={c.id} form="batch-comments" />
              </td>
              <td className="mono">{c.id}</td>
              <td>
                <Link
                  href={`/p/${c.post_id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="dim"
                >
                  #{c.post_id} {c.post_title?.slice(0, 12) ?? "—"}…
                </Link>
              </td>
              <td>{c.author}</td>
              <td>
                <span className={`tag ${c.source === "site" ? "tag-green" : "tag-orange"}`}>
                  {c.source === "site" ? "本站" : "上游"}
                </span>
              </td>
              <td style={{ maxWidth: 420 }}>
                {c.quote ? <span className="dim">「{c.quote}」</span> : null}
                {c.content}
              </td>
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
              <td colSpan={9} className="dim">
                还没有评论。
              </td>
            </tr>
          )}
        </tbody>
      </table>

      <div className="actions" style={{ marginTop: 10 }}>
        {offset > 0 ? (
          <Link className="mini-btn" href={href(Math.max(0, offset - PAGE_SIZE))}>
            上一页
          </Link>
        ) : null}
        {comments.length === PAGE_SIZE ? (
          <Link className="mini-btn" href={href(offset + PAGE_SIZE)}>
            下一页
          </Link>
        ) : null}
      </div>
    </>
  );
}
