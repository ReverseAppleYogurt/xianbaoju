import Link from "next/link";
import { getPostsByIds } from "@/lib/queries";
import { subscriberStats } from "@/lib/email-subscribers";
import {
  statClickHeat,
  statClickHours,
  statClickIps,
  statCrawlers,
  statDimensions,
  statDwellPosts,
  statDeviceDetail,
  statEngagement,
  statLoginHours,
  statOverview,
  statRegionClicks,
  statRetention,
  statSecurity,
  statSeries,
} from "@/lib/stat";
import {
  DEVICE_LABELS,
  REGION_LABELS,
  type DeviceClass,
  type RegionClass,
} from "@/lib/stat-dimensions";
import {
  BarChart,
  ChartLegend,
  GridHeat,
  ShareBar,
  TrendChart,
  type TrendPoint,
} from "@/components/admin-charts";
import AdminRegionMap from "@/components/admin-region-map";
import AdminTabs, { type AdminTabItem } from "@/components/admin-tabs";

export const dynamic = "force-dynamic";

/** 安全信号 → 中文短名（source 列存的英文枚举） */
const SECURITY_LABELS: Record<string, string> = {
  admin_blocked: "后台入口探测",
  oversize: "超大请求体",
  bad_post_id: "非法详情 id",
  rate_limited: "触发限流",
  captcha_fail: "验证码失败",
  captcha_block: "验证码冷却拦截",
  other: "其他",
};

/**
 * IP 面板地址列：把 stat_events.region 原文转成人读文案。
 * 命中 REGION_LABELS 枚举（大区/旧国家值）直接翻译；国内「省|市」去行政后缀改短格式「省·市」；
 * 境外国家名原样；空串兜底「地址未知」。与 PV 地域明细同一口径，只是不额外标注「旧粗分」。
 */
function formatIpAddress(address: string): string {
  if (!address) return "地址未知";
  if (address in REGION_LABELS) return REGION_LABELS[address as RegionClass];
  if (!address.includes("|")) return address;
  return address
    .split("|")
    .map((part) => part.replace(/(省|市|自治区|特别行政区)$/, ""))
    .join("·");
}

/** 趋势折线图内容：统一空态 + 区间合计 + 图例 + 折线；365 天按每 7 天采样（约 53 个点）。 */
function TrendBlock({ points, sampled = false }: { points: TrendPoint[]; sampled?: boolean }) {
  const shown = sampled ? points.filter((_, i) => i % 7 === 0) : points;
  if (shown.length === 0) {
    return (
      <div className="empty" style={{ padding: "16px 10px" }}>
        暂无趋势数据。
      </div>
    );
  }
  return (
    <>
      <div className="dim" style={{ fontSize: 12, marginBottom: 8 }}>
        {trendSummary(points)}
      </div>
      <ChartLegend />
      <TrendChart points={shown} />
    </>
  );
}

/** 趋势区间合计：PV 为页面浏览量合计；UV 是自然日去重值，跨天累计为「人次」（与面板口径一致）。 */
function trendSummary(points: TrendPoint[]): string {
  if (points.length === 0) return "";
  const pv = points.reduce((s, p) => s + p.pv, 0);
  const uv = points.reduce((s, p) => s + p.uv, 0);
  const clicks = points.reduce((s, p) => s + p.clicks, 0);
  return `区间合计：PV ${pv} · UV 人次 ${uv} · 点击 ${clicks}`;
}

