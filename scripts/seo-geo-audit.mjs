#!/usr/bin/env node
/**
 * SEO / GEO 巡检（只读，不修改站点数据）。
 *
 * 必须用 Node 的 strip-types 运行（因为直接 import 配置源做行为断言，而不是只做源码文本匹配）：
 *   node --experimental-strip-types scripts/seo-geo-audit.mjs
 *   node --experimental-strip-types scripts/seo-geo-audit.mjs --url http://host:port
 *   node --experimental-strip-types scripts/seo-geo-audit.mjs --out artifacts/xxx.json
 *
 * 证据落盘 artifacts/seo-geo-audit-YYYYMMDD-HHmmss.{json,log}；任一 failed 检查即 exitCode=1。
 * 设计原则见 AGENTS.md 铁律 1「让最短路径 = 正确路径」。
 */
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { USELESS_BOT_TOKENS, USELESS_UA_PATTERNS } from "../src/lib/ai-crawler-policy.ts";
import { LIST_POSTS_MAX_PAGE } from "../src/lib/paging.ts";
import { SITE_CORE_KEYWORDS } from "../src/lib/seo-keywords.ts";
import {
  OTHER_VERIFICATION_ENV,
  buildSiteVerificationMetadata,
} from "../src/lib/site-verification.ts";
import {
  AI_ALLOW_GROUPS,
  AI_BENIGN_BOTS,
  AI_EDGE_BLOCK_CRAWLERS,
  AI_OPT_OUT_TOKENS,
  AI_SEARCH_CRAWLERS,
  AI_TRAINING_CRAWLERS,
  AI_USER_FETCHERS,
  ALLOWED_API_PATHS,
  BLOCKED_PATHS,
  GEO_SEARCH_CRAWLERS,
  SITEMAP_MAX_EXTRA_PAGES,
  SITEMAP_PAGE_SIZE,
  activityJsonLd,
  aiEdgeBlockRegexSource,
  buildLlmsText,
  buildRobots,
  buildSitemapIndex,
  buildUrlset,
  commentJsonLd,
  jsonLdSafe,
  mdSafe,
  plainSummary,
  siteJsonLd,
  sitemapDeclarations,
  sitemapExtraPages,
} from "../src/lib/seo-geo.ts";
import { crawlerBrand } from "../src/lib/stat-collect.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const startedAt = new Date();
const startedMs = performance.now();

function argOf(flag) {
  // 同时支持 `--flag value` 与 `--flag=value`，后者若不解析会被当成没传，静默退化为 self 模式
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1) || null;
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
}
function hasFlag(flag) {
  return argv.includes(flag) || argv.some((a) => a.startsWith(`${flag}=`));
}

const BASE_URL = argOf("--url");
const OUT = argOf("--out");
// 不许静默降级：带 --url 却没给有效值，必须报错退出，否则证据看似 exitCode=0 实则跳过全部探活
if (hasFlag("--url") && (!BASE_URL || !/^https?:\/\//i.test(BASE_URL))) {
  console.error("--url 需要有效的 http(s) 地址");
  process.exit(2);
}
if (hasFlag("--out") && !OUT) {
  console.error("--out 需要文件路径");
  process.exit(2);
}
const MODE = BASE_URL ? "self+http" : "self";

const checks = [];
const warnings = [];
function check(id, ok, detail) {
  checks.push({ id, ok: Boolean(ok), detail });
}
function warn(id, detail) {
  warnings.push({ id, detail });
}

async function source(rel) {
  try {
    return await readFile(path.join(ROOT, rel), "utf8");
  } catch {
    return "";
  }
}

function gitHead() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  for (const bin of [process.env.GIT_BIN, "git"].filter(Boolean)) {
    try {
      return execFileSync(bin, ["rev-parse", "HEAD"], {
        cwd: ROOT,
        stdio: ["ignore", "pipe", "ignore"],
      })
        .toString()
        .trim();
    } catch {
      // 换下一个候选
    }
  }
  return null;
}

