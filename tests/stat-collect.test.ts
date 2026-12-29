/**
 * 采集层回归：proxy 的 PV 采集过滤规则 + trackClick 追加统计事件后原有 3 处写入不回归。
 * 与 queries.test.ts 同款临时库隔离，不联网。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

register("./support/loader.mjs", import.meta.url);

type CollectModule = typeof import("../src/lib/stat-collect.ts");
type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

const TMP_DIR = path.join(os.tmpdir(), `zhxb-stat-collect-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let collect: CollectModule;
let db: DbModule;
let queries: QueriesModule;
const savedEnv: Record<string, string | undefined> = {};

before(async () => {
  for (const key of [
    "DB_PATH",
    "SEED_DEMO",
    "STAT_VISITOR_SALT",
    "TZ_OFFSET",
    "ADMIN_ALLOWED_IPS",
  ]) {
    savedEnv[key] = process.env[key];
  }
  process.env.DB_PATH = DB_FILE;
  process.env.STAT_VISITOR_SALT = "test-collect-salt";
  delete process.env.SEED_DEMO;
  delete process.env.TZ_OFFSET;
  // 正向 trackClick 用例不能被外部注入的 admin 白名单意外命中
  delete process.env.ADMIN_ALLOWED_IPS;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  collect = await import("../src/lib/stat-collect.ts");
  queries = await import("../src/lib/queries.ts");
});

after(async () => {
  if (db) await db.closeStore();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function freshClickFixture(): Promise<{ linkId: number; postId: number }> {
  if (db) await db.closeStore();
  for (const file of [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`]) {
    fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 50 });
  }
  const channelId = await db.insert(
    `INSERT INTO channels (slug, name, prefix, color) VALUES ('test-deals', '测试优惠', '[优惠]', '#f00')`
  );
  const postId = await db.insert(
    `INSERT INTO posts (channel_id, title, published_at, created_at)
     VALUES (?, 'stat-collect excluded ip post', '2026-01-01 00:00:00', '2026-01-01 00:00:00')`,
    [channelId]
  );
  const linkId = await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url) VALUES (?, 'https://a.test', 'https://a.test')`,
    [postId]
  );
  return { linkId, postId };
}

async function assertNoClickWrites(linkId: number, postId: number): Promise<void> {
  const counters = await db.one<{
    clicks: number;
    clicksClean: number;
    pv: number;
    pvClean: number;
  }>(
    `SELECT l.clicks, l.clicks_clean AS clicksClean, p.pv, p.pv_clean AS pvClean
       FROM post_links l, posts p WHERE l.id = ? AND p.id = ?`,
    [linkId, postId]
  );
  assert.equal(counters?.clicks, 0);
  assert.equal(counters?.clicksClean, 0, "post_links.clicks_clean 不得写入");
  assert.equal(counters?.pv, 0);
  assert.equal(counters?.pvClean, 0, "posts.pv_clean 不得写入");
  const detail = await db.one<{ c: number; clean: number }>(
    "SELECT COUNT(*) AS c, COALESCE(SUM(is_clean), 0) AS clean FROM link_clicks"
  );
  const event = await db.one<{ c: number }>("SELECT COUNT(*) AS c FROM stat_events");
  assert.equal(Number(detail?.c), 0, "link_clicks 不得写入");
  assert.equal(Number(detail?.clean), 0, "link_clicks.is_clean=1 不得写入");
  assert.equal(Number(event?.c), 0, "stat_events 不得写入");
}

// node:test 同文件用例默认串行；仍用 try/finally 还原，避免污染同进程其他用例与外部并行文件。
async function withAdminAllowList<T>(value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.ADMIN_ALLOWED_IPS;
  try {
    if (value === undefined) delete process.env.ADMIN_ALLOWED_IPS;
    else process.env.ADMIN_ALLOWED_IPS = value;
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.ADMIN_ALLOWED_IPS;
    else process.env.ADMIN_ALLOWED_IPS = previous;
  }
}

test("shouldCollectPv：只采 GET/HEAD 的真实页面路由", () => {
  for (const pathname of [
    "/",
    "/p/123",
    "/p/123/",
    "/c/deals",
    "/c/deals/",
    "/rank/1h",
    "/about",
    "/about/",
    "/about/terms",
    "/about/privacy",
    "/about/group",
    "/huodong",
    "/push",
    "/feedback",
    "/friend",
    "/nav",
    "/app",
    "/login",
    "/favorites",
    "/settings/notify",
    "/search",
  ]) {
    assert.equal(collect.shouldCollectPv(pathname, "GET"), true, pathname);
    assert.equal(collect.shouldCollectPv(pathname, "HEAD"), true, pathname);
  }
  for (const method of ["POST", "PUT", "DELETE"]) {
    assert.equal(collect.shouldCollectPv("/", method), false, method);
  }
});

test("shouldCollectPv：排除接口 / 后台 / 转链 / 静态资源", () => {
  for (const pathname of [
    "/api",
    "/api/health",
    "/admin",
    "/admin/analytics",
    "/go",
    "/go/12",
    "/_next/static/chunk.js",
    "/favicon.ico",
    "/icon.svg",
    "/a.png",
    "/b.JS",
    "/sitemap.xml",
    "/manifest.webmanifest",
    "/x.map",
  ]) {
    assert.equal(collect.shouldCollectPv(pathname, "GET"), false, pathname);
  }
});

test("shouldCollectPv：扫描器/未知路径不计 PV（白名单，不是黑名单）", () => {
  for (const pathname of [
    "/.env",
    "/.git/config",
    "/wp-admin/network/plugins.php",
    "/wp-includes/ID3/about.php",
    "/wp-content/themes/about.php",
    "/phpinfo.php",
    "/nmaplowercheck1795120056",
    "/druid/index.html",
    "/SDK/webLanguage",
    "/cgi-bin/luci/;stok=/locale",
    "/HNAP1",
    "/xmlrpc.php",
    "/about/terms/extra",
    "/p",
    "/c",
    "/rank",
    "/settings",
    "/not-a-real-page",
    // 动态段按真实取值校验：扫描器把 .env / *.php 挂在合法前缀下也不能计 PV
    "/p/.env",
    "/p/123abc",
    "/c/.env",
    "/c/index.php",
    "/c/shell.jsp",
    "/c/-deals",
    "/c/..%2f..%2f.env",
    "/about/wp-login.php",
    "/about/.env",
    "/rank/.env",
    "/rank/24h",
  ]) {
    assert.equal(collect.shouldCollectPv(pathname, "GET"), false, pathname);
  }
});

test("isProbeUserAgent：自家脚本与健康检查 UA 不计 PV，真实浏览器 UA 不受影响", () => {
  for (const ua of [
    "curl/7.88.1",
    "curl/8.5.0",
    "Wget/1.21.3",
    "python-requests/2.31.0",
    "Python-urllib/3.11",
    "Go-http-client/1.1",
    "undici",
    "undici/6.19.0",
    "node",
    "node-fetch/1.0",
    "xianbaoju-smoke/1.0",
    "xianbaoju-seo-audit/1.0",
    "xianbaoju-img-proxy/1.0",
    "zhxb-loadtest/1.0",
    " curl/7.88.1 ",
    "CURL/8.5.0",
  ]) {
    assert.equal(collect.isProbeUserAgent(ua), true, ua);
  }
  for (const ua of [
    null,
    undefined,
    "",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/605.1",
    "Mozilla/5.0 (compatible; MyBot curl/7.88.1)",
    "Googlebot/2.1 (+http://www.google.com/bot.html)",
    "nodejs-client/1.0",
    "my-xianbaoju/1.0",
  ]) {
    assert.equal(collect.isProbeUserAgent(ua), false, String(ua));
  }
});

test("isRscOrPrefetchRequest：跳过 RSC 预取/软导航请求，真实页面请求不受影响", () => {
  const check = (query: string, headers: Record<string, string>) =>
    collect.isRscOrPrefetchRequest(new URLSearchParams(query), new Headers(headers));

  // 正常页面访问（无 RSC 信号）必须继续计 PV
  assert.equal(check("", { "user-agent": "Mozilla/5.0 Chrome/122" }), false);
  assert.equal(check("page=2&q=deals", {}), false);
  assert.equal(collect.isRscOrPrefetchRequest(null, null), false);
  assert.equal(
    check("", { rsc: "0", "Next-Router-Prefetch": "0", Purpose: "navigational" }),
    false
  );

  // 软导航 / 预取信号
  assert.equal(check("_rsc=abc123", {}), true, "_rsc 查询参数");
  assert.equal(check("page=2&_rsc=xyz", {}), true, "带其它参数的 _rsc");
  assert.equal(check("", { rsc: "1" }), true, "rsc 请求头");
  assert.equal(check("", { "Next-Router-Prefetch": "1" }), true, "Next-Router-Prefetch 头");
  assert.equal(check("", { Purpose: "prefetch" }), true, "Purpose: prefetch");
  assert.equal(check("", { "Sec-Purpose": "prefetch;prerender" }), true, "Sec-Purpose prefetch");
});

test("isRscOrPrefetchRequest：判定接线在 proxy 的 pageview recordStat 之前早退", () => {
  const proxySrc = fs.readFileSync(new URL("../src/proxy.ts", import.meta.url), "utf8");
  const matched = proxySrc.match(/function collectPageview\([\s\S]*?\n\}/);
  assert.ok(matched, "proxy 必须保留 collectPageview 函数");
  const body = matched[0];
  const rscIdx = body.indexOf("isRscOrPrefetchRequest(req.nextUrl.searchParams, req.headers)");
  const recordIdx = body.indexOf("recordStat(");
  assert.ok(rscIdx >= 0, "必须调用共享的 isRscOrPrefetchRequest 判定");
  assert.ok(recordIdx >= 0, "豁免后仍应保留 recordStat 写入");
  assert.ok(rscIdx < recordIdx, "RSC/预取豁免必须发生在 recordStat 之前");
  assert.match(
    body,
    /if \(isRscOrPrefetchRequest\(req\.nextUrl\.searchParams, req\.headers\)\) return;/,
    "判定必须是带 return 的早退"
  );
});

test("isCrawlerUserAgent：外部搜索引擎/抓取/监控 UA 不计 PV，真实浏览器与自家探针不受影响", () => {
  for (const ua of [
    "Googlebot/2.1 (+http://www.google.com/bot.html)",
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    "Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)",
    "Bingbot/2.0",
    "Mozilla/5.0 (compatible; YandexBot/3.0)",
    "facebookexternalhit/1.1",
    "Twitterbot/1.0",
    "Mozilla/5.0 (compatible; AhrefsBot/7.0)",
    "SemrushBot/7~bl",
    "DotBot/1.2",
    "Bytespider",
    "Google-InspectionTool/1.0",
    "UptimeRobot/2.0",
    "Pingdom.com_bot_version_1.4",
  ]) {
    assert.equal(collect.isCrawlerUserAgent(ua), true, ua);
  }
  for (const ua of [
    null,
    undefined,
    "",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/605.1",
    "curl/7.88.1",
    "xianbaoju-smoke/1.0",
    "nodejs-client/1.0",
    "my-xianbaoju/1.0",
  ]) {
    assert.equal(collect.isCrawlerUserAgent(ua), false, String(ua));
  }
  // 两个判定互不串味：Googlebot 是爬虫但不是自家探针；curl 是探针但不是爬虫
  assert.equal(collect.isProbeUserAgent("Googlebot/2.1"), false);
  assert.equal(collect.isCrawlerUserAgent("curl/7.88.1"), false);
});

test("isCrawlerUserAgent：取证确证但漏网的爬虫标识已纳入，既有规则与真人 UA 不受影响", () => {
  for (const ua of [
    "meta-webindexer/1.1",
    "Mozilla/5.0 (compatible; meta-webindexer/1.1; +http://example.com/bot)",
    "CensysInspect/1.1",
    "Mozilla/5.0 (compatible; CensysInspect/1.1)",
    "KeenableBot/1.0",
  ]) {
    assert.equal(collect.isCrawlerUserAgent(ua), true, ua);
  }
  assert.equal(collect.crawlerBrand("meta-webindexer/1.1"), "Meta");
  assert.equal(collect.crawlerBrand("CensysInspect/1.1"), "Censys");
  // 新规则不误伤既有爬虫：Googlebot 仍判定为爬虫且品牌短名不变
  assert.equal(collect.isCrawlerUserAgent("Googlebot/2.1 (+http://www.google.com/bot.html)"), true);
  assert.equal(collect.crawlerBrand("Googlebot/2.1"), "Google");
  // 真人 Chrome UA 仍不是爬虫
  assert.equal(
    collect.isCrawlerUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
    ),
    false
  );
});

test("isCrawlerUserAgent ⇒ crawlerBrand 非空：清单内每个标识都有无空格短名", () => {
  const src = fs.readFileSync(new URL("../src/lib/stat-collect.ts", import.meta.url), "utf8");
  const matched = src.match(/const CRAWLER_UA_RE =\s*\/\(\?:([^/]+)\)\/i;/);
  assert.ok(matched, "必须能解析 CRAWLER_UA_RE 标识清单");
  const tokens = matched[1].split("|").map((token) => token.replace(/^\(\?:|\)$/g, ""));
  assert.ok(tokens.length >= 50, "爬虫标识清单不应意外变空");
  for (const token of tokens) {
    const ua = `Mozilla/5.0 (compatible; ${token}/1.0)`;
    assert.equal(collect.isCrawlerUserAgent(ua), true, token);
    const brand = collect.crawlerBrand(ua);
    assert.notEqual(brand, "", `${token} 缺少品牌短名`);
    assert.ok(!brand.includes(" "), `${token} 品牌含空格：${brand}`);
  }
});

test("新增 9 个精确爬虫 UA 与 KeenableBot 品牌对齐，既有假样本不误伤", () => {
  const cases: Array<[string, string]> = [
    ["Mozilla/5.0 (compatible; CCBot/2.0; +https://commoncrawl.org/faq/)", "CCBot"],
    [
      "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
      "Meta-ExternalAgent",
    ],
    [
      "Mozilla/5.0 (compatible; Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot)",
      "Amazon",
    ],
    ["Mozilla/5.0 (compatible; YouBot/1.0; +https://you.com/youbot)", "YouBot"],
    ["cohere-ai/1.0", "Cohere"],
    ["Mozilla/5.0 (compatible; anthropic-ai/1.0)", "Anthropic"],
    ["Google-Extended/1.0", "Google-Extended"],
    ["ElevenlabsCrawler/1.0", "ElevenlabsCrawler"],
    ["SERankingBacklinksBot/1.0", "SERanking"],
    ["KeenableBot/1.0", "Keenable"],
  ];
  for (const [ua, brand] of cases) {
    assert.equal(collect.isCrawlerUserAgent(ua), true, ua);
    assert.equal(collect.crawlerBrand(ua), brand, ua);
    assert.ok(brand.length > 0 && !brand.includes(" "), brand);
  }
  // 既有 6 个 AI_SEARCH_CRAWLERS 品牌映射不能漂移
  assert.equal(collect.crawlerBrand("GPTBot/1.2"), "OpenAI");
  assert.equal(collect.crawlerBrand("OAI-SearchBot/1.0"), "OpenAI");
  assert.equal(collect.crawlerBrand("ChatGPT-User/1.0"), "ChatGPT-User");
  assert.equal(collect.crawlerBrand("ClaudeBot/1.0"), "Anthropic");
  assert.equal(collect.crawlerBrand("Claude-Web/1.0"), "Anthropic");
  assert.equal(collect.crawlerBrand("PerplexityBot/1.0"), "Perplexity");
  // 禁止泛匹配 bot/crawler：既有假样本与真人 UA 必须保持放行
  for (const ua of [
    null,
    undefined,
    "",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/605.1",
    "Mozilla/5.0 (compatible; MyBot curl/7.88.1)",
    "nodejs-client/1.0",
    "my-xianbaoju/1.0",
  ]) {
    assert.equal(collect.isCrawlerUserAgent(ua), false, String(ua));
    assert.equal(collect.crawlerBrand(ua), "", String(ua));
  }
});

test("crawlerBrand：命中品牌短名，非爬虫/空值返回空串（UA 原文不落库的前提）", () => {
  assert.equal(collect.crawlerBrand("Googlebot/2.1 (+http://www.google.com/bot.html)"), "Google");
  assert.equal(collect.crawlerBrand("Google-InspectionTool/1.0"), "Google");
  assert.equal(collect.crawlerBrand("Mozilla/5.0 (compatible; Baiduspider/2.0)"), "Baidu");
  assert.equal(collect.crawlerBrand("Bytespider"), "ByteDance");
  assert.equal(collect.crawlerBrand("Mozilla/5.0 Chrome/122"), "");
  assert.equal(collect.crawlerBrand(""), "");
  assert.equal(collect.crawlerBrand(null), "");
  // 品牌短名必须是无空格的稳定 token（进 source 列做 GROUP BY）
  for (const ua of ["Googlebot/2.1", "Bingbot/2.0", "SemrushBot/7"]) {
    const brand = collect.crawlerBrand(ua);
    assert.ok(brand.length > 0 && !brand.includes(" "), brand);
  }
});

test("白名单与 src/app 路由双向一致：新增页面漏登记与 404 僵尸条目都会变红", () => {
  const root = new URL("../src/app/", import.meta.url);
  const routes: string[] = [];
  const walk = (dir: URL, prefix: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (entries.some((entry) => entry.isFile() && entry.name === "page.tsx")) {
      routes.push(prefix === "" ? "/" : prefix);
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      // 后台页面不计 PV；路由组 (xxx) 不进入 URL
      if (entry.name === "admin") continue;
      const segment = /^\(.+\)$/.test(entry.name) ? "" : `/${entry.name}`;
      walk(new URL(`${entry.name}/`, dir), prefix + segment);
    }
  };
  walk(root, "");
  assert.ok(routes.length > 0, "src/app 下应有页面路由");

  const fill: Record<string, string> = {
    "[id]": "1",
    "[slug]": "sample",
    "[window]": "1h",
    "[period]": "1h",
  };
  // 方向一：磁盘 → 白名单（新增页面漏登记会红）
  for (const route of routes) {
    const probe = route.replace(/\[[^\]]+\]/g, (matched) => fill[matched] ?? "1");
    assert.equal(
      collect.shouldCollectPv(probe, "GET"),
      true,
      `页面路由 ${route}（样本 ${probe}）未纳入 PV 白名单：请登记进 stat-collect.ts 的 STATIC_PAGE_ROUTES 或动态段校验`
    );
  }
  // 方向二：白名单 → 磁盘（登记了但页面不存在会红，防 404 僵尸条目）
  for (const route of collect.knownStaticRoutes()) {
    assert.ok(
      routes.includes(route),
      `白名单登记了 ${route}，但 src/app 下没有对应 page.tsx（404 僵尸条目）`
    );
  }
  // 方向三：动态子页 / 排行窗口 → 磁盘（删了目录却留着名字也会红）
  for (const sub of collect.knownAboutSubpages()) {
    assert.ok(
      routes.includes(`/about/${sub}`),
      `ABOUT_SUBPAGES 含 ${sub}，但磁盘没有 /about/${sub}/page.tsx`
    );
    assert.equal(collect.shouldCollectPv(`/about/${sub}`, "GET"), true, sub);
  }
  assert.ok(routes.includes("/rank/[window]"), "磁盘应有 /rank/[window]/page.tsx");
  for (const window of collect.knownRankWindows()) {
    assert.equal(collect.shouldCollectPv(`/rank/${window}`, "GET"), true, window);
  }
});

test("收藏唯一入口：已删除的 /interest 与 localStorage 星标不得复活", () => {
  const srcRoot = new URL("../src/", import.meta.url);
  for (const rel of [
    "components/star-button.tsx",
    "app/(site)/interest/page.tsx",
    "app/api/starred/route.ts",
  ]) {
    assert.equal(
      fs.existsSync(new URL(rel, srcRoot)),
      false,
      `${rel} 应已随「感兴趣」并入收藏而删除`
    );
  }
  const banned = ["/interest", "/api/starred", "star-button", "StarButton", "zh_star_ids"];
  const hits: string[] = [];
  const walk = (dir: URL): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walk(new URL(`${entry.name}/`, dir));
        continue;
      }
      if (!/\.(ts|tsx)$/.test(entry.name)) continue;
      const file = new URL(entry.name, dir);
      const text = fs.readFileSync(file, "utf8");
      if (banned.some((term) => text.includes(term))) hits.push(file.pathname);
    }
  };
  walk(srcRoot);
  assert.deepEqual(hits, [], `src 内仍残留游客「感兴趣」实现：${hits.join(", ")}`);
  const sidebar = fs.readFileSync(new URL("components/sidebar.tsx", srcRoot), "utf8");
  assert.ok(sidebar.includes('href="/favorites"'), "侧栏应保留收藏入口");
});

test("规则单点：POST_ID_RE 只在 stat-collect 定义，src 内无字面量副本", () => {
  const literal = /\/\^\[1-9\]\\d\{0,9\}\$\//;
  const hits: string[] = [];
  const walk = (dir: URL): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walk(new URL(`${entry.name}/`, dir));
        continue;
      }
      if (!/\.(ts|tsx)$/.test(entry.name)) continue;
      const file = new URL(entry.name, dir);
      if (literal.test(fs.readFileSync(file, "utf8"))) hits.push(file.pathname);
    }
  };
  walk(new URL("../src/", import.meta.url));
  assert.equal(
    hits.length,
    1,
    `POST_ID_RE 正则字面量只允许出现在 src/lib/stat-collect.ts，实际命中：${hits.join(", ")}`
  );
  assert.match(hits[0], /\/src\/lib\/stat-collect\.ts$/);
  for (const file of ["../src/proxy.ts", "../src/app/jump/route.ts"]) {
    const source = fs.readFileSync(new URL(file, import.meta.url), "utf8");
    assert.match(source, /POST_ID_RE/, `${file} 应复用共享的 POST_ID_RE`);
  }
  const proxy = fs.readFileSync(new URL("../src/proxy.ts", import.meta.url), "utf8");
  assert.match(proxy, /postIdCeiling\(\)/, "proxy 必须复用共享的帖子 id 上界，禁止复制字面量");
  assert.match(proxy, /Number\(postId\) > postIdCeiling\(\)/, "超上界 id 必须走真 404");
});

test("SR-7 机器副本后缀：.md/.facts.json 走同一 id 闸门但不计 PV", async () => {
  const collect = await import("../src/lib/stat-collect.ts");
  assert.equal(collect.parsePostProxySegment("123"), "123");
  assert.equal(collect.parsePostProxySegment("123.md"), "123");
  assert.equal(collect.parsePostProxySegment("123.facts.json"), "123");
  assert.equal(collect.parsePostProxySegment("123.json"), null);
  assert.equal(collect.shouldCollectPv("/p/123.md", "GET"), false);
  assert.equal(collect.shouldCollectPv("/p/123.facts.json", "GET"), false);
});

test("SR-3 默认上限能拦住 /p/999999999，且环境变量覆盖后仍安全回退", async () => {
  const collect = await import("../src/lib/stat-collect.ts");
  assert.ok(collect.postIdCeiling() < 999_999_999, "默认上限必须小于软 404 验收样例");
  assert.equal(collect.postIdCeiling(), 2_000_000);

  const previous = process.env.POST_ID_CEILING;
  try {
    process.env.POST_ID_CEILING = "3000000";
    assert.equal(collect.postIdCeiling(), 3_000_000);
    process.env.POST_ID_CEILING = "not-a-number";
    assert.equal(collect.postIdCeiling(), collect.MAX_POST_ID);
  } finally {
    if (previous === undefined) delete process.env.POST_ID_CEILING;
    else process.env.POST_ID_CEILING = previous;
  }
});

test("频道 slug 规则与写入侧 isSafeSlug 等价，防止两处漂移", async () => {
  const { isSafeSlug } = await import("../src/lib/safe-url.ts");
  const samples = [
    "deals",
    "a",
    "douban-mai",
    "-bad",
    "Bad",
    "a b",
    "",
    " deals ",
    "x".repeat(31),
    "x".repeat(32),
    "x".repeat(33),
    "x".repeat(64),
    "x".repeat(65),
  ];
  for (const sample of samples) {
    assert.equal(
      // isSafeSlug 内部会 trim，比较前对齐语义
      collect.CHANNEL_SLUG_RE.test(sample.trim()),
      isSafeSlug(sample),
      `CHANNEL_SLUG_RE 与 isSafeSlug 对 ${JSON.stringify(sample)} 判定不一致`
    );
  }
});

test("proxy 采集路径：管理员 cookie 与探针 UA 的豁免在 recordStat 之前且用官方导出的判定函数", () => {
  const proxySrc = fs.readFileSync(new URL("../src/proxy.ts", import.meta.url), "utf8");
  const matched = proxySrc.match(/function collectPageview\([\s\S]*?\n\}/);
  assert.ok(matched, "proxy 必须保留 collectPageview 函数");
  const body = matched[0];
  const adminIdx = body.indexOf(
    "verifyAdminSessionToken(req.cookies.get(ADMIN_COOKIE_NAME)?.value)"
  );
  const probeIdx = body.indexOf('isProbeUserAgent(req.headers.get("user-agent"))');
  const recordIdx = body.indexOf("recordStat(");
  assert.ok(
    adminIdx >= 0,
    "必须用导出的 verifyAdminSessionToken 校验后台 cookie，不得硬编码 cookie 名"
  );
  assert.ok(probeIdx >= 0, "必须用导出的 isProbeUserAgent 过滤探针 UA");
  assert.ok(recordIdx >= 0, "豁免后仍应保留 recordStat 写入");
  assert.ok(adminIdx < recordIdx && probeIdx < recordIdx, "两个豁免必须发生在 recordStat 之前");
});

test("trackClick：原有 3 处写入不变，且追加一条统计事件", async () => {
  if (db) await db.closeStore();
  for (const file of [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`]) {
    fs.rmSync(file, { force: true, maxRetries: 10, retryDelay: 50 });
  }
  // ensureDefaults 会写入内置频道，不能硬编码 id=1；用自增 id 避开冲突
  const channelId = await db.insert(
    `INSERT INTO channels (slug, name, prefix, color) VALUES ('test-deals', '测试优惠', '[优惠]', '#f00')`
  );
  const postId = await db.insert(
    `INSERT INTO posts (channel_id, title, published_at, created_at)
     VALUES (?, 'stat-collect test post', '2026-01-01 00:00:00', '2026-01-01 00:00:00')`,
    [channelId]
  );
  const linkId = await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url) VALUES (?, 'https://a.test', 'https://a.test')`,
    [postId]
  );

  await queries.trackClick(linkId, postId, {
    channelSlug: "deals",
    path: `/go/${linkId}`,
    referer: "https://www.baidu.com/s?wd=x&token=SECRET",
    url: new URL("https://xianbaoju.com/go/7"),
    ip: "203.0.113.9",
    ua: "test-agent",
  });

  const click = await db.one<{
    clicks: number;
    clicksClean: number;
    pv: number;
    pvClean: number;
  }>(
    `SELECT l.clicks, l.clicks_clean AS clicksClean, p.pv, p.pv_clean AS pvClean
       FROM post_links l, posts p WHERE l.id = ? AND p.id = ?`,
    [linkId, postId]
  );
  assert.equal(click?.clicks, 1);
  assert.equal(click?.clicksClean, 1, "公网非 admin 点击应写 post_links.clicks_clean");
  assert.equal(click?.pv, 1);
  assert.equal(click?.pvClean, 1, "公网非 admin 点击应写 posts.pv_clean");
  const detail = await db.one<{ c: number; clean: number }>(
    "SELECT COUNT(*) AS c, COALESCE(SUM(is_clean), 0) AS clean FROM link_clicks"
  );
  assert.equal(Number(detail?.c), 1);
  assert.equal(Number(detail?.clean), 1, "公网非 admin 点击应写 link_clicks.is_clean=1");
  const event = await db.one<{
    kind: string;
    channel_slug: string;
    source_type: string;
    source: string;
    target_id: number;
  }>("SELECT kind, channel_slug, source_type, source, target_id FROM stat_events LIMIT 1");
  assert.equal(event?.kind, "click");
  assert.equal(event?.channel_slug, "deals");
  assert.equal(Number(event?.target_id), postId);
  assert.equal(event?.source_type, "search");
  assert.equal(event?.source, "www.baidu.com");
  assert.ok(!JSON.stringify(event).includes("SECRET"));
});

test("trackClick：本机/私网来源不写三处业务计数，也不写 stat_events", async () => {
  await withAdminAllowList(undefined, async () => {
    for (const ip of ["127.0.0.1", "10.12.34.56"]) {
      const { linkId, postId } = await freshClickFixture();
      await queries.trackClick(linkId, postId, {
        channelSlug: "deals",
        path: `/go/${linkId}`,
        referer: "https://www.baidu.com/s?wd=x",
        url: new URL("https://xianbaoju.com/go/7"),
        ip,
        ua: "test-agent",
      });
      await assertNoClickWrites(linkId, postId);
    }
  });
  assert.equal(process.env.ADMIN_ALLOWED_IPS, undefined, "测试结束必须还原 ADMIN_ALLOWED_IPS");
});

test("trackClick：ADMIN_ALLOWED_IPS 命中的公网来源同样不写计数与事件", async () => {
  const adminIp = "198.51.100.23";
  await withAdminAllowList(adminIp, async () => {
    const { linkId, postId } = await freshClickFixture();
    await queries.trackClick(linkId, postId, {
      channelSlug: "deals",
      path: `/go/${linkId}`,
      ip: adminIp,
      ua: "test-agent",
    });
    await assertNoClickWrites(linkId, postId);
  });
  assert.equal(process.env.ADMIN_ALLOWED_IPS, undefined, "测试结束必须还原 ADMIN_ALLOWED_IPS");
});

test("isExcludedStatIp：本机/内网地址恒排除，admin 白名单复用精确 IP 与 IPv4 CIDR", () => {
  for (const ip of [
    "local",
    "127.0.0.1",
    "10.12.34.56",
    "172.16.0.1",
    "192.168.1.20",
    "::1",
    "fe80::1",
  ]) {
    assert.equal(
      collect.isExcludedStatIp(ip, ""),
      true,
      `本地/内网来源 ${ip} 必须排除，且不受白名单配置影响`
    );
  }

  assert.equal(collect.isExcludedStatIp("203.0.113.8", "203.0.113.8"), true);
  assert.equal(
    collect.isExcludedStatIp("2001:DB8::1", "2001:db8::1"),
    true,
    "IPv6 精确地址要能命中"
  );
  assert.equal(collect.isExcludedStatIp("203.0.113.42", "203.0.113.0/24"), true, "CIDR 内命中");
  assert.equal(collect.isExcludedStatIp("203.0.114.42", "203.0.113.0/24"), false, "CIDR 外不误杀");
  // bits=0 必须单列：JS 里 0xffffffff << 32 等价 << 0，掩码会算成全 1，
  // 0.0.0.0/0 反而只命中网络地址本身（8.8.8.8 不命中）；显式 mask=0 才让所有 IPv4 命中。
  assert.equal(collect.isExcludedStatIp("8.8.8.8", "0.0.0.0/0"), true, "/0 命中所有 IPv4");
  assert.equal(collect.isExcludedStatIp("8.8.8.8", "8.8.8.8/32"), true, "/32 精确命中");
  assert.equal(collect.isExcludedStatIp("1.1.1.1", "8.8.8.8/32"), false, "/32 外不误杀");
  assert.equal(
    collect.isExcludedStatIp("2001:db8::1", "2001:db8::/32"),
    false,
    "IPv6 CIDR 不走 IPv4 掩码路径"
  );
  assert.equal(collect.isExcludedStatIp("8.8.8.8", ""), false, "空配置不额外排除");
  assert.equal(collect.isExcludedStatIp("8.8.8.8", null), false, "null 配置不额外排除");
  assert.equal(
    collect.isExcludedStatIp("8.8.8.8", "example.com"),
    false,
    "非法配置退化为仅本机判定"
  );
  assert.equal(collect.isExcludedStatIp("127.0.0.1", "example.com"), true, "非法配置仍排除本机");
  assert.equal(collect.isExcludedStatIp("8.8.8.8", "off"), false, "off 视为未启用白名单");
});

test("proxy 采集路径：来源 IP 排除发生在取 IP 之后、pageview recordStat 之前", () => {
  const proxySrc = fs.readFileSync(new URL("../src/proxy.ts", import.meta.url), "utf8");
  const matched = proxySrc.match(/function collectPageview\([\s\S]*?\n\}/);
  assert.ok(matched, "proxy 必须保留 collectPageview 函数");
  const body = matched[0];
  const ipIdx = body.indexOf("const ip = clientIpFromHeaders(req.headers)");
  const excludeIdx = body.indexOf("isExcludedStatIp(ip, process.env.ADMIN_ALLOWED_IPS)");
  // 爬虫分支也有 recordStat，必须从排除点往后找 pageview 那一次写入
  const recordIdx = body.indexOf("void recordStat(", excludeIdx);
  assert.ok(ipIdx >= 0, "必须先取到客户端 IP");
  assert.ok(excludeIdx >= 0, "必须用 isExcludedStatIp 排除本机/admin 来源 IP");
  assert.ok(recordIdx >= 0, "豁免后仍应保留 pageview 写入");
  assert.ok(ipIdx < excludeIdx && excludeIdx < recordIdx, "IP 判定必须在 pageview 写入前早退");
  // 只比较 index 无法证明有 return：若有人删掉 return，上面的顺序断言仍绿。
  assert.match(
    body,
    /if \(isExcludedStatIp\(ip, process\.env\.ADMIN_ALLOWED_IPS\)\) return;/,
    "判定必须是带 return 的早退，不能只调用不拦截"
  );
});

const PV_BEHAVIOR_ENV_KEYS = [
  "PV_BEHAVIOR_MODE",
  "PV_BEHAVIOR_MAX_DISTINCT_PATHS",
  "PV_BEHAVIOR_WINDOW_MS",
  "PV_BEHAVIOR_MAP_CAP",
] as const;

async function withPvBehaviorEnv<T>(
  values: Partial<Record<(typeof PV_BEHAVIOR_ENV_KEYS)[number], string | undefined>>,
  fn: () => T
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const key of PV_BEHAVIOR_ENV_KEYS) saved[key] = process.env[key];
  const g = globalThis as unknown as Record<string, unknown>;
  const savedMap = g.__zhxbPvBehavior;
  try {
    delete g.__zhxbPvBehavior;
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete g.__zhxbPvBehavior;
    if (savedMap !== undefined) g.__zhxbPvBehavior = savedMap;
  }
}

test("pvBehaviorConfig：默认 enforce/20/60s/10000，非法值回退且阈值不低于下限", async () => {
  await withPvBehaviorEnv(
    {
      PV_BEHAVIOR_MODE: undefined,
      PV_BEHAVIOR_MAX_DISTINCT_PATHS: undefined,
      PV_BEHAVIOR_WINDOW_MS: undefined,
      PV_BEHAVIOR_MAP_CAP: undefined,
    },
    () => {
      assert.deepEqual(collect.pvBehaviorConfig(), {
        mode: "enforce",
        maxDistinctPaths: 20,
        windowMs: 60_000,
        mapCap: 10_000,
      });
    }
  );

  await withPvBehaviorEnv(
    {
      PV_BEHAVIOR_MODE: "observe",
      PV_BEHAVIOR_MAX_DISTINCT_PATHS: "5",
      PV_BEHAVIOR_WINDOW_MS: "2000",
      PV_BEHAVIOR_MAP_CAP: "250",
    },
    () => {
      assert.deepEqual(collect.pvBehaviorConfig(), {
        mode: "observe",
        maxDistinctPaths: 5,
        windowMs: 2000,
        mapCap: 250,
      });
    }
  );

  // 非法/非安全整数/低于下限一律回退默认值，且不受 RATE_LIMIT_MULTIPLIER 影响
  for (const bad of ["", "abc", "1.5", "0", "1", "-3", "9007199254740992"]) {
    await withPvBehaviorEnv(
      {
        PV_BEHAVIOR_MODE: "invalid-mode",
        PV_BEHAVIOR_MAX_DISTINCT_PATHS: bad,
        PV_BEHAVIOR_WINDOW_MS: bad,
        PV_BEHAVIOR_MAP_CAP: bad,
      },
      () => {
        assert.deepEqual(collect.pvBehaviorConfig(), {
          mode: "enforce",
          maxDistinctPaths: 20,
          windowMs: 60_000,
          mapCap: 10_000,
        });
      }
    );
  }
  await withPvBehaviorEnv({ PV_BEHAVIOR_MAX_DISTINCT_PATHS: "2" }, () => {
    assert.equal(collect.pvBehaviorConfig().maxDistinctPaths, 2);
  });
});

test("evaluatePvBehaviorWindow：不同 path 达阈值旁路，同 path 重复不触发，注入 nowMs 决定 59_999/60_000 边界", () => {
  const t0 = 1_700_000_000_000;
  const input = { windowMs: 60_000, maxDistinctPaths: 3 };

  // 同 path 重复 10 次只算 1 个不同 path，永不旁路
  let same = collect.evaluatePvBehaviorWindow(undefined, {
    path: "/",
    nowMs: t0,
    ...input,
  });
  assert.equal(same.bypass, false);
  for (let i = 1; i <= 10; i += 1) {
    same = collect.evaluatePvBehaviorWindow(same.next, {
      path: "/",
      nowMs: t0 + i * 1000,
      ...input,
    });
    assert.equal(same.bypass, false, `同 path 第 ${i} 次重复不应旁路`);
  }

  // 3 个不同 path 未达阈值（窗口内先前只有 0/1/2 个不同 path），第 4 个触发
  let state = collect.evaluatePvBehaviorWindow(undefined, {
    path: "/p/1",
    nowMs: t0,
    ...input,
  });
  assert.equal(state.bypass, false);
  state = collect.evaluatePvBehaviorWindow(state.next, {
    path: "/p/2",
    nowMs: t0 + 1000,
    ...input,
  });
  assert.equal(state.bypass, false);
  state = collect.evaluatePvBehaviorWindow(state.next, {
    path: "/p/3",
    nowMs: t0 + 2000,
    ...input,
  });
  assert.equal(state.bypass, false);
  state = collect.evaluatePvBehaviorWindow(state.next, {
    path: "/p/4",
    nowMs: t0 + 3000,
    ...input,
  });
  assert.equal(state.bypass, true, "窗口内已有 3 个不同 path，当前请求应旁路");
  // 单 key 内存上限 maxDistinctPaths * 4
  assert.ok(state.next.entries.length <= input.maxDistinctPaths * 4);

  // 59_999ms 仍在窗口内（2 个不同 path 命中阈值），60_000ms 全部过期
  const boundaryState = {
    entries: [
      { path: "/a", at: t0 },
      { path: "/b", at: t0 },
    ],
  };
  assert.equal(
    collect.evaluatePvBehaviorWindow(boundaryState, {
      path: "/c",
      nowMs: t0 + 59_999,
      windowMs: 60_000,
      maxDistinctPaths: 2,
    }).bypass,
    true,
    "59_999ms 未过期，应判定旁路"
  );
  assert.equal(
    collect.evaluatePvBehaviorWindow(boundaryState, {
      path: "/c",
      nowMs: t0 + 60_000,
      windowMs: 60_000,
      maxDistinctPaths: 2,
    }).bypass,
    false,
    "60_000ms 已过期，应放行"
  );
});

test("checkPvBehaviorBurst：off/observe/enforce 与不同 visitor_key 窗口互不串味", async () => {
  const t0 = 1_700_000_000_000;
  const env = {
    PV_BEHAVIOR_MAX_DISTINCT_PATHS: "3",
    PV_BEHAVIOR_WINDOW_MS: "60_000",
  };

  await withPvBehaviorEnv({ ...env, PV_BEHAVIOR_MODE: "off" }, () => {
    for (const path of ["/p/1", "/p/2", "/p/3", "/p/4"]) {
      assert.equal(collect.checkPvBehaviorBurst("vk-off", path, t0).bypass, false);
    }
    const g = globalThis as unknown as Record<string, unknown>;
    assert.equal(g.__zhxbPvBehavior, undefined, "off 模式不得创建状态");
  });

  await withPvBehaviorEnv({ ...env, PV_BEHAVIOR_MODE: "observe" }, () => {
    for (const path of ["/p/1", "/p/2", "/p/3", "/p/4"]) {
      assert.equal(collect.checkPvBehaviorBurst("vk-observe", path, t0).bypass, false);
    }
    const g = globalThis as unknown as Record<string, unknown>;
    const map = g.__zhxbPvBehavior as Map<string, { entries: Array<{ path: string; at: number }> }>;
    assert.equal(map.get("vk-observe")?.entries.length, 4, "observe 仍须更新状态");
  });

  await withPvBehaviorEnv({ ...env, PV_BEHAVIOR_MODE: "enforce" }, () => {
    for (const path of ["/p/1", "/p/2", "/p/3"]) {
      assert.equal(collect.checkPvBehaviorBurst("vk-a", path, t0).bypass, false);
    }
    assert.equal(collect.checkPvBehaviorBurst("vk-a", "/p/4", t0).bypass, true);
    // 另一个 visitor_key 的窗口完全独立
    assert.equal(collect.checkPvBehaviorBurst("vk-b", "/p/1", t0).bypass, false);
    assert.equal(collect.checkPvBehaviorBurst("vk-b", "/p/2", t0).bypass, false);
    // 只存派生 visitor_key 与 path/at，不落原始 IP/UA
    const g = globalThis as unknown as Record<string, unknown>;
    const map = g.__zhxbPvBehavior as Map<string, unknown>;
    assert.deepEqual([...map.keys()], ["vk-a", "vk-b"]);
    assert.ok(!JSON.stringify([...map.values()]).includes("203.0.113.9"));
  });
});

test("checkPvBehaviorBurst：mapCap 满时先清过期桶再 LRU 淘汰且保留当前 key", async () => {
  const t0 = 1_700_000_000_000;
  await withPvBehaviorEnv(
    {
      PV_BEHAVIOR_MODE: "enforce",
      PV_BEHAVIOR_MAX_DISTINCT_PATHS: "2",
      PV_BEHAVIOR_WINDOW_MS: "60_000",
      PV_BEHAVIOR_MAP_CAP: "100",
    },
    () => {
      const g = globalThis as unknown as Record<string, unknown>;
      assert.equal(collect.checkPvBehaviorBurst("vk-current", "/", t0).bypass, false);
      for (let i = 0; i < 99; i += 1) {
        assert.equal(collect.checkPvBehaviorBurst(`vk-old-${i}`, "/", t0).bypass, false);
      }
      const map = g.__zhxbPvBehavior as Map<string, unknown>;
      assert.equal(map.size, 100);
      assert.equal(map.has("vk-current"), true);
      // 全部过期桶在新一次访问时清掉，当前 key 保留
      assert.equal(collect.checkPvBehaviorBurst("vk-current", "/", t0 + 60_000).bypass, false);
      assert.equal(map.size, 1);
      assert.equal(map.has("vk-current"), true);
    }
  );
});

const CLICK_BEHAVIOR_ENV_KEYS = [
  "CLICK_BEHAVIOR_MODE",
  "CLICK_BEHAVIOR_MAX_CLICKS",
  "CLICK_BEHAVIOR_WINDOW_MS",
  "CLICK_BEHAVIOR_MAP_CAP",
] as const;

async function withClickBehaviorEnv<T>(
  values: Partial<Record<(typeof CLICK_BEHAVIOR_ENV_KEYS)[number], string | undefined>>,
  fn: () => T
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const key of CLICK_BEHAVIOR_ENV_KEYS) saved[key] = process.env[key];
  const g = globalThis as unknown as Record<string, unknown>;
  const savedMap = g.__zhxbClickBehavior;
  try {
    delete g.__zhxbClickBehavior;
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete g.__zhxbClickBehavior;
    if (savedMap !== undefined) g.__zhxbClickBehavior = savedMap;
  }
}

test("clickBehaviorConfig：默认 enforce/15/60s/10000，非法值回退且阈值不低于下限", async () => {
  await withClickBehaviorEnv(
    {
      CLICK_BEHAVIOR_MODE: undefined,
      CLICK_BEHAVIOR_MAX_CLICKS: undefined,
      CLICK_BEHAVIOR_WINDOW_MS: undefined,
      CLICK_BEHAVIOR_MAP_CAP: undefined,
    },
    () => {
      assert.deepEqual(collect.clickBehaviorConfig(), {
        mode: "enforce",
        maxClicks: 15,
        windowMs: 60_000,
        mapCap: 10_000,
      });
    }
  );
  for (const bad of ["", "abc", "1.5", "0", "1", "-3", "9007199254740992"]) {
    await withClickBehaviorEnv(
      {
        CLICK_BEHAVIOR_MODE: "invalid-mode",
        CLICK_BEHAVIOR_MAX_CLICKS: bad,
        CLICK_BEHAVIOR_WINDOW_MS: bad,
        CLICK_BEHAVIOR_MAP_CAP: bad,
      },
      () => {
        assert.deepEqual(collect.clickBehaviorConfig(), {
          mode: "enforce",
          maxClicks: 15,
          windowMs: 60_000,
          mapCap: 10_000,
        });
      }
    );
  }
  await withClickBehaviorEnv({ CLICK_BEHAVIOR_MAX_CLICKS: "2" }, () => {
    assert.equal(collect.clickBehaviorConfig().maxClicks, 2);
  });
});

const PV_HUMAN_ENV_KEYS = [
  "PV_HUMAN_MODE",
  "PV_HUMAN_MAX_DISTINCT_PATHS",
  "PV_HUMAN_WINDOW_MS",
  "PV_HUMAN_MAP_CAP",
] as const;

async function withPvHumanEnv<T>(
  values: Partial<Record<(typeof PV_HUMAN_ENV_KEYS)[number], string | undefined>>,
  fn: () => T
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const key of PV_HUMAN_ENV_KEYS) saved[key] = process.env[key];
  const g = globalThis as unknown as Record<string, unknown>;
  const savedMap = g.__zhxbPvHuman;
  try {
    delete g.__zhxbPvHuman;
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete g.__zhxbPvHuman;
    if (savedMap !== undefined) g.__zhxbPvHuman = savedMap;
  }
}

test("pvHumanConfig：默认 enforce/40/600s/10000，非法值回退且阈值不低于下限", async () => {
  await withPvHumanEnv(
    {
      PV_HUMAN_MODE: undefined,
      PV_HUMAN_MAX_DISTINCT_PATHS: undefined,
      PV_HUMAN_WINDOW_MS: undefined,
      PV_HUMAN_MAP_CAP: undefined,
    },
    () => {
      assert.deepEqual(collect.pvHumanConfig(), {
        mode: "enforce",
        maxDistinctPaths: 40,
        windowMs: 600_000,
        mapCap: 10_000,
      });
    }
  );
  await withPvHumanEnv(
    {
      PV_HUMAN_MODE: "observe",
      PV_HUMAN_MAX_DISTINCT_PATHS: "5",
      PV_HUMAN_WINDOW_MS: "2000",
      PV_HUMAN_MAP_CAP: "250",
    },
    () => {
      assert.deepEqual(collect.pvHumanConfig(), {
        mode: "observe",
        maxDistinctPaths: 5,
        windowMs: 2000,
        mapCap: 250,
      });
    }
  );
  // 非法/非安全整数/低于下限一律回退默认值，且不受 RATE_LIMIT_MULTIPLIER 影响
  for (const bad of ["", "abc", "1.5", "0", "1", "-3", "9007199254740992"]) {
    await withPvHumanEnv(
      {
        PV_HUMAN_MODE: "invalid-mode",
        PV_HUMAN_MAX_DISTINCT_PATHS: bad,
        PV_HUMAN_WINDOW_MS: bad,
        PV_HUMAN_MAP_CAP: bad,
      },
      () => {
        assert.deepEqual(collect.pvHumanConfig(), {
          mode: "enforce",
          maxDistinctPaths: 40,
          windowMs: 600_000,
          mapCap: 10_000,
        });
      }
    );
  }
  await withPvHumanEnv(
    {
      PV_HUMAN_MAX_DISTINCT_PATHS: "2",
      PV_HUMAN_WINDOW_MS: "1000",
      PV_HUMAN_MAP_CAP: "100",
    },
    () => {
      assert.deepEqual(collect.pvHumanConfig(), {
        mode: "enforce",
        maxDistinctPaths: 2,
        windowMs: 1000,
        mapCap: 100,
      });
    }
  );
});

test("evaluatePvHumanWindow：不同 path 达阈值判非真人，同 path 重复不触发，注入 nowMs 决定 599_999/600_000 边界", () => {
  const t0 = 1_700_000_000_000;
  const input = { windowMs: 600_000, maxDistinctPaths: 3 };

  let same = collect.evaluatePvHumanWindow(undefined, { path: "/", nowMs: t0, ...input });
  assert.equal(same.human, true);
  for (let i = 1; i <= 10; i += 1) {
    same = collect.evaluatePvHumanWindow(same.next, {
      path: "/",
      nowMs: t0 + i * 1000,
      ...input,
    });
    assert.equal(same.human, true, `同 path 第 ${i} 次重复不应判非真人`);
  }

  let state = collect.evaluatePvHumanWindow(undefined, {
    path: "/p/1",
    nowMs: t0,
    ...input,
  });
  assert.equal(state.human, true);
  state = collect.evaluatePvHumanWindow(state.next, { path: "/p/2", nowMs: t0 + 1000, ...input });
  assert.equal(state.human, true);
  state = collect.evaluatePvHumanWindow(state.next, { path: "/p/3", nowMs: t0 + 2000, ...input });
  assert.equal(state.human, true);
  state = collect.evaluatePvHumanWindow(state.next, { path: "/p/4", nowMs: t0 + 3000, ...input });
  assert.equal(state.human, false, "窗口内已有 3 个不同 path，当前请求应判非真人");
  assert.ok(state.next.entries.length <= input.maxDistinctPaths * 4);

  const boundaryState = {
    entries: [
      { path: "/a", at: t0 },
      { path: "/b", at: t0 },
    ],
  };
  assert.equal(
    collect.evaluatePvHumanWindow(boundaryState, {
      path: "/c",
      nowMs: t0 + 599_999,
      windowMs: 600_000,
      maxDistinctPaths: 2,
    }).human,
    false,
    "599_999ms 未过期，应判非真人"
  );
  assert.equal(
    collect.evaluatePvHumanWindow(boundaryState, {
      path: "/c",
      nowMs: t0 + 600_000,
      windowMs: 600_000,
      maxDistinctPaths: 2,
    }).human,
    true,
    "600_000ms 已过期，应判真人"
  );
});

test("checkPvHumanWindow：off/observe/enforce 与不同 visitor_key 窗口互不串味", async () => {
  const t0 = 1_700_000_000_000;
  const env = {
    PV_HUMAN_MAX_DISTINCT_PATHS: "3",
    PV_HUMAN_WINDOW_MS: "600_000",
  };

  await withPvHumanEnv({ ...env, PV_HUMAN_MODE: "off" }, () => {
    for (const path of ["/p/1", "/p/2", "/p/3", "/p/4"]) {
      assert.equal(collect.checkPvHumanWindow("vk-off", path, t0).human, true);
    }
    const g = globalThis as unknown as Record<string, unknown>;
    assert.equal(g.__zhxbPvHuman, undefined, "off 模式不得创建状态");
  });

  await withPvHumanEnv({ ...env, PV_HUMAN_MODE: "observe" }, () => {
    for (const path of ["/p/1", "/p/2", "/p/3", "/p/4"]) {
      assert.equal(collect.checkPvHumanWindow("vk-observe", path, t0).human, true);
    }
    const g = globalThis as unknown as Record<string, unknown>;
    const map = g.__zhxbPvHuman as Map<string, { entries: Array<{ path: string; at: number }> }>;
    assert.equal(map.get("vk-observe")?.entries.length, 4, "observe 仍须更新状态");
  });

  await withPvHumanEnv({ ...env, PV_HUMAN_MODE: "enforce" }, () => {
    for (const path of ["/p/1", "/p/2", "/p/3"]) {
      assert.equal(collect.checkPvHumanWindow("vk-a", path, t0).human, true);
    }
    assert.equal(collect.checkPvHumanWindow("vk-a", "/p/4", t0).human, false);
    // 另一个 visitor_key 的窗口完全独立
    assert.equal(collect.checkPvHumanWindow("vk-b", "/p/1", t0).human, true);
    assert.equal(collect.checkPvHumanWindow("vk-b", "/p/2", t0).human, true);
    // 只存派生 visitor_key 与 path/at，不落原始 IP/UA
    const g = globalThis as unknown as Record<string, unknown>;
    const map = g.__zhxbPvHuman as Map<string, unknown>;
    assert.deepEqual([...map.keys()], ["vk-a", "vk-b"]);
    assert.ok(!JSON.stringify([...map.values()]).includes("203.0.113.9"));
  });
});

test("checkPvHumanWindow：mapCap 满时先清过期桶再 LRU 淘汰且保留当前 key", async () => {
  const t0 = 1_700_000_000_000;
  await withPvHumanEnv(
    {
      PV_HUMAN_MODE: "enforce",
      PV_HUMAN_MAX_DISTINCT_PATHS: "2",
      PV_HUMAN_WINDOW_MS: "600_000",
      PV_HUMAN_MAP_CAP: "100",
    },
    () => {
      const g = globalThis as unknown as Record<string, unknown>;
      assert.equal(collect.checkPvHumanWindow("vk-current", "/", t0).human, true);
      for (let i = 0; i < 99; i += 1) {
        assert.equal(collect.checkPvHumanWindow(`vk-old-${i}`, "/", t0).human, true);
      }
      const map = g.__zhxbPvHuman as Map<string, unknown>;
      assert.equal(map.size, 100);
      assert.equal(map.has("vk-current"), true);
      // 全部过期桶在新一次访问时清掉，当前 key 保留
      assert.equal(collect.checkPvHumanWindow("vk-current", "/", t0 + 600_000).human, true);
      assert.equal(map.size, 1);
      assert.equal(map.has("vk-current"), true);
    }
  );
});

test("closeStore() 清零 __zhxbPvHuman，跨库复用不残留真人窗口", async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  await withPvHumanEnv({ PV_HUMAN_MODE: "enforce" }, async () => {
    collect.checkPvHumanWindow("vk-close", "/p/1", 1_700_000_000_000);
    assert.ok(g.__zhxbPvHuman instanceof Map, "调用后应分配 __zhxbPvHuman 状态");
    await db.closeStore();
    assert.equal(g.__zhxbPvHuman, undefined, "closeStore 必须清零 __zhxbPvHuman");
  });
});

test("proxy 采集路径：checkPvHumanWindow 位于 checkPvBehaviorBurst 之后且 isClean 传给 pageview recordStat", () => {
  const proxySrc = fs.readFileSync(new URL("../src/proxy.ts", import.meta.url), "utf8");
  const matched = proxySrc.match(/function collectPageview\([\s\S]*?\n\}/);
  assert.ok(matched, "proxy 必须保留 collectPageview 函数");
  const body = matched[0];
  const burstIdx = body.indexOf("checkPvBehaviorBurst(visitorKey, pathname).bypass");
  const humanIdx = body.indexOf("const human = checkPvHumanWindow(visitorKey, pathname).human;");
  // 旁路分支里也有 recordStat，必须从 pageview 事件对象往前定位 pageview 那一次写入
  const pageviewKindIdx = body.indexOf('kind: "pageview",');
  const pageviewRecordIdx = body.lastIndexOf("void recordStat(", pageviewKindIdx);
  const isCleanIdx = body.indexOf("isClean: human,");
  assert.ok(burstIdx >= 0, "必须保留 60s 旁路窗口判定");
  assert.ok(humanIdx >= 0, "必须计算真人 PV 宽窗口判定");
  assert.ok(pageviewKindIdx >= 0 && pageviewRecordIdx >= 0, "必须保留 pageview 写入");
  assert.ok(isCleanIdx >= 0, "必须把 isClean: human 传给 pageview recordStat");
  assert.ok(
    burstIdx < humanIdx &&
      humanIdx < pageviewRecordIdx &&
      pageviewRecordIdx < pageviewKindIdx &&
      pageviewKindIdx < isCleanIdx,
    "真人窗口判定必须在 checkPvBehaviorBurst 之后、pageview recordStat 之前"
  );
});

/* 2026-12-29 生产取证新增 UA / 无头指纹 / 短时突发判据（纯追加，不改既有断言） */

