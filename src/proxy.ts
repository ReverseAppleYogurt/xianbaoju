import { NextResponse, type NextRequest } from "next/server";
import Database from "better-sqlite3";
import { DB_PATH } from "./lib/db";
import { ADMIN_COOKIE_NAME, verifyAdminSessionToken } from "./lib/admin-session";
import { adminGateBlocks, isAdminPath } from "./lib/admin-gate";
import { isOversizedRequest } from "./lib/body-guard";
import { clientIpFromHeaders } from "./lib/client-ip";
import { buildCsp, cspDisabledReason, cspEnabled } from "./lib/csp";
import {
  classifyTraffic,
  makePageviewVisitorKey,
  makeStableVisitorKey,
  recordStat,
  todayStamp,
} from "./lib/stat";
import {
  classifyDevice,
  classifyRegion,
  maskIpLabel,
  mergeClientHints,
  parseDeviceDetail,
} from "./lib/stat-dimensions";
import {
  CHANNEL_SLUG_RE,
  checkPvBehaviorBurst,
  checkPvHumanWindow,
  crawlerBrand,
  isCrawlerUserAgent,
  isExcludedStatIp,
  isHeadlessBrowserUserAgent,
  isProbeUserAgent,
  isRscOrPrefetchRequest,
  parsePostProxySegment,
  POST_ID_RE,
  postIdCeiling,
  shouldCollectPv,
} from "./lib/stat-collect";
import { rateLimit } from "./lib/ratelimit";
import { isIdcIp } from "./lib/idc-ranges";
import {
  issueVisitorToken,
  VISITOR_CONFIRM_COOKIE,
  VISITOR_CONFIRM_TTL_MS,
} from "./lib/visitor-proof";
import { evaluateBotShield } from "./lib/bot-shield";

/**
 * Next 16 的 proxy（原 middleware）：
 * 1. 非法详情页 id / 不存在的频道 slug 返回真正的 404（后者带 noindex,nofollow），
 *    避免流式渲染下的软 404 被搜索引擎收录；
 * 2. 下发 nonce 型 CSP，Next 会把 nonce 注入框架脚本，JSON-LD 手动带。
 *    策略本身在 lib/csp.ts（纯函数，可被单测断言），开关由 cspEnabled() 决定：
 *    除 next dev 外一律强制启用（NODE_ENV 漏配也不再静默关闭 CSP）；
 *    next dev 关闭是因为 HMR 依赖 eval / 无 nonce 内联脚本；
 * 3. 后台入口收敛：ADMIN_GATE_ENABLED 未设置时按 ADMIN_ALLOWED_IPS 启停，
 *    显式开启时非白名单来源访问 /admin* 一律 404（判定在 lib/admin-gate.ts，
 *    纯函数可单测），并给后台响应加 X-Robots-Tag；
 * 4. 行为层 bot-shield：在 admin 闸门之后、postId 校验之前调
 *    evaluateBotShield（判定在 lib/bot-shield.ts，纯函数可单测），
 *    拦截伪装浏览器与高频机器访问，enforce 命中返回 403 + Retry-After，
 *    observe 只记 sec 事件放行，off 恒放行；放行组 UA 与本机/admin IP 恒豁免。
 */

const REPORTING_ENDPOINTS = 'csp-endpoint="/api/csp-report"';
/** 排行页只允许三个固定窗口；其余值不能归一化成 1h 给搜索引擎造重复页 */
const RANK_WINDOW_RE = /^(?:1h|3h|6h)$/;

function applyCspHeaders(res: NextResponse, policy: string): NextResponse {
  const reason = cspDisabledReason();
  if (reason) {
    // 不静默 fail-open：部署自检与契约测试都能断言这个头
    res.headers.set("x-csp-disabled", reason);
    return res;
  }
  // 灰度：新增第三方脚本时先用 Report-Only 观测，不直接阻断页面
  const reportOnly = process.env.CSP_REPORT_ONLY === "1";
  const header = reportOnly ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy";
  res.headers.set(header, policy);
  // 拨测/审计要能区分「CSP 已强制」与「只上报」；探针口径由人另行收口，
  // 这里先给出可断言的机器信号，避免误配时外部完全看不出来。
  if (reportOnly) res.headers.set("x-csp-mode", "report-only");
  res.headers.set("Reporting-Endpoints", REPORTING_ENDPOINTS);
  return res;
}

