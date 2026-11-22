import { createHmac } from "node:crypto";
import { all, one, run, runNoCache } from "./db";
import { stamp, stampMinutesAgo } from "./format";
import { lookupProvinceCity } from "./geoip";
import { classifyDevice, classifyRegion, maskIpLabel, isCoarseRegion } from "./stat-dimensions";

export type StatSourceType = "direct" | "search" | "external" | "utm";
export type StatEventKind = "pageview" | "click" | "dwell" | "login";
export type StatTargetType = "site" | "post" | "channel" | "link";

export type StatRecord = {
  kind: StatEventKind;
  targetType: StatTargetType;
  targetId: number;
  path: string;
  channelSlug: string;
  visitorKey: string;
  sourceType: StatSourceType;
  source: string;
  /** 均为去标识化粗分维度，来自 stat-dimensions.ts；可选，缺省写空串。 */
  device?: string;
  region?: string;
  ipLabel?: string;
};

const clip = (value: unknown, max: number) => String(value ?? "").slice(0, max);

// 只保留 referer 的 hostname，绝不落完整 URL（query 里常带 token / code）
const SEARCH_HOSTS = new Set(
  [
    "www.baidu.com",
    "baidu.com",
    "google.com",
    "bing.com",
    "sogou.com",
    "so.com",
    "360.cn",
    "sm.cn",
    "duckduckgo.com",
    "yahoo.com",
  ].map((host) => host.replace(/^www\./, ""))
);

function hostOf(raw: string): { hostname: string; bare: string } | null {
  try {
    const hostname = new URL(raw).hostname.toLowerCase();
    return { hostname, bare: hostname.replace(/^www\./, "") };
  } catch {
    return null;
  }
}

/** 站点 host：SITE_URL 优先，兼容本项目在用的 NEXT_PUBLIC_SITE_URL */
function siteHost(): string {
  for (const raw of [process.env.SITE_URL, process.env.NEXT_PUBLIC_SITE_URL]) {
    const parsed = hostOf((raw ?? "").trim());
    if (parsed) return parsed.bare;
  }
  return "";
}

export function classifyTraffic(
  referer: string | null,
  url: URL
): { sourceType: StatSourceType; source: string } {
  // 1) utm_source 最优先
  const utm = url.searchParams.get("utm_source")?.trim();
  if (utm) return { sourceType: "utm", source: clip(utm, 120) };

  // 2) 无 referer → direct
  const ref = (referer ?? "").trim();
  if (!ref) return { sourceType: "direct", source: "" };
  const parsed = hostOf(ref);
  if (!parsed || !parsed.hostname) return { sourceType: "direct", source: "" };

  // 3) 同域（SITE_URL 或当前请求 host）→ direct
  const requestHost = hostOf(url.href)?.bare ?? "";
  const ownHost = siteHost();
  if (parsed.bare === requestHost || (ownHost && parsed.bare === ownHost)) {
    return { sourceType: "direct", source: "" };
  }

  // 4) 搜索引擎 → search，其余 → external；两者都只存 hostname
  const source = clip(parsed.hostname, 120);
  if (SEARCH_HOSTS.has(parsed.bare)) return { sourceType: "search", source };
  return { sourceType: "external", source };
}

// 这只是「去标识化派生盐」，不是安全密钥：目的是让库里不出现 IP / UA 原文，
// 而不是抵御能读到代码的人。需要跨进程一致的 UV 时请显式配置 STAT_VISITOR_SALT。
const VISITOR_SALT_FALLBACK = "xianbaoju-visitor-key-v1";