const UA_TOKENS_20261229: Array<[string, string]> = [
  ["ExaSearchBot/1.0", "Exa"],
  ["YangmaoRadar/1.0", "YangmaoRadar"],
  ["Muse hybrid monitor/1.0", "MuseMonitor"],
  ["YandexImages/1.0", "Yandex"],
  ["YandexMobileBot/1.0", "Yandex"],
  ["YandexMetrika/1.0", "Yandex"],
  ["YandexRenderResourcesBot/1.0", "Yandex"],
  ["YandexVideo/1.0", "Yandex"],
  ["YandexAccessibilityBot/1.0", "Yandex"],
  ["YandexMarket/1.0", "Yandex"],
  ["YandexSitelinks/1.0", "Yandex"],
  ["YandexAdNet/1.0", "Yandex"],
  ["YandexSearchShop/1.0", "Yandex"],
  ["GoogleOther/1.0", "Google"],
  ["FeedFetcher-Google/1.0", "Google"],
  ["GoogleTranslate/1.0", "Google"],
  ["msnbot/2.0", "Bing"],
  ["adidxbot/1.0", "Bing"],
  ["MicrosoftPreview/1.0", "Bing"],
  ["Bing-Evergreen/1.0", "Bing"],
  ["Applebot-Extended/1.0", "Apple-Extended"],
  ["Scrapy/2.11", "Scrapy"],
  ["PhantomJS/2.1.1", "PhantomJS"],
  ["JinaReaderBot/1.0", "JinaReaderBot"],
  ["Firecrawl/1.0", "Firecrawl"],
  ["Diffbot/3.0", "Diffbot"],
  ["DataForSeoBot/1.0", "DataForSeoBot"],
  ["BLEXBot/1.0", "BLEXBot"],
  ["MojeekBot/1.0", "MojeekBot"],
  ["SeznamBot/4.0", "SeznamBot"],
  ["MistralAI-User/1.0", "MistralAI-User"],
  ["HeadlessChrome/116.0", "HeadlessChrome"],
];