/** 真正的 404（重写到 not-found 并保留 404 状态码），用于「不该让人知道存在」的路径 */
function hardNotFound(req: NextRequest, requestHeaders: Headers): NextResponse {
  const url = req.nextUrl.clone();
  url.pathname = "/_not-found";
  url.search = "";
  return NextResponse.rewrite(url, { status: 404, request: { headers: requestHeaders } });
}

/** 真 404 + 禁止收录：动态段不存在的页面不该被搜索引擎/网页快照收录 */
function hardNotFoundNoIndex(req: NextRequest, requestHeaders: Headers): NextResponse {
  const res = hardNotFound(req, requestHeaders);
  res.headers.set("X-Robots-Tag", "noindex, nofollow");
  return res;
}

/**
 * 代理层只读连接：proxy 是同步函数，而 getStore() 返回 Promise（冷启动要跑迁移），
 * 这里单独开一个只读句柄做「帖子是否已发布 / 频道是否存在」判定。
 * 任何异常（含冷启动时库文件还没建好）都 fail-open 放行给页面层，
 * 绝不让代理层把正常页面拖成 500；但异常必须可观测，不能像以前那样静默吞掉。
 */
const PROXY_DB_WARN_WINDOW_MS = 60_000;
const PROXY_DB_RETRY_COOLDOWN_MS = 5_000;
type ProxyDbWarnState = { windowStart: number; count: number; lastLog: number };
const proxyDb = globalThis as unknown as {
  __zhxbProxyDb?: Database.Database;
  __zhxbProxyDbCooldownUntil?: number;
  __zhxbProxyDbWarn?: ProxyDbWarnState;
};

/** 时间窗口内只打一条结构化告警：冷启动库文件缺失/查询异常不再每请求刷屏 */
function warnProxyDbFailure(reason: "open" | "query", err: unknown): void {
  const now = Date.now();
  let state = proxyDb.__zhxbProxyDbWarn;
  if (!state || now - state.windowStart >= PROXY_DB_WARN_WINDOW_MS) {
    state = { windowStart: now, count: 0, lastLog: 0 };
    proxyDb.__zhxbProxyDbWarn = state;
  }
  state.count += 1;
  if (now - state.lastLog < PROXY_DB_WARN_WINDOW_MS) return;
  state.lastLog = now;
  console.warn(
    JSON.stringify({
      event: "proxy_db_readonly_failed",
      reason,
      count: state.count,
      windowMs: PROXY_DB_WARN_WINDOW_MS,
      message: String((err as { message?: unknown } | null)?.message ?? "").slice(0, 120),
    })
  );
}

/** 异常句柄必须摘掉（允许下次重建），并设短冷却防冷启动失败时反复开库 */
function failProxyDb(reason: "open" | "query", err: unknown): void {
  const handle = proxyDb.__zhxbProxyDb;
  if (handle) {
    delete proxyDb.__zhxbProxyDb;
    try {
      handle.close();
    } catch {
      /* 句柄已经坏了，关闭失败也要继续走冷却与告警 */
    }
  }
  proxyDb.__zhxbProxyDbCooldownUntil = Date.now() + PROXY_DB_RETRY_COOLDOWN_MS;
  warnProxyDbFailure(reason, err);
}

function proxyDbHandle(): Database.Database | null {
  if (Date.now() < (proxyDb.__zhxbProxyDbCooldownUntil ?? 0)) return null;
  if (proxyDb.__zhxbProxyDb) return proxyDb.__zhxbProxyDb;
  try {
    proxyDb.__zhxbProxyDb = new Database(DB_PATH, { readonly: true, fileMustExist: true });
    return proxyDb.__zhxbProxyDb;
  } catch (err) {
    failProxyDb("open", err);
    return null;
  }
}

/** ok=false 表示读库失败/冷却中；ok=true 且 row=undefined 才是「确实不存在」 */
type ProxyRead<T> = { ok: true; row: T | undefined } | { ok: false };
function proxyRead<T>(sql: string, ...params: unknown[]): ProxyRead<T> {
  const handle = proxyDbHandle();
  if (!handle) return { ok: false };
  try {
    return { ok: true, row: handle.prepare(sql).get(...params) as T | undefined };
  } catch (err) {
    failProxyDb("query", err);
    return { ok: false };
  }
}

