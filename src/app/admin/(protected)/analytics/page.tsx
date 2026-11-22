import Link from "next/link";
import { getPostsByIds } from "@/lib/queries";
import { statDimensions, statDwellPosts, statOverview, statSeries } from "@/lib/stat";
import {
  DEVICE_LABELS,
  REGION_LABELS,
  type DeviceClass,
  type RegionClass,
} from "@/lib/stat-dimensions";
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
  const [overview, series7, series30, series90, series365, dwell, dimensions] = await Promise.all([
    statOverview(),
    statSeries("site", 0, 7),
    statSeries("site", 0, 30),
    statSeries("site", 0, 90),
    statSeries("site", 0, 365),
    statDwellPosts(7),
    statDimensions(),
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
  const deviceRows = dimensions.devices.map((d) => ({
    label: DEVICE_LABELS[d.label as DeviceClass] ?? DEVICE_LABELS.other,
    value: d.pv,
  }));
  const regionRows = dimensions.regions.map((r) => {
    // 新数据是「省|市」精确文本（广东省|深圳市），老数据是 huabei 等大区枚举：
    // 白名单命中才翻译，并标注「旧粗分」；短格式「广东·深圳」避免柱状图 92px 标签截断。
    if (r.label in REGION_LABELS) {
      return { label: `${REGION_LABELS[r.label as RegionClass]}（旧粗分）`, value: r.pv };
    }
    // 境外是国家名（无 | 分隔符），原样展示；国内「省|市」才做短格式去后缀。
    if (!r.label.includes("|")) return { label: r.label, value: r.pv };
    const short = r.label.split("|").map((part) => part.replace(/(省|市|自治区|特别行政区)$/, ""));
    return { label: short.join("·"), value: r.pv };
  });
  const onlineIpRows = dimensions.onlineIps.map((row) => ({
    label: row.label,
    value: row.hits,
    hint: `访客 ${row.visitors}`,
  }));
  const repeatLoginRows = dimensions.repeatLogins.rows.map((row) => ({
    label: row.label,
    value: row.logins,
    hint: `访客 ${row.visitors}`,
  }));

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

      <div className="panel" style={{ padding: 16, marginBottom: 26 }}>
        <div className="section-title">今日设备分布</div>
        <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
          按 UA 归为手机 / 平板 / 桌面，只存大类，不记录完整 UA。
        </div>
        {deviceRows.length === 0 ? (
          <div className="empty" style={{ padding: "24px 10px" }}>
            暂无设备数据。
          </div>
        ) : (
          <BarChart rows={deviceRows} color="var(--stamp)" valueLabel="页面浏览量 PV" />
        )}
      </div>

      <div className="panel" style={{ padding: 16, marginBottom: 26 }}>
        <div className="section-title">今日地域分布（国内省市 / 境外国家）</div>
        <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
          离线双栈 IP 库本地解析，零网络请求、不记录完整 IP：国内精确到省市，境外显示中文国家名。
          离线库不可用时回退大区粗分（标注「旧粗分」），保留段与未知单独归类。
        </div>
        {regionRows.length === 0 ? (
          <div className="empty" style={{ padding: "24px 10px" }}>
            暂无地域数据。
          </div>
        ) : (
          <BarChart rows={regionRows} color="var(--archive)" valueLabel="页面浏览量 PV" />
        )}
      </div>

      <div className="panel" style={{ padding: 16, marginBottom: 26 }}>
        <div className="section-title">在线来源 IP 段 TOP10（近 5 分钟）</div>
        <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
          IPv4 只保留前三段（如 1.2.3.*），IPv6 保留前两组；无法定位到单台主机。仅后台可见。
        </div>
        {onlineIpRows.length === 0 ? (
          <div className="empty" style={{ padding: "24px 10px" }}>
            近 5 分钟暂无在线请求。
          </div>
        ) : (
          <BarChart rows={onlineIpRows} color="var(--mustard)" valueLabel="请求次数" />
        )}
      </div>

      <div className="panel" style={{ padding: 16, marginBottom: 26 }}>
        <div className="section-title">重复登录 IP 段 TOP10（近 7 天）</div>
        <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
          同一脱敏 IP 段登录 2 次及以上才计入；累计重复登录 {dimensions.repeatLogins.total}{" "}
          次。仅后台可见，不记录邮箱。
        </div>
        {repeatLoginRows.length === 0 ? (
          <div className="empty" style={{ padding: "24px 10px" }}>
            暂无重复登录记录。
          </div>
        ) : (
          <BarChart rows={repeatLoginRows} color="var(--stamp-deep)" valueLabel="登录次数" />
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