test("新增 32 个取证爬虫 token：全部命中且品牌短名无空格，Applebot-Extended 不并成 Apple", () => {
  assert.equal(UA_TOKENS_20261229.length, 32);
  for (const [ua, brand] of UA_TOKENS_20261229) {
    assert.equal(collect.isCrawlerUserAgent(ua), true, ua);
    assert.equal(collect.crawlerBrand(ua), brand, ua);
    assert.ok(brand.length > 0 && !brand.includes(" "), `${ua} 品牌含空格：${brand}`);
  }
  // 既有泛品牌映射不漂移
  assert.equal(collect.crawlerBrand("Applebot/2.1"), "Apple");
  assert.equal(collect.crawlerBrand("Googlebot/2.1"), "Google");
  assert.equal(collect.crawlerBrand("YandexBot/3.0"), "Yandex");
  assert.equal(collect.crawlerBrand("Bingbot/2.0"), "Bing");
  assert.equal(collect.crawlerBrand("Google-Extended/1.0"), "Google-Extended");
  // 禁止泛 /bot|crawler/i：真实 Chrome / iPhone 与假样本不误伤
  for (const ua of [
    null,
    undefined,
    "",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (compatible; MyBot curl/7.88.1)",
    "nodejs-client/1.0",
    "my-xianbaoju/1.0",
  ]) {
    assert.equal(collect.isCrawlerUserAgent(ua), false, String(ua));
    assert.equal(collect.crawlerBrand(ua), "", String(ua));
  }
});