function publishedPostExists(id: number): boolean {
  const result = proxyRead<{ "1": number }>(
    "SELECT 1 FROM posts WHERE id = ? AND status = ?",
    id,
    "published"
  );
  return !result.ok || Boolean(result.row);
}

/** 与页面层 getChannelBySlug 同口径：只按 slug 查，绝不能加 is_active 过滤（停用频道仍可访问） */
function channelExists(slug: string): boolean {
  const result = proxyRead<{ "1": number }>("SELECT 1 FROM channels WHERE slug = ?", slug);
  return !result.ok || Boolean(result.row);
}

/** fire-and-forget：同步与异步异常全部吞掉，绝不影响主站响应 */
function collectPageview(
  req: NextRequest,
  pathname: string,
  res: NextResponse,
  secure: boolean
): void {
  try {
    // 管理员本人在前台浏览、自家健康检查探针都不计入统计：
    // 前者避免「自己看一眼就让 PV+1 / 占掉一个 UV」，后者避免 self-heal 每 6s 打首页灌水。
    if (verifyAdminSessionToken(req.cookies.get(ADMIN_COOKIE_NAME)?.value)) return;
    // 保留字面量形式：stat-collect.test 的守护断言按源码顺序校验豁免先于 recordStat
    if (isProbeUserAgent(req.headers.get("user-agent"))) return;
    // RSC 预取 / 软导航载荷不是真实页面访问，不计 PV（判定为纯函数，可单测）
    if (isRscOrPrefetchRequest(req.nextUrl.searchParams, req.headers)) return;
    const ua = req.headers.get("user-agent") ?? "";
    // 爬虫不再静默丢弃：记一条 crawler 事件（品牌名进 source），供后台爬虫画像。
    // 每 IP 节流防表膨胀：120/min——正常引擎抓取可达每秒数页，10/min 会严重低估。
    if (isCrawlerUserAgent(ua)) {
      const ip0 = clientIpFromHeaders(req.headers);
      if (rateLimit(`crawl:${ip0}`, ip0 === "local" ? 1200 : 120, 60_000).ok) {
        void recordStat(
          {
            kind: "crawler",
            targetType: "site",
            targetId: 0,
            path: pathname,
            channelSlug: "",
            visitorKey: "",
            sourceType: "crawler",
            source: crawlerBrand(ua),
            device: classifyDevice(ua),
            region: classifyRegion(ip0),
            ipLabel: maskIpLabel(ip0),
            // 爬虫 UA 不是真实访客设备，明细留空
            deviceModel: "",
            deviceOs: "",
            deviceBrowser: "",
          },
          ip0
        ).catch(() => {});
      }
      return;
    }
    // 无头浏览器 UA 统计降噪（非安全边界）：不返回 403、不改访问放行、不封 IP，
    // 仅把这类机器流量从 PV/UV 旁路到 crawler/Bot-Headless 事件，避免污染真人统计。
    // 每 IP 120/min 节流；无论节流是否通过都 return，绝不继续写 pageview。
    if (isHeadlessBrowserUserAgent(ua)) {
      const ip0 = clientIpFromHeaders(req.headers);
      if (rateLimit(`crawl:${ip0}`, 120, 60_000).ok) {
        void recordStat(
          {
            kind: "crawler",
            targetType: "site",
            targetId: 0,
            path: pathname,
            channelSlug: "",
            visitorKey: "",
            sourceType: "crawler",
            source: "Bot-Headless",
            device: "desktop",
            region: classifyRegion(ip0),
            ipLabel: maskIpLabel(ip0),
            // 无头 UA 不是真实访客设备，明细留空
            deviceModel: "",
            deviceOs: "",
            deviceBrowser: "",
          },
          ip0
        ).catch(() => {});
      }
      return;
    }

    const postMatch = /^\/p\/([^/]+)\/?$/.exec(pathname);
    const channelMatch = /^\/c\/([^/]+)\/?$/.exec(pathname);
    const targetType = postMatch ? "post" : channelMatch ? "channel" : "site";
    const targetId = postMatch ? Number(postMatch[1]) : 0;
    const { sourceType, source } = classifyTraffic(req.headers.get("referer"), req.nextUrl);
    const ip = clientIpFromHeaders(req.headers);
    // 本机/内网来源与 ADMIN_ALLOWED_IPS 里的管理员来源不进统计：
    // 完整 IP 只在 isExcludedStatIp 内部做内存判定，不写入事件对象、日志或 SQL。
    if (isExcludedStatIp(ip, process.env.ADMIN_ALLOWED_IPS)) return;
    const device = classifyDevice(ua);
    const visitorKey = makePageviewVisitorKey({
      ip,
      device,
      day: todayStamp().slice(0, 10),
    });
    // 伪装浏览器 UA 的脚本抓取：60s 内跨多个不同真实路径时不增长 PV/UV，
    // 记一条 crawler/Bot-Profile 旁路事件（每 IP 120/min 节流，完整 IP 仅作第二参数）。
    if (checkPvBehaviorBurst(visitorKey, pathname).bypass) {
      if (rateLimit(`pv-bot:${ip}`, 120, 60_000).ok) {
        void recordStat(
          {
            kind: "crawler",
            targetType: "site",
            targetId: 0,
            path: pathname,
            channelSlug: "",
            visitorKey: "",
            sourceType: "crawler",
            source: "Bot-Profile",
            device,
            region: classifyRegion(ip),
            ipLabel: maskIpLabel(ip),
            // 旁路信号不是真实访客设备，明细留空
            deviceModel: "",
            deviceOs: "",
            deviceBrowser: "",
          },
          ip
        ).catch(() => {});
      }
      return;
    }
    // 10 分钟真人宽窗口：只给 pageview 打 is_clean 标记供后台「今日真人 UV」展示，
    // 不改变既有 PV/UV 口径、不旁路请求（60s 旁路窗口 checkPvBehaviorBurst 已先执行）。
    const human = checkPvHumanWindow(visitorKey, pathname).human;
    // client hints（HTTPS 下浏览器按 Accept-CH 记忆后发送）：合并进 UA 解析结果，
    // 补安卓冻结 UA 的型号与 Windows 10/11；纯 HTTP 下头为空，等价恒等
    const deviceDetail = mergeClientHints(parseDeviceDetail(ua), {
      model: req.headers.get("sec-ch-ua-model"),
      platform: req.headers.get("sec-ch-ua-platform"),
      platformVersion: req.headers.get("sec-ch-ua-platform-version"),
    });
    // 执行证明令牌：HttpOnly 短期 cookie，绑定本次 pageview 的 visitor_key 与签发秒；
    // 前端 JS 必须真的运行并通过 /api/events 回传 view_confirm，才计入「JS 确认 UV」。
    // 只发 HTTP 请求的脚本拿不到也不执行 JS，因此无法产生确认事件（统计降噪，非安全边界）。
    res.cookies.set(VISITOR_CONFIRM_COOKIE, issueVisitorToken(visitorKey), {
      httpOnly: true,
      sameSite: "lax",
      secure,
      path: "/",
      maxAge: Math.floor(VISITOR_CONFIRM_TTL_MS / 1000),
    });
    void recordStat(
      {
        kind: "pageview",
        targetType,
        targetId: Number.isFinite(targetId) ? targetId : 0,
        // pathname 本身不含 query，token 不会落库
        path: pathname,
        channelSlug: channelMatch?.[1] ?? "",
        visitorKey,
        // 周轮换稳定键：只在本自然周内可关联，供留存面板（详见 stat.ts makeStableVisitorKey）
        stableVisitorKey: makeStableVisitorKey({ ip, ua }),
        sourceType,
        source,
        // 全部是粗分/脱敏值：设备大类、国内大区、IPv4 /24 掩码，无完整 IP/UA 原文落库
        device,
        region: classifyRegion(ip),
        ipLabel: maskIpLabel(ip),
        // 设备明细（型号/OS 版本/浏览器主版本，粗粒度文本）：解析一次复用
        deviceModel: deviceDetail.model,
        deviceOs: deviceDetail.os,
        deviceBrowser: deviceDetail.browser,
        isClean: human,
        // 云厂商/IDC 来源只标记不封禁：extra='idc' 供后台单独统计机房流量
        extra: isIdcIp(ip) ? "idc" : "",
        // 第二参数仅供 recordStat 内部做本地 GeoIP 查表，绝不写入事件对象/SQL/日志
      },
      ip
    ).catch(() => {});
  } catch {
    /* 统计失败绝不影响主站响应 */
  }
}

