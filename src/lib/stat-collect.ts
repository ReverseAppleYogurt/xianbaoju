/**
 * PV 采集的纯判定逻辑。单独成文件是为了绕开 next/server 裸模块：
 * proxy.ts 由 Next 打包，node:test 的 extensionless loader 无法直接 import 它，
 * 把可测部分下沉后，采集规则就能像 admin-gate / body-guard 一样被单测断言。
 */
import { parseAdminAllowList } from "./admin-gate.ts";
import { isLocalIp } from "./stat-dimensions.ts";

const STATIC_ASSET_RE = /\.(?:js|css|png|jpg|svg|ico|txt|xml|webmanifest|map)$/i;

/**
 * 固定页面路由（src/app/(site) 下真实存在的 page.tsx）：
 * 新增页面必须同步加进来，否则不计 PV；覆盖测试会递归扫目录兜住漏登记。
 */
const STATIC_PAGE_ROUTES = new Set([
  "/",
  "/app",
  "/deal-rank",
  "/favorites",
  "/feedback",
  "/footprints",
  "/friend",
  "/help",
  "/huodong",
  "/login",
  "/low-price",
  "/nav",
  "/push",
  "/reset-password",
  "/search",
  "/settings/account",
  "/settings/notify",
  "/subscribe",
]);

/** 动态段必须按真实取值校验，否则 /c/.env、/about/wp-login.php 会被当成页面计入 PV。 */
export const POST_ID_RE = /^[1-9]\d{0,9}$/;
/**
 * 帖子 id 默认上限（proxy O(1) 真 404 用）：当前线上约 11 万条，留 20 倍余量；
 * 机器扫尾常见 9 位 id 会被拒。不要用它做数据库写入校验，只是 anti-crawl 闸门。
 * 需要调整时设 POST_ID_CEILING，不必改代码。
 */
export const MAX_POST_ID = 2_000_000;
export function postIdCeiling(): number {
  const raw = Number(process.env.POST_ID_CEILING ?? MAX_POST_ID);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : MAX_POST_ID;
}
/** 机器副本后缀解析：/p/123.md 与 /p/123.facts.json 共用同一 id 闸门，但不计 PV */
export function parsePostProxySegment(raw: string): string | null {
  const id = String(raw ?? "").replace(/(\.md|\.facts\.json)$/, "");
  return POST_ID_RE.test(id) ? id : null;
}

export const CHANNEL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * 订阅来源归一：与 src/app/(site)/subscribe/actions.ts 的 channel 正则白名单同口径，
 * 把 URL 的 utm_source 收拢为小写 slug（下划线转连字符），不合法一律返回 ""，
 * 避免把原始 query 透传进 email_subscribers.channel_slug。
 */
export function normalizeSubscribeChannel(raw: unknown): string {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/_/g, "-");
  return CHANNEL_SLUG_RE.test(value) ? value : "";
}
const RANK_WINDOWS = new Set(["1h", "3h", "6h"]);
const ABOUT_SUBPAGES = new Set(["terms", "privacy", "group"]);

/** 供测试做「白名单 → 磁盘」反查：登记的路由必须真实存在，避免 404 僵尸条目。 */
export function knownStaticRoutes(): string[] {
  return [...STATIC_PAGE_ROUTES];
}

/** 供测试反查 about 子页：删掉目录却留着子页名会红。 */
export function knownAboutSubpages(): string[] {
  return [...ABOUT_SUBPAGES];
}

/** 供测试反查排行窗口：页面合法集合必须与采集白名单一致。 */
export function knownRankWindows(): string[] {
  return [...RANK_WINDOWS];
}

/** 去掉尾部斜杠（根路径除外），让 /about/ 与 /about 等价 */
function normalize(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) return pathname.slice(0, -1);
  return pathname;
}

/**
 * 只认真实页面路由。
 * 2026-11-20 线上盘点发现 /.env、/wp-admin/*.php、/phpinfo.php、/druid/index.html、
 * /.git/config 这类扫描器请求也被计成 PV（stat_events 里数百条），黑名单挡不住，
 * 因此改为白名单：未知路径一律不采集；动态段按真实取值校验，挡住 /c/.env 这类变体。
 */