export function makeVisitorKey(input: { ip: string; ua: string; day: string }): string {
  const salt =
    process.env.STAT_VISITOR_SALT?.trim() ||
    process.env.ADMIN_SECRET?.trim() ||
    VISITOR_SALT_FALLBACK;
  return createHmac("sha256", salt)
    .update(`${input.ip}|${input.ua}|${input.day}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * 站点时区墙钟时间。统一委托给 format.ts 的 stamp()：
 * 它按 TZ_OFFSET > SITE_TZ(IANA) > 默认 UTC+8 解析，与 getStats/queries 的
 * stampMinutesAgo 完全同口径，消除只配 SITE_TZ 时「今日」跨零点错位。
 * 默认无环境变量时结果与旧实现逐字相同（Asia/Shanghai 无 DST）。
 */
export function todayStamp(d: Date = new Date()): string {
  return stamp(d);
}

/** 今天的 YYYY-MM-DD，与 created_at 前缀同格式，可直接 substr 比较 */
function todayDate(): string {
  return todayStamp().slice(0, 10);
}

// dwell 只进 stat_events 原始表，PV/UV/clicks 的日表与实时查询仍只认 pageview/click，
// 因此加入白名单不会污染既有统计口径（见 statOverviewInner / rollupStatDay 的 kind 条件）。
const KINDS = new Set<string>(["pageview", "click", "dwell", "login"]);
const TARGET_TYPES = new Set<string>(["site", "post", "channel", "link"]);
const SOURCE_TYPES = new Set<string>(["direct", "search", "external", "utm"]);

/**
 * 高频写：runNoCache 只落盘不清读缓存；任何失败都只 warn，统计不能拖垮主站。
 *
 * 第二参数 ip 只用于本地 GeoIP 查表，**绝不写进 StatRecord / SQL / 日志**：
 * 事件对象在任何时刻都不含完整 IP，维持 stat_events 的隐私基线。
 * 只对 pageview 做精确省市（地域面板只统计 pageview）；click/login 保留大区粗分，
 * 避免把冷启动 GeoIP 初始化（约 45ms）压到跳转等高频路径上。
 */
export async function recordStat(event: StatRecord, ip?: string): Promise<void> {
  let region = event.region ?? "";
  if (event.kind === "pageview" && ip && (!region || isCoarseRegion(region))) {
    const precise = await lookupProvinceCity(ip);
    if (precise) region = precise;
  }
  try {
    await runNoCache(
      `INSERT INTO stat_events
         (kind, target_type, target_id, path, channel_slug, visitor_key, source_type, source,
          device, region, ip_label, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        KINDS.has(event.kind) ? event.kind : "pageview",
        TARGET_TYPES.has(event.targetType) ? event.targetType : "site",
        Number.isFinite(event.targetId) ? Math.trunc(event.targetId) : 0,
        clip(event.path, 512),
        clip(event.channelSlug, 120),
        clip(event.visitorKey, 64),
        SOURCE_TYPES.has(event.sourceType) ? event.sourceType : "direct",
        clip(event.source, 120),
        clip(event.device, 16),
        clip(region, 32),
        clip(event.ipLabel, 48),
        todayStamp(),
      ]
    );
  } catch (err) {
    console.warn("[stat] recordStat 失败", err instanceof Error ? err.message : String(err));
  }
}

/**
 * 登录成功事件：用于后台「重复登录」画像。只记去标识化维度，不记邮箱/用户id。
 * visitor_key 用 ip|ua|day 派生，同一浏览器当天多次登录会落到同一 key；
 * 跨天按天轮换，避免长期可追踪（与 PV 的 UV 口径一致）。
 */
export function recordLoginStat(input: { ip: string; ua: string }): void {
  void recordStat({
    kind: "login",
    targetType: "site",
    targetId: 0,
    path: "/login",
    channelSlug: "",
    visitorKey: makeVisitorKey({ ip: input.ip, ua: input.ua, day: todayStamp().slice(0, 10) }),
    sourceType: "direct",
    source: "",
    device: classifyDevice(input.ua),
    region: classifyRegion(input.ip),
    ipLabel: maskIpLabel(input.ip),
  }).catch(() => {});
}

