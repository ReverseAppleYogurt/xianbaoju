import { createHmac } from "node:crypto";
import { all, one, runNoCache, transaction } from "./db";
import { stamp, stampMinutesAgo } from "./format";
import { lookupProvinceCity } from "./geoip";
import { isExcludedStatIp } from "./stat-collect.ts";
import { ipPrefix } from "./req-fingerprint.ts";
import { visitorKeySalt } from "./visitor-proof.ts";
import {
  classifyDevice,
  classifyRegion,
  maskIpLabel,
  isCoarseRegion,
  mergeClientHints,
  parseDeviceDetail,
} from "./stat-dimensions";

export type StatSourceType =
  "direct" | "search" | "external" | "utm" | "ai" | "crawler" | "security";
export type StatEventKind =
  | "pageview"
  | "click"
  | "dwell"
  | "login"
  | "ui_click"
  | "crawler"
  | "sec"
  | "view_confirm"
  | "engage";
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
  /** 设备明细（parseDeviceDetail 粗粒度文本）：型号 / 系统版本 / 浏览器主版本。
   *  pageview/login 写入，crawler/sec 留空；完整 UA 绝不落库，见 stat-dimensions.ts 的口径注释。 */
  deviceModel?: string;
  deviceOs?: string;
  deviceBrowser?: string;
  /** 仅 pageview 写入：HMAC(ip|ua|week) 7 天轮换键，供本周留存分析。 */
  stableVisitorKey?: string;
  /** JSON 扩展（如 ui_click 的 {"g":5,"el":"a"}）；clip 到 120 字符。 */
  extra?: string;
  /** 真人判定标记（v46）：仅 pageview 由 PV 宽窗口注入，缺省 0 保守计入非真人。 */
  isClean?: boolean;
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

/**
 * 生成式引擎（AI 搜索/助手）的引用回链域名（2026-11-24）。
 *
 * 为什么单列一类而不是并进 search：GEO 的核心指标是「AI 是否引用并带回点击」，
 * 与搜索引擎自然流量的优化手段完全不同；混在一起就无法判断 llms.txt / 结构化数据是否奏效。
 * 仍然只落 hostname，不落完整 URL（query 里常带会话 token）。
 */