test("isHeadlessBrowserUserAgent：仅匹配缺 (KHTML, like Gecko) 的 Linux 无头结构指纹，不锁版本号", () => {
  for (const ua of [
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/116.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/116.0 Safari/537.36",
    " Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/116.0.0.0 Safari/537.36 ",
  ]) {
    assert.equal(collect.isHeadlessBrowserUserAgent(ua), true, ua);
    assert.equal(collect.isCrawlerUserAgent(ua), false, "无头指纹不进 CRAWLER_UA_RE");
  }
  for (const ua of [
    null,
    undefined,
    "",
    // 真实 Linux Chrome/116 含 (KHTML, like Gecko)
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36",
    // Windows Chrome/116（含/不含 KHTML 均不命中）
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/116.0.0.0 Safari/537.36",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/116.0.0.0 Safari/537.36 extra",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/116.0.0.0 Safari/537.36",
    "curl/7.88.1",
  ]) {
    assert.equal(collect.isHeadlessBrowserUserAgent(ua), false, String(ua));
  }
  assert.equal(
    collect.isCrawlerUserAgent(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/116.0.0.0 Safari/537.36"
    ),
    true,
    "HeadlessChrome token 仍由 CRAWLER_UA_RE 识别"
  );
});

const PV_HUMAN_BURST_ENV_KEYS = ["PV_HUMAN_BURST_MAX_PATHS", "PV_HUMAN_BURST_WINDOW_MS"] as const;