async function statOverviewInner(): Promise<{
  todayPv: number;
  todayUv: number;
  online: number;
  sources: Array<{ source_type: string; source: string; pv: number }>;
  channels: Array<{ channel_slug: string; clicks: number; pv: number }>;
  posts: Array<{ target_id: number; clicks: number; pv: number }>;
}> {
  const day = todayDate();
  // created_at 是站点时区墙钟字符串（YYYY-MM-DD HH:MM:SS），字典序即时间序。
  // 用 [dayStart, dayEnd) 范围查询命中 idx_stat_events_created，替代 substr()
  // 全表扫描；口径与 aggregate-stats.mjs / statSeries 的 dayStart/dayEnd 一致。
  const dayStart = `${day} 00:00:00`;
  const nextDayDate = new Date(`${day}T00:00:00.000Z`);
  nextDayDate.setUTCDate(nextDayDate.getUTCDate() + 1);
  const dayEndExclusive = `${nextDayDate.toISOString().slice(0, 10)} 00:00:00`;
  const cutoff = todayStamp(new Date(Date.now() - 5 * 60_000));

  const totals = await one<{ pv: number; uv: number }>(
    `SELECT COUNT(*) AS pv, COUNT(DISTINCT visitor_key) AS uv
       FROM stat_events
      WHERE kind = 'pageview' AND created_at >= ? AND created_at < ?`,
    [dayStart, dayEndExclusive]
  );
  const onlineRow = await one<{ uv: number }>(
    `SELECT COUNT(DISTINCT visitor_key) AS uv
       FROM stat_events WHERE kind = 'pageview' AND created_at >= ?`,
    [cutoff]
  );
  const sources = await all<{ source_type: string; source: string; pv: number }>(
    `SELECT source_type, source, COUNT(*) AS pv
       FROM stat_events
      WHERE kind = 'pageview' AND created_at >= ? AND created_at < ?
      GROUP BY source_type, source
      ORDER BY pv DESC
      LIMIT 10`,
    [dayStart, dayEndExclusive]
  );
  const channels = await all<{ channel_slug: string; clicks: number; pv: number }>(
    `SELECT channel_slug,
            COUNT(CASE WHEN kind = 'click' THEN 1 END) AS clicks,
            COUNT(CASE WHEN kind = 'pageview' THEN 1 END) AS pv
       FROM stat_events
      WHERE created_at >= ? AND created_at < ? AND channel_slug <> ''
      GROUP BY channel_slug
      ORDER BY clicks DESC, pv DESC
      LIMIT 10`,
    [dayStart, dayEndExclusive]
  );
  const posts = await all<{ target_id: number; clicks: number; pv: number }>(
    `SELECT target_id,
            COUNT(CASE WHEN kind = 'click' THEN 1 END) AS clicks,
            COUNT(CASE WHEN kind = 'pageview' THEN 1 END) AS pv
       FROM stat_events
      WHERE created_at >= ? AND created_at < ?
        AND kind IN ('pageview', 'click') AND target_type = 'post' AND target_id > 0
      GROUP BY target_id
      ORDER BY clicks DESC, pv DESC
      LIMIT 10`,
    [dayStart, dayEndExclusive]
  );

  return {
    todayPv: Number(totals?.pv ?? 0),
    todayUv: Number(totals?.uv ?? 0),
    online: Number(onlineRow?.uv ?? 0),
    sources: sources.map((row) => ({
      source_type: String(row.source_type ?? ""),
      source: String(row.source ?? ""),
      pv: Number(row.pv ?? 0),
    })),
    channels: channels.map((row) => ({
      channel_slug: String(row.channel_slug ?? ""),
      clicks: Number(row.clicks ?? 0),
      pv: Number(row.pv ?? 0),
    })),
    posts: posts.map((row) => ({
      target_id: Number(row.target_id ?? 0),
      clicks: Number(row.clicks ?? 0),
      pv: Number(row.pv ?? 0),
    })),
  };
}

/**
 * 统计是辅助功能：查询失败时返回零值并告警，绝不让后台页面整体 500。
 * 写入侧 recordStat 同样吞异常，两侧口径一致。
 */
export async function statOverview(): Promise<Awaited<ReturnType<typeof statOverviewInner>>> {
  try {
    return await statOverviewInner();
  } catch (err) {
    console.warn("[stat] statOverview 失败", err instanceof Error ? err.message : String(err));
    return { todayPv: 0, todayUv: 0, online: 0, sources: [], channels: [], posts: [] };
  }
}