export function isKnownPageRoute(pathname: string): boolean {
  const path = normalize(pathname);
  if (STATIC_PAGE_ROUTES.has(path)) return true;
  if (path === "/about") return true;
  const segments = path.split("/");
  // 只接受恰好一段参数的路径：// 与 /a/b/c 一律拒绝
  if (segments.length !== 3 || segments[0] !== "") return false;
  const head = segments[1];
  const tail = segments[2];
  if (head === "p") return POST_ID_RE.test(tail);
  if (head === "huodong") return POST_ID_RE.test(tail);
  if (head === "c") return CHANNEL_SLUG_RE.test(tail);
  if (head === "rank") return RANK_WINDOWS.has(tail);
  if (head === "about") return ABOUT_SUBPAGES.has(tail);
  return false;
}

/** 413 / admin 404 / 非法详情页 404 三个早退分支不会走到采集点，这里只判定正常路径 */
export function shouldCollectPv(pathname: string, method: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  if (pathname === "/api" || pathname.startsWith("/api/")) return false;
  if (pathname.startsWith("/admin")) return false;
  if (pathname === "/go" || pathname.startsWith("/go/")) return false;
  if (pathname.startsWith("/_next/")) return false;
  if (pathname === "/favicon.ico" || pathname === "/icon.svg") return false;
  if (STATIC_ASSET_RE.test(pathname)) return false;
  return isKnownPageRoute(pathname);
}

/**
 * RSC 预取 / 软导航请求判定：
 * Next 的 <Link> 默认 prefetch、客户端路由切换都会发带 `_rsc` 查询参数或 RSC 请求头的载荷，
 * 它们不是真实页面访问，计入 PV 会重复放大统计（一次点击/悬停触发多次 RSC 渲染）。
 * 仅按请求信号判定，不依赖 Next 内部实现；纯函数便于单测。
 */
export function isRscOrPrefetchRequest(
  searchParams: { has(name: string): boolean } | null | undefined,
  headers: { get(name: string): string | null | undefined } | null | undefined
): boolean {
  if (searchParams?.has("_rsc")) return true;
  if (!headers) return false;
  if ((headers.get("rsc") ?? "").trim() === "1") return true;
  const nextPrefetch = (headers.get("next-router-prefetch") ?? "").trim().toLowerCase();
  if (nextPrefetch && nextPrefetch !== "0" && nextPrefetch !== "false") return true;
  for (const name of ["purpose", "sec-purpose"]) {
    const value = (headers.get(name) ?? "").toLowerCase();
    if (value.includes("prefetch")) return true;
  }
  return false;
}

/**
 * 探针/机器人 UA 过滤：自家脚本会把 PV/UV 灌水（2026-11-20 实测自家探针曾占当日 PV 的 98%）。
 * 覆盖：self-heal / 部署验收的 curl；smoke 的 xianbaoju-smoke；loadtest 的 zhxb-loadtest；
 * soak / check-security-headers 用的 Node 原生 fetch（undici / node）；验收脚本的 python-urllib。
 * 只按 UA 前缀判断，不拦 IP：真实访客 IE/Safari/Chrome 的 UA 都不会命中。
 * 注意这是「统计降噪」而非安全边界，伪造 UA 的机器人仍可写入，不影响后台鉴权。
 */
const PROBE_UA_RE =
  /^(?:curl|wget|python-requests|python-urllib|go-http-client|undici|node-fetch|node|xianbaoju-[a-z0-9-]+|zhxb-[a-z0-9-]+)(?:\/|$)/i;
export function isProbeUserAgent(ua: string | null | undefined): boolean {
  if (!ua) return false;
  return PROBE_UA_RE.test(ua.trim());
}

/**
 * 外部爬虫 UA 过滤：搜索引擎/社交抓取/SEO 工具抓的是真实页面路由，
 * 白名单（isKnownPageRoute）挡不住它们，2026-11-20 线上画像中此类请求
 * 混在 PV 里。与 PROBE_UA_RE 分开，避免改变「自家探针」既有语义与测试。
 * 只按 UA 子串判断，匹配的都是公开爬虫标识；伪造 UA 仍可写入，属统计降噪非安全边界。
 * 用户触发型 AI 取页器（ChatGPT-User / Claude-User / Claude-Agent / Perplexity-User 等）
 * 也按 crawler 品牌事件记录，以免代访流量污染 PV/UV；但访问层必须放行这些 UA，
 * 本清单只做识别与品牌映射、不做拦截，统计降噪不是安全边界。
 */
