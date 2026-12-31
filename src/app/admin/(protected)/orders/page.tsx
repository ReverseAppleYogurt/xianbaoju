import Link from "next/link";
import { shortStamp } from "@/lib/format";
import { summarizeJdOrdersSnapshot } from "@/lib/jd-orders";
import { readJdOrdersSnapshot } from "@/lib/jd-orders-store";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false } };

const VISIBLE_LIMIT = 200;

export default async function AdminOrders({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>;
}) {
  const [snapshot, sp] = await Promise.all([Promise.resolve(readJdOrdersSnapshot()), searchParams]);
  const q = (sp.q ?? "").trim().slice(0, 80);
  const needle = q.toLowerCase();
  const filtered = needle
    ? snapshot.rows.filter((row) =>
        [
          row.orderId,
          row.skuId,
          row.skuName,
          row.subUnionId,
          row.postId ? `post_${row.postId}` : "",
        ]
          .join(" ")
          .toLowerCase()
          .includes(needle)
      )
    : snapshot.rows;
  const summary = summarizeJdOrdersSnapshot(snapshot.rows);
  const visible = filtered.slice(0, VISIBLE_LIMIT);

  return (
    <>
      <div className="section-title" style={{ marginTop: 0 }}>
        京东联盟订单
        <span className="dim" style={{ fontSize: 12, letterSpacing: 0, marginLeft: 10 }}>
          {snapshot.updatedAt
            ? `最近同步 ${snapshot.updatedAt}（UTC） · 游标 ${snapshot.cursorEnd || "—"}（北京时间）`
            : "尚未同步"}
        </span>
      </div>

      <div className="notice">
        订单来自京东联盟订单行接口（按更新时间增量同步），由 <code>npm run orders:sync</code> 写入
        <code> data/affiliate-orders.json</code>，本页只读展示。佣金口径为京东返回的
        <code> estimateFee</code>（预估）/ <code>actualFee</code>
        （实际）；订单「已完成」结算后才产生实际佣金。
        <code> subUnionId</code>{" "}
        按帖归因需京东联盟运营开放白名单，未开通时该字段为空，只能按推广位与下单时间核对。
      </div>

      <div className="admin-grid">
        <div className="stat">
          <b>{summary.orderCount}</b>
          <span>订单数</span>
        </div>
        <div className="stat">
          <b>{summary.lineCount}</b>
          <span>订单行 / 件数 {summary.quantity}</span>
        </div>
        <div className="stat">
          <b>{summary.totalEstimateFee.toFixed(2)}</b>
          <span>预估佣金（元）</span>
        </div>
        <div className="stat">
          <b>{summary.totalActualFee.toFixed(2)}</b>
          <span>实际佣金（元）</span>
        </div>
      </div>

      <form action="/admin/orders" method="get" style={{ margin: "10px 0 18px" }}>
        <input
          name="q"
          defaultValue={q}
          placeholder="按订单号 / 商品名 / post_<id> 筛选"
          style={{ maxWidth: 360, marginRight: 8 }}
        />
        <button className="mini-btn" type="submit">
          筛选
        </button>
        {q ? (
          <Link href="/admin/orders" className="mini-btn" style={{ marginLeft: 8 }}>
            清空
          </Link>
        ) : null}
      </form>

      {snapshot.rows.length === 0 ? (
        <div className="empty" style={{ padding: "30px 10px", lineHeight: 1.9 }}>
          还没有同步过京东订单。
          <br />
          在项目根执行 <code>npm run orders:sync</code>（首次可加
          <code> -- --days 2</code> 补拉最近两天，<code>--dry-run</code> 只查看不写入）。
        </div>
      ) : (
        <table className="table" style={{ marginBottom: 24 }}>
          <thead>
            <tr>
              <th style={{ width: 150 }}>下单时间</th>
              <th style={{ width: 170 }}>订单号</th>
              <th>商品</th>
              <th style={{ width: 92 }}>数量/价格</th>
              <th style={{ width: 110 }}>状态</th>
              <th style={{ width: 90 }}>预估佣金</th>
              <th style={{ width: 90 }}>实际佣金</th>
              <th style={{ width: 190 }}>归因</th>
            </tr>
          </thead>
          <tbody>
            {visible.map((row) => (
              <tr key={`${row.orderId}:${row.skuId}`}>
                <td className="dim">{row.orderTime ? shortStamp(row.orderTime) : "—"}</td>
                <td className="mono" style={{ fontSize: 12 }}>
                  {row.orderId}
                  <div className="dim">{row.skuId}</div>
                </td>
                <td style={{ wordBreak: "break-word" }}>{row.skuName || "—"}</td>
                <td className="dim">
                  ×{row.skuNum}
                  <br />
                  {row.price.toFixed(2)}
                </td>
                <td>
                  <span
                    className={`tag ${row.validCode === 16 || row.validCode === 17 ? "tag-green" : "tag-orange"}`}
                  >
                    {row.statusLabel}
                  </span>
                </td>
                <td className="mono">{row.estimateFee.toFixed(2)}</td>
                <td className="mono">{row.actualFee.toFixed(2)}</td>
                <td>
                  {row.postId > 0 ? (
                    <Link href={`/p/${row.postId}`} target="_blank" rel="noopener noreferrer">
                      post_{row.postId} ↗
                    </Link>
                  ) : (
                    <span className="dim">（无归因）</span>
                  )}
                  <div className="dim mono" style={{ fontSize: 11 }}>
                    {row.subUnionId || "subUnionId 未回传"}
                    {row.positionId ? ` · 推广位 ${row.positionId}` : ""}
                  </div>
                </td>
              </tr>
            ))}
            {visible.length === 0 && (
              <tr>
                <td colSpan={8} className="dim">
                  没有匹配「{q}」的订单。
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
      {filtered.length > VISIBLE_LIMIT ? (
        <div className="dim" style={{ fontSize: 12 }}>
          匹配 {filtered.length} 条，仅展示最近 {VISIBLE_LIMIT} 条（按快照内下单时间倒序）。
        </div>
      ) : null}
    </>
  );
}