export type StatDimensions = {
  /** 今日 PV 按设备大类分布 */
  devices: Array<{ label: string; pv: number }>;
  /** 今日 PV 按地域大类分布 */
  regions: Array<{ label: string; pv: number }>;
  /** 近 5 分钟在线的脱敏 IP 段 TOP10（hits=事件数，visitors=去重访客） */
  onlineIps: Array<{ label: string; hits: number; visitors: number }>;
  /** 近 7 天同一脱敏 IP 段重复登录（>=2 次）的段；total 为重复登录事件总数 */
  repeatLogins: {
    total: number;
    rows: Array<{ label: string; logins: number; visitors: number }>;
  };
};

async function statDimensionsInner(): Promise<StatDimensions> {
  const day = todayDate();
  const dayStart = `${day} 00:00:00`;
  const nextDayDate = new Date(`${day}T00:00:00.000Z`);
  nextDayDate.setUTCDate(nextDayDate.getUTCDate() + 1);
  const dayEnd = `${nextDayDate.toISOString().slice(0, 10)} 00:00:00`;
  const cutoff = todayStamp(new Date(Date.now() - 5 * 60_000));
  const weekAgo = stampMinutesAgo(7 * 24 * 60);

  const [devices, regions, onlineIps, repeatRows, repeatTotal] = await Promise.all([
    all<{ label: string; pv: number }>(
      `SELECT CASE WHEN device = '' THEN 'unknown' ELSE device END AS label, COUNT(*) AS pv
         FROM stat_events
        WHERE kind = 'pageview' AND created_at >= ? AND created_at < ?
        GROUP BY label ORDER BY pv DESC`,
      [dayStart, dayEnd]
    ),
    all<{ label: string; pv: number }>(
      `SELECT CASE WHEN region = '' THEN 'unknown' ELSE region END AS label, COUNT(*) AS pv
         FROM stat_events
        WHERE kind = 'pageview' AND created_at >= ? AND created_at < ?
        GROUP BY label ORDER BY pv DESC`,
      [dayStart, dayEnd]
    ),
    all<{ label: string; hits: number; visitors: number }>(
      `SELECT ip_label AS label, COUNT(*) AS hits, COUNT(DISTINCT visitor_key) AS visitors
         FROM stat_events
        WHERE created_at >= ? AND ip_label <> ''
        GROUP BY ip_label ORDER BY hits DESC, label ASC LIMIT 10`,
      [cutoff]
    ),
    all<{ label: string; logins: number; visitors: number }>(
      `SELECT ip_label AS label, COUNT(*) AS logins, COUNT(DISTINCT visitor_key) AS visitors
         FROM stat_events
        WHERE kind = 'login' AND created_at >= ? AND ip_label <> ''
        GROUP BY ip_label HAVING COUNT(*) >= 2
        ORDER BY logins DESC, label ASC LIMIT 10`,
      [weekAgo]
    ),
    one<{ c: number }>(
      `SELECT COALESCE(SUM(n - 1), 0) AS c FROM (
         SELECT COUNT(*) AS n FROM stat_events
        WHERE kind = 'login' AND created_at >= ? AND ip_label <> ''
        GROUP BY ip_label HAVING COUNT(*) >= 2
       )`,
      [weekAgo]
    ),
  ]);

  const toCount = (rows: Array<{ label: string; pv: number }>) =>
    rows.map((row) => ({ label: String(row.label ?? ""), pv: Number(row.pv ?? 0) }));

  return {
    devices: toCount(devices),
    regions: toCount(regions),
    onlineIps: onlineIps.map((row) => ({
      label: String(row.label ?? ""),
      hits: Number(row.hits ?? 0),
      visitors: Number(row.visitors ?? 0),
    })),
    repeatLogins: {
      total: Number(repeatTotal?.c ?? 0),
      rows: repeatRows.map((row) => ({
        label: String(row.label ?? ""),
        logins: Number(row.logins ?? 0),
        visitors: Number(row.visitors ?? 0),
      })),
    },
  };
}