async function withPvHumanBurstEnv<T>(
  values: Partial<Record<(typeof PV_HUMAN_BURST_ENV_KEYS)[number], string | undefined>>,
  fn: () => T
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const key of PV_HUMAN_BURST_ENV_KEYS) saved[key] = process.env[key];
  const g = globalThis as unknown as Record<string, unknown>;
  const savedMap = g.__zhxbPvHuman;
  try {
    delete g.__zhxbPvHuman;
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete g.__zhxbPvHuman;
    if (savedMap !== undefined) g.__zhxbPvHuman = savedMap;
  }
}

test("pvHumanBurstConfig：默认 5/2000ms，非法值回退且不低于下限 2/250ms", async () => {
  await withPvHumanBurstEnv(
    { PV_HUMAN_BURST_MAX_PATHS: undefined, PV_HUMAN_BURST_WINDOW_MS: undefined },
    () => {
      assert.deepEqual(collect.pvHumanBurstConfig(), { maxPaths: 5, windowMs: 2000 });
    }
  );
  await withPvHumanBurstEnv(
    { PV_HUMAN_BURST_MAX_PATHS: "6", PV_HUMAN_BURST_WINDOW_MS: "1000" },
    () => {
      assert.deepEqual(collect.pvHumanBurstConfig(), { maxPaths: 6, windowMs: 1000 });
    }
  );
  for (const bad of ["", "abc", "1.5", "0", "1", "-3", "9007199254740992"]) {
    await withPvHumanBurstEnv(
      { PV_HUMAN_BURST_MAX_PATHS: bad, PV_HUMAN_BURST_WINDOW_MS: bad },
      () => {
        assert.deepEqual(collect.pvHumanBurstConfig(), { maxPaths: 5, windowMs: 2000 });
      }
    );
  }
  await withPvHumanBurstEnv(
    { PV_HUMAN_BURST_MAX_PATHS: "2", PV_HUMAN_BURST_WINDOW_MS: "250" },
    () => {
      assert.deepEqual(collect.pvHumanBurstConfig(), { maxPaths: 2, windowMs: 250 });
    }
  );
});