/* ---------------- 行为断言（直接调用配置源） ---------------- */
function behaviorChecks() {
  const SITE = "https://xianbaoju.example";
  const cfg = buildRobots(SITE);

  check("robots.no-host", !("host" in cfg), "不输出 Google 不支持、Yandex 格式不符的 Host 指令");
  check(
    "robots.sitemap-dual",
    cfg.sitemap.length === 2 &&
      cfg.sitemap.some((u) => u.endsWith("/sitemap.xml")) &&
      cfg.sitemap.some((u) => u.endsWith("/sitemap-index.xml")),
    `主表 + 索引双入口（索引不可用时主表仍可发现）：${cfg.sitemap.join(", ")}`
  );
  const generic = cfg.rules.find((r) => r.userAgent === "*");
  check(
    "robots.affiliate-protected",
    Boolean(generic) && BLOCKED_PATHS.every((p) => generic?.disallow?.includes(p)),
    "/go/ 联盟跳转、/admin、/api/、设置与收藏保持屏蔽"
  );
  check(
    "robots.machine-readable-open",
    ALLOWED_API_PATHS.every((p) => generic?.allow?.includes(p)),
    "图片代理与机器可读 JSON 端点被 Allow 覆盖"
  );
  check(
    "robots.ai-search-complete-rules",
    AI_ALLOW_GROUPS.every((ua) => {
      const rule = cfg.rules.find((r) => r.userAgent === ua);
      return (
        Boolean(rule) &&
        rule?.allow?.includes("/") &&
        BLOCKED_PATHS.every((p) => rule?.disallow?.includes(p))
      );
    }),
    `${AI_ALLOW_GROUPS.length} 个引用型/用户代访/良性 AI 爬虫各自带完整 allow/disallow（UA 组不与 * 合并）`
  );
  check(
    "robots.allow-groups-complete",
    AI_ALLOW_GROUPS.length === 9 &&
      [...AI_SEARCH_CRAWLERS, ...AI_USER_FETCHERS, ...AI_BENIGN_BOTS].every((ua) =>
        AI_ALLOW_GROUPS.includes(ua)
      ),
    "放行组 = 搜索 + 用户代访 + 良性（9 项，无漏项）"
  );
  const optOutTokens = ["Google-Extended", "Applebot-Extended"];
  check(
    "robots.training-opt-out-blocked",
    optOutTokens.every((ua) => {
      const rule = cfg.rules.find((r) => r.userAgent === ua);
      return (
        Boolean(rule) && rule?.disallow?.length === 1 && rule?.disallow?.[0] === "/" && !rule?.allow
      );
    }),
    "Google-Extended / Applebot-Extended 训练 opt-out token 被拒绝（不影响正常收录）"
  );
  check(
    "robots.training-block",
    AI_TRAINING_CRAWLERS.length >= 5 &&
      cfg.rules.length ===
        1 + AI_ALLOW_GROUPS.length + AI_TRAINING_CRAWLERS.length + USELESS_BOT_TOKENS.length,
    `${AI_TRAINING_CRAWLERS.length} 个训练/批量抓取 + ${USELESS_BOT_TOKENS.length} 个杂鱼 UA 被拒绝，放行组 ${AI_ALLOW_GROUPS.length} 个`
  );
  check(
    "robots.vendor-training-blocked",
    ["GPTBot", "ClaudeBot"].every(
      (ua) =>
        AI_TRAINING_CRAWLERS.includes(ua) &&
        !AI_SEARCH_CRAWLERS.includes(ua) &&
        !AI_ALLOW_GROUPS.includes(ua)
    ) &&
      AI_ALLOW_GROUPS.every((ua) => !AI_TRAINING_CRAWLERS.includes(ua)) &&
      GEO_SEARCH_CRAWLERS.every((ua) => !AI_TRAINING_CRAWLERS.includes(ua)),
    "GPTBot/ClaudeBot 在训练拒绝组、不在放行组；放行组与 GEO 搜索组均不出现在拒绝组"
  );
  check(
    "robots.optout-semantics",
    AI_OPT_OUT_TOKENS.length === 2 &&
      AI_OPT_OUT_TOKENS.every((ua) => {
        const rule = cfg.rules.find((r) => r.userAgent === ua);
        return (
          Boolean(rule) &&
          rule?.disallow?.length === 1 &&
          rule?.disallow?.[0] === "/" &&
          !rule?.allow &&
          AI_TRAINING_CRAWLERS.includes(ua) &&
          !AI_ALLOW_GROUPS.includes(ua)
        );
      }),
    "两个训练 opt-out token 只有 Disallow: /（在拒绝组、不在放行组，不影响正常收录）"
  );
  check(
    "robots.declarations-stable",
    sitemapDeclarations(SITE).includes(`${SITE}/sitemap-index.xml`),
    "robots 声明包含索引端点"
  );

  check(
    "sitemap.shard-boundaries",
    sitemapExtraPages(0) === 0 &&
      sitemapExtraPages(SITEMAP_PAGE_SIZE) === 0 &&
      sitemapExtraPages(SITEMAP_PAGE_SIZE + 1) === 1 &&
      sitemapExtraPages(29329) === 5 &&
      SITEMAP_MAX_EXTRA_PAGES === LIST_POSTS_MAX_PAGE - 1 &&
      SITEMAP_MAX_EXTRA_PAGES > 9,
    "分片边界正确，分片上限=页码封顶-1（主表已占第 1 页）"
  );
  const indexXml = buildSitemapIndex(SITE, 29329);
  check(
    "sitemap.index-shape",
    indexXml.startsWith("<?xml") &&
      indexXml.includes("<sitemapindex") &&
      indexXml.includes(`${SITE}/sitemap.xml`) &&
      indexXml.includes(`${SITE}/sitemap/posts/5`) &&
      !indexXml.includes("/sitemap/posts/6") &&
      !indexXml.includes("<lastmod>"),
    "索引只列存在的分片、只指向 urlset，且不写诱导重抓的 lastmod"
  );
  check(
    "sitemap.urlset-escaping",
    buildUrlset(SITE, [{ path: "/p/1?a=1&b=2", lastmod: "2026-11-11 10:00:00" }]).includes(
      "&amp;"
    ) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(buildUrlset(SITE, [])),
    "XML 转义与非法控制字符过滤"
  );

  const graph = JSON.parse(jsonLdSafe(siteJsonLd(SITE)));
  check(
    "jsonld.site-entity",
    graph?.[0]?.["@type"] === "WebSite" &&
      graph?.[0]?.potentialAction?.["@type"] === "SearchAction" &&
      graph?.[1]?.["@type"] === "Organization" &&
      graph?.[0]?.publisher?.["@id"] === graph?.[1]?.["@id"] &&
      Boolean(graph?.[1]) &&
      !("logo" in graph[1]),
    "WebSite/SearchAction/Organization 互链，不输出无效 SVG logo"
  );
  check(
    "jsonld.xss-safe",
    !jsonLdSafe({ t: "</script>" }).includes("</script>"),
    "JSON-LD 按 BUG经验录.md:197 转义 <"
  );
  check(
    "keywords.site-core",
    SITE_CORE_KEYWORDS.length >= 70 &&
      new Set(SITE_CORE_KEYWORDS).size === SITE_CORE_KEYWORDS.length &&
      ["线报", "羊毛", "优惠", "好价", "优惠券", "红包", "活动", "评论", "时间"].every((k) =>
        SITE_CORE_KEYWORDS.includes(k)
      ),
    `核心关键词 ${SITE_CORE_KEYWORDS.length} 项且去重，含线报/羊毛/优惠/好价/优惠券/红包/活动/评论/时间`
  );
  check(
    "keywords.site-jsonld",
    Array.isArray(graph?.[0]?.keywords) &&
      graph[0].keywords.length >= 70 &&
      graph[0].description.includes("采集线报内容") &&
      graph[0].description.includes("红包活动") &&
      graph[0].description.includes("发布时间") &&
      graph[0].description.includes("用户评论内容可检索"),
    "WebSite 输出 keywords 并扩展说明采集线报/红包活动/发布时间/用户评论内容可检索"
  );

  const commentLd = commentJsonLd(SITE, 42, [
    {
      id: 7,
      author: "小红<script>",
      content: "好价 </script> 速来",
      created_at: "2026-12-30 10:00:00",
    },
  ]);
  const eventLd = activityJsonLd(SITE, {
    id: 9,
    title: "京东超级红包<script>",
    content: "每日领红包，口令 ABC",
    platform: "京东",
    url: "https://example.com/huodong",
    code: "红包口令XYZ",
    start_at: "2026-12-30 00:00:00",
    end_at: "2026-12-31 23:59:59",
    official: 1,
  });
  check(
    "jsonld.comment-schema",
    commentLd.length === 1 &&
      commentLd[0]["@type"] === "Comment" &&
      commentLd[0]["@id"] === `${SITE}/p/42#comment-7` &&
      commentLd[0].url === `${SITE}/p/42#comment-7` &&
      commentLd[0].dateCreated === "2026-12-30T10:00:00+08:00" &&
      commentLd[0].isPartOf?.["@id"] === `${SITE}/p/42` &&
      !String(commentLd[0].text).includes("<") &&
      !jsonLdSafe(commentLd).includes("</script>") &&
      commentJsonLd(SITE, 42, []).length === 0,
    "Comment 锚点/dateCreated/isPartOf 与 XSS 净化（< 由调用方 jsonLdSafe 转义）"
  );
  check(
    "jsonld.activity-schema",
    eventLd["@type"] === "Event" &&
      eventLd["@id"] === `${SITE}/huodong/9` &&
      eventLd.url === `${SITE}/huodong/9` &&
      eventLd.startDate === "2026-12-30T00:00:00+08:00" &&
      eventLd.endDate === "2026-12-31T23:59:59+08:00" &&
      String(eventLd.description).includes("口令") &&
      String(eventLd.keywords).includes("红包活动") &&
      eventLd.sameAs === "https://example.com/huodong" &&
      !(
        "sameAs" in
        activityJsonLd(SITE, {
          id: 9,
          title: "红包",
          url: "javascript:alert(1)",
          start_at: "2026-12-30",
          end_at: "2026-12-31",
        })
      ) &&
      !jsonLdSafe(eventLd).includes("<script>") &&
      !/\.(?:jpg|jpeg|png|webp|gif)\b/i.test(jsonLdSafe(eventLd)),
    "Event 含 startDate/endDate、/huodong/ URL 与安全 sameAs（无伪协议、无裸图床）"
  );

  const llms = buildLlmsText(SITE, {
    posts: 100,
    today: 5,
    channels: [{ name: "京东", slug: "jd", post_count: 20 }],
    latest: [
      {
        id: 7,
        title: "A[B]\u202eC\u0001",
        published_at: "2026-11-11 09:00:00",
        price: 9.9,
        content: "好价 https://example.com/a 速来",
      },
    ],
    generatedAt: startedAt,
  });
  check(
    "llms.entities",
    llms.includes("## 最近线报") &&
      llms.includes(`${SITE}/p/7`) &&
      llms.includes("￥9.9") &&
      llms.includes("## 引用规范") &&
      llms.includes("/llms-full.txt"),
    "llms.txt 含可引用实体事实、引用规范与扩展清单链接"
  );
  check(
    "llms.scope-disclosure",
    llms.includes("含推广位") &&
      llms.includes("非推广线报") &&
      llms.includes("不代表全部已发布内容"),
    "向 AI 如实说明推广位过滤、统计口径与列表截断"
  );
  check(
    "llms.no-false-ordering",
    !llms.includes("按发布时间倒序"),
    "不再声称严格按发布时间倒序（实际置顶优先）"
  );
  check(
    "llms.search-dimensions",
    llms.includes("搜索维度：线报标题与正文、活动内容与口令、发布时间、已发布评论内容") &&
      llms.includes("检索关键词：") &&
      llms.includes(`${SITE}/huodong`),
    "导语补充关键词说明与搜索维度，主要页面含红包活动入口"
  );
  check(
    "llms.control-chars",
    mdSafe("好\u202e价\u0001\u200b") === "好价" && plainSummary("A\u202eB") === "AB",
    "双向覆写符 / 控制字符 / 零宽字符被剥离"
  );
  check(
    "llms.md-safe",
    !llms.includes("A[B]") && !llms.includes("\u202e"),
    "采集标题写入 Markdown 前被净化"
  );
  /* 站长验证 meta（2027-01-02）：360 / 搜狗 / 神马与既有平台共用单一映射表 */
  const expectedVerification = {
    "360-site-verification": "SANLIU_SITE_VERIFICATION",
    sogou_site_verification: "SOGOU_SITE_VERIFICATION",
    "shenma-site-verification": "SHENMA_SITE_VERIFICATION",
  };
  const verificationMap = Object.fromEntries(
    OTHER_VERIFICATION_ENV.map(([envName, metaName]) => [metaName, envName])
  );
  const verificationBuilt = buildSiteVerificationMetadata({
    SANLIU_SITE_VERIFICATION: "t-360",
    SOGOU_SITE_VERIFICATION: "t-sogou",
    SHENMA_SITE_VERIFICATION: "t-shenma",
    BAIDU_SITE_VERIFICATION: "t-baidu",
    BING_SITE_VERIFICATION: "t-bing",
    GOOGLE_SITE_VERIFICATION: "t-google",
  });
  check(
    "seo.verification-meta",
    Object.entries(expectedVerification).every(([metaName, envName]) => {
      return verificationMap[metaName] === envName && Boolean(verificationBuilt.other?.[metaName]);
    }) &&
      verificationBuilt.google === "t-google" &&
      verificationBuilt.other?.["baidu-site-verification"] === "t-baidu" &&
      verificationBuilt.other?.["msvalidate.01"] === "t-bing" &&
      Object.keys(buildSiteVerificationMetadata({}).other ?? {}).length === 0 &&
      buildSiteVerificationMetadata({}).google === undefined,
    "五个 other 平台 env→meta 映射齐全（含 360-site-verification / sogou_site_verification / shenma-site-verification），未配置不输出"
  );
}