/**
 * 安全事件旁路（admin 拦截 / 413 / 非法详情 id / events 429）：kind=sec，信号类型进 source。
 * 不存完整 IP/UA（同 PV 口径）；每 IP 节流，防扫描器风暴把 stat_events 写爆。
 */
function safeSecPath(pathname: string): string {
  const value = String(pathname ?? "");
  // 攻击者可把邮箱/令牌塞进非法动态段；安全事件只留结构信息，不回显原始值。
  if (/[@?#]/.test(value) || value.length > 160) return "redacted";
  return value;
}

function recordSecEvent(req: NextRequest, pathname: string, signal: string): void {
  try {
    const ip = clientIpFromHeaders(req.headers);
    if (!rateLimit(`sec:${ip}`, ip === "local" ? 600 : 5, 60_000).ok) return;
    const ua = req.headers.get("user-agent") ?? "";
    void recordStat(
      {
        kind: "sec",
        targetType: "site",
        targetId: 0,
        path: safeSecPath(pathname),
        channelSlug: "",
        visitorKey: "",
        sourceType: "security",
        source: signal,
        device: classifyDevice(ua),
        region: classifyRegion(ip),
        ipLabel: maskIpLabel(ip),
      },
      ip
    ).catch(() => {});
  } catch {
    /* 安全埋点失败绝不影响响应 */
  }
}

export function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const matched = /^\/p\/([^/]+)\/?$/.exec(pathname);
  const channelMatched = /^\/c\/([^/]+)\/?$/.exec(pathname);
  const rankMatched = /^\/rank\/([^/]+)\/?$/.exec(pathname);

  // 请求体上限与 CSP 头都要在所有早退分支生效，先生成策略
  const nonce = crypto.randomUUID().replace(/-/g, "");
  // Nginx 会带 X-Forwarded-Proto；纯 HTTP 部署时不能下发 upgrade-insecure-requests，
  // 否则浏览器把静态资源升级到 443，443 未放行时页面会丢样式/脚本。
  // 多层代理可能给出 "https, http" 这类列表，取第一段并归一化再比较。
  const forwardedProto = (req.headers.get("x-forwarded-proto") ?? "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const isHttps = forwardedProto === "https" || req.nextUrl.protocol === "https:";
  const policy = buildCsp(nonce, {
    // 默认强制 Trusted Types；设 CSP_TRUSTED_TYPES=off 可只保留其余策略
    trustedTypes: process.env.CSP_TRUSTED_TYPES !== "off",
    // 旧浏览器兼容回退：只有显式开启才在 style-src 里加 unsafe-inline
    styleCompat: process.env.CSP_STYLE_COMPAT === "1",
    secure: isHttps,
  });

  // 判定逻辑在 lib/body-guard.ts（纯函数，可被单测直接断言），这里只负责早退并统一带头
  if (
    isOversizedRequest({
      method: req.method,
      pathname,
      contentLength: req.headers.get("content-length"),
      transferEncoding: req.headers.get("transfer-encoding"),
    })
  ) {
    recordSecEvent(req, pathname, "oversize");
    return applyCspHeaders(new NextResponse("payload too large", { status: 413 }), policy);
  }

  const enabled = cspEnabled();

  // Next 会从请求头的 CSP 里取 nonce 并注入自己的脚本；响应头再下发同一份策略
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-nonce", nonce);
  // 覆盖写入而非透传客户端头：上班模式返回条靠它回跳当前站内页面，
  // 若信任客户端传入的 x-pathname 会被构造成站外地址。
  requestHeaders.set("x-pathname", pathname);
  if (enabled) {
    // 请求头固定用 enforce 名称：Next 只从这段 CSP 里提取 nonce 注入框架脚本。
    // Report-Only 只影响响应头（是否阻断），不能改请求头名，否则框架脚本会缺 nonce。
    requestHeaders.set("Content-Security-Policy", policy);
  }

  // 后台入口收敛：白名单之外的来源连登录页都看不到，响应与「页面不存在」完全一致。
  // ADMIN_GATE_ENABLED 是独立开关；未设置时沿用旧行为，显式 off 时保留
  // ADMIN_ALLOWED_IPS 仅用于统计排除。判定顺序见 lib/admin-gate.ts。
  const adminPath = isAdminPath(pathname);
  if (
    adminPath &&
    adminGateBlocks({
      pathname,
      ip: clientIpFromHeaders(req.headers),
      raw: process.env.ADMIN_ALLOWED_IPS,
      gate: process.env.ADMIN_GATE_ENABLED,
    })
  ) {
    console.warn(JSON.stringify({ event: "admin_access_blocked", path: pathname.slice(0, 60) }));
    recordSecEvent(req, pathname, "admin_blocked");
    return applyCspHeaders(hardNotFound(req, requestHeaders), policy);
  }

  // 行为层 bot-shield（判定在 lib/bot-shield.ts，纯函数可单测）：
  // 豁免（放行组 UA / 本机 / ADMIN_ALLOWED_IPS）→ 伪装浏览器 → 页面高频，三态
  // BOT_SHIELD_MODE 控制。enforce 命中返回 403 + Retry-After（高频给封禁剩余秒数，
  // 伪装给 60），observe 只记 sec 事件继续放行（recordSecEvent 自身每 IP 5/min 节流）。
  const shield = evaluateBotShield({
    method: req.method,
    pathname,
    ua: req.headers.get("user-agent"),
    headers: req.headers,
    ip: clientIpFromHeaders(req.headers),
    nowMs: Date.now(),
    searchParams: req.nextUrl.searchParams,
  });
  if (shield.action === "block") {
    recordSecEvent(
      req,
      pathname,
      shield.reason === "doc_rate" ? "bot_shield_rate" : "bot_shield_forged"
    );
    return applyCspHeaders(
      new NextResponse("forbidden", {
        status: 403,
        headers: { "Retry-After": String(shield.retryAfter ?? 60) },
      }),
      policy
    );
  }
  if (shield.action === "observe") {
    recordSecEvent(req, pathname, "bot_shield_" + shield.reason);
  }

  const postId = matched ? parsePostProxySegment(matched[1]) : null;
  if (matched && (!POST_ID_RE.test(postId ?? "") || Number(postId) > postIdCeiling())) {
    recordSecEvent(req, pathname, "bad_post_id");
    return applyCspHeaders(hardNotFound(req, requestHeaders), policy);
  }
  // 已发布判定必须在流式开始前完成：Next 16 下组件层 notFound() 只换 UI，状态码仍是 200
  if (matched && !publishedPostExists(Number(postId))) {
    return applyCspHeaders(hardNotFound(req, requestHeaders), policy);
  }
  // 频道 slug 同样在流式开始前同步校验：不存在的 slug 走真 404 + noindex,nofollow，
  // 页面层的软 404（200 + metadata noindex）只作为读库失败 fail-open 时的兜底。
  // 校验口径与 getChannelBySlug 完全一致：不过滤 is_active，停用频道不能被误杀。
  if (
    channelMatched &&
    (!CHANNEL_SLUG_RE.test(channelMatched[1]) || !channelExists(channelMatched[1]))
  ) {
    recordSecEvent(req, pathname, "bad_channel_slug");
    return applyCspHeaders(hardNotFoundNoIndex(req, requestHeaders), policy);
  }
  // 排行窗口也在流式开始前校验：非法窗口走真 404 + noindex,nofollow（与频道分支同口径），
  // 页面层 generateMetadata 的 notFound() 只作为兜底；合法 1h/3h/6h 不受影响。
  if (rankMatched && !RANK_WINDOW_RE.test(rankMatched[1])) {
    recordSecEvent(req, pathname, "bad_rank_window");
    return applyCspHeaders(hardNotFoundNoIndex(req, requestHeaders), policy);
  }

  const res = NextResponse.next({ request: { headers: requestHeaders } });
  // 即便被白名单放行，后台页面也不该进搜索引擎与网页快照
  if (adminPath) res.headers.set("X-Robots-Tag", "noindex, nofollow");
  if (pathname === "/settings/account") {
    res.headers.set("Cache-Control", "no-store");
    res.headers.set("X-Robots-Tag", "noindex, nofollow");
  }
  if (shouldCollectPv(pathname, req.method)) collectPageview(req, pathname, res, isHttps);
  return applyCspHeaders(res, policy);
}

/**
 * Next 16 的 proxy 固定跑在 Node.js runtime，不能声明 runtime（build 会硬失败）。
 * 只跳过静态产物，所有 HTML/接口路由统一带 CSP 与 nonce。
 */
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg).*)"],
};