const CRAWLER_UA_RE =
  /(?:Googlebot|Baiduspider|Bingbot|YandexBot|DuckDuckBot|Sogou|360Spider|YisouSpider|Slurp|facebookexternalhit|Facebot|Twitterbot|LinkedInBot|WhatsApp|TelegramBot|Applebot|AhrefsBot|SemrushBot|MJ12bot|DotBot|PetalBot|Bytespider|bingpreview|Google-InspectionTool|Google-Read-Aloud|chrome-lighthouse|GTmetrix|UptimeRobot|Datadog|NewRelicPinger|StatusCake|Pingdom|GPTBot|OAI-SearchBot|ChatGPT-User|ClaudeBot|Claude-Web|PerplexityBot|Perplexity-User|meta-webindexer|CensysInspect|KeenableBot|CCBot|meta-externalagent|Amazonbot|YouBot|cohere-ai|anthropic-ai|Google-Extended|ElevenlabsCrawler|SERankingBacklinksBot|Claude-SearchBot|Claude-User|Claude-Agent|OAI-AdsBot|Meta-ExternalFetcher|Google-CloudVertexBot|AI2Bot|EleutherAI|HuggingFaceBot|ExaSearchBot|YangmaoRadar|Muse hybrid monitor|YandexImages|YandexMobileBot|YandexMetrika|YandexRenderResourcesBot|YandexVideo|YandexAccessibilityBot|YandexMarket|YandexSitelinks|YandexAdNet|YandexSearchShop|GoogleOther|FeedFetcher-Google|GoogleTranslate|msnbot|adidxbot|MicrosoftPreview|Bing-Evergreen|Applebot-Extended|Scrapy|PhantomJS|JinaReaderBot|Firecrawl|Diffbot|DataForSeoBot|BLEXBot|MojeekBot|SeznamBot|MistralAI-User|HeadlessChrome|YangmaoDaily|KabbiYangmaoCollector|Keenable-User|LocalCouponReader|WindowsPowerShell|newspaper|undici|Go-http-client|Infrawatch|GenomeCrawlerd|Odin|zgrab|ReconX-L2S|visionheight|MuseSpace|Muse-PersonalAgent|LitePrice|DealWatch|ShiQuan|FreebieRadar|Nmap)/i;
export function isCrawlerUserAgent(ua: string | null | undefined): boolean {
  if (!ua) return false;
  return CRAWLER_UA_RE.test(ua.trim());
}

/**
 * 无头浏览器指纹（2026-12-29 生产 nginx 日志实证）：
 * 精确缺少 `(KHTML, like Gecko)` 的 Linux Chrome 无头 UA，来自云主机批量抓 pageview；
 * 真实 Linux Chrome 都带 `(KHTML, like Gecko)`，因此结构指纹可精准区分而不锁具体版本号。
 * 只做统计识别降噪，不进 CRAWLER_UA_RE（其扁平 token 形态被测试与审计脚本锁定）。
 */
const HEADLESS_BROWSER_UA_RE =
  /^Mozilla\/5\.0 \(X11; Linux x86_64\) AppleWebKit\/537\.36 Chrome\/[0-9.]+ Safari\/537\.36$/;
export function isHeadlessBrowserUserAgent(ua: string | null | undefined): boolean {
  if (!ua) return false;
  return HEADLESS_BROWSER_UA_RE.test(ua.trim());
}

/**
 * 爬虫品牌识别（供 crawler 事件的 source 列）：只认 CRAWLER_UA_RE 同一清单里的公开标识，
 * 返回稳定短名；未命中返回空串。与判定函数分开是为了不改动既有正则语义与测试断言。
 * UA 原文仍不落库——只落这里产出的品牌短名。
 */