/* ---------------- 结构断言（源码接线，无法行为化的部分） ---------------- */
async function wiringChecks() {
  const [
    layout,
    siteVerification,
    smoke,
    pkg,
    detailPage,
    constraints,
    sitemapIndexRoute,
    sitemapRoute,
    queries,
  ] = await Promise.all([
    source("src/app/layout.tsx"),
    source("src/lib/site-verification.ts"),
    source("scripts/smoke.mjs"),
    source("package.json"),
    source("src/app/(site)/p/[id]/page.tsx"),
    source("constraints.json"),
    source("src/app/sitemap-index.xml/route.ts"),
    source("src/app/sitemap.xml/route.ts"),
    source("src/lib/queries.ts"),
  ]);

  check(
    "layout.nonce",
    /x-nonce/.test(layout) && /nonce=\{nonce\}/.test(layout) && layout.includes("siteJsonLd("),
    "根布局 JSON-LD 读取 proxy 的 x-nonce 并带 nonce 属性"
  );
  check(
    "layout.verification",
    /buildSiteVerificationMetadata\(process\.env\)/.test(layout) &&
      /Object\.keys\(verification\)\.length \? \{ verification \}/.test(layout) &&
      [
        "GOOGLE_SITE_VERIFICATION",
        "BAIDU_SITE_VERIFICATION",
        "BING_SITE_VERIFICATION",
        "SANLIU_SITE_VERIFICATION",
        "SOGOU_SITE_VERIFICATION",
        "SHENMA_SITE_VERIFICATION",
      ].every((k) => siteVerification.includes(k)) &&
      [
        "baidu-site-verification",
        "msvalidate.01",
        "360-site-verification",
        "sogou_site_verification",
        "shenma-site-verification",
      ].every((m) => siteVerification.includes(m)) &&
      !/SITE_VERIFICATION/.test(layout),
    "站长平台验证统一走 src/lib/site-verification.ts（6 个 env、5 个 other meta），根布局不重复硬编码"
  );
  check(
    "routes.smoke-wired",
    ["/sitemap-index.xml", "/sitemap/posts/1", "/llms-full.txt"].every((p) => smoke.includes(p)),
    "新增端点已进入冒烟清单"
  );
  check(
    "sitemap.index-visible-total",
    /listPosts\(\{ page: 1, pageSize: 1 \}\)/.test(sitemapIndexRoute) &&
      /buildSitemapIndex\(SITE_URL, total\)/.test(sitemapIndexRoute) &&
      !/getStats/.test(sitemapIndexRoute),
    "索引分片数按 listPosts 可见条目算，不再用裸 published 计数"
  );
  check(
    "sitemap.page-cap-shared",
    queries.includes("Math.floor(opts.page ?? 1)), LIST_POSTS_MAX_PAGE)") &&
      !queries.includes("Math.min(200, Math.max(1, Math.ceil("),
    "listPosts 页码封顶与 sitemap 分片上限共用 LIST_POSTS_MAX_PAGE"
  );
  check(
    "sitemap.subscribe-listed",
    sitemapRoute.includes('path: "/subscribe"'),
    "订阅页进入主 sitemap 静态页清单"
  );
  check(
    "scripts.wired",
    pkg.includes("seo:audit") &&
      pkg.includes("--experimental-strip-types") &&
      pkg.includes("tests/seo-geo.test.ts"),
    "巡检命令与新增单测已接入 package.json"
  );
  const hardCodedImage = /https?:\/\/[a-z0-9.-]+\/[^\s"')]*\.(?:jpg|jpeg|png|webp|gif)/i.test(
    layout
  );
  check("constraints.no-hardcoded-image-host", !hardCodedImage, "新增布局未写死外部图床 URL");

  let ruleCount = -1;
  let stage = "";
  try {
    const parsed = JSON.parse(constraints);
    ruleCount = Array.isArray(parsed.rules) ? parsed.rules.length : -1;
    stage = parsed.trustLadder?.stage || "";
  } catch {
    // 解析失败由下面的 check 报错
  }
  check(
    "constraints.rules-untouched",
    ruleCount === 8 && stage === "L1",
    `rules 数组仍为 8 条、stage=${stage}（AI 未放宽）`
  );

  check(
    "wiring.detail-comment-jsonld",
    detailPage.includes("commentJsonLd(") &&
      detailPage.includes('id="comments"') &&
      detailPage.includes("id={`comment-${c.id}`}"),
    "详情页输出 Comment JSON-LD，且评论区含 #comments 与逐条 #comment-{id} 锚点"
  );
  const [huodongPage, huodongDetailPage] = await Promise.all([
    source("src/app/(site)/huodong/page.tsx"),
    source("src/app/(site)/huodong/[id]/page.tsx"),
  ]);
  const activitySource = `${huodongPage}\n${huodongDetailPage}`;
  check(
    "wiring.activity-detail-jsonld",
    activitySource.includes("activityJsonLd(") && activitySource.includes("nonce={nonce}"),
    "活动页输出 Event JSON-LD，内联 script 带 CSP nonce={nonce}"
  );
  const [sitemapSource, queriesSource] = await Promise.all([
    source("src/app/sitemap.xml/route.ts"),
    source("src/lib/queries.ts"),
  ]);
  check(
    "wiring.sitemap-activities",
    sitemapSource.includes("getLiveActivitiesForSeo()") &&
      sitemapSource.includes("/huodong/${a.id}"),
    "主 sitemap 收录进行中活动 /huodong/{id} 详情 URL"
  );
  check(
    "wiring.search-comments-published",
    queriesSource.includes("cm.status = 'published' AND p.status = 'published'") &&
      queriesSource.includes("cm.content LIKE ? ESCAPE '\\\\'") &&
      queriesSource.includes("code LIKE ? ESCAPE '\\\\'"),
    "活动/评论扩展检索只查已发布内容，且 LIKE 转义 % / _ / 反斜杠"
  );
  check(
    "wiring.activity-detail-og-image",
    huodongDetailPage.includes("images: [") &&
      huodongDetailPage.includes('url: "/opengraph-image"') &&
      huodongDetailPage.includes("width: 1200") &&
      huodongDetailPage.includes("height: 630"),
    "活动详情页 openGraph 整对象替换时补回 og:image"
  );

  /* 2026-12-23 边缘拦截 / 统计清单与单一真值源的 token 对齐（新增 check，不放宽既有 check） */
  /* 2027-01-01 增量：杂鱼 token / pattern / SEO 白名单三张表一并入 parity 门禁 */
  const [nginx, nginxLimits, fail2ban, statCollect, geoConf] = await Promise.all([
    source("deploy/nginx.conf"),
    source("deploy/nginx-limits.conf"),
    source("deploy/fail2ban-ai-vendor-filter.conf"),
    source("src/lib/stat-collect.ts"),
    source("deploy/xianbaoju-geo.conf"),
  ]);
  const edgeSrc = aiEdgeBlockRegexSource();
  const forbiddenTokens = [...AI_ALLOW_GROUPS, ...GEO_SEARCH_CRAWLERS];
  const edgeTokenLine =
    nginx.split(/\r?\n/).find((line) => line.includes(`(?:${edgeSrc})(?:[^A-Za-z0-9]|$)`)) || "";
  const junkTokenSrc = USELESS_BOT_TOKENS.join("|");
  const junkTokenLine =
    nginx.split(/\r?\n/).find((line) => line.includes(`(?:${junkTokenSrc})(?:[^A-Za-z0-9]|$)`)) ||
    "";
  const blockHits = nginx.split("if ($xbj_ai_training_block) { return 403; }").length - 1;
  const junkBlockHits = nginx.split("if ($xbj_junk_block) { return 403; }").length - 1;
  check(
    "edge.nginx-token-parity",
    Boolean(edgeTokenLine) &&
      Boolean(junkTokenLine) &&
      USELESS_BOT_TOKENS.every((t) => junkTokenLine.includes(t)) &&
      forbiddenTokens.every((t) => !edgeTokenLine.includes(t) && !junkTokenLine.includes(t)) &&
      nginx.includes('map "$xbj_ai_training_ua:$xbj_ai_policy_exempt"') &&
      nginx.includes('map "$xbj_junk_ua:$xbj_junk_ip_exempt:$xbj_ai_policy_exempt"') &&
      nginx.includes("~^/robots\\.txt$ 1;") &&
      blockHits === 2 &&
      junkBlockHits === 2,
    `nginx 边缘清单与 ${AI_EDGE_BLOCK_CRAWLERS.length} 项 AI token + ${USELESS_BOT_TOKENS.length} 项杂鱼 token 精确对齐、robots 豁免复用、双 server 各 403（AI ${blockHits} 次 / 杂鱼 ${junkBlockHits} 次）`
  );
  const junkUaMap = /map \$http_user_agent \$xbj_junk_ua \{([\s\S]*?)^\}/m.exec(nginx)?.[1] || "";
  const junkIpGeo = /geo \$xbj_junk_ip_exempt \{([\s\S]*?)^\}/m.exec(nginx)?.[1] || "";
  const junkIpCidrs = [
    "127.0.0.0/8",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
    "169.254.0.0/16",
    "::1/128",
    "fc00::/7",
    "fe80::/10",
  ];
  check(
    "edge.useless-ua-pattern-parity",
    Boolean(junkUaMap) &&
      USELESS_UA_PATTERNS.every((p) => junkUaMap.includes(p)) &&
      nginx.includes("~^1:0:0$ 1;") &&
      junkBlockHits === 2 &&
      Boolean(junkIpGeo) &&
      junkIpCidrs.every((c) => junkIpGeo.includes(c)),
    `杂鱼 UA 4 条 pattern 与真值源逐字一致、组合 map ~^1:0:0$ 1;、双 server 403、内网豁免 ${junkIpCidrs.length} 段齐全`
  );
  const failRegex = fail2ban
    .split(/\r?\n/)
    .filter((line) => /^\s*failregex\b/.test(line))
    .join("\n");
  check(
    "edge.fail2ban-token-parity",
    Boolean(failRegex) &&
      failRegex.includes(`(?:${edgeSrc})`) &&
      forbiddenTokens.every((t) => !failRegex.includes(t)),
    "fail2ban failregex 与边缘拦截清单精确对齐，且不含放行组/GEO token"
  );
  /* 边缘行为限流：内部 80 与 443 两个反代 server 均挂 /rss.xml 与 /feedback 专用闸门 */
  const serverBlocks = [...nginx.matchAll(/^server\s*\{([\s\S]*?)^\}/gm)].map((m) => m[1]);
  const locationBody = (block, exactPath) => {
    const escaped = exactPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`^\\s*location = ${escaped} \\{([\\s\\S]*?)^\\s*\\}`, "m").exec(block);
    return m ? m[1] : "";
  };
  const rssDirectives = [
    "limit_req zone=xbj_rss burst=2 nodelay;",
    "limit_conn xbj_conn 4;",
    "proxy_pass http://xbj_backend;",
    "proxy_read_timeout 60s;",
  ];
  const feedbackDirectives = [
    "limit_req zone=xbj_feedback burst=3 nodelay;",
    "limit_conn xbj_conn 4;",
    "proxy_pass http://xbj_backend;",
    "proxy_read_timeout 60s;",
  ];
  const proxyServers = serverBlocks.slice(0, 2);
  const limitsOk =
    nginxLimits.includes("limit_req_zone $binary_remote_addr zone=xbj_rss:5m rate=1r/m;") &&
    nginxLimits.includes("limit_req_zone $binary_remote_addr zone=xbj_feedback:5m rate=2r/s;");
  check(
    "edge.rss-and-feedback-limits",
    proxyServers.length === 2 &&
      limitsOk &&
      proxyServers.every((block) =>
        [
          ["/rss.xml", rssDirectives],
          ["/feedback", feedbackDirectives],
        ].every(([exactPath, directives]) => {
          const body = locationBody(block, exactPath);
          return directives.every((line) => body.includes(line));
        })
      ) &&
      serverBlocks.length === 3 &&
      serverBlocks[2].includes("return 301 https://$host$request_uri;") &&
      !/\/rss\.xml|\/feedback/.test(serverBlocks[2]),
    "内部 80 与 443 双 server 均含 /rss.xml 与 /feedback 的 limit_req/limit_conn 行，limits 含 xbj_rss/xbj_feedback zone，第三个 80 跳转 server 不动"
  );
  const uaReBody = /const\s+CRAWLER_UA_RE\s*=\s*\/([\s\S]*?)\/i;/.exec(statCollect)?.[1] ?? "";
  const uaReLower = uaReBody.toLowerCase();
  const uaTokenSet = new Set(
    uaReBody
      .replace(/^\(\?:/, "")
      .replace(/\)$/, "")
      .toLowerCase()
      .split("|")
      .map((t) => t.trim())
      .filter(Boolean)
  );
  const statTokens = [...AI_EDGE_BLOCK_CRAWLERS, ...AI_ALLOW_GROUPS, ...USELESS_BOT_TOKENS];
  check(
    "stats.ua-token-parity",
    Boolean(uaReBody) &&
      statTokens.every(
        (t) => uaTokenSet.has(t.toLowerCase()) && uaReLower.includes(t.toLowerCase())
      ) &&
      statTokens.every((t) => crawlerBrand(`Mozilla/5.0 (compatible; ${t}/1.0)`) !== ""),
    `CRAWLER_UA_RE / CRAWLER_BRANDS 覆盖 ${statTokens.length} 个策略 token（边缘拦截 + 杂鱼 token + 放行组）`
  );
  // 独立重算无用组与放行/GEO/训练组的交集：不依赖 policyGroupsAreDisjoint 内部自检，
  // 消除 Validator 指出的「阉割内部子检查」等效变异盲区（2027-01-01）。
  const uselessOverlap = [
    ...AI_ALLOW_GROUPS,
    ...GEO_SEARCH_CRAWLERS,
    ...AI_TRAINING_CRAWLERS,
  ].filter((ua) => USELESS_BOT_TOKENS.includes(ua));
  check(
    "policy.useless-disjoint-independent",
    uselessOverlap.length === 0,
    `独立交集自检：${USELESS_BOT_TOKENS.length} 个无用 token 与放行/GEO/训练组重叠数=${uselessOverlap.length}`
  );
  /* 2027-01-01 SEO 回归：geo 闸门曾把 Googlebot / Bingbot 拦成 403，白名单归档并入门禁 */
  const geoSeoCidrs = [
    "66.249.64.0/19",
    "192.178.4.0/24",
    "157.55.39.0/24",
    "207.46.13.0/24",
    "40.77.167.0/24",
    "40.77.202.0/24",
    "52.167.144.0/24",
    "114.119.128.0/17",
    "5.255.255.0/24",
    "95.108.152.0/22",
    // Applebot 官方 applebot.json 24 段（2026-09-15）
    "17.241.208.160/27",
    "17.241.193.160/27",
    "17.241.200.160/27",
    "17.166.192.48/28",
    "17.166.240.48/28",
    "17.166.248.48/28",
    "17.166.20.0/24",
    "17.166.21.0/24",
    "17.166.22.0/24",
    "17.166.23.0/24",
    "17.166.24.0/24",
    "17.166.25.0/24",
    "17.166.232.0/24",
    "17.166.233.0/24",
    "17.166.234.0/24",
    "17.166.235.0/24",
    "17.166.236.0/24",
    "17.166.237.0/24",
    "17.166.150.0/24",
    "17.166.151.0/24",
    "17.166.152.0/24",
    "17.166.153.0/24",
    "17.166.154.0/24",
    "17.166.155.0/24",
    // DuckDuckBot 官方 duckduckbot.json 在册且历史实测 200 的 2 段
    "40.88.21.235/32",
    "20.191.45.212/32",
  ];
  const geoSeoGeo = /geo \$xbj_seo_crawler \{([\s\S]*?)^\}/m.exec(geoConf)?.[1] || "";
  check(
    "edge.geo-seo-whitelist",
    Boolean(geoConf) &&
      Boolean(geoSeoGeo) &&
      geoSeoCidrs.every((c) => geoSeoGeo.includes(c)) &&
      /map "\$xbj_cn_region:\$xbj_github_runner:\$xbj_geo_manual_allow:\$xbj_geo_uri_exempt:\$xbj_seo_crawler:\$xbj_geo_enabled" \$xbj_geo_block \{/.test(
        geoConf
      ) &&
      geoConf.includes('"0:0:0:0:0:1" 1;'),
    `deploy/xianbaoju-geo.conf 归档含 $xbj_seo_crawler 白名单 ${geoSeoCidrs.length} 段（Googlebot/Bingbot/PetalBot/Yandex/Applebot/DuckDuckBot），组合 map 为 6 字段且 block 行 "0:0:0:0:0:1"`
  );

  // 已知未修项只告警、不阻断：详情页 Article 仍用无时区 T 串，且 jsonLdSafe 有第二份实现
  if (/published_at\.replace\(" ", "T"\)/.test(detailPage)) {
    warn(
      "known-gap.detail-datepublished",
      "详情页 Article 的 datePublished 仍是无时区 T 串（本轮避开并发修改的文件），见手册 #11"
    );
  }
}