/** 与 statOverview 同款兜底：查询异常返回空维度，不让后台整体 500。 */
export async function statDimensions(): Promise<StatDimensions> {
  try {
    return await statDimensionsInner();
  } catch (err) {
    console.warn("[stat] statDimensions 失败", err instanceof Error ? err.message : String(err));
    return { devices: [], regions: [], onlineIps: [], repeatLogins: { total: 0, rows: [] } };
  }
}

/**
 * 详情页停留事件聚合（只统计原始事件数，不存毫秒，见 api/events/route.ts）。
 * 失败返回空数组，与 statOverview 同口径：后台辅助数据不能让整页 500。
 */
export async function statDwellPosts(
  days = 7
): Promise<{ targetId: number; events: number; visitors: number }[]> {
  const window = Math.min(365, Math.max(1, Math.floor(days) || 7));
  try {
    const since = stampMinutesAgo(window * 24 * 60);
    const rows = await all<{ target_id: number; events: number; visitors: number }>(
      `SELECT target_id,
              COUNT(*) AS events,
              COUNT(DISTINCT visitor_key) AS visitors
         FROM stat_events
        WHERE kind = 'dwell' AND target_type = 'post' AND target_id > 0
          AND created_at >= ?
        GROUP BY target_id
        ORDER BY events DESC, target_id ASC
        LIMIT 10`,
      [since]
    );
    return rows.map((r) => ({
      targetId: Number(r.target_id ?? 0),
      events: Number(r.events ?? 0),
      visitors: Number(r.visitors ?? 0),
    }));
  } catch (err) {
    console.warn("[stat] statDwellPosts 失败", err instanceof Error ? err.message : String(err));
    return [];
  }
}

/**
 * stat_events 是高频写表，实时查询失败时不能每次请求都刷日志。
 * 状态挂 globalThis（符合 constraints.json no-module-level-mutable-cache），
 * 每分钟只打一条并带上累计次数；这不是索引/词典缓存，closeStore 不必清理。
 */
function warnLiveQueryFailure(detail: string): void {
  const now = Date.now();
  const g = globalThis as typeof globalThis & {
    __zhxbStatLiveWarn?: { lastAt: number; count: number };
  };
  const state = (g.__zhxbStatLiveWarn ??= { lastAt: 0, count: 0 });
  state.count += 1;
  if (now - state.lastAt < 60_000) return;
  const count = state.count;
  state.lastAt = now;
  state.count = 0;
  console.warn(`[stat] statSeries 今日实时查询失败，保留日表值（上一分钟 ${count} 次）`, detail);
}