const CRAWLER_BRANDS: Array<[RegExp, string]> = [
  // find 取首个命中：具体短名必须排在泛化正则之前（如 HuggingFaceBot 含 "facebot"，
  // 落到 /facebookexternalhit|facebot/i 之后会被并成 Facebook）。
  [/meta-externalfetcher/i, "Meta-ExternalFetcher"],
  [/ai2bot/i, "AI2"],
  [/eleutherai/i, "EleutherAI"],
  [/huggingfacebot/i, "HuggingFace"],
  // 引用型 AI 搜索引擎（2026-11-24）：robots 已放行这些 UA，若不单独识别，
  // 它们的抓取会被当成真实 PV/UV 计入 pageview，GEO 侧也拿不到任何数据。
  [/gptbot|oai-searchbot|oai-adsbot/i, "OpenAI"],
  [/chatgpt-user/i, "ChatGPT-User"],
  [/claudebot|claude-web|claude-searchbot|claude-user|claude-agent/i, "Anthropic"],
  [/perplexity/i, "Perplexity"],
  [
    /google-?inspectiontool|google-?read-?aloud|googlebot|google-?cloudvertexbot|googleother|feedfetcher-google|googletranslate/i,
    "Google",
  ],
  [/baiduspider/i, "Baidu"],
  [/bingbot|bingpreview|msnbot|adidxbot|microsoftpreview|bing-evergreen/i, "Bing"],
  [
    /yandexbot|yandeximages|yandexmobilebot|yandexmetrika|yandexrenderresourcesbot|yandexvideo|yandexaccessibilitybot|yandexmarket|yandexsitelinks|yandexadnet|yandexsearchshop/i,
    "Yandex",
  ],
  [/duckduckbot/i, "DuckDuckGo"],
  [/sogou/i, "Sogou"],
  [/360spider/i, "360"],
  [/yisouspider/i, "Yisou"],
  [/slurp/i, "Yahoo"],
  [/facebookexternalhit|facebot/i, "Facebook"],
  [/twitterbot/i, "Twitter"],
  [/linkedinbot/i, "LinkedIn"],
  [/whatsapp/i, "WhatsApp"],
  [/telegrambot/i, "Telegram"],
  // Applebot-Extended 必须排在泛化 /applebot/i 之前，否则会被并成 Apple
  [/applebot-extended/i, "Apple-Extended"],
  [/applebot/i, "Apple"],
  [/ahrefsbot/i, "Ahrefs"],
  [/semrushbot/i, "Semrush"],
  [/mj12bot/i, "MJ12"],
  [/dotbot/i, "DotBot"],
  [/petalbot/i, "Petal"],
  [/bytespider/i, "ByteDance"],
  [/chrome-lighthouse/i, "Lighthouse"],
  [/gtmetrix/i, "GTmetrix"],
  [/uptimerobot/i, "UptimeRobot"],
  [/datadog/i, "Datadog"],
  [/newrelicpinger/i, "NewRelic"],
  [/statuscake/i, "StatusCake"],
  [/pingdom/i, "Pingdom"],
  [/meta-webindexer/i, "Meta"],
  [/censysinspect/i, "Censys"],
  [/keenablebot/i, "Keenable"],
  [/ccbot/i, "CCBot"],
  [/meta-externalagent/i, "Meta-ExternalAgent"],
  [/amazonbot/i, "Amazon"],
  [/youbot/i, "YouBot"],
  [/cohere-ai/i, "Cohere"],
  [/anthropic-ai/i, "Anthropic"],
  [/google-extended/i, "Google-Extended"],
  [/elevenlabscrawler/i, "ElevenlabsCrawler"],
  [/serankingbacklinksbot/i, "SERanking"],
  [/exasearchbot/i, "Exa"],
  [/yangmaoradar/i, "YangmaoRadar"],
  [/muse hybrid monitor/i, "MuseMonitor"],
  [/scrapy/i, "Scrapy"],
  [/phantomjs/i, "PhantomJS"],
  [/jinareaderbot/i, "JinaReaderBot"],
  [/firecrawl/i, "Firecrawl"],
  [/diffbot/i, "Diffbot"],
  [/dataforseobot/i, "DataForSeoBot"],
  [/blexbot/i, "BLEXBot"],
  [/mojeekbot/i, "MojeekBot"],
  [/seznambot/i, "SeznamBot"],
  [/mistralai-user/i, "MistralAI-User"],
  [/headlesschrome/i, "HeadlessChrome"],
  // 2027-01-01 杂鱼爬虫（与 ai-crawler-policy 的 USELESS_BOT_TOKENS 对齐）：
  // 泛化正则必须排在具体家族之后——kabbi 先于 yangmao（KabbiYangmaoCollector 含
  // yangmao 子串），keenable 在既有 /keenablebot/ 之后兜住 Keenable-User，
  // yangmao 在既有 /yangmaoradar/ 之后兜住 YangmaoDaily，muse 在既有
  // /muse hybrid monitor/ 之后兜住 MuseSpace / Muse-PersonalAgent。
  [/kabbiyangmaocollector/i, "kabbi"],
  [/yangmao/i, "yangmao"],
  [/keenable/i, "Keenable"],
  [/localcoupon/i, "localcoupon"],
  [/powershell/i, "powershell"],
  [/newspaper/i, "newspaper"],
  [/undici/i, "undici"],
  [/go-http-client/i, "gohttp"],
  [/infrawatch/i, "infrawatch"],
  [/genomecrawler/i, "genome"],
  [/odin/i, "odin"],
  [/zgrab/i, "zgrab"],
  [/reconx/i, "reconx"],
  [/visionheight/i, "visionheight"],
  [/muse/i, "muse"],
  [/liteprice/i, "liteprice"],
  [/dealwatch/i, "dealwatch"],
  [/shiquan/i, "shiquan"],
  [/freebieradar/i, "freebie"],
  [/nmap/i, "nmap"],
];