test("evaluatePvHumanBurst：注入 nowMs 决定 1999/2000ms 边界，重复 path 不放大", () => {
  const t0 = 1_700_000_000_000;
  const entries = [
    { path: "/p/1", at: t0 },
    { path: "/p/2", at: t0 },
    { path: "/p/3", at: t0 },
    { path: "/p/3", at: t0 + 10 },
  ];
  assert.equal(collect.evaluatePvHumanBurst(entries, t0 + 1999, 5, 2000), false);
  assert.equal(collect.evaluatePvHumanBurst(entries, t0 + 1999, 4, 2000), false);
  assert.equal(collect.evaluatePvHumanBurst(entries, t0 + 1999, 3, 2000), true);
  // 2000ms 整全部过期，t0+10 的重复 /p/3 也已过期
  assert.equal(collect.evaluatePvHumanBurst(entries, t0 + 2000, 3, 2000), false);
  // 同 path 反复 20 次也不会触发
  const same = Array.from({ length: 20 }, () => ({ path: "/", at: t0 }));
  assert.equal(collect.evaluatePvHumanBurst(same, t0, 2, 2000), false);
  assert.equal(collect.evaluatePvHumanBurst([], t0, 2, 2000), false);
});

test("checkPvHumanWindow：短时突发加性判据在 enforce 下补刀，off/observe 语义不变", async () => {
  const t0 = 1_700_000_000_000;
  await withPvHumanEnv({ PV_HUMAN_MODE: undefined }, () =>
    withPvHumanBurstEnv(
      { PV_HUMAN_BURST_MAX_PATHS: undefined, PV_HUMAN_BURST_WINDOW_MS: undefined },
      () => {
        // 同毫秒 5 个不同 path：宽窗（40/600s）远未达阈值，短窗判非真人
        for (let i = 1; i <= 4; i += 1) {
          assert.equal(
            collect.checkPvHumanWindow("vk-burst", `/p/${i}`, t0).human,
            true,
            String(i)
          );
        }
        assert.equal(collect.checkPvHumanWindow("vk-burst", "/p/5", t0).human, false);
        const g = globalThis as unknown as Record<string, unknown>;
        const map = g.__zhxbPvHuman as Map<string, { entries: Array<{ path: string }> }>;
        assert.equal(map.get("vk-burst")?.entries.length, 5, "判非真人时 next 状态照原更新");
        // 另一个 visitor_key 仍独立；间隔 > 2000ms 的正常翻阅不误伤
        for (let i = 1; i <= 5; i += 1) {
          assert.equal(
            collect.checkPvHumanWindow("vk-slow", `/p/${i}`, t0 + i * 2500).human,
            true,
            `间隔 2500ms 第 ${i} 次`
          );
        }
      }
    )
  );

  await withPvHumanEnv({ PV_HUMAN_MODE: "off" }, () =>
    withPvHumanBurstEnv({}, () => {
      for (let i = 1; i <= 6; i += 1) {
        assert.equal(collect.checkPvHumanWindow("vk-off-burst", `/p/${i}`, t0).human, true);
      }
      const g = globalThis as unknown as Record<string, unknown>;
      assert.equal(g.__zhxbPvHuman, undefined, "off 不创建状态");
    })
  );

  await withPvHumanEnv({ PV_HUMAN_MODE: "observe" }, () =>
    withPvHumanBurstEnv({}, () => {
      for (let i = 1; i <= 6; i += 1) {
        assert.equal(collect.checkPvHumanWindow("vk-observe-burst", `/p/${i}`, t0).human, true);
      }
      const g = globalThis as unknown as Record<string, unknown>;
      const map = g.__zhxbPvHuman as Map<string, { entries: Array<{ path: string }> }>;
      assert.equal(map.get("vk-observe-burst")?.entries.length, 6, "observe 仍只更新状态");
    })
  );
});

test("既有真实 Chrome / iPhone 假样本在新判据下仍判真人", async () => {
  const t0 = 1_700_000_000_000;
  for (const ua of [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
  ]) {
    assert.equal(collect.isProbeUserAgent(ua), false, ua);
    assert.equal(collect.isCrawlerUserAgent(ua), false, ua);
    assert.equal(collect.isHeadlessBrowserUserAgent(ua), false, ua);
  }
  await withPvHumanEnv({ PV_HUMAN_MODE: undefined }, () =>
    withPvHumanBurstEnv({}, () => {
      for (let i = 1; i <= 4; i += 1) {
        assert.equal(
          collect.checkPvHumanWindow("vk-real-browser", `/p/${i}`, t0 + i * 700).human,
          true
        );
      }
    })
  );
});