async function statSeriesInner(
  scope: "site" | "channel" | "post",
  scopeId: number,
  days: number
): Promise<Array<{ stat_date: string; pv: number; uv: number; clicks: number }>> {
  const n = Math.max(1, Math.min(366, Math.trunc(Number(days) || 1)));
  const end = todayDate();
  const wanted: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(`${end}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() - i);
    wanted.push(d.toISOString().slice(0, 10));
  }
  const first = wanted[0];
  const last = wanted[wanted.length - 1];

  // channel 在日表里是 'channel:<slug>' + scope_id=0（scope_id 是 INTEGER，放不下 slug）。
  // 兼容三种调用：'channel:<slug>' 直传 / channel+数字 id（查 channels 换 slug）/
  // channel+0（聚合全部频道）。
  let where = "scope = ? AND scope_id = ?";
  let wScope: string = scope;
  let wId = Math.trunc(Number(scopeId) || 0);
  if (scope === "channel" || scope.startsWith("channel:")) {
    if (scope.startsWith("channel:")) {
      wScope = scope;
      wId = 0;
    } else if (wId > 0) {
      const ch = await one<{ slug: string }>("SELECT slug FROM channels WHERE id = ?", [wId]);
      wScope = ch?.slug ? `channel:${ch.slug}` : `channel:#${wId}`;
      wId = 0;
    } else {
      where = "scope LIKE 'channel:%'";
      wScope = "channel:";
      wId = 0;
    }
  }

  const params: unknown[] = [first, last];
  if (where === "scope = ? AND scope_id = ?") params.push(wScope, wId);
  const rows = await all<{ stat_date: string; pv: number; uv: number; clicks: number }>(
    `SELECT stat_date, SUM(pv) AS pv, SUM(uv) AS uv, SUM(clicks) AS clicks
       FROM stat_daily
      WHERE stat_date >= ? AND stat_date <= ? AND ${where}
      GROUP BY stat_date
      ORDER BY stat_date ASC`,
    params
  );
  const byDate = new Map(rows.map((row) => [row.stat_date, row]));

  // stat_daily 的 cron 只聚合到昨天；趋势图最后一天若直接读日表会停在凌晨快照或 0。
  // 口径必须与 scripts/aggregate-stats.mjs 一致；stat_events 是高频写表，
  // 实时查询失败只跳过今天的覆盖，不能让整条历史趋势跟着归零。
  const nextDay = new Date(`${end}T00:00:00.000Z`);
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  const dayStart = `${end} 00:00:00`;
  const dayEnd = `${nextDay.toISOString().slice(0, 10)} 00:00:00`;

  const isChannel = scope === "channel" || scope.startsWith("channel:");
  const channelAll = isChannel && wScope === "channel:";
  const channelMissing = isChannel && wScope.startsWith("channel:#");
  const postMissing = scope === "post" && wId <= 0;
  const channelSlug =
    isChannel && !channelAll && !channelMissing ? wScope.slice("channel:".length) : "";

  if (!channelMissing && !postMissing) {
    try {
      let live: { pv: number; uv: number; clicks: number } | undefined;
      if (channelAll) {
        // 日表口径是逐 slug 算 uv 后求和；这里同样分桶，避免全局去重让曲线末点断裂
        const bySlug = await all<{ pv: number; uv: number; clicks: number }>(
          `SELECT SUM(CASE WHEN kind = 'pageview' THEN 1 ELSE 0 END) AS pv,
                  COUNT(DISTINCT CASE WHEN kind = 'pageview' THEN visitor_key END) AS uv,
                  SUM(CASE WHEN kind = 'click' THEN 1 ELSE 0 END) AS clicks
             FROM stat_events
            WHERE created_at >= ? AND created_at < ?
              AND channel_slug IS NOT NULL AND channel_slug <> ''
            GROUP BY channel_slug`,
          [dayStart, dayEnd]
        );
        live = {
          pv: bySlug.reduce((s, r) => s + Number(r.pv ?? 0), 0),
          uv: bySlug.reduce((s, r) => s + Number(r.uv ?? 0), 0),
          clicks: bySlug.reduce((s, r) => s + Number(r.clicks ?? 0), 0),
        };
      } else {
        let extra = "";
        const params: unknown[] = [dayStart, dayEnd];
        if (isChannel && channelSlug) {
          extra = "AND channel_slug = ?";
          params.push(channelSlug);
        } else if (scope === "post" && wId > 0) {
          extra = "AND kind IN ('pageview', 'click') AND target_type = 'post' AND target_id = ?";
          params.push(wId);
        }
        const row = await one<{ pv: number; uv: number; clicks: number }>(
          `SELECT COALESCE(SUM(CASE WHEN kind = 'pageview' THEN 1 ELSE 0 END), 0) AS pv,
                  COUNT(DISTINCT CASE WHEN kind = 'pageview' THEN visitor_key END) AS uv,
                  COALESCE(SUM(CASE WHEN kind = 'click' THEN 1 ELSE 0 END), 0) AS clicks
             FROM stat_events
            WHERE created_at >= ? AND created_at < ? ${extra}`,
          params
        );
        if (row) live = row;
      }
      if (live) {
        byDate.set(end, {
          stat_date: end,
          pv: Number(live.pv ?? 0),
          uv: Number(live.uv ?? 0),
          clicks: Number(live.clicks ?? 0),
        });
      }
    } catch (err) {
      warnLiveQueryFailure(err instanceof Error ? err.message : String(err));
    }
  }

  return wanted.map((date) => {
    const row = byDate.get(date);
    return {
      stat_date: date,
      pv: Number(row?.pv ?? 0),
      uv: Number(row?.uv ?? 0),
      clicks: Number(row?.clicks ?? 0),
    };
  });
}