export function crawlerBrand(ua: string | null | undefined): string {
  if (!ua) return "";
  const hit = CRAWLER_BRANDS.find(([re]) => re.test(ua));
  return hit ? hit[1] : "";
}

/**
 * 60s 行为窗口：拦截伪装成浏览器的脚本抓取（短时扫大量不同真实路由），
 * 不增长 PV/UV，命中后由 proxy 侧写一条 crawler/Bot-Profile 旁路事件。
 * 与 RATE_LIMIT_MULTIPLIER 完全独立：压测放大限流倍数不得放宽本判定。
 */
export type PvBehaviorMode = "off" | "observe" | "enforce";
export type PvBehaviorConfig = {
  mode: PvBehaviorMode;
  windowMs: number;
  maxDistinctPaths: number;
  mapCap: number;
};
export type PvBehaviorWindowState = { entries: Array<{ path: string; at: number }> };
export type PvBehaviorWindowInput = {
  path: string;
  nowMs: number;
  windowMs: number;
  maxDistinctPaths: number;
};
export type PvBehaviorWindowResult = { bypass: boolean; next: PvBehaviorWindowState };

function safeIntEnv(name: string, fallback: number, min: number): number {
  const raw = Number(process.env[name]);
  return Number.isSafeInteger(raw) && raw >= min ? raw : fallback;
}

export function pvBehaviorConfig(): PvBehaviorConfig {
  const rawMode = (process.env.PV_BEHAVIOR_MODE ?? "enforce").trim().toLowerCase();
  const mode: PvBehaviorMode =
    rawMode === "off" || rawMode === "observe" || rawMode === "enforce" ? rawMode : "enforce";
  return {
    mode,
    maxDistinctPaths: safeIntEnv("PV_BEHAVIOR_MAX_DISTINCT_PATHS", 20, 2),
    windowMs: safeIntEnv("PV_BEHAVIOR_WINDOW_MS", 60_000, 1000),
    mapCap: safeIntEnv("PV_BEHAVIOR_MAP_CAP", 10_000, 100),
  };
}

/**
 * 纯函数：先按注入的 nowMs 过滤过期项，再算窗口内不同 path 数；
 * 达到阈值即旁路。nowMs 必须注入（禁止内部 Date.now()），便于不 sleep 测边界。
 */
export function evaluatePvBehaviorWindow(
  state: PvBehaviorWindowState | undefined,
  input: PvBehaviorWindowInput
): PvBehaviorWindowResult {
  const { path, nowMs, windowMs, maxDistinctPaths } = input;
  const fresh = (state?.entries ?? []).filter((entry) => nowMs - entry.at < windowMs);
  const distinct = new Set(fresh.map((entry) => entry.path));
  const bypass = distinct.size >= maxDistinctPaths;
  const maxEntries = Math.max(1, maxDistinctPaths) * 4;
  const entries = [...fresh, { path, at: nowMs }];
  const next = { entries: entries.length > maxEntries ? entries.slice(-maxEntries) : entries };
  return { bypass, next };
}

const PV_BEHAVIOR_GLOBAL_KEY = "__zhxbPvBehavior";
type PvBehaviorGlobal = {
  __zhxbPvBehavior?: Map<string, PvBehaviorWindowState>;
};

/**
 * 按派生 visitor_key 维护行为窗口，不存原始 IP/UA。
 * off 直接放行；observe 只更新状态不旁路；enforce 命中才旁路。
 * 容量满时先按窗口清过期桶，再按访问顺序 LRU 淘汰且保留当前 key。
 */
export function checkPvBehaviorBurst(
  visitorKey: string,
  path: string,
  nowMs: number = Date.now()
): { bypass: boolean } {
  const config = pvBehaviorConfig();
  if (config.mode === "off") return { bypass: false };

  const g = globalThis as unknown as PvBehaviorGlobal;
  const map = g.__zhxbPvBehavior ?? new Map<string, PvBehaviorWindowState>();
  g[PV_BEHAVIOR_GLOBAL_KEY] = map;

  const { bypass, next } = evaluatePvBehaviorWindow(map.get(visitorKey), {
    path,
    nowMs,
    windowMs: config.windowMs,
    maxDistinctPaths: config.maxDistinctPaths,
  });
  // Map.set 已存在的 key 不改变顺序，显式 delete+set 才算一次访问
  map.delete(visitorKey);
  map.set(visitorKey, next);

  for (const [key, bucket] of map) {
    if (key === visitorKey) continue;
    const last = bucket.entries[bucket.entries.length - 1];
    if (!last || nowMs - last.at >= config.windowMs) map.delete(key);
  }
  if (map.size > config.mapCap) {
    for (const key of map.keys()) {
      if (map.size <= config.mapCap) break;
      if (key === visitorKey) continue;
      map.delete(key);
    }
  }
  return { bypass: config.mode === "enforce" && bypass };
}

