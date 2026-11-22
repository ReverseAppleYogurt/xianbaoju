import Link from "next/link";
import { getPostsByIds } from "@/lib/queries";
import { statDwellPosts, statOverview, statSeries } from "@/lib/stat";
import {
  BarChart,
  ChartLegend,
  ShareBar,
  TrendChart,
  type TrendPoint,
} from "@/components/admin-charts";

export const dynamic = "force-dynamic";

function TrendSection({
  title,
  points,
  note,
}: {
  title: string;
  points: TrendPoint[];
  note?: string;
}) {
  const sampled = note ? points.filter((_, i) => i % 7 === 0) : points;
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
          <ChartLegend />
          <TrendChart points={sampled} />
        </>
      )}
    </div>
  );
}

export default async function AdminAnalytics() {
  const [overview, series7, series30, series90, series365, dwell] = await Promise.all([
    statOverview(),
    statSeries("site", 0, 7),
    statSeries("site", 0, 30),
    statSeries("site", 0, 90),
    statSeries("site", 0, 365),
    statDwellPosts(7),
  ]);
  const dwellTitles = new Map(
    (await getPostsByIds(dwell.map((d) => d.targetId))).map((p) => [p.id, p.title])
  );

  const todayClicks = overview.channels.reduce((sum, c) => sum + c.clicks, 0);
  const sourceParts = overview.sources.map((s, i) => ({
    label: s.source ? `${s.source_type}/${s.source}` : s.source_type || "未知",
    value: s.pv,
    color: ["var(--stamp)", "var(--archive)", "var(--mustard)", "var(--stamp-deep)"][i % 4],
  }));
  const topChannels = [...overview.channels]
    .sort((a, b) => b.clicks - a.clicks)
    .slice(0, 10)
    .map((c) => ({ label: c.channel_slug, value: c.clicks, hint: `PV ${c.pv}` }));
  const topPosts = [...overview.posts]
    .sort((a, b) => b.clicks - a.clicks)
    .slice(0, 10)
    .map((p) => ({ label: `#${p.target_id}`, value: p.clicks, hint: `PV ${p.pv}` }));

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

      <div className="panel" style={{ padding: 16, marginBottom: 26 }}>
        <div className="section-title">来源分布</div>
        {sourceParts.length === 0 ? (
          <div className="empty" style={{ padding: "24px 10px" }}>
            暂无来源数据。
          </div>
        ) : (
          <ShareBar parts={sourceParts} />
        )}
      </div>

      <div className="panel" style={{ padding: 16, marginBottom: 26 }}>
        <div className="section-title">频道点击 TOP10</div>
        {topChannels.length === 0 ? (
          <div className="empty" style={{ padding: "24px 10px" }}>
            暂无频道点击数据。
          </div>
        ) : (
          <BarChart rows={topChannels} color="var(--stamp)" valueLabel="转链点击次数" />
        )}
      </div>

      <div className="panel" style={{ padding: 16, marginBottom: 26 }}>
        <div className="section-title">内容点击 TOP10</div>
        {topPosts.length === 0 ? (
          <div className="empty" style={{ padding: "24px 10px" }}>
            暂无内容点击数据。
          </div>
        ) : (
          <BarChart rows={topPosts} color="var(--archive)" valueLabel="转链点击次数" />
        )}
      </div>

      <div className="panel" style={{ padding: 16, marginBottom: 26 }}>
        <div className="section-title">详情页停留 TOP10（近 7 天）</div>
        <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
          只统计停留事件次数与去重访客，不记录停留毫秒；切换标签页/关闭页面时上报一次。
        </div>
        {dwell.length === 0 ? (
          <div className="empty" style={{ padding: "24px 10px" }}>
            暂无停留数据。
          </div>
        ) : (
          <BarChart
            rows={dwell.map((d) => ({
              label: dwellTitles.get(d.targetId)?.slice(0, 18) || `#${d.targetId}`,
              value: d.events,
              hint: `访客 ${d.visitors}`,
            }))}
            color="var(--mustard)"
            valueLabel="停留事件次数"
          />
        )}
      </div>

      <div className="section-title">趋势</div>
      <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
        UV 按自然日去重（同一访客跨天会重复计入），跨天累计口径为「人次」。
      </div>
      <TrendSection title="近 7 天" points={series7} />
      <TrendSection title="近 30 天" points={series30} />
      <TrendSection title="近 90 天（季度）" points={series90} />
      <TrendSection
        title="近 365 天（年度）"
        points={series365}
        note="每 7 天采样一个点（约 53 个）"
      />
    </>
  );
}