/** 与 statOverview 同款兜底：查询异常时返回补零序列，不让后台 500 */
export async function statSeries(
  scope: "site" | "channel" | "post",
  scopeId: number,
  days: number
): Promise<Awaited<ReturnType<typeof statSeriesInner>>> {
  try {
    return await statSeriesInner(scope, scopeId, days);
  } catch (err) {
    console.warn("[stat] statSeries 失败", err instanceof Error ? err.message : String(err));
    const n = Math.max(1, Math.min(366, Math.trunc(Number(days) || 1)));
    const end = todayDate();
    return Array.from({ length: n }, (_, i) => {
      const d = new Date(`${end}T00:00:00.000Z`);
      d.setUTCDate(d.getUTCDate() - (n - 1 - i));
      return { stat_date: d.toISOString().slice(0, 10), pv: 0, uv: 0, clicks: 0 };
    });
  }
}

export async function rollupStatDay(
  dateStr: string
): Promise<{ date: string; events: number; days: number }> {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : todayDate();
  const dayStart = `${date} 00:00:00`;
  const nextDayDate = new Date(`${date}T00:00:00.000Z`);
  nextDayDate.setUTCDate(nextDayDate.getUTCDate() + 1);
  const dayEndExclusive = `${nextDayDate.toISOString().slice(0, 10)} 00:00:00`;
  const ev = await one<{ c: number }>(
    "SELECT COUNT(*) AS c FROM stat_events WHERE created_at >= ? AND created_at < ? AND kind IN ('pageview', 'click')",
    [dayStart, dayEndExclusive]
  );
  const events = Number(ev?.c ?? 0);

  // 幂等：先清当天旧聚合再重算；无事件时不留 NULL 行
  await run("DELETE FROM stat_daily WHERE stat_date = ?", [date]);
  if (events > 0) {
    await run(
      `INSERT INTO stat_daily (stat_date, scope, scope_id, pv, uv, clicks)
       SELECT ?, 'site', 0,
              COUNT(CASE WHEN kind = 'pageview' THEN 1 END),
              COUNT(DISTINCT CASE WHEN kind = 'pageview' THEN visitor_key END),
              COUNT(CASE WHEN kind = 'click' THEN 1 END)
         FROM stat_events WHERE created_at >= ? AND created_at < ?`,
      [date, dayStart, dayEndExclusive]
    );
    await run(
      `INSERT INTO stat_daily (stat_date, scope, scope_id, pv, uv, clicks)
       SELECT ?, 'channel:' || channel_slug, 0,
              COUNT(CASE WHEN kind = 'pageview' THEN 1 END),
              COUNT(DISTINCT CASE WHEN kind = 'pageview' THEN visitor_key END),
              COUNT(CASE WHEN kind = 'click' THEN 1 END)
         FROM stat_events
        WHERE created_at >= ? AND created_at < ?
          AND kind IN ('pageview', 'click') AND channel_slug <> ''
        GROUP BY channel_slug`,
      [date, dayStart, dayEndExclusive]
    );
    await run(
      `INSERT INTO stat_daily (stat_date, scope, scope_id, pv, uv, clicks)
       SELECT ?, 'post', target_id,
              COUNT(CASE WHEN kind = 'pageview' THEN 1 END),
              COUNT(DISTINCT CASE WHEN kind = 'pageview' THEN visitor_key END),
              COUNT(CASE WHEN kind = 'click' THEN 1 END)
         FROM stat_events
        WHERE created_at >= ? AND created_at < ?
          AND kind IN ('pageview', 'click') AND target_type = 'post' AND target_id > 0
        GROUP BY target_id`,
      [date, dayStart, dayEndExclusive]
    );
  }

  const done = await one<{ c: number }>(
    "SELECT COUNT(*) AS c FROM stat_daily WHERE stat_date = ?",
    [date]
  );
  return { date, events, days: Number(done?.c ?? 0) };
}