/**
 * 真人 PV 宽窗口（2026-12-24）：与 60s 旁路窗口 checkPvBehaviorBurst 完全独立，
 * 用 10 分钟宽窗口识别「慢速跨多不同 path 抓取」的伪装浏览器流量，只给 pageview
 * 打 is_clean 标记供后台「今日真人 UV」展示，不旁路、不增长 PV/UV 的既有口径。
 * 与 RATE_LIMIT_MULTIPLIER 无关，压测放大不会放宽本判定。
 */
export type PvHumanMode = "off" | "observe" | "enforce";
export type PvHumanConfig = {
  mode: PvHumanMode;
  windowMs: number;
  maxDistinctPaths: number;
  mapCap: number;
};
export type PvHumanWindowState = { entries: Array<{ path: string; at: number }> };
export type PvHumanWindowInput = {
  path: string;
  nowMs: number;
  windowMs: number;
  maxDistinctPaths: number;
};
export type PvHumanWindowResult = { human: boolean; next: PvHumanWindowState };

export function pvHumanConfig(): PvHumanConfig {
  const rawMode = (process.env.PV_HUMAN_MODE ?? "enforce").trim().toLowerCase();
  const mode: PvHumanMode =
    rawMode === "off" || rawMode === "observe" || rawMode === "enforce" ? rawMode : "enforce";
  return {
    mode,
    maxDistinctPaths: safeIntEnv("PV_HUMAN_MAX_DISTINCT_PATHS", 40, 2),
    windowMs: safeIntEnv("PV_HUMAN_WINDOW_MS", 600_000, 1000),
    mapCap: safeIntEnv("PV_HUMAN_MAP_CAP", 10_000, 100),
  };
}

/**
 * 纯函数：先按注入的 nowMs 过滤过期项，再算窗口内不同 path 数；
 * 已有 >= maxDistinctPaths 个不同 path 时判非真人（human=false）。
 * nowMs 必须注入（禁止内部 Date.now()），便于不 sleep 测边界。
 */
export function evaluatePvHumanWindow(
  state: PvHumanWindowState | undefined,
  input: PvHumanWindowInput
): PvHumanWindowResult {
  const { path, nowMs, windowMs, maxDistinctPaths } = input;
  const fresh = (state?.entries ?? []).filter((entry) => nowMs - entry.at < windowMs);
  const distinct = new Set(fresh.map((entry) => entry.path));
  const human = distinct.size < maxDistinctPaths;
  const maxEntries = Math.max(1, maxDistinctPaths) * 4;
  const entries = [...fresh, { path, at: nowMs }];
  const next = { entries: entries.length > maxEntries ? entries.slice(-maxEntries) : entries };
  return { human, next };
}

/**
 * 加性短时突发判据（2026-12-29）：无头浏览器池 60s/10min 的不同 path 数
 * 恰好压在 20/40 阈值之下，但同秒 8-25 次并发抓不同 path；用独立短窗补刀，
 * 不改动 10 分钟宽窗口既有默认阈值与 evaluatePvHumanWindow 签名/逻辑。
 */
export type PvHumanBurstConfig = {
  maxPaths: number;
  windowMs: number;
};
export function pvHumanBurstConfig(): PvHumanBurstConfig {
  return {
    maxPaths: safeIntEnv("PV_HUMAN_BURST_MAX_PATHS", 5, 2),
    windowMs: safeIntEnv("PV_HUMAN_BURST_WINDOW_MS", 2000, 250),
  };
}

/** 纯函数：按注入的 nowMs 过滤过期项后，窗口内不同 path 数达 maxPaths 即判突发。 */
export function evaluatePvHumanBurst(
  entries: PvHumanWindowState["entries"],
  nowMs: number,
  maxPaths: number,
  windowMs: number
): boolean {
  const fresh = entries.filter((entry) => nowMs - entry.at < windowMs);
  return new Set(fresh.map((entry) => entry.path)).size >= maxPaths;
}