const AI_HOSTS = new Set(
  [
    "chatgpt.com",
    "chat.openai.com",
    "perplexity.ai",
    "claude.ai",
    "gemini.google.com",
    "bard.google.com",
    "copilot.microsoft.com",
    "you.com",
    "phind.com",
    "poe.com",
    "doubao.com",
    "kimi.moonshot.cn",
    "yuanbao.tencent.com",
    "tongyi.aliyun.com",
    "metaso.cn",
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

  // 4) 搜索引擎 → search；生成式引擎 → ai；其余 → external；三者都只存 hostname
  const source = clip(parsed.hostname, 120);
  if (SEARCH_HOSTS.has(parsed.bare)) return { sourceType: "search", source };
  if (AI_HOSTS.has(parsed.bare)) return { sourceType: "ai", source };
  return { sourceType: "external", source };
}

// 这只是「去标识化派生盐」，不是安全密钥：目的是让访客键里不出现 IP / UA 原文
// （完整 IP 现在仅落在 stat_events.ip_full，供后台安全审计使用），
// 而不是抵御能读到代码的人。需要跨进程一致的 UV 时请显式配置 STAT_VISITOR_SALT。
// 盐的读取统一收口在 visitor-proof.ts 的 visitorKeySalt()，令牌与访客键共用同一份。

export function makeVisitorKey(input: { ip: string; ua: string; day: string }): string {
  return createHmac("sha256", visitorKeySalt())
    .update(`${input.ip}|${input.ua}|${input.day}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * pageview 专用 UV 去重键：用设备大类（device）替代完整 UA 作为派生输入，
 * 这样同一 IP 下轮换 UA 的机器人不会再生成多个 visitor_key、虚增 UV。
 * 委托 makeVisitorKey 复用同一盐与 HMAC 逻辑，不复制派生细节；完整 UA 仍不落库。
 */
export function makePageviewVisitorKey({
  ip,
  device,
  day,
}: {
  ip: string;
  device: string;
  day: string;
}): string {
  return makeVisitorKey({ ip, ua: device, day });
}

/**
 * 跨天稳定访客键（留存分析用）：HMAC(ip|ua|week)，week 是 7 天轮换桶（非自然周）。
 * 隐私权衡：比 visitor_key（按天轮换）的可关联窗口放大到 ≤7 天，换取「本周第 N 天活跃」
 * 的留存口径；跨周不可关联、仍不可还原 IP/UA。仅 pageview 写入，登录/点击不写。
 */
export function makeStableVisitorKey(input: { ip: string; ua: string }): string {
  const week = Math.floor(Date.now() / (7 * 24 * 60 * 60 * 1000));
  return createHmac("sha256", visitorKeySalt())
    .update(`${input.ip}|${input.ua}|w${week}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * 反馈者去重键（2026-12-05，2026-12-16 加固）：只按 IP 粗粒度前缀（IPv4 /24、IPv6 /48）
 * 派生 HMAC(前缀|固定标识)，不轮换，可跨天判断「同一个人是否举报过同一帖」。
 *
 * 为什么去掉 UA：UA 是客户端可随意改写且每次请求都能换的字符串，HMAC(ip|ua|…)
 * 会让同 IP 换 UA 即得到新键，攻击者可反复举报凑满「2 个不同人」把帖转回人工队列；
 * 前缀粒度也避免 IPv6 地址轮换绕过。只存摘要、不存 IP/UA 原文；盐复用
 * STAT_VISITOR_SALT / ADMIN_SECRET，轮换盐会让历史去重失效但不会泄露身份。
 */
export function makeFeedbackReporterKey(input: { ip: string }): string {
  return makeVisitorKey({
    ip: ipPrefix(input.ip),
    ua: "feedback-reporter",
    day: "feedback-reporter",
  });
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

// dwell/ui_click/crawler/sec 只进 stat_events 原始表，PV/UV/clicks 的日表与实时查询
// 仍只认 pageview/click，因此加入白名单不会污染既有统计口径
// （见 statOverviewInner / rollupStatDay 的 kind 条件）。
// ui_click = 页面内点击（九宫格桶进 extra，与转链 click 完全隔离）；
// crawler = 爬虫 UA 旁路（品牌名进 source）；sec = 安全事件（admin 拦截/413/404/429）。
const KINDS = new Set<string>([
  "pageview",
  "click",
  "dwell",
  "login",
  "ui_click",
  "crawler",
  "sec",
  "view_confirm",
  "engage",
]);
const TARGET_TYPES = new Set<string>(["site", "post", "channel", "link"]);
const SOURCE_TYPES = new Set<string>([
  "direct",
  "search",
  "external",
  "utm",
  "ai",
  "crawler",
  "security",
]);

/**
 * 高频写：runNoCache 只落盘不清读缓存；任何失败都只 warn，统计不能拖垮主站。
 *
 * 第二参数 ip 用于内存里的来源排除判定与本地 GeoIP 查表，并仅落 stat_events.ip_full
 * （clip 64，供后台安全审计/来源定位展示，仅后台可见，随明细保留 180 天）；
 * **绝不写进 StatRecord 事件对象，也不进日志**。
 * 本机/内网与 ADMIN_ALLOWED_IPS 命中来源在查表、写库之前统一早退，所有 kind 同口径；
 * 不传 ip 时保持兼容（不误杀）。只对 pageview 做精确省市（地域面板只统计 pageview），
 * click/login 保留大区粗分，避免把冷启动 GeoIP 初始化（约 45ms）压到跳转等高频路径上。
 */
export async function recordStat(event: StatRecord, ip?: string): Promise<void> {
  if (isExcludedStatIp(ip ?? "", process.env.ADMIN_ALLOWED_IPS)) return;
  let region = event.region ?? "";
  if (event.kind === "pageview" && ip && (!region || isCoarseRegion(region))) {
    const precise = await lookupProvinceCity(ip);
    if (precise) region = precise;
  }
  try {
    await runNoCache(
      `INSERT INTO stat_events
         (kind, target_type, target_id, path, channel_slug, visitor_key, source_type, source,
          device, region, ip_label, ip_full, visitor_stable, extra, device_model, device_os,
          device_browser, is_clean, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        clip(ip, 64),
        clip(event.stableVisitorKey, 64),
        clip(event.extra, 120),
        clip(event.deviceModel, 32),
        clip(event.deviceOs, 24),
        clip(event.deviceBrowser, 24),
        event.isClean === false ? 0 : 1,
        todayStamp(),
      ]
    );
  } catch (err) {
    console.warn("[stat] recordStat 失败", err instanceof Error ? err.message : String(err));
  }
}

/** 站点登录/注册成功事件的统一 path（写库值与画像查询共用，避免两处漂移）。 */
export const VISITOR_LOGIN_PATH = "/login";
/** 后台登录路径：即使未来误接统计写入，也不得进入访客登录画像。 */
export const ADMIN_LOGIN_PATH = "/admin/login";

/**
 * path 是否属于访客登录画像。空串兼容早期未写 path 的历史行和纯函数测试夹具；
 * 后台登录路径一律排除（后台登录不应计入重复登录 / 登录时段等访客画像）。
 */
export function isVisitorLoginPath(path: string | null | undefined): boolean {
  const value = (path ?? "").trim();
  return value === "" || value === VISITOR_LOGIN_PATH || value === "/register";
}

/**
 * 登录成功事件：用于后台「重复登录」画像。只记去标识化维度，不记邮箱/用户id。
 * visitor_key 用 ip|ua|day 派生，同一浏览器当天多次登录会落到同一 key；
 * 跨天按天轮换，避免长期可追踪（与 PV 的 UV 口径一致）。
 */
export function recordLoginStat(input: {
  ip: string;
  ua: string;
  /** 调用方路径；默认站点登录，后台路径会被守卫拒绝 */
  path?: string;
  /** UA-CH 头（HTTPS 下浏览器按 Accept-CH 发送）：补安卓冻结型号与 Windows 10/11 */
  hints?: {
    model?: string | null;
    platform?: string | null;
    platformVersion?: string | null;
  };
}): void {
  const path = input.path ?? VISITOR_LOGIN_PATH;
  if (!isVisitorLoginPath(path)) {
    console.warn("[stat] 拒绝非访客登录路径写入 login 事件");
    return;
  }
  const detail = mergeClientHints(parseDeviceDetail(input.ua), input.hints ?? {});
  void recordStat(
    {
      kind: "login",
      targetType: "site",
      targetId: 0,
      path,
      channelSlug: "",
      visitorKey: makeVisitorKey({ ip: input.ip, ua: input.ua, day: todayStamp().slice(0, 10) }),
      sourceType: "direct",
      source: "",
      device: classifyDevice(input.ua),
      region: classifyRegion(input.ip),
      ipLabel: maskIpLabel(input.ip),
      deviceModel: detail.model,
      deviceOs: detail.os,
      deviceBrowser: detail.browser,
    },
    input.ip
  ).catch(() => {});
}

/**
 * 今日真人 UV 的统计侧降噪配置（2026-12-29，独立于 PV_HUMAN_MODE 访问层窗口）。
 * 纯读取并归一化 env，非法值回落默认；非 enforce 保持旧 is_clean 任一命中的 SQL 语义。
 */
export type HumanUvCleanMode = "off" | "observe" | "enforce";
export type HumanUvCleanConfig = {
  mode: HumanUvCleanMode;
  maxDailyPages: number;
  poolCrawlerMin: number;
  poolUvMin: number;
};

function safeUvCleanIntEnv(name: string, fallback: number, min: number): number {
  const raw = Number(process.env[name]);
  return Number.isSafeInteger(raw) && raw >= min ? raw : fallback;
}

export function humanUvCleanConfig(): HumanUvCleanConfig {
  const rawMode = (process.env.PV_HUMAN_UV_MODE ?? "enforce").trim().toLowerCase();
  const mode: HumanUvCleanMode =
    rawMode === "off" || rawMode === "observe" || rawMode === "enforce" ? rawMode : "enforce";
  return {
    mode,
    maxDailyPages: safeUvCleanIntEnv("PV_HUMAN_MAX_DAILY_PAGES", 50, 2),
    poolCrawlerMin: safeUvCleanIntEnv("PV_HUMAN_POOL_CRAWLER_MIN", 20, 1),
    poolUvMin: safeUvCleanIntEnv("PV_HUMAN_POOL_UV_MIN", 5, 1),
  };
}

async function statOverviewInner(): Promise<{
  todayPv: number;
  todayUv: number;
  todayUvClean: number;
  /** 今日 JS 执行确认 UV：持有有效短期令牌的 view_confirm 且环境风险位为 0 的去重访客 */
  todayUvConfirmed: number;
  /** 今日交互真人 UV：JS 确认 + 当日有 dwell/ui_click/engage 交互 + 非 IDC/云厂商来源 */
  todayUvHuman: number;
  /** 今日机房/云厂商来源 UV：仅按 pageview.extra='idc' 标记统计，不封禁 */
  todayUvIdc: number;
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

  const cfg = humanUvCleanConfig();
  // enforce 时把「任一 clean 即计入」改为 day-level sticky 排除 + 单日高频 + 空 UA
  // 特征 + 高置信同源爬虫池零点击排除；todayPv/todayUv/online/sources/channels/posts
  // 与返回结构完全不变，查询异常仍由 statOverview() 兜底 todayUvClean: 0。
  const totals =
    cfg.mode === "enforce"
      ? await one<{ pv: number; uv: number; uv_clean: number }>(
          `WITH today AS (
             SELECT visitor_key, device, device_browser, device_model, ip_label, is_clean
               FROM stat_events
              WHERE kind = 'pageview' AND created_at >= ? AND created_at < ?
           ),
           vk AS (
             SELECT visitor_key,
                    MAX(CASE WHEN is_clean = 0 THEN 1 ELSE 0 END) AS has_dirty,
                    COUNT(*) AS pv_count,
                    SUM(CASE WHEN device = 'other' AND device_browser = '' AND device_model = ''
                             THEN 1 ELSE 0 END) AS blank_count,
                    COALESCE(MIN(ip_label), '') AS ip_label
               FROM today
              GROUP BY visitor_key
           ),
           pool AS (
             SELECT ip_label
               FROM stat_events
              WHERE created_at >= ? AND created_at < ? AND ip_label <> ''
              GROUP BY ip_label
             HAVING SUM(CASE WHEN kind = 'crawler' THEN 1 ELSE 0 END) >= ?
                AND COUNT(DISTINCT CASE WHEN kind = 'pageview' THEN visitor_key END) >= ?
                AND SUM(CASE WHEN kind = 'click' THEN 1 ELSE 0 END) = 0
           )
           SELECT (SELECT COUNT(*) FROM today) AS pv,
                  (SELECT COUNT(DISTINCT visitor_key) FROM today) AS uv,
                  (SELECT COUNT(*) FROM vk
                    WHERE has_dirty = 0
                      AND pv_count < ?
                      AND blank_count < pv_count
                      AND (ip_label = '' OR ip_label NOT IN (SELECT ip_label FROM pool))) AS uv_clean`,
          [
            dayStart,
            dayEndExclusive,
            dayStart,
            dayEndExclusive,
            cfg.poolCrawlerMin,
            cfg.poolUvMin,
            cfg.maxDailyPages,
          ]
        )
      : await one<{ pv: number; uv: number; uv_clean: number }>(
          `SELECT COUNT(*) AS pv, COUNT(DISTINCT visitor_key) AS uv,
                  COUNT(DISTINCT CASE WHEN is_clean = 1 THEN visitor_key END) AS uv_clean
             FROM stat_events
            WHERE kind = 'pageview' AND created_at >= ? AND created_at < ?`,
          [dayStart, dayEndExclusive]
        );
  const onlineRow = await one<{ uv: number }>(
    `SELECT COUNT(DISTINCT visitor_key) AS uv
       FROM stat_events WHERE kind = 'pageview' AND created_at >= ?`,
    [cutoff]
  );
  // 执行证明 / 交互真人 / 机房来源三项新口径（2027-01-01，纯追加，不改 todayPv/todayUv/todayUvClean）：
  // - view_confirm 由 /api/events 校验 proxy 下发的短期 HMAC 令牌后写入，extra='r0' 表示无环境风险位；
  // - engage/dwell/ui_click 的 visitor_key 与 pageview 同源（makePageviewVisitorKey：IP+设备大类+日），
  //   因此可按 visitor_key 直接关联；
  // - 机房来源在 pageview 写入时由 extra='idc' 标记（idc-ranges.ts，只标记不封禁）。
  const proofRows = await one<{ confirmed: number; human: number; idc: number }>(
    `WITH confirmed AS (
       SELECT DISTINCT visitor_key
         FROM stat_events
        WHERE kind = 'view_confirm' AND created_at >= ? AND created_at < ?
          AND extra = 'r0' AND visitor_key <> ''
     ),
     engaged AS (
       SELECT DISTINCT visitor_key
         FROM stat_events
        WHERE kind IN ('dwell', 'ui_click', 'engage') AND created_at >= ? AND created_at < ?
          AND visitor_key <> ''
     ),
     idc AS (
       SELECT DISTINCT visitor_key
         FROM stat_events
        WHERE kind = 'pageview' AND created_at >= ? AND created_at < ?
          AND extra = 'idc' AND visitor_key <> ''
     )
     SELECT (SELECT COUNT(*) FROM confirmed) AS confirmed,
            (SELECT COUNT(*) FROM confirmed
              WHERE visitor_key IN (SELECT visitor_key FROM engaged)
                AND visitor_key NOT IN (SELECT visitor_key FROM idc)) AS human,
            (SELECT COUNT(*) FROM idc) AS idc`,
    [dayStart, dayEndExclusive, dayStart, dayEndExclusive, dayStart, dayEndExclusive]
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
        AND kind IN ('pageview', 'click')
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
    todayUvClean: Number(totals?.uv_clean ?? 0),
    todayUvConfirmed: Number(proofRows?.confirmed ?? 0),
    todayUvHuman: Number(proofRows?.human ?? 0),
    todayUvIdc: Number(proofRows?.idc ?? 0),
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
    return {
      todayPv: 0,
      todayUv: 0,
      todayUvClean: 0,
      todayUvConfirmed: 0,
      todayUvHuman: 0,
      todayUvIdc: 0,
      online: 0,
      sources: [],
      channels: [],
      posts: [],
    };
  }
}

export type StatDimensions = {
  /** 今日 PV 按设备大类分布 */
  devices: Array<{ label: string; pv: number }>;
  /** 今日 PV 按地域大类分布 */
  regions: Array<{ label: string; pv: number }>;
  /** 近 5 分钟在线 IP TOP10：新事件 label/ip 为完整 IP（老数据回退脱敏段），
   *  segment=ip_label，address=region 原文；hits=事件数，visitors=去重访客；排除后台登录路径。 */
  onlineIps: Array<{
    label: string;
    ip: string;
    segment: string;
    address: string;
    hits: number;
    visitors: number;
  }>;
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
    all<{
      label: string;
      ip: string;
      segment: string;
      address: string;
      hits: number;
      visitors: number;
    }>(
      `SELECT CASE WHEN ip_full <> '' THEN ip_full ELSE ip_label END AS label,
              ip_full AS ip, ip_label AS segment, COALESCE(MAX(region), '') AS address,
              COUNT(*) AS hits, COUNT(DISTINCT visitor_key) AS visitors
         FROM stat_events
        WHERE created_at >= ? AND ip_label <> '' AND path <> ?
          AND kind NOT IN ('view_confirm', 'engage')
        GROUP BY label, ip_full, ip_label
        ORDER BY hits DESC, label ASC LIMIT 10`,
      [cutoff, ADMIN_LOGIN_PATH]
    ),
    all<{ label: string; logins: number; visitors: number }>(
      `SELECT ip_label AS label, COUNT(*) AS logins, COUNT(DISTINCT visitor_key) AS visitors
         FROM stat_events
        WHERE kind = 'login' AND created_at >= ? AND ip_label <> '' AND path <> ?
        GROUP BY ip_label HAVING COUNT(*) >= 2
        ORDER BY logins DESC, label ASC LIMIT 10`,
      [weekAgo, ADMIN_LOGIN_PATH]
    ),
    one<{ c: number }>(
      `SELECT COALESCE(SUM(n - 1), 0) AS c FROM (
         SELECT COUNT(*) AS n FROM stat_events
        WHERE kind = 'login' AND created_at >= ? AND ip_label <> '' AND path <> ?
        GROUP BY ip_label HAVING COUNT(*) >= 2
       )`,
      [weekAgo, ADMIN_LOGIN_PATH]
    ),
  ]);

  const toCount = (rows: Array<{ label: string; pv: number }>) =>
    rows.map((row) => ({ label: String(row.label ?? ""), pv: Number(row.pv ?? 0) }));

  return {
    devices: toCount(devices),
    regions: toCount(regions),
    onlineIps: onlineIps.map((row) => ({
      label: String(row.label ?? ""),
      ip: String(row.ip ?? ""),
      segment: String(row.segment ?? ""),
      address: String(row.address ?? ""),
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
 * 今日转链点击按大区粗分聚合，供后台地域地图叠加快照标注。
 * 与 statDimensions.regions 同窗口（今日 00:00:00 ~ 次日 00:00:00，站点墙钟）；
 * click 的 region 由 classifyRegion 写入大区枚举，target_type 生产恒为 'post'，
 * 因此只按 kind='click' 聚合，不按 target_type 过滤。pageview 仍只进 regions，两边互不混入。
 * 查询失败只 warn 并返回空数组，不让后台整体 500。
 */
export async function statRegionClicks(): Promise<Array<{ label: string; clicks: number }>> {
  try {
    const day = todayDate();
    const dayStart = `${day} 00:00:00`;
    const nextDayDate = new Date(`${day}T00:00:00.000Z`);
    nextDayDate.setUTCDate(nextDayDate.getUTCDate() + 1);
    const dayEnd = `${nextDayDate.toISOString().slice(0, 10)} 00:00:00`;
    const rows = await all<{ label: string; clicks: number }>(
      `SELECT CASE WHEN region = '' OR region IS NULL THEN 'unknown' ELSE region END AS label, COUNT(*) AS clicks
         FROM stat_events
        WHERE kind = 'click' AND created_at >= ? AND created_at < ?
        GROUP BY label ORDER BY clicks DESC`,
      [dayStart, dayEnd]
    );
    return rows.map((row) => ({
      label: String(row.label ?? ""),
      clicks: Number(row.clicks ?? 0),
    }));
  } catch (err) {
    console.warn("[stat] statRegionClicks 失败", err instanceof Error ? err.message : String(err));
    return [];
  }
}

/**
 * 今日转链点击来源 IP TOP10（后台安全审计/来源定位）：窗口与 statRegionClicks 完全一致，
 * 按 kind='click' + ip_label<>'' 过滤并排除后台登录路径；聚合键为
 * CASE WHEN ip_full <> '' THEN ip_full ELSE ip_label END，同网段不同完整 IP 不再合并。
 * address 为 region 原文（click 只有 classifyRegion 大区，不做省市精确解析）。
 * 与 statRegionClicks 同款兜底：查询失败只 warn 并返回 []。
 */
export async function statClickIps(): Promise<
  Array<{ label: string; ip: string; segment: string; address: string; hits: number }>
> {
  try {
    const day = todayDate();
    const dayStart = `${day} 00:00:00`;
    const nextDayDate = new Date(`${day}T00:00:00.000Z`);
    nextDayDate.setUTCDate(nextDayDate.getUTCDate() + 1);
    const dayEnd = `${nextDayDate.toISOString().slice(0, 10)} 00:00:00`;
    const rows = await all<{
      label: string;
      ip: string;
      segment: string;
      address: string;
      hits: number;
    }>(
      `SELECT CASE WHEN ip_full <> '' THEN ip_full ELSE ip_label END AS label,
              ip_full AS ip, ip_label AS segment, COALESCE(MAX(region), '') AS address, COUNT(*) AS hits
         FROM stat_events
        WHERE kind = 'click' AND created_at >= ? AND created_at < ?
          AND ip_label <> '' AND path <> ?
        GROUP BY label, ip_full, ip_label
        ORDER BY hits DESC, label ASC LIMIT 10`,
      [dayStart, dayEnd, ADMIN_LOGIN_PATH]
    );
    return rows.map((row) => ({
      label: String(row.label ?? ""),
      ip: String(row.ip ?? ""),
      segment: String(row.segment ?? ""),
      address: String(row.address ?? ""),
      hits: Number(row.hits ?? 0),
    }));
  } catch (err) {
    console.warn("[stat] statClickIps 失败", err instanceof Error ? err.message : String(err));
    return [];
  }
}

export type StatDeviceDetail = {
  /** 设备型号 TOP10（今日 PV；苹果/冻结 UA 只有 iPhone/iPad 级别） */
  models: Array<{ label: string; pv: number }>;
  /** 系统版本 TOP10（Android 13 / iOS 17 / Windows 11 …） */
  oses: Array<{ label: string; pv: number }>;
  /** 浏览器主版本 TOP10（Chrome 124 / 微信 8 …） */
  browsers: Array<{ label: string; pv: number }>;
  /** 无明细的今日 PV 数（v16 前老数据或爬虫/壳 UA 未命中） */
  unknown: number;
  /** 三榜「TOP10 之外」合并行：label 为「其他 N 类」；类目数 ≤10 时为 null */
  others: {
    models: Array<{ label: string; pv: number }> | null;
    oses: Array<{ label: string; pv: number }> | null;
    browsers: Array<{ label: string; pv: number }> | null;
  };
};

/**
 * 今日设备明细分布：型号 / 系统版本 / 浏览器三个 GROUP BY（parseDeviceDetail 粗粒度文本）。
 * 与 statDimensions 同「今日」口径；老数据三列为空串归入 unknown，不参与三榜。
 */
async function statDeviceDetailInner(): Promise<StatDeviceDetail> {
  const day = todayDate();
  const dayStart = `${day} 00:00:00`;
  const nextDayDate = new Date(`${day}T00:00:00.000Z`);
  nextDayDate.setUTCDate(nextDayDate.getUTCDate() + 1);
  const dayEnd = `${nextDayDate.toISOString().slice(0, 10)} 00:00:00`;
  const [models, oses, browsers, unknown, totalsRows] = await Promise.all([
    all<{ label: string; pv: number }>(
      `SELECT device_model AS label, COUNT(*) AS pv FROM stat_events
        WHERE kind = 'pageview' AND created_at >= ? AND created_at < ? AND device_model <> ''
        GROUP BY device_model ORDER BY pv DESC, label ASC LIMIT 10`,
      [dayStart, dayEnd]
    ),
    all<{ label: string; pv: number }>(
      `SELECT device_os AS label, COUNT(*) AS pv FROM stat_events
        WHERE kind = 'pageview' AND created_at >= ? AND created_at < ? AND device_os <> ''
        GROUP BY device_os ORDER BY pv DESC, label ASC LIMIT 10`,
      [dayStart, dayEnd]
    ),
    all<{ label: string; pv: number }>(
      `SELECT device_browser AS label, COUNT(*) AS pv FROM stat_events
        WHERE kind = 'pageview' AND created_at >= ? AND created_at < ? AND device_browser <> ''
        GROUP BY device_browser ORDER BY pv DESC, label ASC LIMIT 10`,
      [dayStart, dayEnd]
    ),
    one<{ c: number }>(
      `SELECT COUNT(*) AS c FROM stat_events
        WHERE kind = 'pageview' AND created_at >= ? AND created_at < ?
          AND device_model = '' AND device_os = '' AND device_browser = ''`,
      [dayStart, dayEnd]
    ),
    // 三榜的「TOP10 之外」合并行需要总数与去重类目数；一条 SQL 按三列拆 CASE 聚合即可
    all<{ kind: string; pv: number; d: number }>(
      `SELECT 'model' AS kind,
              COUNT(*) FILTER (WHERE device_model <> '') AS pv,
              COUNT(DISTINCT CASE WHEN device_model <> '' THEN device_model END) AS d
         FROM stat_events
        WHERE kind = 'pageview' AND created_at >= ? AND created_at < ?
        UNION ALL
       SELECT 'os',
              COUNT(*) FILTER (WHERE device_os <> ''),
              COUNT(DISTINCT CASE WHEN device_os <> '' THEN device_os END)
         FROM stat_events
        WHERE kind = 'pageview' AND created_at >= ? AND created_at < ?
        UNION ALL
       SELECT 'browser',
              COUNT(*) FILTER (WHERE device_browser <> ''),
              COUNT(DISTINCT CASE WHEN device_browser <> '' THEN device_browser END)
         FROM stat_events
        WHERE kind = 'pageview' AND created_at >= ? AND created_at < ?`,
      [dayStart, dayEnd, dayStart, dayEnd, dayStart, dayEnd]
    ),
  ]);
  const totals = new Map(totalsRows.map((r) => [r.kind, r]));
  const toCount = (rows: Array<{ label: string; pv: number }>) =>
    rows.map((row) => ({ label: String(row.label ?? ""), pv: Number(row.pv ?? 0) }));
  // TOP10 之外的 PV 合并成一行「其他 N 类」：去重类目数 > 10 才有（≤10 时三榜就是全量）
  const otherRow = (rows: Array<{ label: string; pv: number }>, kind: string) => {
    const t = totals.get(kind);
    if (!t) return null;
    const distinct = Number(t.d ?? 0);
    if (distinct <= 10) return null;
    const listed = rows.reduce((sum, r) => sum + r.pv, 0);
    const rest = Number(t.pv ?? 0) - listed;
    return [{ label: `其他 ${distinct - 10} 类`, pv: rest }];
  };
  return {
    models: toCount(models),
    oses: toCount(oses),
    browsers: toCount(browsers),
    unknown: Number(unknown?.c ?? 0),
    others: {
      models: otherRow(toCount(models), "model"),
      oses: otherRow(toCount(oses), "os"),
      browsers: otherRow(toCount(browsers), "browser"),
    },
  };
}

/** 兜底：查询异常返回空明细，不让后台整体 500。 */
export async function statDeviceDetail(): Promise<StatDeviceDetail> {
  try {
    return await statDeviceDetailInner();
  } catch (err) {
    console.warn("[stat] statDeviceDetail 失败", err instanceof Error ? err.message : String(err));
    return {
      models: [],
      oses: [],
      browsers: [],
      unknown: 0,
      others: { models: null, oses: null, browsers: null },
    };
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

  // 幂等：DELETE 与三条 INSERT 必须在同一个同步事务里，任一步失败整体回滚，
  // 不留「删了旧聚合但只重算了一半」的 stat_daily；无事件时不留 NULL 行。
  await transaction((db) => {
    db.run("DELETE FROM stat_daily WHERE stat_date = ?", [date]);
    if (events > 0) {
      db.run(
        `INSERT INTO stat_daily (stat_date, scope, scope_id, pv, uv, clicks)
         SELECT ?, 'site', 0,
                COUNT(CASE WHEN kind = 'pageview' THEN 1 END),
                COUNT(DISTINCT CASE WHEN kind = 'pageview' THEN visitor_key END),
                COUNT(CASE WHEN kind = 'click' THEN 1 END)
           FROM stat_events WHERE created_at >= ? AND created_at < ?`,
        [date, dayStart, dayEndExclusive]
      );
      db.run(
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
      db.run(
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
  });

  const done = await one<{ c: number }>(
    "SELECT COUNT(*) AS c FROM stat_daily WHERE stat_date = ?",
    [date]
  );
  return { date, events, days: Number(done?.c ?? 0) };
}

/* ==================== 访客深度分析（2026-11-23） ====================
 * 登录时段 / 本周留存 / 停留质量与退出页 / 点击分布 / 爬虫 / 安全预警。
 * 全部走 stat_events 现有索引（created_at / ip_label / kind），失败返回零值兜底，
 * 与 statOverview/statDwellPosts 同口径：后台辅助数据不能让整页 500。
 * ==================================================================== */

export type StatLoginHours = { hour: number; count: number }[];

/** 近 N 天登录时段分布（0-23 点，补零到 24 桶）。登录事件由 recordLoginStat 写入，后台登录路径排除。 */
export async function statLoginHours(days = 7): Promise<StatLoginHours> {
  const window = Math.min(90, Math.max(1, Math.floor(days) || 7));
  try {
    const since = stampMinutesAgo(window * 24 * 60);
    const rows = await all<{ h: string; c: number }>(
      `SELECT substr(created_at, 12, 2) AS h, COUNT(*) AS c
         FROM stat_events
        WHERE kind = 'login' AND created_at >= ? AND path <> ?
        GROUP BY h`,
      [since, ADMIN_LOGIN_PATH]
    );
    const map = new Map(rows.map((r) => [Number(r.h), Number(r.c)]));
    return Array.from({ length: 24 }, (_, hour) => ({ hour, count: map.get(hour) ?? 0 }));
  } catch (err) {
    console.warn("[stat] statLoginHours 失败", err instanceof Error ? err.message : String(err));
    return Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 }));
  }
}

/**
 * 近 N 天转链点击时段分布（0-23 点，补零到 24 桶），与 statLoginHours 同窗口同兜底口径。
 * 供后台「非用户登录时段点击统计」面板：与登录时段逐小时对照，
 * 「有点击但该小时 0 登录」的时段（尤其凌晨）是自动化点击的可疑信号。
 * 转链 click 恒为公网访客行为，不会出现后台登录路径，无需 path 过滤。
 */
export async function statClickHours(days = 7): Promise<StatLoginHours> {
  const window = Math.min(90, Math.max(1, Math.floor(days) || 7));
  try {
    const since = stampMinutesAgo(window * 24 * 60);
    const rows = await all<{ h: string; c: number }>(
      `SELECT substr(created_at, 12, 2) AS h, COUNT(*) AS c
         FROM stat_events
        WHERE kind = 'click' AND created_at >= ?
        GROUP BY h`,
      [since]
    );
    const map = new Map(rows.map((r) => [Number(r.h), Number(r.c)]));
    return Array.from({ length: 24 }, (_, hour) => ({ hour, count: map.get(hour) ?? 0 }));
  } catch (err) {
    console.warn("[stat] statClickHours 失败", err instanceof Error ? err.message : String(err));
    return Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 }));
  }
}

export type StatRetention = {
  total: number;
  oneDay: number;
  fewDays: number;
  mostDays: number;
};

/**
 * 留存画像（基于 visitor_stable = HMAC(ip|ua|week)，7 天轮换）：
 * 把当前轮换桶内有过 pageview 的访客按「活跃天数」分桶：1 天 / 2-3 天 / 4-7 天。
 * 查询窗口必须与轮换桶对齐（取当前桶起点到 now，而不是滚动 now-7d）——
 * 滚动窗口必然跨一次轮换点，会把连续活跃的访客拆成两个键、虚增 total 与「仅 1 天」桶。
 * visitor_stable 为空（v12 前的老数据或登录事件）不参与聚合，向前累积。
 */
export async function statRetention(): Promise<StatRetention> {
  const fallback: StatRetention = { total: 0, oneDay: 0, fewDays: 0, mostDays: 0 };
  try {
    // 当前 7 天轮换桶的起点（epoch 桶，与时区无关）：键在该时刻统一切换。
    // 必须用 stamp(精确到秒) 而非 stampMinutesAgo(分钟取整)——分钟向上取整会把
    // 轮换点前 ≤60 秒的旧键 PV 错误卷进窗口，残余「跨桶虚增」。
    const weekMs = 7 * 24 * 60 * 60 * 1000;
    const bucketStart = stamp(new Date(Math.floor(Date.now() / weekMs) * weekMs));
    const rows = await all<{ days: number }>(
      `SELECT COUNT(DISTINCT substr(created_at, 1, 10)) AS days
         FROM stat_events
        WHERE kind = 'pageview' AND visitor_stable <> ''
          AND created_at >= ?
        GROUP BY visitor_stable`,
      [bucketStart]
    );
    const buckets = [0, 0, 0];
    for (const r of rows) {
      const d = Number(r.days ?? 0);
      if (d >= 4) buckets[2] += 1;
      else if (d >= 2) buckets[1] += 1;
      else if (d === 1) buckets[0] += 1;
    }
    return { total: rows.length, oneDay: buckets[0], fewDays: buckets[1], mostDays: buckets[2] };
  } catch (err) {
    console.warn("[stat] statRetention 失败", err instanceof Error ? err.message : String(err));
    return fallback;
  }
}

export type StatEngagement = {
  detailPv: number;
  dwellEvents: number;
  dwellVisitors: number;
  bounceRate: number;
  exitPages: Array<{ path: string; exits: number }>;
};

/**
 * 停留质量与退出页（今日口径）：
 * - 深读率：dwell 事件数 / 详情页 PV（dwell = 页面停留 ≥2 秒上报一次，无毫秒值，见 api/events）；
 * - 跳出率：当日只产生 1 次 pageview 的访客占比；
 * - 退出页：当日每个 visitor_key 最后一次 pageview 的 path 分布（窗口函数取末次）。
 */
export async function statEngagement(): Promise<StatEngagement> {
  const fallback: StatEngagement = {
    detailPv: 0,
    dwellEvents: 0,
    dwellVisitors: 0,
    bounceRate: 0,
    exitPages: [],
  };
  try {
    const dayStart = `${todayDate()} 00:00:00`;
    const nextDayDate = new Date(`${todayDate()}T00:00:00.000Z`);
    nextDayDate.setUTCDate(nextDayDate.getUTCDate() + 1);
    const dayEnd = `${nextDayDate.toISOString().slice(0, 10)} 00:00:00`;
    const inDay = "created_at >= ? AND created_at < ?";

    const dwell = await one<{ events: number; visitors: number }>(
      `SELECT COUNT(*) AS events, COUNT(DISTINCT visitor_key) AS visitors
         FROM stat_events WHERE kind = 'dwell' AND ${inDay}`,
      [dayStart, dayEnd]
    );
    const detail = await one<{ pv: number }>(
      `SELECT COUNT(*) AS pv FROM stat_events WHERE kind = 'pageview' AND target_type = 'post' AND ${inDay}`,
      [dayStart, dayEnd]
    );
    const bounce = await one<{ single: number; total: number }>(
      `SELECT COUNT(CASE WHEN c = 1 THEN 1 END) AS single, COUNT(*) AS total
         FROM (SELECT COUNT(*) AS c FROM stat_events
                WHERE kind = 'pageview' AND visitor_key <> '' AND ${inDay}
                GROUP BY visitor_key)`,
      [dayStart, dayEnd]
    );
    // SQLite 3.25+ 支持窗口函数；better-sqlite3 / sql.js 均内置新版
    const exits = await all<{ path: string; exits: number }>(
      `SELECT path, COUNT(*) AS exits
         FROM (SELECT visitor_key, path,
                      ROW_NUMBER() OVER (PARTITION BY visitor_key ORDER BY created_at DESC) AS rn
                 FROM stat_events
                WHERE kind = 'pageview' AND visitor_key <> '' AND ${inDay})
        WHERE rn = 1 AND path <> ''
        GROUP BY path
        ORDER BY exits DESC
        LIMIT 10`,
      [dayStart, dayEnd]
    );
    const dwellEvents = Number(dwell?.events ?? 0);
    const detailPv = Number(detail?.pv ?? 0);
    const bounceTotal = Number(bounce?.total ?? 0);
    return {
      detailPv,
      dwellEvents,
      dwellVisitors: Number(dwell?.visitors ?? 0),
      // 分母为 0 时跳出率按 0 处理，避免 NaN 渲染
      bounceRate: bounceTotal > 0 ? Number(bounce?.single ?? 0) / bounceTotal : 0,
      exitPages: exits.map((r) => ({ path: String(r.path ?? ""), exits: Number(r.exits ?? 0) })),
    };
  } catch (err) {
    console.warn("[stat] statEngagement 失败", err instanceof Error ? err.message : String(err));
    return fallback;
  }
}

export type StatClickHeat = {
  total: number;
  pages: Array<{ path: string; clicks: number }>;
  grid: number[];
};

/**
 * 页面点击分布（近 7 天 ui_click）：TOP 路径 + 全站九宫格占比。
 * extra = {"g":1..9,"el":"a|button|other"}，g 是视口九宫格桶（左上=1，右下=9）。
 */
export async function statClickHeat(days = 7): Promise<StatClickHeat> {
  const fallback: StatClickHeat = { total: 0, pages: [], grid: Array<number>(9).fill(0) };
  try {
    const since = stampMinutesAgo(Math.min(90, Math.max(1, Math.floor(days) || 7)) * 24 * 60);
    // 一次全量聚合同时算 total 与九宫格，不受 LIMIT 截断；与下方 pages 的全量 GROUP BY 同口径。
    // json_valid 外层嵌套 CASE 保证损坏/非 JSON 的 extra 绝不进入 json_type/json_extract
    // （SQLite 对 AND 项不保证求值顺序）；仅合法 JSON 整数 1..9 计入 grid，其余仍计入 total。
    const heat = await one<Record<string, number>>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN g = 1 THEN 1 ELSE 0 END) AS g1,
              SUM(CASE WHEN g = 2 THEN 1 ELSE 0 END) AS g2,
              SUM(CASE WHEN g = 3 THEN 1 ELSE 0 END) AS g3,
              SUM(CASE WHEN g = 4 THEN 1 ELSE 0 END) AS g4,
              SUM(CASE WHEN g = 5 THEN 1 ELSE 0 END) AS g5,
              SUM(CASE WHEN g = 6 THEN 1 ELSE 0 END) AS g6,
              SUM(CASE WHEN g = 7 THEN 1 ELSE 0 END) AS g7,
              SUM(CASE WHEN g = 8 THEN 1 ELSE 0 END) AS g8,
              SUM(CASE WHEN g = 9 THEN 1 ELSE 0 END) AS g9
         FROM (SELECT CASE WHEN json_valid(extra)
                           THEN CASE WHEN json_type(extra, '$.g') = 'integer'
                                     THEN CAST(json_extract(extra, '$.g') AS INTEGER)
                                     ELSE 0 END
                           ELSE 0 END AS g
                 FROM stat_events
                WHERE kind = 'ui_click' AND created_at >= ?)`,
      [since]
    );
    const grid = Array.from({ length: 9 }, (_, i) => Number(heat?.[`g${i + 1}`] ?? 0));
    // 路径聚合单独查（GROUP BY 走索引，比在 JS 里聚合全量行省内存）
    const pathRows = await all<{ path: string; c: number }>(
      `SELECT path, COUNT(*) AS c FROM stat_events
        WHERE kind = 'ui_click' AND created_at >= ? AND path <> ''
        GROUP BY path ORDER BY c DESC LIMIT 10`,
      [since]
    );
    return {
      total: Number(heat?.total ?? 0),
      pages: pathRows.map((r) => ({ path: String(r.path), clicks: Number(r.c) })),
      grid,
    };
  } catch (err) {
    console.warn("[stat] statClickHeat 失败", err instanceof Error ? err.message : String(err));
    return fallback;
  }
}

export type StatCrawlers = { total: number; brands: Array<{ name: string; hits: number }> };

/** 爬虫画像（近 N 天 crawler 事件）：按品牌（source 列）TOP。UA 原文不落库。 */
export async function statCrawlers(days = 7): Promise<StatCrawlers> {
  try {
    const since = stampMinutesAgo(Math.min(90, Math.max(1, Math.floor(days) || 7)) * 24 * 60);
    // GROUP BY 必须用归一化表达式：若写 GROUP BY source，SQLite 会按基表 source 列分组，
    // source='' 与 source='other' 分成两组却都输出 name='other'（重复品牌、hits 未合并）。
    const rows = await all<{ brand: string; c: number }>(
      `SELECT CASE WHEN source = '' THEN 'other' ELSE source END AS brand, COUNT(*) AS c
         FROM stat_events
        WHERE kind = 'crawler' AND created_at >= ?
        GROUP BY CASE WHEN source = '' THEN 'other' ELSE source END ORDER BY c DESC LIMIT 10`,
      [since]
    );
    const totalRow = await one<{ c: number }>(
      `SELECT COUNT(*) AS c FROM stat_events WHERE kind = 'crawler' AND created_at >= ?`,
      [since]
    );
    return {
      total: Number(totalRow?.c ?? 0),
      brands: rows.map((r) => ({ name: String(r.brand), hits: Number(r.c) })),
    };
  } catch (err) {
    console.warn("[stat] statCrawlers 失败", err instanceof Error ? err.message : String(err));
    return { total: 0, brands: [] };
  }
}

export type StatSecurity = {
  total: number;
  kinds: Array<{ name: string; hits: number }>;
  /** 近 24h sec 事件来源 IP：新事件 label/ip 为完整 IP，老数据回退脱敏段；
   *  segment=ip_label，address=region 原文（sec 只到大区）。 */
  ips: Array<{
    label: string;
    ip: string;
    segment: string;
    address: string;
    hits: number;
  }>;
};

/** 安全预警（近 24h sec 事件）：按信号类型 + 来源 IP/脱敏段 TOP。 */
export async function statSecurity(): Promise<StatSecurity> {
  try {
    const since = stampMinutesAgo(24 * 60);
    // 与 statCrawlers 同理：按归一化表达式分组，避免 source='' / 'other' 输出两条 name='other'。
    const kinds = await all<{ signal: string; c: number }>(
      `SELECT CASE WHEN source = '' THEN 'other' ELSE source END AS signal, COUNT(*) AS c
         FROM stat_events
        WHERE kind = 'sec' AND created_at >= ?
        GROUP BY CASE WHEN source = '' THEN 'other' ELSE source END ORDER BY c DESC LIMIT 10`,
      [since]
    );
    const ips = await all<{
      label: string;
      ip: string;
      segment: string;
      address: string;
      c: number;
    }>(
      `SELECT CASE WHEN ip_full <> '' THEN ip_full WHEN ip_label = '' THEN 'unknown'
                   ELSE ip_label END AS label,
              ip_full AS ip, ip_label AS segment, COALESCE(MAX(region), '') AS address, COUNT(*) AS c
         FROM stat_events
        WHERE kind = 'sec' AND created_at >= ?
        GROUP BY label, ip_full, ip_label
        ORDER BY c DESC LIMIT 10`,
      [since]
    );
    const totalRow = await one<{ c: number }>(
      `SELECT COUNT(*) AS c FROM stat_events WHERE kind = 'sec' AND created_at >= ?`,
      [since]
    );
    return {
      total: Number(totalRow?.c ?? 0),
      kinds: kinds.map((r) => ({ name: String(r.signal), hits: Number(r.c) })),
      ips: ips.map((r) => ({
        label: String(r.label ?? ""),
        ip: String(r.ip ?? ""),
        segment: String(r.segment ?? ""),
        address: String(r.address ?? ""),
        hits: Number(r.c),
      })),
    };
  } catch (err) {
    console.warn("[stat] statSecurity 失败", err instanceof Error ? err.message : String(err));
    return { total: 0, kinds: [], ips: [] };
  }
}
