import { autoReviewConfig } from "@/lib/auto-review-runner";
import {
  countTrashedPosts,
  listAutoReviewLogs,
  listTrashedPosts,
  type AutoReviewLogRow,
} from "@/lib/queries";
import { shortStamp } from "@/lib/format";
import { safeColor } from "@/lib/safe-url";
import { purgeTrashedAction, restoreTrashedAction, runAutoReviewAction } from "../../actions";

export const dynamic = "force-dynamic";

function parseList(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

function actionLabel(row: AutoReviewLogRow): string {
  const map: Record<string, string> = { approve: "通过", delete: "删除", keep: "转人工" };
  return map[row.action] ?? row.action;
}

export default async function AdminAutoReview() {
  const cfg = autoReviewConfig();
  const [logs, trashed, trashCount] = await Promise.all([
    listAutoReviewLogs(120),
    listTrashedPosts(100),
    countTrashedPosts(),
  ]);

  return (
    <>
      <div className="section-title" style={{ marginTop: 0 }}>
        全自审日志
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0, marginLeft: 10 }}>
          机器判定留痕，人只看这里复核 / 回滚
        </span>
      </div>

      <div className="panel" style={{ padding: 16, marginBottom: 20 }}>
        <div style={{ display: "flex", gap: 18, flexWrap: "wrap", marginBottom: 12 }}>
          <span>
            总开关：<b>{cfg.enabled ? "开启" : "关闭"}</b>（AUTO_REVIEW_ENABLED）
          </span>
          <span>
            模式：<b>{cfg.mode === "enforce" ? "执行(enforce)" : "预演(shadow)"}</b>
          </span>
          <span>
            AI：<b>{cfg.aiEnabled ? "已配置 Key" : "未配置（纯规则）"}</b>
          </span>
          <span>
            回收站：<b>{trashCount}</b> 条
          </span>
        </div>
        <div className="actions">
          <form action={runAutoReviewAction}>
            <button className="mini-btn" type="submit">
              立即跑一轮
            </button>
          </form>
          <span className="dim" style={{ fontSize: 12 }}>
            {cfg.enabled
              ? `按当前模式处理，单次最多 ${cfg.limit} 条。`
              : "总开关关闭时，手动跑本轮仍会执行（预演/手动触发），但不会改变 AUTO_REVIEW_ENABLED。"}
          </span>
        </div>
        {cfg.mode === "shadow" && (
          <div className="notice warn" style={{ marginTop: 12, marginBottom: 0 }}>
            当前为预演模式：日志里的「删除/通过」都<b>没有真正执行</b>
            （applied=0）。要真正自动处理请把 AUTO_REVIEW_MODE 设为 enforce。
          </div>
        )}
        {!cfg.aiEnabled && (
          <div className="notice" style={{ marginTop: 12, marginBottom: 0 }}>
            未检测到 AI_API_KEY：信号模糊的条目一律「转人工」，不会猜测放行。这是设计上的安全兜底。
          </div>
        )}
      </div>

      <div className="section-title">判定日志（最近 {logs.length} 条）</div>
      {logs.length === 0 ? (
        <div className="empty" style={{ padding: "24px 10px" }}>
          还没有自动审核记录。
        </div>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th style={{ width: 60 }}>ID</th>
              <th style={{ width: 150 }}>标题</th>
              <th style={{ width: 70 }}>判定</th>
              <th style={{ width: 90 }}>引擎</th>
              <th style={{ width: 90 }}>模式</th>
              <th style={{ width: 70 }}>已执行</th>
              <th>理由</th>
              <th style={{ width: 140 }}>时间</th>
            </tr>
          </thead>
          <tbody>
            {logs.map((row) => (
              <tr key={row.id}>
                <td className="mono">{row.post_id}</td>
                <td title={row.post_source_url}>{row.post_title.slice(0, 24)}</td>
                <td>
                  <span
                    className={`tag ${
                      row.action === "approve"
                        ? "tag-green"
                        : row.action === "delete"
                          ? "tag-red"
                          : "tag-orange"
                    }`}
                  >
                    {actionLabel(row)}
                  </span>
                </td>
                <td className="dim">{row.engine}</td>
                <td className="dim">{row.mode}</td>
                <td className="mono">{row.applied ? "是" : "否"}</td>
                <td className="dim" style={{ maxWidth: 420 }}>
                  {parseList(row.reasons).join("；") || "—"}
                </td>
                <td className="dim">{shortStamp(row.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <div className="section-title">回收站（自动删除，可恢复）</div>
      {trashed.length === 0 ? (
        <div className="empty" style={{ padding: "24px 10px" }}>
          回收站为空。
        </div>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th style={{ width: 60 }}>ID</th>
              <th>标题</th>
              <th style={{ width: 90 }}>平台</th>
              <th style={{ width: 140 }}>时间</th>
              <th style={{ width: 200 }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {trashed.map((p) => (
              <tr key={p.id}>
                <td className="mono">{p.id}</td>
                <td>
                  <span className="prefix" style={{ color: safeColor(p.channel_color) }}>
                    {p.channel_prefix}
                  </span>
                  {p.title}
                </td>
                <td>{p.platform || "—"}</td>
                <td className="dim">{shortStamp(p.published_at)}</td>
                <td className="actions">
                  <form action={restoreTrashedAction.bind(null, p.id)}>
                    <button className="mini-btn" type="submit">
                      恢复发布
                    </button>
                  </form>{" "}
                  <form action={purgeTrashedAction.bind(null, p.id)}>
                    <button className="mini-btn danger" type="submit">
                      彻底删除
                    </button>
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {trashCount > trashed.length && (
        <div className="dim" style={{ fontSize: 12, marginTop: 8 }}>
          仅显示最近 {trashed.length} 条，共 {trashCount} 条。
        </div>
      )}
    </>
  );
}