const PV_HUMAN_GLOBAL_KEY = "__zhxbPvHuman";
type PvHumanGlobal = {
  __zhxbPvHuman?: Map<string, PvHumanWindowState>;
};

/**
 * 按派生 visitor_key 维护 10 分钟真人窗口，不存原始 IP/UA。
 * off 直接判真人且不分配状态；observe 只更新状态；enforce 命中宽窗口或短时突发才判 human=false。
 * 容量满时先按窗口清过期桶，再按访问顺序 LRU 淘汰且保留当前 key（与 checkPvBehaviorBurst 同构）。
 */
export function checkPvHumanWindow(
  visitorKey: string,
  path: string,
  nowMs: number = Date.now()
): { human: boolean } {
  const config = pvHumanConfig();
  if (config.mode === "off") return { human: true };

  const g = globalThis as unknown as PvHumanGlobal;
  const map = g.__zhxbPvHuman ?? new Map<string, PvHumanWindowState>();
  g[PV_HUMAN_GLOBAL_KEY] = map;

  const { human, next } = evaluatePvHumanWindow(map.get(visitorKey), {
    path,
    nowMs,
    windowMs: config.windowMs,
    maxDistinctPaths: config.maxDistinctPaths,
  });
  const burstConfig = pvHumanBurstConfig();
  // 宽窗口判真人后，再用加性短时突发判据识别同秒并发抓取；next 状态照原更新
  const burst =
    config.mode === "enforce" &&
    evaluatePvHumanBurst(next.entries, nowMs, burstConfig.maxPaths, burstConfig.windowMs);
  // Map.set 已存在的 key 不改变顺序，显式 delete+set 才算一次访问
  map.delete(visitorKey);
  map.set(visitorKey, next);

  for (const [key, bucket] of map) {
    if (key === visitorKey) continue;
    const last = bucket.entries[bucket.entries.length - 1];
    if (!last || nowMs - last.at >= config.windowMs) map.delete(key);
  }
  if (map.size > config.mapCap) {
    for (const key of map.keys()) {
      if (map.size <= config.mapCap) break;
      if (key === visitorKey) continue;
      map.delete(key);
    }
  }
  return { human: config.mode === "enforce" ? human && !burst : true };
}

/**
 * 点击侧真人判定原语（与 PV 60s 行为窗口完全独立，不复用 PV 阈值/状态）：
 * ① 精确探针 UA / 爬虫 UA 清单（禁止泛匹配 /bot|crawler/i）；
 * ② 60s 点击行为窗口：拦伪装浏览器的高频异常点击（同一来源在窗口内点击达阈值）。
 * 判定只用于统计降噪，不改变 /go /jump 的跳转与鉴权行为。
 */
export type ClickBehaviorMode = "off" | "observe" | "enforce";
export type ClickBehaviorConfig = {
  mode: ClickBehaviorMode;
  maxClicks: number;
  windowMs: number;
  mapCap: number;
};
export type ClickBehaviorWindowState = { entries: Array<{ at: number }> };
export type ClickBehaviorWindowInput = {
  key: string;
  nowMs: number;
  windowMs: number;
  maxClicks: number;
};
export type ClickBehaviorWindowResult = { burst: boolean; next: ClickBehaviorWindowState };
export type ClickHumanReason = "" | "crawler" | "probe" | "burst";

export function clickBehaviorConfig(): ClickBehaviorConfig {
  const rawMode = (process.env.CLICK_BEHAVIOR_MODE ?? "enforce").trim().toLowerCase();
  const mode: ClickBehaviorMode =
    rawMode === "off" || rawMode === "observe" || rawMode === "enforce" ? rawMode : "enforce";
  return {
    mode,
    maxClicks: safeIntEnv("CLICK_BEHAVIOR_MAX_CLICKS", 15, 2),
    windowMs: safeIntEnv("CLICK_BEHAVIOR_WINDOW_MS", 60_000, 1000),
    mapCap: safeIntEnv("CLICK_BEHAVIOR_MAP_CAP", 10_000, 100),
  };
}

/**
 * 纯函数：先按注入的 nowMs 过滤过期项（nowMs - at < windowMs），再统计窗口内点击次数；
 * 达到 maxClicks 即判异常。nowMs 必须注入（禁止内部 Date.now()），便于免 sleep 测边界。
 */
