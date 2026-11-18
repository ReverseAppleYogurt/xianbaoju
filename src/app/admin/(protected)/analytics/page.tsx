import Link from "next/link";
import { statOverview, statSeries } from "@/lib/stat";

export const dynamic = "force-dynamic";

type SeriesPoint = {
  stat_date: string;
  pv: number;
  uv: number;
  clicks: number;
};

function TrendSection({
  title,
  points,
  note,
}: {
  title: string;
  points: SeriesPoint[];
  note?: string;
}) {
  const sampled = note ? points.filter((_, i) => i % 7 === 0) : points;
  const max = sampled.reduce((m, p) => Math.max(m, p.pv), 1);

  return (
    <div className="panel" style={{ padding: 16, marginBottom: 26 }}>
      <div className="section-title">
        {title}
        {note ? (
          <span className="dim" style={{ marginLeft: 10, fontSize: 12, fontWeight: 400 }}>
            {note}
          </span>
        ) : null}
      </div>
      {sampled.length === 0 ? (
        <div className="empty" style={{ padding: "16px 10px" }}>
          暂无趋势数据。
        </div>
      ) : (
        <>
          <div style={{ marginBottom: 16 }}>
            {sampled.map((p) => (
              <div
                key={p.stat_date}
                style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 5 }}
              >
                <span className="mono dim" style={{ width: 88, flexShrink: 0, fontSize: 12 }}>
                  {p.stat_date}
                </span>
                <div
                  style={{
                    flex: 1,
                    height: 12,
                    background: "var(--paper-sink)",
                    borderRadius: 4,
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      width: `${(p.pv / max) * 100}%`,
                      height: "100%",
                      background: "var(--stamp)",
                    }}
                  />
                </div>
                <span className="mono" style={{ width: 48, textAlign: "right", fontSize: 12 }}>
                  {p.pv}
                </span>
              </div>
            ))}
          </div>
          <table className="table">
            <thead>
              <tr>
                <th>日期</th>
                <th style={{ width: 90 }}>PV</th>
                <th style={{ width: 90 }}>UV(人次)</th>
                <th style={{ width: 90 }}>点击</th>
              </tr>
            </thead>
            <tbody>
              {sampled.map((p) => (
                <tr key={p.stat_date}>
                  <td className="mono">{p.stat_date}</td>
                  <td className="mono">{p.pv}</td>
                  <td className="mono">{p.uv}</td>
                  <td className="mono">{p.clicks}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

export default async function AdminAnalytics() {
  const [overview, series7, series30, series90, series365] = await Promise.all([
    statOverview(),
    statSeries("site", 0, 7),
    statSeries("site", 0, 30),
    statSeries("site", 0, 90),
    statSeries("site", 0, 365),
  ]);

  const todayClicks = overview.channels.reduce((sum, c) => sum + c.clicks, 0);
  const sourceTotal = overview.sources.reduce((sum, s) => sum + s.pv, 0);
  const topChannels = [...overview.channels].sort((a, b) => b.clicks - a.clicks).slice(0, 10);

  return (
    <>
      <div style={{ marginBottom: 16 }}>
        <Link className="btn" href="/admin">
          返回后台
        </Link>
      </div>

      <div className="admin-grid">
        <div className="stat">
          <b>{overview.todayPv}</b>
          <span>今日 PV</span>
        </div>
        <div className="stat">
          <b>{overview.todayUv}</b>
          <span>今日 UV</span>
        </div>
        <div className="stat">
          <b>{overview.online}</b>
          <span>近 5 分钟在线（仅后台可见）</span>
        </div>
        <div className="stat">
          <b>{todayClicks}</b>
          <span>今日转链点击</span>
        </div>
      </div>

      <div className="section-title">来源分布</div>
      {overview.sources.length === 0 ? (
        <div className="empty" style={{ padding: "24px 10px" }}>
          暂无来源数据。
        </div>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>来源类型</th>
              <th>来源</th>
              <th style={{ width: 110 }}>PV</th>
              <th style={{ width: 110 }}>占比</th>
            </tr>
          </thead>
          <tbody>
            {overview.sources.map((s, i) => (
              <tr key={`${s.source_type}-${s.source}-${i}`}>
                <td>{s.source_type || "—"}</td>
                <td>{s.source || "—"}</td>
                <td className="mono">{s.pv}</td>
                <td className="mono">
                  {sourceTotal ? ((s.pv / sourceTotal) * 100).toFixed(1) : "0.0"}%
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <div className="section-title">频道点击 TOP10</div>
      {topChannels.length === 0 ? (
        <div className="empty" style={{ padding: "24px 10px" }}>
          暂无频道点击数据。
        </div>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>频道</th>
              <th style={{ width: 110 }}>频道页 PV</th>
              <th style={{ width: 130 }}>转链点击</th>
            </tr>
          </thead>
          <tbody>
            {topChannels.map((c) => (
              <tr key={c.channel_slug}>
                <td className="mono">{c.channel_slug}</td>
                <td className="mono">{c.pv}</td>
                <td className="mono">{c.clicks}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <div className="section-title">趋势</div>
      <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
        UV 按自然日去重（同一访客跨天会重复计入），跨天累计口径为「人次」。
      </div>
      <TrendSection title="近 7 天" points={series7} />
      <TrendSection title="近 30 天" points={series30} />
      <TrendSection title="近 90 天" points={series90} />
      <TrendSection title="近 365 天" points={series365} note="每 7 天采样一个点（约 53 个）" />
    </>
  );
}