export default async function AdminAnalytics() {
  const [
    overview,
    series7,
    series30,
    series90,
    series365,
    dwell,
    dimensions,
    loginHours,
    retention,
    engagement,
    clickHeat,
    clickHours,
    crawlers,
    security,
    deviceDetail,
    emails,
    regionClicks,
    clickIps,
  ] = await Promise.all([
    statOverview(),
    statSeries("site", 0, 7),
    statSeries("site", 0, 30),
    statSeries("site", 0, 90),
    statSeries("site", 0, 365),
    statDwellPosts(7),
    statDimensions(),
    statLoginHours(7),
    statRetention(),
    statEngagement(),
    statClickHeat(7),
    statClickHours(7),
    statCrawlers(7),
    statSecurity(),
    statDeviceDetail(),
    subscriberStats().catch(() => ({ total: 0, active: 0, unsubscribed: 0 })),
    statRegionClicks(),
    statClickIps(),
  ]);
  const dwellTitles = new Map(
    (await getPostsByIds(dwell.map((d) => d.targetId))).map((p) => [p.id, p.title])
  );

  const todayClicks = overview.channels.reduce((sum, c) => sum + c.clicks, 0);
  const blockedClicks7d = crawlers.brands
    .filter((b) => b.name === "Bot-Click" || b.name === "Bot-Burst")
    .reduce((sum, b) => sum + b.hits, 0);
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
  // 转链点击按大区粗分（click 的 region 是 classifyRegion 结果），保持原始 label 供地图按大区落点
  const clickRows = regionClicks.map((c) => ({ label: c.label, clicks: c.clicks }));
  const clickDetailRows = clickRows.map((c) => ({
    label: REGION_LABELS[c.label as RegionClass] ?? c.label,
    value: c.clicks,
  }));
  const onlineIpRows = dimensions.onlineIps.map((row) => ({
    label: row.label,
    value: row.hits,
    hint: `${formatIpAddress(row.address)} · 访客 ${row.visitors}`,
  }));
  const repeatLoginRows = dimensions.repeatLogins.rows.map((row) => ({
    label: row.label,
    value: row.logins,
    hint: `访客 ${row.visitors}`,
  }));
  const loginHourRows = loginHours.map((h) => ({
    label: `${String(h.hour).padStart(2, "0")} 时`,
    value: h.count,
  }));
  // 非用户登录时段 = 该小时 0 次登录/注册成功事件；与登录时段逐小时对照，
  // 「有点击但无登录」的时段（尤其凌晨）是自动化点击的可疑信号。
  const loginCountByHour = new Map(loginHours.map((h) => [h.hour, h.count]));
  const clickHourRows = clickHours.map((h) => ({
    label: `${String(h.hour).padStart(2, "0")} 时`,
    value: h.count,
    hint: (loginCountByHour.get(h.hour) ?? 0) === 0 ? "无登录" : "",
  }));
  const retentionParts = [
    {
      label: `仅 1 天活跃（新访客型）`,
      value: retention.oneDay,
      color: "var(--stamp)",
    },
    { label: `2-3 天活跃`, value: retention.fewDays, color: "var(--mustard)" },
    { label: `4-7 天活跃（高频回访）`, value: retention.mostDays, color: "var(--archive)" },
  ];
  const deepReadRate =
    engagement.detailPv > 0
      ? Math.min(100, Math.round((engagement.dwellEvents / engagement.detailPv) * 100))
      : 0;
  const exitRows = engagement.exitPages.map((e) => ({
    label: e.path.length > 18 ? `${e.path.slice(0, 17)}…` : e.path,
    value: e.exits,
  }));
  const clickPageRows = clickHeat.pages.map((p) => ({
    label: p.path.length > 18 ? `${p.path.slice(0, 17)}…` : p.path,
    value: p.clicks,
  }));
  const crawlerRows = crawlers.brands.map((b) => ({
    label: b.name,
    value: b.hits,
  }));
  const secKindRows = security.kinds.map((k) => ({
    label: SECURITY_LABELS[k.name] ?? k.name,
    value: k.hits,
  }));
  const secIpRows = security.ips.map((r) => ({
    label: r.label,
    value: r.hits,
    hint: formatIpAddress(r.address),
  }));
  const clickIpRows = clickIps.map((r) => ({
    label: r.label,
    value: r.hits,
    hint: formatIpAddress(r.address),
  }));

  // 趋势四张图（7/30/90/365 天）合成一张图，用按钮切换时间范围
  const trendTabs: AdminTabItem[] = [
    { key: "7d", label: "近 7 天", content: <TrendBlock points={series7} /> },
    { key: "30d", label: "近 30 天", content: <TrendBlock points={series30} /> },
    { key: "90d", label: "近 90 天（季度）", content: <TrendBlock points={series90} /> },
    {
      key: "365d",
      label: "近 365 天（年度）",
      note: "每 7 天采样一个点（约 53 个）",
      content: <TrendBlock points={series365} sampled />,
    },
  ];

  // 设备面板四张榜（大类/型号/系统/浏览器）合成一张图，用按钮切换维度
  const deviceTabs: AdminTabItem[] = [
    {
      key: "class",
      label: "大类",
      content:
        deviceRows.length === 0 ? (
          <div className="empty" style={{ padding: "24px 10px" }}>
            暂无设备数据。
          </div>
        ) : (
          <BarChart rows={deviceRows} color="var(--stamp)" valueLabel="页面浏览量 PV" />
        ),
    },
    ...[
      {
        key: "model",
        label: "型号 TOP10",
        rows: deviceDetail.models,
        others: deviceDetail.others.models,
        color: "var(--stamp)",
      },
      {
        key: "os",
        label: "系统版本 TOP10",
        rows: deviceDetail.oses,
        others: deviceDetail.others.oses,
        color: "var(--archive)",
      },
      {
        key: "browser",
        label: "浏览器版本 TOP10",
        rows: deviceDetail.browsers,
        others: deviceDetail.others.browsers,
        color: "var(--mustard)",
      },
    ]
      .filter((block) => block.rows.length > 0)
      .map((block) => ({
        key: block.key,
        label: block.label,
        content: (
          <BarChart
            rows={[...block.rows, ...(block.others ?? [])].map((r) => ({
              label: r.label,
              value: r.pv,
            }))}
            color={block.color}
            valueLabel="页面浏览量 PV"
          />
        ),
      })),
  ];

  // 安全预警面板：事件类型 / 来源 IP 两个视角合成一张图，用按钮切换
  const securityTabs: AdminTabItem[] = [
    {
      key: "kind",
      label: "按事件类型",
      content: (
        <BarChart
          rows={secKindRows}
          color="var(--stamp-deep)"
          valueLabel="安全事件次数（按类型）"
        />
      ),
    },
    ...(secIpRows.length > 0
      ? [
          {
            key: "ip",
            label: "来源 IP TOP10",
            content: (
              <BarChart
                rows={secIpRows}
                color="var(--stamp-deep)"
                valueLabel="事件次数（按来源 IP）"
                labelWidth={480}
                hintWidth={200}
              />
            ),
          },
        ]
      : []),
  ];

  // 页面点击分布面板：九宫格热力 / 页面 TOP10 合成一张图，用按钮切换
  const hasHeatGrid = clickHeat.grid.length === 9 && clickHeat.grid.some((v) => v > 0);
  const clickHeatTabs: AdminTabItem[] = [
    ...(hasHeatGrid
      ? [
          {
            key: "grid",
            label: "九宫格热力",
            content: <GridHeat grid={clickHeat.grid} valueLabel="全站九宫格点击热力" />,
          },
        ]
      : []),
    {
      key: "pages",
      label: "点击最多页面 TOP10",
      content: <BarChart rows={clickPageRows} color="var(--mustard)" valueLabel="页面内点击次数" />,
    },
  ];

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
          <span>今日 PV（页面浏览量）</span>
        </div>
        <div className="stat">
          <b>{overview.todayUv}</b>
          <span>今日 UV（独立访客数）</span>
        </div>
        <div className="stat">
          <b>{overview.todayUvClean}</b>
          <span>今日真人 UV（已排除爬虫/异常）</span>
          <span className="dim" style={{ display: "block", fontSize: 11, marginTop: 4 }}>
            统计降噪仅剔除混合异常访客/单日高频/空
            UA/同源爬虫池；低密度轮换代理仍可能残留，非安全边界；可用 PV_HUMAN_UV_MODE=observe
            回退旧口径
          </span>
        </div>
        <div className="stat">
          <b>{overview.todayUvConfirmed}</b>
          <span>今日 JS 确认 UV（执行证明）</span>
          <span className="dim" style={{ display: "block", fontSize: 11, marginTop: 4 }}>
            浏览器真实执行页面 JS 并携带服务端短期令牌回传 view_confirm、且无
            webdriver/零核/零屏/软件渲染 风险位；只发 HTTP 的脚本不计入
          </span>
        </div>
        <div className="stat">
          <b>{overview.todayUvHuman}</b>
          <span>今日交互真人 UV（确认+手势+非机房）</span>
          <span className="dim" style={{ display: "block", fontSize: 11, marginTop: 4 }}>
            JS 确认 + 当日有首次手势/点击/停留事件 + 非云厂商或 IDC 网段（机房只标记不封禁）；
            无任何交互的访客不计入
          </span>
        </div>
        <div className="stat">
          <b>{overview.todayUvIdc}</b>
          <span>今日机房 IP UV（仅标记不封）</span>
          <span className="dim" style={{ display: "block", fontSize: 11, marginTop: 4 }}>
            命中内置云厂商/IDC 网段清单的今日 pageview 去重访客（非穷尽，只统计不拦截）
          </span>
        </div>
        <div className="stat">
          <b>{overview.online}</b>
          <span>近 5 分钟在线（仅后台可见）</span>
        </div>
        <div className="stat">
          <b>{todayClicks}</b>
          <span>今日真人转链点击（已排除爬虫/异常）</span>
        </div>
        <div className="stat">
          <b>{blockedClicks7d}</b>
          <span>近 7 天屏蔽异常点击（含已知爬虫旁路）</span>
        </div>
        <div className="stat">
          <b>{emails.active}</b>
          <span>
            邮件订阅（活跃 / 累计 {emails.total}）
            {emails.unsubscribed > 0 ? ` · 已退订 ${emails.unsubscribed}` : ""}
          </span>
        </div>
      </div>

      <div className="analytics-grid">
        <div className="panel analytics-span-2">
          <div className="section-title">来源分布</div>
          {sourceParts.length === 0 ? (
            <div className="empty" style={{ padding: "24px 10px" }}>
              暂无来源数据。
            </div>
          ) : (
            <ShareBar parts={sourceParts} />
          )}
        </div>

        <div className="panel">
          <div className="section-title">频道点击 TOP10</div>
          {topChannels.length === 0 ? (
            <div className="empty" style={{ padding: "24px 10px" }}>
              暂无频道点击数据。
            </div>
          ) : (
            <BarChart rows={topChannels} color="var(--stamp)" valueLabel="转链点击次数" />
          )}
        </div>

        <div className="panel">
          <div className="section-title">内容点击 TOP10</div>
          {topPosts.length === 0 ? (
            <div className="empty" style={{ padding: "24px 10px" }}>
              暂无内容点击数据。
            </div>
          ) : (
            <BarChart rows={topPosts} color="var(--archive)" valueLabel="转链点击次数" />
          )}
        </div>

        <div className="panel">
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

        <div className="panel">
          <div className="section-title">今日设备分布（大类 / 型号 / 系统 / 浏览器）</div>
          <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
            按 UA 粗粒度解析：大类 + 型号 + 系统版本 + 浏览器主版本，不记录完整 UA。 苹果设备 UA
            不含具体机型（只有 iPhone/iPad）；本站已声明 client hints 采集，HTTPS
            上线后浏览器自动补齐安卓冻结 UA 的真实型号与 Windows 10/11 区分（当前纯 HTTP
            访问浏览器不发该头）。 今日无明细的 PV {deviceDetail.unknown} 条（历史老数据或未识别
            UA）。
          </div>
          <AdminTabs ariaLabel="今日设备分布维度" tabs={deviceTabs} />
        </div>

        <div className="panel analytics-span-2">
          <div className="section-title">今日地域分布（国内省市 / 境外国家）</div>
          <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
            离线双栈 IP 库本地解析，零网络请求、不记录完整 IP：国内精确到省市，境外显示中文国家名。
            离线库不可用时回退大区粗分（标注「旧粗分」），保留段与未知单独归类。
          </div>
          {regionRows.length === 0 && clickRows.length === 0 ? (
            <div className="empty" style={{ padding: "24px 10px" }}>
              暂无地域数据。
            </div>
          ) : (
            <>
              <AdminRegionMap rows={dimensions.regions} clickRows={clickRows} />
              <details style={{ marginTop: 14 }}>
                <summary style={{ cursor: "pointer", fontSize: 13 }}>
                  查看文字明细（PV {regionRows.length} 项 / 转链点击 {clickRows.length} 项）
                </summary>
                <div style={{ marginTop: 10 }}>
                  <BarChart rows={regionRows} color="var(--archive)" valueLabel="页面浏览量 PV" />
                </div>
                {clickRows.length > 0 && (
                  <div style={{ marginTop: 14 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
                      转链点击（今日，按大区粗分；与 PV 的省市口径不同）
                    </div>
                    <BarChart
                      rows={clickDetailRows}
                      color="var(--mustard)"
                      valueLabel="转链点击数"
                    />
                  </div>
                )}
              </details>
            </>
          )}
        </div>

        <div className="panel">
          <div className="section-title">转链点击来源 IP TOP10（今日）</div>
          <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
            今日转链点击按完整来源 IP 聚合；地址粒度沿用现有
            GeoIP（点击为大区），历史数据回退显示脱敏段。仅后台可见。
          </div>
          {clickIpRows.length === 0 ? (
            <div className="empty" style={{ padding: "24px 10px" }}>
              今日暂无转链点击来源 IP 数据。
            </div>
          ) : (
            <BarChart
              rows={clickIpRows}
              color="var(--mustard)"
              valueLabel="点击次数（按来源 IP）"
              labelWidth={480}
              hintWidth={200}
            />
          )}
        </div>

        <div className="panel">
          <div className="section-title">在线来源 IP TOP10（近 5 分钟）</div>
          <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
            完整来源 IP + 现有 GeoIP 地址；历史数据（未存完整 IP）回退显示脱敏段。仅后台可见。
          </div>
          {onlineIpRows.length === 0 ? (
            <div className="empty" style={{ padding: "24px 10px" }}>
              近 5 分钟暂无在线请求。
            </div>
          ) : (
            <BarChart
              rows={onlineIpRows}
              color="var(--mustard)"
              valueLabel="请求次数（按来源 IP）"
              labelWidth={480}
              hintWidth={200}
            />
          )}
        </div>

        <div className="panel">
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

        <div className="panel">
          <div className="section-title">访客留存（本周活跃天数分布）</div>
          <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
            基于周轮换去标识化键（HMAC(ip|ua|week)，7 天后自动换新、跨周不可关联）：把本周有过 PV 的{" "}
            {retention.total} 个访客按活跃天数分桶；「仅 1 天」≈ 新访客，「4-7 天」≈ 高频回访。
          </div>
          {retention.total === 0 ? (
            <div className="empty" style={{ padding: "24px 10px" }}>
              本周暂无留存数据（上线后向前累积）。
            </div>
          ) : (
            <ShareBar parts={retentionParts} />
          )}
        </div>

        <div className="panel analytics-span-2">
          <div className="section-title">停留质量与退出页（今日）</div>
          <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
            深读率 = 详情页停留事件 / 详情页 PV（停留 ≥2 秒记一次，不记录毫秒）；跳出率 = 当日只浏览
            1 页的访客占比；退出页 = 每个访客当日最后一次浏览的页面。
          </div>
          <div className="admin-grid" style={{ marginBottom: 14 }}>
            <div className="stat">
              <b>{deepReadRate}%</b>
              <span>深读率（停留事件 / 详情 PV）</span>
            </div>
            <div className="stat">
              <b>{Math.round(engagement.bounceRate * 100)}%</b>
              <span>跳出率（当日仅 1 页访客）</span>
            </div>
            <div className="stat">
              <b>{engagement.dwellVisitors}</b>
              <span>产生停留的访客</span>
            </div>
            <div className="stat">
              <b>{engagement.detailPv}</b>
              <span>详情页 PV</span>
            </div>
          </div>
          <div className="section-title" style={{ fontSize: 14 }}>
            退出页 TOP10
          </div>
          {exitRows.length === 0 ? (
            <div className="empty" style={{ padding: "16px 10px" }}>
              今日暂无退出页数据。
            </div>
          ) : (
            <BarChart rows={exitRows} color="var(--archive)" valueLabel="作为退出页的次数" />
          )}
        </div>

        <div className="panel">
          <div className="section-title">页面点击分布（近 7 天）</div>
          <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
            前端把视口切成 3×3 九宫格上报点击桶（不记录坐标原文/选择器/文本）；路径白名单外的点击
            一律丢弃。共 {clickHeat.total} 条。
          </div>
          {clickPageRows.length === 0 && !hasHeatGrid ? (
            <div className="empty" style={{ padding: "24px 10px" }}>
              暂无点击数据。
            </div>
          ) : (
            <AdminTabs ariaLabel="页面点击分布视角" tabs={clickHeatTabs} />
          )}
        </div>

        <div className="panel">
          <div className="section-title">爬虫画像（近 7 天）</div>
          <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
            识别到的公开爬虫请求（不进 PV/UV 口径），按品牌短名聚合；UA 原文不落库。共{" "}
            {crawlers.total} 次。
          </div>
          {crawlerRows.length === 0 ? (
            <div className="empty" style={{ padding: "24px 10px" }}>
              近 7 天未记录到爬虫。
            </div>
          ) : (
            <BarChart rows={crawlerRows} color="var(--archive)" valueLabel="抓取次数" />
          )}
        </div>

        <div className="panel">
          <div className="section-title">安全预警（近 24 小时）</div>
          <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
            后台入口探测 / 超大请求体 / 非法详情 id / 触发限流 四类信号；同一来源每分钟最多记 5 条
            防风暴。持续走高的 IP 建议在 nginx 层封禁。共 {security.total} 条。
          </div>
          {secKindRows.length === 0 ? (
            <div className="empty" style={{ padding: "24px 10px" }}>
              近 24 小时无安全事件。
            </div>
          ) : (
            <AdminTabs ariaLabel="安全预警视角" tabs={securityTabs} />
          )}
        </div>
      </div>

      <div className="panel" style={{ padding: 16, marginBottom: 26 }}>
        <div className="section-title">趋势</div>
        <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
          UV（独立访客数）按自然日去重（同一访客跨天会重复计入），跨天累计口径为「人次」。
        </div>
        <AdminTabs ariaLabel="趋势时间范围" tabs={trendTabs} />
      </div>

      <div className="analytics-grid">
        <div className="panel">
          <div className="section-title">登录时段分布（近 7 天）</div>
          <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
            登录/注册成功事件的 24 小时分布，用于发现异常时段的集中登录（撞库多发生在凌晨）。
            仅统计站点登录/注册成功（含 OAuth），不含后台登录。
          </div>
          <BarChart rows={loginHourRows} color="var(--stamp)" valueLabel="登录成功次数（按小时）" />
        </div>

        <div className="panel">
          <div className="section-title">非用户登录时段点击统计（近 7 天）</div>
          <div className="dim" style={{ fontSize: 12, marginBottom: 12 }}>
            转链点击的 24 小时分布，与左侧登录时段逐小时对照；标注「无登录」的小时为非用户登录时段
            （该小时 0 次登录/注册成功）——凌晨高点击且无登录是自动化点击的可疑信号。
          </div>
          <BarChart
            rows={clickHourRows}
            color="var(--mustard)"
            valueLabel="转链点击次数（按小时）"
            hintWidth={64}
          />
        </div>
      </div>
    </>
  );
}