export function evaluateClickBehaviorWindow(
  state: ClickBehaviorWindowState | undefined,
  input: ClickBehaviorWindowInput
): ClickBehaviorWindowResult {
  const { nowMs, windowMs, maxClicks } = input;
  const fresh = (state?.entries ?? []).filter((entry) => nowMs - entry.at < windowMs);
  const burst = fresh.length >= maxClicks;
  const maxEntries = Math.max(1, maxClicks) * 4;
  const entries = [...fresh, { at: nowMs }];
  return {
    burst,
    next: { entries: entries.length > maxEntries ? entries.slice(-maxEntries) : entries },
  };
}

const CLICK_BEHAVIOR_GLOBAL_KEY = "__zhxbClickBehavior";
type ClickBehaviorGlobal = {
  __zhxbClickBehavior?: Map<string, ClickBehaviorWindowState>;
};

/**
 * 按来源键维护点击窗口：键为来源 IP 或其 HMAC 派生键，只驻内存、不落库、不存 UA。
 * off 直接放行且不分配状态；observe 只更新状态不判异常；enforce 命中才判异常。
 * 容量满时先按窗口清过期桶，再按访问顺序 LRU 淘汰且保留当前 key。
 */
export function checkClickBehaviorBurst(
  key: string,
  nowMs: number = Date.now()
): { burst: boolean } {
  const config = clickBehaviorConfig();
  if (config.mode === "off") return { burst: false };

  const g = globalThis as unknown as ClickBehaviorGlobal;
  const map = g.__zhxbClickBehavior ?? new Map<string, ClickBehaviorWindowState>();
  g[CLICK_BEHAVIOR_GLOBAL_KEY] = map;

  const { burst, next } = evaluateClickBehaviorWindow(map.get(key), {
    key,
    nowMs,
    windowMs: config.windowMs,
    maxClicks: config.maxClicks,
  });
  // Map.set 已存在的 key 不改变顺序，显式 delete+set 才算一次访问
  map.delete(key);
  map.set(key, next);

  for (const [bucketKey, bucket] of map) {
    if (bucketKey === key) continue;
    const last = bucket.entries[bucket.entries.length - 1];
    if (!last || nowMs - last.at >= config.windowMs) map.delete(bucketKey);
  }
  if (map.size > config.mapCap) {
    for (const bucketKey of map.keys()) {
      if (map.size <= config.mapCap) break;
      if (bucketKey === key) continue;
      map.delete(bucketKey);
    }
  }
  return { burst: config.mode === "enforce" && burst };
}

/**
 * 点击侧真人判定统一入口：probe UA → crawler UA → 行为窗口。
 * 未知 UA（如 test-agent）默认 human=true，保证既有统计口径与测试不回归；
 * 空 key 不进入行为窗口，避免把所有匿名请求合并进同一桶。
 */
export function classifyClickHuman(input: { ua?: string | null; key?: string; nowMs?: number }): {
  human: boolean;
  reason: ClickHumanReason;
} {
  if (isProbeUserAgent(input.ua)) return { human: false, reason: "probe" };
  if (isCrawlerUserAgent(input.ua)) return { human: false, reason: "crawler" };
  if (input.key && checkClickBehaviorBurst(input.key, input.nowMs).burst) {
    return { human: false, reason: "burst" };
  }
  return { human: true, reason: "" };
}

/**
 * PV 来源 IP 排除判定：本机/内网地址恒排除；其余来源复用 ADMIN_ALLOWED_IPS
 * 这份管理员来源白名单（精确 IP + IPv4 CIDR，与 admin-gate 同口径），
 * 只做内存比较：完整 IP 绝不进入事件对象、日志或 SQL。
 * raw 为空 / 关闭 / 无合法条目时不额外排除，避免默认配置下误杀正常访客。
 */
export function isExcludedStatIp(ip: string, raw?: string | null): boolean {
  const value = (ip ?? "").trim();
  if (isLocalIp(value)) return true;

  const allowList = parseAdminAllowList(raw);
  if (!allowList.enabled) return false;
  const lower = value.toLowerCase();
  if (allowList.exact.includes(lower)) return true;
  if (!allowList.cidrs.length || lower.includes(":")) return false;

  const parts = lower.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
    return false;
  const addr = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
  return allowList.cidrs.some(({ network, bits }) => {
    // bits=0 要单独处理：JS 的 <<32 等价于 <<0，不能靠位移生成 0 掩码
    const mask = bits === 0 ? 0 : bits === 32 ? 0xffffffff : (0xffffffff << (32 - bits)) >>> 0;
    return (addr & mask) >>> 0 === (network & mask) >>> 0;
  });
}