/* ---------------- HTTP 探活 ---------------- */
async function fetchText(pathname) {
  const res = await fetch(new URL(pathname, BASE_URL), {
    signal: AbortSignal.timeout(15000),
    headers: { "user-agent": "xianbaoju-seo-audit/1.0" },
  });
  return {
    status: res.status,
    contentType: res.headers.get("content-type") || "",
    csp: res.headers.get("content-security-policy") || "",
    body: await res.text(),
  };
}

async function httpChecks() {
  const targets = [
    [
      "/robots.txt",
      (r) =>
        r.status === 200 &&
        /Sitemap:/i.test(r.body) &&
        r.body.includes("GPTBot") &&
        r.body.includes("Disallow: /go/"),
      "robots 含 sitemap 声明 / AI UA / 联盟屏蔽",
    ],
    [
      "/sitemap.xml",
      (r) => r.status === 200 && r.body.startsWith("<?xml") && r.body.includes("<urlset"),
      "主 sitemap 为合法 urlset（空库时允许无 /p/ 条目）",
    ],
    [
      "/sitemap-index.xml",
      (r) => r.status === 200 && r.body.includes("<sitemapindex"),
      "sitemap 索引可访问",
    ],
    [
      "/sitemap/posts/1",
      (r) => r.status === 200 && r.body.startsWith("<?xml"),
      "分片可访问且返回 XML",
    ],
    [
      "/llms.txt",
      (r) => r.status === 200 && r.body.includes("# 线报局") && r.body.includes("## 最近线报"),
      "llms.txt 含可引用线报",
    ],
    [
      "/llms-full.txt",
      (r) => r.status === 200 && r.body.includes("完整线报清单"),
      "llms-full.txt 可访问",
    ],
    [
      "/",
      (r) =>
        r.status === 200 && r.body.includes("application/ld+json") && r.body.includes("WebSite"),
      "首页输出站点级 JSON-LD",
    ],
    ["/p/999999999", (r) => r.status === 404, "超上限帖子 id 必须真 404（SR-3 软 404 收口）"],
  ];
  for (const [pathname, ok, detail] of targets) {
    try {
      const r = await fetchText(pathname);
      check(`http.${pathname}`, ok(r), `${detail}；status=${r.status} type=${r.contentType}`);
      if (/localhost:3000|127\.0\.0\.1:3000/.test(r.body)) {
        warn(
          `http.${pathname}`,
          "响应含 localhost / 回环绝对地址：上线前必须配 NEXT_PUBLIC_SITE_URL"
        );
      }
      if (pathname === "/" && r.status === 200) {
        const nonce = /'nonce-([a-zA-Z0-9+/=]+)'/.exec(r.csp)?.[1];
        if (nonce) {
          const scripts = [...r.body.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
          const missing = scripts.filter((s) => !s.includes(`nonce="${nonce}"`));
          check(
            "http.nonce",
            missing.length === 0,
            `${scripts.length} 个 script，nonce 不一致 ${missing.length} 个`
          );
        } else {
          warn("http.nonce", "响应未下发 CSP（dev 常见），跳过 nonce 一致性检查；生产环境必须复核");
        }
      }
    } catch (err) {
      check(`http.${pathname}`, false, `请求失败：${String(err?.message || err)}`);
    }
  }
}

// 断言一旦抛异常也要落盘证据：护栏自己崩掉却连 FAIL 都没有，等于无声失效
try {
  behaviorChecks();
} catch (err) {
  check("behavior.no-throw", false, `行为断言抛出异常：${String(err?.message || err)}`);
}
try {
  await wiringChecks();
} catch (err) {
  check("wiring.no-throw", false, `接线检查抛出异常：${String(err?.message || err)}`);
}
if (BASE_URL) {
  try {
    await httpChecks();
  } catch (err) {
    check("http.no-throw", false, `HTTP 探活抛出异常：${String(err?.message || err)}`);
  }
}

const passed = checks.filter((c) => c.ok).length;
const failed = checks.filter((c) => !c.ok).length;
const exitCode = failed ? 1 : 0;
const generatedAt = new Date();
const durationMs = Math.round(performance.now() - startedMs);
const iso = generatedAt.toISOString();
// AGENTS.md:96 的命名口径：YYYYMMDD-HHmmss
const stamp = `${iso.slice(0, 10).replace(/-/g, "")}-${iso.slice(11, 19).replace(/:/g, "")}`;
const outPath = OUT || path.join(ROOT, "artifacts", `seo-geo-audit-${stamp}.json`);
// --out 指向非 .json 文件时，不能让 log 覆盖掉 JSON 证据
const logPath = outPath.endsWith(".json") ? outPath.replace(/\.json$/, ".log") : `${outPath}.log`;
const gitCommit = gitHead();
if (!gitCommit)
  warn("evidence.gitCommit", "本机 git 不在 PATH 且无 GITHUB_SHA/GIT_BIN，证据缺少 commit 锚点");
// 默认 self 模式也要能发现「未配站点地址」这个线上致命问题（见手册 #1）
if (MODE === "self" && !process.env.NEXT_PUBLIC_SITE_URL) {
  warn(
    "deploy.site-url-unset",
    "本机未配 NEXT_PUBLIC_SITE_URL；若线上同样缺失，robots 的 Sitemap:、canonical、sitemap、llms、JSON-LD @id 都会写成 localhost，见手册 #1"
  );
}

const lines = [];
for (const c of checks) lines.push(`${c.ok ? "PASS" : "FAIL"}  ${c.id}  ${c.detail}`);
for (const w of warnings) lines.push(`WARN  ${w.id}  ${w.detail}`);
lines.push(
  `\n${MODE} | passed=${passed} failed=${failed} warnings=${warnings.length} | evidence=${outPath}`
);
const stdout = `${lines.join("\n")}\n`;

const evidence = {
  startedAt: startedAt.toISOString(),
  generatedAt: generatedAt.toISOString(),
  os: `${process.platform}-${process.arch}`,
  node: process.version,
  mode: MODE,
  baseUrl: BASE_URL || null,
  gitCommit,
  ok: failed === 0,
  passed,
  failed,
  warnings,
  checks,
  // AGENTS.md:97 要求的「每步」字段：本脚本是单步检查，checks 为明细
  steps: [
    {
      id: "seo-geo-audit",
      command: process.argv.join(" "),
      exitCode,
      durationMs,
      tail: stdout.slice(-1200),
    },
  ],
  durationMs,
  exitCode,
};

await mkdir(path.dirname(outPath), { recursive: true });
await writeFile(outPath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
await writeFile(logPath, stdout, "utf8");
process.stdout.write(stdout);
process.exitCode = exitCode;
