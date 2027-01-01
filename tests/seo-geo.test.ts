import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { LIST_POSTS_MAX_PAGE } from "../src/lib/paging.ts";
import { SITE_CORE_KEYWORDS, pageKeywords } from "../src/lib/seo-keywords.ts";
import {
  AI_ALLOW_GROUPS,
  AI_ALL_KNOWN_TOKENS,
  AI_BENIGN_BOTS,
  AI_EDGE_BLOCK_CRAWLERS,
  AI_OPT_OUT_TOKENS,
  AI_SEARCH_CRAWLERS,
  AI_TRAINING_CRAWLERS,
  AI_USER_FETCHERS,
  ALLOWED_API_PATHS,
  BLOCKED_PATHS,
  EDGE_BLOCK_ALL_CRAWLERS,
  GEO_SEARCH_CRAWLERS,
  SITEMAP_MAX_EXTRA_PAGES,
  SITEMAP_PAGE_SIZE,
  SITE_FALLBACK,
  USELESS_BOT_TOKENS,
  USELESS_UA_PATTERNS,
  activityJsonLd,
  aiEdgeBlockRegexSource,
  buildLlmsFullText,
  buildLlmsText,
  buildRobots,
  buildSitemapIndex,
  buildUrlset,
  commentJsonLd,
  describePost,
  faqPageJsonLd,
  isoDay,
  itemListJsonLd,
  jsonLdSafe,
  llmsPostLine,
  mdSafe,
  normalizeSite,
  plainSummary,
  policyGroupsAreDisjoint,
  sitemapDeclarations,
  sitemapExtraPages,
  sitemapPostPageOffset,
  siteJsonLd,
  xmlEscape,
} from "../src/lib/seo-geo.ts";
import { junkEdgeBlockRegexSource } from "../src/lib/ai-crawler-policy.ts";
import {
  OTHER_VERIFICATION_ENV,
  buildSiteVerificationMetadata,
} from "../src/lib/site-verification.ts";

const SITE = "https://xianbaoju.com";

const ctx = {
  posts: 29329,
  today: 120,
  channels: [
    { name: "京东", prefix: "京", slug: "jd", post_count: 100 },
    { name: "空频道", prefix: "空", slug: "empty", post_count: 0 },
  ],
  latest: [
    {
      id: 42,
      title: "抽纸[24包] 29.9\n元",
      published_at: "2026-11-11 09:00:00",
      channel_name: "京东",
      platform: "京东",
      price: 29.9,
      coupon: "满减",
      source_name: "线报源",
      content: "好价 https://example.com/a?x=1 速来",
    },
  ],
  generatedAt: new Date("2026-11-11T00:00:00.000Z"),
};

test("站点地址规范化与 sitemap 声明", () => {
  assert.equal(normalizeSite(`${SITE}/`), SITE);
  assert.equal(normalizeSite("ftp://example.com"), SITE_FALLBACK);
  // 主表 + 索引双入口：索引 5xx 或爬虫不支持 sitemapindex 时，静态主表仍可被发现。
  // 2026-11-24 经人类批准调整本断言（原为「只声明索引」）。
  assert.deepEqual(sitemapDeclarations(SITE), [`${SITE}/sitemap.xml`, `${SITE}/sitemap-index.xml`]);
});

test("robots：通用与 AI 搜索爬虫放行，训练型爬虫拒绝", () => {
  const cfg = buildRobots(SITE);
  // Host 指令 Google 不支持、Yandex 要求纯域名，且未配站点地址时会写 localhost
  assert.equal("host" in cfg, false);
  assert.deepEqual(cfg.sitemap, sitemapDeclarations(SITE));

  const generic = cfg.rules.find((r) => r.userAgent === "*");
  assert.ok(generic);
  assert.deepEqual(generic?.disallow, [...BLOCKED_PATHS]);
  assert.ok(generic?.allow?.includes("/go/") === false);
  for (const p of ALLOWED_API_PATHS) assert.ok(generic?.allow?.includes(p), `Allow 缺失 ${p}`);

  // UA 分组不合并 `*`，每个放行组都必须自带完整 disallow，否则会连 /go/ 一起抓
  for (const ua of AI_SEARCH_CRAWLERS) {
    const rule = cfg.rules.find((r) => r.userAgent === ua);
    assert.ok(rule, `缺少 ${ua} 规则`);
    assert.ok(rule?.allow?.includes("/"));
    assert.deepEqual(rule?.disallow, [...BLOCKED_PATHS]);
  }
  for (const ua of AI_TRAINING_CRAWLERS) {
    const rule = cfg.rules.find((r) => r.userAgent === ua);
    assert.deepEqual(rule?.disallow, ["/"]);
    assert.equal(rule?.allow, undefined);
  }
});

test("robots：Google-Extended / Applebot-Extended 是训练 opt-out，必须在拒绝组", () => {
  for (const token of ["Google-Extended", "Applebot-Extended"]) {
    assert.ok(AI_TRAINING_CRAWLERS.includes(token as (typeof AI_TRAINING_CRAWLERS)[number]));
    assert.ok(!AI_SEARCH_CRAWLERS.includes(token as (typeof AI_SEARCH_CRAWLERS)[number]));
    const rule = buildRobots(SITE).rules.find((r) => r.userAgent === token);
    assert.deepEqual(rule?.disallow, ["/"]);
  }
});

test("sitemap 分片：边界、偏移与上限", () => {
  assert.equal(sitemapExtraPages(0), 0);
  assert.equal(sitemapExtraPages(SITEMAP_PAGE_SIZE), 0);
  assert.equal(sitemapExtraPages(SITEMAP_PAGE_SIZE + 1), 1);
  assert.equal(sitemapExtraPages(29329), 5);
  // 分片上限与 listPosts 页码封顶同源：索引不能声明分片查询取不到的页
  assert.equal(SITEMAP_MAX_EXTRA_PAGES, LIST_POSTS_MAX_PAGE - 1);
  assert.equal(sitemapExtraPages(1e9), SITEMAP_MAX_EXTRA_PAGES);
  assert.equal(sitemapExtraPages(1e9), 199);
  assert.ok(SITEMAP_MAX_EXTRA_PAGES > 9);
  assert.equal(sitemapPostPageOffset(1), SITEMAP_PAGE_SIZE);
  assert.equal(sitemapPostPageOffset(2), SITEMAP_PAGE_SIZE * 2);
});

test("sitemap index：只声明存在的分片，且不写会诱导重抓的 lastmod", () => {
  const xml = buildSitemapIndex(SITE, 29329);
  assert.ok(xml.startsWith("<?xml"));
  assert.ok(xml.includes("<sitemapindex"));
  assert.ok(xml.includes(`${SITE}/sitemap.xml`));
  assert.ok(xml.includes(`${SITE}/sitemap/posts/5`));
  assert.ok(!xml.includes("/sitemap/posts/6"));
  assert.ok(!xml.includes("<lastmod>"));
});

test("sitemap-index 路由按站点列表口径计算分片，不使用裸 published 计数", () => {
  const source = readFileSync(
    new URL("../src/app/sitemap-index.xml/route.ts", import.meta.url),
    "utf8"
  );
  assert.match(source, /listPosts\(\{ page: 1, pageSize: 1 \}\)/);
  assert.match(source, /buildSitemapIndex\(SITE_URL, total\)/);
  assert.doesNotMatch(source, /getStats/);
});

test("urlset：XML 转义、控制字符过滤、日期无时区歧义", () => {
  const xml = buildUrlset(SITE, [
    {
      path: "/p/1?a=1&b=2",
      lastmod: "2026-11-11 10:00:00",
      changefreq: "never",
      priority: "0.6",
    },
  ]);
  assert.ok(xml.includes("&amp;"));
  assert.ok(xml.includes("<lastmod>2026-11-11</lastmod>"));
  assert.ok(!xml.includes("10:00:00"));
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(xml));
  assert.equal(xmlEscape("<&\">'\u0001"), "&lt;&amp;&quot;&gt;&apos;");
  assert.ok(buildUrlset(SITE, []).includes("<urlset"));
});

test("JSON-LD：转义 XSS 与 U+2028/2029", () => {
  const out = jsonLdSafe({ t: "</script>\u2028\u2029" });
  assert.ok(!out.includes("</script>"));
  assert.ok(out.includes("\\u003c/script>"));
  assert.ok(out.includes("\\u2028"));
  assert.ok(out.includes("\\u2029"));
});

test("站点实体图谱：WebSite + SearchAction + Organization 互链，不输出无效 SVG logo", () => {
  const graph = JSON.parse(jsonLdSafe(siteJsonLd(SITE)));
  assert.equal(graph[0]["@type"], "WebSite");
  assert.equal(graph[0].potentialAction["@type"], "SearchAction");
  assert.ok(graph[0].potentialAction.target.urlTemplate.includes("q={search_term_string}"));
  assert.equal(graph[1]["@type"], "Organization");
  assert.equal(graph[0].publisher["@id"], graph[1]["@id"]);
  assert.equal("logo" in graph[1], false);
});

test("llms.txt：可引用事实、引用规范、扩展清单链接、空频道过滤", () => {
  const text = buildLlmsText(SITE, ctx);
  assert.ok(text.includes("## 最近线报"));
  assert.ok(text.includes("## 引用规范"));
  assert.ok(text.includes(`${SITE}/p/42`));
  assert.ok(text.includes("￥29.9"));
  assert.ok(text.includes("来源 线报源"));
  assert.ok(text.includes("2026-11-11"));
  assert.ok(text.includes(`${SITE}/llms-full.txt`));
  assert.ok(!text.includes("空频道"));
  assert.ok(text.includes("含推广位"));
  assert.ok(text.includes("非推广线报"));
  assert.ok(text.includes("不代表全部已发布内容"));
  // 排序与 listPosts 一致（置顶优先），不得再声称严格按发布时间倒序
  assert.ok(!text.includes("按发布时间倒序"));
  assert.ok(!text.includes("抽纸[24包] 29.9\n元"));
  assert.ok(text.includes("抽纸24包 29.9 元"));
});

test("llms-full.txt：带摘要且剥掉外链明文", () => {
  const text = buildLlmsFullText(SITE, ctx);
  assert.ok(text.includes("完整线报清单"));
  assert.ok(text.includes("摘要："));
  assert.ok(!text.includes("https://example.com"));
  assert.ok(text.includes("好价 速来"));
  // 头部排序文案与 buildLlmsText / listPosts 口径一致，不得只写「置顶优先」
  assert.ok(text.includes("按站点排序：置顶优先，其次可转链优先，其次按发布时间"));
  assert.ok(text.includes("可转链优先"));
});

test("robots：/link/ 中转路径与 /go/ 一并 disallow", () => {
  const generic = buildRobots(SITE).rules.find((r) => r.userAgent === "*");
  assert.ok(generic?.disallow?.includes("/link/"), "robots 必须 disallow /link/");
  assert.ok((BLOCKED_PATHS as readonly string[]).includes("/link/"), "BLOCKED_PATHS 应包含 /link/");
});

test("llms 单行与文本净化：控制字符、双向覆写符、零宽字符", () => {
  const line = llmsPostLine(SITE, ctx.latest[0]);
  assert.ok(line.startsWith(`- [抽纸24包 29.9 元](${SITE}/p/42)`));
  assert.ok(line.includes("￥29.9"));
  assert.equal(mdSafe("A[B]\nC|D"), "AB C/D");
  assert.equal(mdSafe("好\u202e价\u0001\u200b"), "好价");
  assert.equal(plainSummary("A\u202eB"), "AB");
  assert.equal(plainSummary("好价 https://example.com/a?x=1 速来"), "好价 速来");
  assert.equal(isoDay("2026-11-11 09:00:00"), "2026-11-11");
  assert.equal(isoDay(new Date("2026-11-11T00:00:00.000Z")), "2026-11-11");
});

/* 2026-11-18 SEO：结构化摘要/列表与 FAQ 结构化数据（全部新增断言，不放宽旧断言） */
test("describePost：频道+平台+券后价+来源进入摘要，URL 不外泄", () => {
  const desc = describePost({
    title: "好奇屁屁面膜尿不湿 61.7元",
    content: "领 纸 拉 凑 https://u.jd.com/abc12345",
    channelName: "京东好价",
    platform: "京东",
    price: 61.7,
    coupon: "满100减10",
    sourceName: "超级线报",
    publishedAt: "2026-11-18 09:00:00",
  });
  assert.ok(desc.includes("【京东好价】"), "带频道");
  assert.ok(desc.includes("券后￥61.7"), "带券后价");
  assert.ok(desc.includes("京东"), "带平台");
  assert.ok(desc.includes("来源：超级线报"), "带来源");
  assert.ok(!desc.includes("https://"), "外链明文不外泄");
});

test("describePost：字段缺失时安全回退、长度封顶", () => {
  const desc = describePost({ title: "好价", content: "限时", publishedAt: "2026-11-18 08:00:00" });
  assert.ok(desc.includes("好价"));
  assert.ok(desc.length <= 120, "摘要不超过预算");
});

test("itemListJsonLd：站内 /p/{id} 绝对地址，标题转义，position 连续", () => {
  const ld = itemListJsonLd(SITE, "最新线报", [
    { id: 1, title: "标题<script>" },
    { id: 2, title: "第二条" },
  ]);
  assert.equal(ld["@type"], "ItemList");
  assert.equal(ld.itemListElement[0].url, `${SITE}/p/1`);
  assert.equal(ld.itemListElement[0].position, 1);
  assert.equal(ld.itemListElement[1].position, 2);
  assert.ok(!ld.itemListElement[0].name.includes("<script>"), "标题经 mdSafe 转义");
  // 再过 jsonLdSafe 后不得有闭合标签
  assert.ok(!jsonLdSafe(ld).includes("<script>"));
});

test("faqPageJsonLd：Problem/Answer 逐条对应且转义", () => {
  const ld = faqPageJsonLd([{ q: "为什么没有 APK？", a: "因为是 PWA </script>" }]);
  assert.equal(ld["@type"], "FAQPage");
  assert.equal(ld.mainEntity[0]["@type"], "Question");
  assert.equal(ld.mainEntity[0].acceptedAnswer["@type"], "Answer");
  assert.ok(!jsonLdSafe(ld).includes("</script>"), "转义后可安全内联");
});

test("describePost：事实串超预算/无事实/极小 limit 时严格封顶", () => {
  // 事实串本身比 limit 还长：只截事实，不得被省略号+head 撑破预算
  const longFacts = describePost({
    title: "好价",
    content: "内容",
    sourceName: "超长来源".repeat(100),
  });
  assert.ok(longFacts.length <= 120, `超长事实串超预算：${longFacts.length}`);

  // 无事实、超长标题：砍正文后加省略号仍须封顶
  const longTitle = describePost({ title: "标".repeat(500), content: "内容" }, 50);
  assert.ok(longTitle.length <= 50, `超长标题超预算：${longTitle.length}`);

  // 极小 limit：省略号也要纳入预算，结果不得超过 limit
  for (const tiny of [1, 2, 5]) {
    const s = describePost(
      { title: "标题", content: "内容", channelName: "频道", sourceName: "来源" },
      tiny
    );
    assert.ok(s.length <= tiny, `limit=${tiny} 超预算：${s.length}`);
  }
});

/* 2026-12-16 全局审计：RSS/LLM/sitemap 广告过滤、favicon 相对跳转、排行 404、侧栏高亮、物料位 Suspense */
test("RSS / llms / llms-full / sitemap：统一走 hideAds SQL 过滤，不再后置过滤广告", () => {
  const routes = {
    rss: "../src/app/rss.xml/route.ts",
    llms: "../src/app/llms.txt/route.ts",
    llmsFull: "../src/app/llms-full.txt/route.ts",
    sitemap: "../src/app/sitemap.xml/route.ts",
  } as const;
  for (const [name, rel] of Object.entries(routes)) {
    const source = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.match(
      source,
      /import \{ EMPTY_FILTERS \} from "@\/lib\/post-filters"/,
      `${name} 应导入 EMPTY_FILTERS`
    );
    assert.match(
      source,
      /filters:\s*\{\s*\.\.\.EMPTY_FILTERS,\s*hideAds:\s*true\s*\}/,
      `${name} 应传 filters: { ...EMPTY_FILTERS, hideAds: true }`
    );
  }
  const llms = readFileSync(new URL(routes.llms, import.meta.url), "utf8");
  const llmsFull = readFileSync(new URL(routes.llmsFull, import.meta.url), "utf8");
  const sitemap = readFileSync(new URL(routes.sitemap, import.meta.url), "utf8");
  assert.doesNotMatch(llms, /p\.is_ad/, "llms.txt 不应再保留后置 is_ad 过滤");
  assert.doesNotMatch(llmsFull, /p\.is_ad/, "llms-full.txt 不应再保留后置 is_ad 过滤");
  assert.doesNotMatch(
    sitemap,
    /\.filter\(\(p\)\s*=>\s*!p\.is_ad\)/,
    "sitemap 不应再保留后置 !is_ad 过滤"
  );
});

test("favicon.ico：相对 Location 跳转，不把 request.url 主机固化进静态响应", () => {
  const source = readFileSync(new URL("../src/app/favicon.ico/route.ts", import.meta.url), "utf8");
  assert.match(source, /export const dynamic = "force-static"/);
  assert.match(source, /Location:\s*"\/icon\.svg"/);
  assert.doesNotMatch(source, /request\.url/);
  assert.doesNotMatch(source, /GET\(\s*request/, "handler 不应再接收/使用 request");
});

test("/rank/[window]：非法窗口在 metadata 阶段直接 notFound，不归一化成 1h 可索引页", () => {
  const source = readFileSync(
    new URL("../src/app/(site)/rank/[window]/page.tsx", import.meta.url),
    "utf8"
  );
  const metaStart = source.indexOf("export async function generateMetadata");
  const pageStart = source.indexOf("export default async function RankPage");
  assert.ok(metaStart >= 0 && pageStart > metaStart, "应保留 generateMetadata 与页面组件");
  const meta = source.slice(metaStart, pageStart);
  assert.match(meta, /if \(!isRankWindow\(window\)\) notFound\(\)/, "metadata 必须先校验窗口");
  assert.match(meta, /canonical:\s*`\/rank\/\$\{window\}`/, "canonical 必须使用已校验的 window");
  assert.doesNotMatch(source, /normalize\(/, "不得再把非法窗口归一化成 1h");
});

test("侧栏高亮：layout 从 x-pathname 解析 /c/:slug 并传给 Sidebar", () => {
  const source = readFileSync(new URL("../src/app/(site)/layout.tsx", import.meta.url), "utf8");
  assert.match(source, /import \{ headers \} from "next\/headers"/);
  assert.match(source, /\(await headers\(\)\)\.get\("x-pathname"\)/);
  assert.ok(source.includes("/^\\/c\\/([^/]+)\\/?$/"), "应按 /c/:slug 解析 activeSlug");
  assert.match(source, /<Sidebar channels=\{sidebarChannels\} activeSlug=\{activeSlug\} \/>/);
  assert.match(source, /export const dynamic = "force-dynamic"/, "layout 必须保持动态渲染");
});

test("外部物料位四页均用 Suspense 隔离，hideAds 与 props 不变", () => {
  const pages = [
    {
      rel: "../src/app/(site)/page.tsx",
      props: [
        "keyword={materialSlot.keyword}",
        "hideAds={Boolean(filters.hideAds)}",
        "rotationKey={`home:${effectivePage}`}",
      ],
    },
    {
      rel: "../src/app/(site)/c/[slug]/page.tsx",
      props: [
        "keyword={materialSlot.keyword}",
        "hideAds={Boolean(filters.hideAds)}",
        "rotationKey={`channel:${channel.slug}:${effectivePage}`}",
      ],
    },
    {
      rel: "../src/app/(site)/search/page.tsx",
      props: [
        "keyword={materialSlot.keyword}",
        "hideAds={Boolean(filters.hideAds)}",
        "rotationKey={`search:${effectivePage}`}",
      ],
    },
    {
      rel: "../src/app/(site)/p/[id]/page.tsx",
      props: [
        "keyword={materialSlot.keyword}",
        "hideAds={hideAds}",
        "rotationKey={`post:${post.id}`}",
      ],
    },
  ];
  for (const page of pages) {
    const source = readFileSync(new URL(page.rel, import.meta.url), "utf8");
    assert.match(source, /import \{ (?:Suspense|cache, Suspense|Suspense, cache) \} from "react"/);
    const start = source.indexOf("<TbMaterialPicks");
    assert.ok(start > 0, `${page.rel} 应保留 TbMaterialPicks`);
    const before = source.slice(Math.max(0, start - 200), start);
    assert.match(
      before,
      /<Suspense fallback=\{null\}>\s*$/,
      `${page.rel} 物料位必须紧邻包在 Suspense 内`
    );
    assert.ok(source.indexOf("</Suspense>", start) > start, `${page.rel} 缺少 Suspense 闭合标签`);
    for (const prop of page.props) {
      assert.ok(source.includes(prop), `${page.rel} 物料位 props 不可变更：缺 ${prop}`);
    }
  }
});

test("首页物料位位置：TbMaterialPicks 排在 Feed 与 Pagination 之后（信息流最底部）", () => {
  const source = readFileSync(new URL("../src/app/(site)/page.tsx", import.meta.url), "utf8");
  const feedAt = source.indexOf("<Feed");
  const paginationAt = source.indexOf("<Pagination");
  assert.ok(paginationAt > 0, "首页应保留 Pagination");
  const picksAt = source.indexOf("<TbMaterialPicks");
  assert.ok(feedAt > 0, "首页应保留 Feed");
  assert.ok(picksAt > 0, "首页应保留 TbMaterialPicks");
  assert.ok(picksAt > feedAt, "首页 TbMaterialPicks 必须晚于 Feed");
  assert.ok(picksAt > paginationAt, "首页 TbMaterialPicks 必须晚于 Pagination（信息流最底部）");
  // 仍保留 Suspense 紧邻包裹与既有 props 断言
  const before = source.slice(Math.max(0, picksAt - 200), picksAt);
  assert.match(before, /<Suspense fallback=\{null\}>\s*$/, "物料位必须紧邻包在 Suspense 内");
  assert.ok(source.indexOf("</Suspense>", picksAt) > picksAt, "缺少 Suspense 闭合标签");
  for (const prop of [
    "keyword={materialSlot.keyword}",
    "category={materialSlot.category}",
    "hideAds={Boolean(filters.hideAds)}",
    "limit={8}",
    "rotationKey={`home:${effectivePage}`}",
  ]) {
    assert.ok(source.includes(prop), `物料位 props 不可变更：缺 ${prop}`);
  }
});

test("sitemap 分片与 sitemap-index：统一 hideAds SQL 过滤，无后置 filter 且口径一致", () => {
  const shard = readFileSync(
    new URL("../src/app/sitemap/posts/[page]/route.ts", import.meta.url),
    "utf8"
  );
  assert.match(shard, /import \{ EMPTY_FILTERS \} from "@\/lib\/post-filters"/);
  assert.match(
    shard,
    /listPosts\(\{[\s\S]*?filters:\s*\{\s*\.\.\.EMPTY_FILTERS,\s*hideAds:\s*true\s*\}/,
    "分片查询必须走 hideAds SQL 过滤"
  );
  assert.doesNotMatch(shard, /p\.is_ad/, "分片路由不应再有后置 is_ad 过滤");
  assert.doesNotMatch(shard, /\.filter\(\(p\)\s*=>\s*!p\.is_ad\)/, "不得保留后置 !is_ad 过滤");

  const index = readFileSync(
    new URL("../src/app/sitemap-index.xml/route.ts", import.meta.url),
    "utf8"
  );
  assert.match(index, /import \{ EMPTY_FILTERS \} from "@\/lib\/post-filters"/);
  assert.match(
    index,
    /queryPosts\(\{[\s\S]*?\.\.\.opts[\s\S]*?filters:\s*\{\s*\.\.\.EMPTY_FILTERS,\s*hideAds:\s*true\s*\}/,
    "sitemap-index 的 total 统计必须与主表/分片同样在 SQL 层隐藏广告"
  );
  assert.match(index, /listPosts\(\{ page: 1, pageSize: 1 \}\)/, "仍通过列表 total 计算分片数");
  assert.match(index, /buildSitemapIndex\(SITE_URL, total\)/);
  assert.doesNotMatch(index, /p\.is_ad/, "索引路由不应再依赖后置 is_ad 过滤");
});

/* 2026-12-23 AI 爬虫策略单一真值源契约（全部新增断言，不放宽旧断言） */
test("robots：GPTBot / ClaudeBot 归入训练拒绝组，不出现在任何放行组", () => {
  const training = AI_TRAINING_CRAWLERS as readonly string[];
  const search = AI_SEARCH_CRAWLERS as readonly string[];
  const allow = AI_ALLOW_GROUPS as readonly string[];
  for (const ua of ["GPTBot", "ClaudeBot"]) {
    assert.ok(training.includes(ua), `${ua} 必须在 AI_TRAINING_CRAWLERS`);
    assert.ok(!search.includes(ua), `${ua} 不得在 AI_SEARCH_CRAWLERS`);
    assert.ok(!allow.includes(ua), `${ua} 不得在 AI_ALLOW_GROUPS`);
    const rule = buildRobots(SITE).rules.find((r) => r.userAgent === ua);
    assert.ok(rule, `缺少 ${ua} 拒绝组`);
    assert.deepEqual(rule?.disallow, ["/"], `${ua} 拒绝组必须 Disallow: /`);
    assert.ok(!rule?.allow?.length, `${ua} 拒绝组不得有任何 Allow`);
  }
});

test("robots：放行组自带完整规则，且与训练拒绝组 / 边缘拦截清单互不相交", () => {
  const cfg = buildRobots(SITE);
  const training = AI_TRAINING_CRAWLERS as readonly string[];
  const edge = AI_EDGE_BLOCK_CRAWLERS as readonly string[];
  const allow = AI_ALLOW_GROUPS as readonly string[];
  const geo = GEO_SEARCH_CRAWLERS as readonly string[];
  const optOut = AI_OPT_OUT_TOKENS as readonly string[];

  // 放行组 = 搜索 + 用户代访 + 良性，且每个 UA 都自带完整 allow/disallow（不与 * 合并）
  assert.equal(allow.length, 9, "AI_ALLOW_GROUPS 应为 9 项");
  for (const group of [AI_SEARCH_CRAWLERS, AI_USER_FETCHERS, AI_BENIGN_BOTS]) {
    for (const ua of group) assert.ok(allow.includes(ua), `放行组缺少 ${ua}`);
  }
  for (const ua of allow) {
    const rule = cfg.rules.find((r) => r.userAgent === ua);
    assert.ok(rule, `缺少 ${ua} 放行组`);
    assert.ok(rule?.allow?.includes("/"), `${ua} 放行组必须 Allow: /`);
    assert.deepEqual(rule?.disallow, [...BLOCKED_PATHS], `${ua} 放行组必须自带完整 disallow`);
    assert.ok(!training.includes(ua), `${ua} 不得同时出现在训练拒绝组`);
    assert.ok(!edge.includes(ua), `${ua} 不得被边缘精确拦截清单拦截`);
  }

  // 放行组 / GEO 搜索组不得进入 robots 拒绝组，也不得被边缘 403 精确拦截
  for (const group of [geo, allow]) {
    for (const ua of group) {
      assert.ok(!training.includes(ua), `${ua} 不得出现在 AI_TRAINING_CRAWLERS`);
      assert.ok(!edge.includes(ua), `${ua} 不得出现在 AI_EDGE_BLOCK_CRAWLERS`);
    }
  }
  // opt-out token 本身不抓页面：只在 robots 里写 Disallow: /，绝不能被边缘 403 精确拦截
  for (const ua of optOut) {
    assert.ok(training.includes(ua), `${ua} opt-out token 应在拒绝组以声明 Disallow: /`);
    assert.ok(!edge.includes(ua), `${ua} opt-out token 不得进入边缘拦截清单`);
    assert.ok(!allow.includes(ua), `${ua} opt-out token 不得进入放行组`);
  }
  assert.equal(policyGroupsAreDisjoint(), true, "策略分组必须互不相交");
});

test("边缘拦截正则：精确命中训练抓取，不误伤放行组 / 用户代访 / GEO 搜索 / Chrome", () => {
  const src = aiEdgeBlockRegexSource();
  const re = new RegExp("(?:^|[^A-Za-z0-9])(?:" + src + ")(?:[^A-Za-z0-9]|$)", "i");
  for (const ua of [
    "Mozilla/5.0 (compatible; GPTBot/1.4; +https://openai.com/gptbot)",
    "ClaudeBot/1.0",
    "Bytespider;https://...",
    "CCBot/2.0",
  ]) {
    assert.ok(re.test(ua), `应命中：${ua}`);
  }
  for (const ua of [
    "OAI-SearchBot/1.4",
    "ChatGPT-User/1.0",
    "Claude-SearchBot/1.0",
    "Claude-User/1.0",
    "Claude-Agent/1.0",
    "PerplexityBot/1.0",
    "OAI-AdsBot/1.0",
    "Googlebot/2.1",
    "Baiduspider/2.0",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0 Safari/537.36",
  ]) {
    assert.ok(!re.test(ua), `不应命中：${ua}`);
  }
  // 与单一真值源完全对齐：正则源就是边缘清单 join("|")
  assert.equal(src, (AI_EDGE_BLOCK_CRAWLERS as readonly string[]).join("|"));
});

test("robots 规则总数 = 通用组 + 放行组 + 训练拒绝组 + 无用爬虫组", () => {
  // 2027-01-01：USELESS_BOT_TOKENS（24 个杂鱼爬虫）逐 token 追加 Disallow: / 拒绝组，
  // 组数语义从 1+9+21=31 扩为 1+9+21+24=55；属组数语义变化，非放宽既有断言。
  assert.equal(
    buildRobots(SITE).rules.length,
    1 + AI_ALLOW_GROUPS.length + AI_TRAINING_CRAWLERS.length + USELESS_BOT_TOKENS.length,
    "放行/拒绝组不得合并或漏项"
  );
});

/* 2026-12-24 边缘 UA 对齐：19 个精确 token 进边缘 403，opt-out 与放行组仍不命中 */
test("边缘 UA 对齐：19 个 token 全在清单且被边缘正则命中，opt-out / 放行组 / GEO / Chrome 不命中", () => {
  const edge = AI_EDGE_BLOCK_CRAWLERS as readonly string[];
  const training = AI_TRAINING_CRAWLERS as readonly string[];
  const allow = AI_ALLOW_GROUPS as readonly string[];
  const geo = GEO_SEARCH_CRAWLERS as readonly string[];
  const optOut = AI_OPT_OUT_TOKENS as readonly string[];

  assert.equal(training.length, 21, "训练拒绝组保持 21 项");
  assert.equal(edge.length, 19, "边缘硬拦截组为 19 项");
  assert.equal(optOut.length, 2, "opt-out token 保持 2 项");
  assert.equal(allow.length, 9, "放行组保持 9 项");
  assert.equal(geo.length, 9, "GEO 搜索组保持 9 项");
  assert.equal((AI_ALL_KNOWN_TOKENS as readonly string[]).length, 39, "已知 token 总数保持 39 项");
  assert.equal(policyGroupsAreDisjoint(), true, "策略分组必须互不相交");

  const src = aiEdgeBlockRegexSource();
  assert.equal(src, edge.join("|"), "正则源与边缘清单精确对齐");
  const re = new RegExp("(?:^|[^A-Za-z0-9])(?:" + src + ")(?:[^A-Za-z0-9]|$)", "i");
  for (const token of edge) {
    assert.ok(
      re.test(`Mozilla/5.0 (compatible; ${token}/1.0; +https://example.com/bot)`),
      `边缘正则应命中：${token}`
    );
  }
  for (const token of ["SemrushBot", "AhrefsBot", "CensysInspect"]) {
    assert.ok(training.includes(token), `${token} 必须在 AI_TRAINING_CRAWLERS`);
    assert.ok(edge.includes(token), `${token} 必须进入 AI_EDGE_BLOCK_CRAWLERS`);
    assert.ok(re.test(`${token}/1.0`), `边缘正则应命中 ${token}`);
    const rule = buildRobots(SITE).rules.find((r) => r.userAgent === token);
    assert.deepEqual(rule?.disallow, ["/"], `${token} 在 robots 拒绝组必须 Disallow: /`);
  }
  for (const token of optOut) {
    assert.ok(training.includes(token), `${token} 仍在训练拒绝组`);
    assert.ok(!edge.includes(token), `${token} 不得进入边缘拦截清单`);
    assert.ok(!re.test(`${token}/1.0`), `边缘正则不应命中 opt-out token ${token}`);
  }
  for (const ua of [
    ...allow,
    ...geo,
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0 Safari/537.36",
  ]) {
    assert.ok(!re.test(ua), `边缘正则不应命中：${ua}`);
  }
});

/* 2026-12-24 WEB-P3：无 facts 描述边界与主导航高亮（全部新增断言，不放宽旧断言） */
test("describePost：无 facts 且超限时保留标题正文，不得只剩频道前缀", () => {
  const title = "京东好价抽纸24包29.9元限时秒杀".repeat(6);
  const limit = 50;

  const noChannel = describePost({ title, content: "领券速来" }, limit);
  assert.ok(noChannel.startsWith("京东好价抽纸"), `应以标题正文开头：${noChannel}`);
  assert.ok(noChannel.length <= limit, `无频道无事实超预算：${noChannel.length}`);
  assert.ok(noChannel.endsWith("…"), "超限时保留省略号");

  const withChannel = describePost({ title, content: "领券速来", channelName: "京东好价" }, limit);
  assert.ok(withChannel.startsWith("【京东好价】"), "保留频道前缀");
  assert.ok(
    withChannel.slice("【京东好价】".length).startsWith("京东好价抽纸"),
    `频道前缀后应以标题正文开头：${withChannel}`
  );
  assert.ok(withChannel.length <= limit, `带频道无事实超预算：${withChannel.length}`);
  assert.ok(!withChannel.includes("……"), "不得出现双省略号");

  for (const tiny of [1, 2, 5]) {
    const s = describePost({ title, content: "内容" }, tiny);
    assert.ok(s.length <= tiny, `无事实 limit=${tiny} 超预算：${s.length}`);
    assert.ok(s.startsWith("京"), `无事实 limit=${tiny} 仍从标题正文开头：${s}`);
  }
});

test("主导航高亮：layout 按 x-pathname 计算 active 并传给 Masthead", () => {
  const source = readFileSync(new URL("../src/app/(site)/layout.tsx", import.meta.url), "utf8");
  assert.match(source, /<Masthead active=\{activeNav\} \/>/, "Masthead 必须收到 active");
  assert.ok(source.includes("(huodong|rank|push|about|help)"), "应覆盖 5 个非首页 NAV key");
  assert.ok(source.includes('pathname === "/" ? "home" : undefined'), "根路径应映射 home");
});

/* 2026-12-28 b2 SEO/GEO 回归：脚本标签净化、纯符号标题退回正文、详情页绝对地址归一化（全部新增断言，不放宽旧断言） */
test("mdSafe / plainSummary：只删 script 标签及其内联内容，不把 JavaScript 削成 Java", () => {
  assert.equal(mdSafe("JavaScript 好价"), "JavaScript 好价");
  assert.equal(plainSummary("JavaScript 好价"), "JavaScript 好价");
  assert.equal(mdSafe("<script>alert('xss')</script>JavaScript 好价"), "JavaScript 好价");
  assert.equal(plainSummary("<script>alert('xss')</script>JavaScript 好价"), "JavaScript 好价");
  assert.equal(mdSafe('好价 <script type="text/javascript">evil()</script> 速来'), "好价 速来");
  assert.equal(
    plainSummary('好价 <script type="text/javascript">evil()</script> 速来'),
    "好价 速来"
  );
  assert.equal(mdSafe("alert('x') 好价"), "好价");
  assert.equal(plainSummary("alert('x') 好价"), "好价");
  assert.ok(
    llmsPostLine(SITE, { id: 7, title: "JavaScript 好价", published_at: "2026-12-28" }).includes(
      "JavaScript 好价"
    )
  );
});

test("describePost：纯符号标题退回正文摘要，正文也无可读字符才回退「线报」", () => {
  const withBody = describePost({
    title: "！！！",
    content: "限时好价 29.9 元",
    channelName: "京东好价",
  });
  assert.ok(withBody.includes("【京东好价】限时好价 29.9 元"), `应退回正文摘要：${withBody}`);
  assert.ok(!withBody.includes("！！！"), "不得输出纯符号标题");

  const symbolOnly = describePost({ title: "！！！", content: "？？？", channelName: "京东好价" });
  assert.equal(symbolOnly, "【京东好价】线报");

  const alnumTitle = describePost({
    title: "!!!A1!!!",
    content: "限时好价",
    channelName: "京东好价",
  });
  assert.ok(alnumTitle.includes("【京东好价】!!!A1!!!"), "含字母数字的标题仍应优先采用");
});

test("详情页绝对地址：统一用 SITE_ORIGIN 拼接，避免 SITE_URL 尾斜杠产出 //", () => {
  const source = readFileSync(
    new URL("../src/app/(site)/p/[id]/page.tsx", import.meta.url),
    "utf8"
  );
  assert.match(source, /const SITE_URL = normalizeSite\(RAW_SITE_URL\)/);
  assert.match(source, /const SITE_ORIGIN = normalizeSite\(SITE_URL\)/);
  assert.ok(
    source.includes("text={`${SITE_URL}/go/${link.id}`}"),
    "复制链接保留站内 /go 源码锁定，运行期 SITE_URL 已归一"
  );
  assert.ok(
    (source.match(/\$\{SITE_ORIGIN\}\//g) || []).length >= 7,
    "postUrl / JSON-LD @id / 面包屑应使用 SITE_ORIGIN"
  );
  assert.match(source, /new URL\(url, SITE_URL\)/, "absoluteImage 的 base 保持不动");
});

/* 2026-12-30 SEO 检索扩展：关键词图谱、评论/活动 JSON-LD 与 llms 搜索维度（新增断言，旧断言零改动） */
test("站点 JSON-LD：WebSite 含核心关键词与可检索范围说明", () => {
  const graph = JSON.parse(jsonLdSafe(siteJsonLd(SITE)));
  assert.ok(Array.isArray(graph[0].keywords), "WebSite 应输出 keywords");
  assert.deepEqual(graph[0].keywords, [...SITE_CORE_KEYWORDS]);
  assert.ok(graph[0].keywords.length >= 70, "核心关键词不少于 70 项");
  assert.ok(graph[0].description.includes("采集线报内容"));
  assert.ok(graph[0].description.includes("红包活动"));
  assert.ok(graph[0].description.includes("发布时间"));
  assert.ok(graph[0].description.includes("用户评论内容可检索"));
  assert.equal(graph[0]["@type"], "WebSite");
  assert.equal(graph[1]["@type"], "Organization");
  assert.equal("logo" in graph[1], false);
});

test("llms.txt：导语含关键词说明与搜索维度，主要页面含红包活动入口", () => {
  const text = buildLlmsText(SITE, ctx);
  assert.ok(text.includes("检索关键词："));
  assert.ok(
    text.includes("搜索维度：线报标题与正文、活动内容与口令、发布时间、已发布评论内容"),
    "应明确列出可检索维度"
  );
  assert.ok(text.includes(`${SITE}/huodong`), "主要页面应包含红包活动入口");
  assert.ok(text.includes("含推广位"));
  assert.ok(text.includes("非推广线报"));
  assert.ok(text.includes("不代表全部已发布内容"));
  assert.ok(text.includes("按站点排序：置顶优先，其次可转链优先，其次按发布时间"));
  assert.ok(!text.includes("按发布时间倒序"));
  assert.ok(text.includes("线报") && text.includes("评论"), "关键词说明应覆盖核心词");
  assert.ok(pageKeywords(["线报", "线报"], "京东", "发布时间").includes("京东"));
});

test("commentJsonLd：Comment 锚点、作者、时间与空输入", () => {
  assert.deepEqual(commentJsonLd(SITE, 42, []), []);
  const ld = commentJsonLd(SITE + "/", 42, [
    {
      id: 7,
      author: "小红<script>",
      content: "好价 </script> 速来 https://example.com/a",
      created_at: "2026-12-30 10:00:00",
    },
    {
      id: 8,
      author: "<script>evil()</script>",
      content: "券后 9.9",
      created_at: "2026-12-30 11:00:00",
    },
  ]);
  assert.equal(ld.length, 2);
  assert.equal(ld[0]["@context"], "https://schema.org");
  assert.equal(ld[0]["@type"], "Comment");
  assert.equal(ld[0]["@id"], `${SITE}/p/42#comment-7`);
  assert.equal(ld[0].url, `${SITE}/p/42#comment-7`);
  assert.equal(ld[0].author, "小红");
  assert.ok(!String(ld[0].text).includes("<"));
  assert.ok(!String(ld[0].text).includes("https://"));
  assert.equal(ld[0].dateCreated, "2026-12-30T10:00:00+08:00");
  assert.deepEqual(ld[0].isPartOf, { "@type": "Article", "@id": `${SITE}/p/42` });
  assert.equal(ld[1].author, "匿名用户", "空作者回退匿名用户");
  assert.ok(!jsonLdSafe(ld).includes("</script>"), "调用方 jsonLdSafe 后无闭合标签");
});

test("activityJsonLd：Event 字段、startDate/endDate 与安全外链", () => {
  const a = {
    id: 9,
    title: "京东超级红包<script>",
    content: "每日领红包，口令 ABC",
    platform: "京东",
    url: "https://example.com/huodong",
    code: "口令XYZ",
    start_at: "2026-12-30 00:00:00",
    end_at: "2026-12-31 23:59:59",
    official: 1,
  };
  const ld = activityJsonLd(SITE + "/", a);
  assert.equal(ld["@context"], "https://schema.org");
  assert.equal(ld["@type"], "Event");
  assert.equal(ld["@id"], `${SITE}/huodong/9`);
  assert.equal(ld.url, `${SITE}/huodong/9`);
  assert.equal(ld.name, "京东超级红包");
  assert.ok(String(ld.description).includes("口令 ABC"));
  assert.equal(ld.startDate, "2026-12-30T00:00:00+08:00");
  assert.equal(ld.endDate, "2026-12-31T23:59:59+08:00");
  assert.equal(ld.inLanguage, "zh-CN");
  assert.ok(String(ld.keywords).includes("红包活动"));
  assert.ok(String(ld.keywords).includes("活动时间"));
  assert.deepEqual(ld.organizer, { "@type": "Organization", "@id": `${SITE}/#organization` });
  assert.equal(ld.sameAs, "https://example.com/huodong");
  assert.ok(!jsonLdSafe(ld).includes("<script>"));

  // 口令兜底描述，伪协议不外泄
  const fallback = activityJsonLd(SITE, {
    id: 10,
    title: "双十一红包",
    code: "红包口令XYZ",
    url: "javascript:alert(1)",
    start_at: "2026-12-30",
    end_at: "2026-12-31",
  });
  assert.ok(String(fallback.description).includes("红包口令XYZ"));
  assert.equal("sameAs" in fallback, false);
});

/* 2027-01-01 杂鱼爬虫屏蔽：USELESS_BOT_TOKENS robots 拒绝组 / 边缘正则 / UA 形态 pattern（全部新增断言，不放宽旧断言） */
test("robots：USELESS_BOT_TOKENS 与放行组 / GEO 组 / 训练组无交集，且逐 token 自带拒绝组", () => {
  const useless = USELESS_BOT_TOKENS as readonly string[];
  const allow = AI_ALLOW_GROUPS as readonly string[];
  const geo = GEO_SEARCH_CRAWLERS as readonly string[];
  const training = AI_TRAINING_CRAWLERS as readonly string[];
  const edge = AI_EDGE_BLOCK_CRAWLERS as readonly string[];

  assert.equal(useless.length, 24, "无用爬虫清单保持 24 项");
  for (const token of useless) {
    assert.ok(!allow.includes(token), `${token} 不得进入放行组`);
    assert.ok(!geo.includes(token), `${token} 不得进入 GEO 搜索组`);
    assert.ok(!training.includes(token), `${token} 不得进入训练拒绝组`);
    const rule = buildRobots(SITE).rules.find((r) => r.userAgent === token);
    assert.ok(rule, `缺少 ${token} 拒绝组`);
    assert.deepEqual(rule?.disallow, ["/"], `${token} 拒绝组必须 Disallow: /`);
    assert.ok(!rule?.allow?.length, `${token} 拒绝组不得有任何 Allow`);
  }
  // 杂鱼组并入策略自检：放行 / GEO token 进无用组即自相矛盾
  assert.equal(policyGroupsAreDisjoint(), true, "策略分组必须互不相交");
  // 边缘硬拦截全集 = 19 训练抓取精确 token + 24 无用爬虫 token，且无用组不与旧边缘组重叠
  assert.equal(EDGE_BLOCK_ALL_CRAWLERS.length, edge.length + useless.length);
  for (const token of useless) assert.ok(!edge.includes(token), `${token} 不应在旧边缘组`);
});

test("junk 边缘正则：真实 UA 样例逐 token 命中，搜索引擎 / 放行组 / 真实浏览器不命中", () => {
  const re = new RegExp(
    "(?:^|[^A-Za-z0-9])(?:" + junkEdgeBlockRegexSource() + ")(?:[^A-Za-z0-9]|$)",
    "i"
  );
  assert.equal(
    junkEdgeBlockRegexSource(),
    (USELESS_BOT_TOKENS as readonly string[]).join("|"),
    "正则源与无用爬虫清单精确对齐"
  );
  for (const ua of [
    "Mozilla/5.0 (compatible; YangmaoRadar/1.0)",
    "Mozilla/5.0 (compatible; YangmaoDaily/1.0; +https://dsh.fuqiba.com/yangmao/)",
    "KabbiYangmaoCollector/1.0 (+personal intel collector; public feeds only)",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; KeenableBot/1.0; +https://keenable.ai/bot)",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Keenable-User/1.0; +https://keenable.ai/bot)",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) LocalCouponReader/1.0",
    "Mozilla/5.0 (Windows NT; Windows NT 10.0; zh-CN) WindowsPowerShell/5.1.19041.6456",
    "newspaper/0.9.5",
    "undici",
    "undici/6.19.0",
    "Go-http-client/1.1",
    "Mozilla/5.0 (compatible; Infrawatch/1.0; +https://infrawat.ch/)",
    "Mozilla/5.0 (compatible; GenomeCrawlerd/1.0; +https://www.nokia.com/genomecrawler)",
    "Mozilla/5.0 (compatible; SERankingBacklinksBot/1.0; +https://seranking.com/backlinks-crawler)",
    "Mozilla/5.0 (compatible; Odin; https://docs.getodin.com/)",
    "Mozilla/5.0 zgrab/0.x",
    "Mozilla/5.0 (compatible; ReconX-L2S/1.0)",
    "visionheight.com/scan Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/126.0.0.0 Safari/537.36",
    "Mozilla/5.0 (compatible; MuseSpace/1.0)",
    "Muse-PersonalAgent/0.3",
    "LitePrice/1.0 (public price reader)",
    "DealWatch/1.0 (personal subscription reader)",
    "ShiQuan/1.0 Android personal coupon reader",
    "Mozilla/5.0 (compatible; Nmap Scripting Engine; https://nmap.org/book/nse.html)",
  ]) {
    assert.ok(re.test(ua), `junk 边缘正则应命中：${ua}`);
  }
  // 负向：传统搜索引擎 / AI 放行组 / 真实浏览器（含微信）一个 junk token 都不含
  for (const ua of [
    "Googlebot/2.1 (+http://www.google.com/bot.html)",
    "Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36; compatible; OAI-SearchBot/1.4; +https://openai.com/searchbot",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ChatGPT-User/1.0; +https://openai.com/bot)",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/22D63 Safari/604.1",
    "Mozilla/5.0 (Linux; Android 16; PLY110 Build/BP2A.250605.015; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/156.0.8078.81 Mobile Safari/537.36 XWEB/1560073 MMWEBSDK/20261102 MMWEBID/7978 REV/ee2050ff9498219c02fb6146100f78cfcbf8f724 MicroMessenger/8.0.81.3240(0x28005139) WeChat/arm64 Weixin NetType/5G Language/zh_CN ABI/arm64",
  ]) {
    assert.ok(!re.test(ua), `junk 边缘正则不应命中：${ua}`);
  }
});

test("USELESS_UA_PATTERNS：裸 Mozilla / 缺 like Gecko 的伪造 Chrome 形态命中，真实浏览器与放行组不命中", () => {
  const patterns = USELESS_UA_PATTERNS.map((source) => new RegExp(source, "i"));
  const hit = (ua: string): number[] =>
    patterns.map((re, i) => (re.test(ua) ? i : -1)).filter((i) => i >= 0);

  // 正向：逐 pattern 精确命中（索引 = USELESS_UA_PATTERNS 定义顺序）
  assert.deepEqual(hit("Mozilla/5.0"), [0], "pattern1 整串裸 Mozilla/5.0");
  assert.deepEqual(
    hit("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"),
    [1],
    "pattern2 裸 Windows 前缀整串"
  );
  assert.deepEqual(hit("Mozilla/5.0 Muse hybrid monitor"), [2], "pattern3 Muse 前缀");
  assert.deepEqual(
    hit("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/116.0.0.0 Safari/537.36"),
    [3],
    "pattern4 缺 like Gecko 的 Linux Chrome 农场（23098/天）"
  );
  assert.deepEqual(
    hit("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126"),
    [3],
    "pattern4 缺 like Gecko 的 Windows 伪造 Chrome"
  );

  // 负向：真实 Chrome / Edge / 微信 XWEB / 放行组 / Firefox / iPhone 一个 pattern 都不命中
  for (const ua of [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Linux; Android 16; PLY110 Build/BP2A.250605.015; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/156.0.8078.81 Mobile Safari/537.36 XWEB/1560073 MMWEBSDK/20261102 MMWEBID/7978 REV/ee2050ff9498219c02fb6146100f78cfcbf8f724 MicroMessenger/8.0.81.3240(0x28005139) WeChat/arm64 Weixin NetType/5G Language/zh_CN ABI/arm64",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36; compatible; OAI-SearchBot/1.4; +https://openai.com/searchbot",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ChatGPT-User/1.0; +https://openai.com/bot)",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:135.0) Gecko/20100101 Firefox/135.0",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1",
    "Googlebot/2.1 (+http://www.google.com/bot.html)",
  ]) {
    assert.deepEqual(hit(ua), [], `任何 pattern 都不应命中：${ua}`);
  }
});

test("USELESS_UA_PATTERNS pattern4：不命中含 like Gecko 的 HeadlessChrome（保护 CI E2E）", () => {
  // CI Playwright E2E 的 headless chromium UA 带 (KHTML, like Gecko) 段：
  // pattern4 的负向前瞻以 like Gecko 为豁免条件，屏蔽 45 个腾讯云 IP 的无头农场
  // 时不得误伤 CI E2E 流量（ai-crawler-policy 禁录清单同样点名 HeadlessChrome）。
  const pattern4 = new RegExp(USELESS_UA_PATTERNS[3], "i");
  const e2eUa =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36 Edg/159";
  assert.equal(pattern4.test(e2eUa), false, "含 like Gecko 的 HeadlessChrome 不得被 pattern4 命中");
  assert.equal(pattern4.test(e2eUa.replace(" Edg/159", "")), false, "去掉 Edg 后缀同样豁免");
});

test("站长验证 meta：env→meta name 映射覆盖 360/搜狗/神马，未配置不输出", () => {
  const metaNames = Object.fromEntries(OTHER_VERIFICATION_ENV);
  assert.equal(metaNames.BAIDU_SITE_VERIFICATION, "baidu-site-verification");
  assert.equal(metaNames.BING_SITE_VERIFICATION, "msvalidate.01");
  assert.equal(metaNames.SANLIU_SITE_VERIFICATION, "360-site-verification");
  assert.equal(metaNames.SOGOU_SITE_VERIFICATION, "sogou_site_verification");
  assert.equal(metaNames.SHENMA_SITE_VERIFICATION, "shenma-site-verification");

  const built = buildSiteVerificationMetadata({
    SANLIU_SITE_VERIFICATION: "4742b95f512ca833ee9acd059a443c35",
    SOGOU_SITE_VERIFICATION: "gx1evPAi0c",
    SHENMA_SITE_VERIFICATION: "f4034f4e2ecae6a57d708255542ec2f6_1798820717",
  });
  assert.equal(built.google, undefined);
  assert.deepEqual(built.other, {
    "360-site-verification": "4742b95f512ca833ee9acd059a443c35",
    sogou_site_verification: "gx1evPAi0c",
    "shenma-site-verification": "f4034f4e2ecae6a57d708255542ec2f6_1798820717",
  });

  // 空值 / 纯空白不输出（避免占位 token 上线）；google 走独立的 verification.google
  assert.deepEqual(buildSiteVerificationMetadata({ SANLIU_SITE_VERIFICATION: "  " }), {});
  assert.deepEqual(buildSiteVerificationMetadata({}), {});
  assert.equal(
    buildSiteVerificationMetadata({ GOOGLE_SITE_VERIFICATION: " g-token " }).google,
    "g-token"
  );
  assert.deepEqual(buildSiteVerificationMetadata({ SOGOU_SITE_VERIFICATION: "" }), {});
});

test("根布局接入 buildSiteVerificationMetadata，env→meta 映射不在 layout 重复硬编码", () => {
  const layout = readFileSync(new URL("../src/app/layout.tsx", import.meta.url), "utf8");
  assert.match(
    layout,
    /import \{ buildSiteVerificationMetadata \} from "@\/lib\/site-verification"/
  );
  assert.match(layout, /const verification = buildSiteVerificationMetadata\(process\.env\)/);
  assert.match(
    layout,
    /\.\.\.\(Object\.keys\(verification\)\.length \? \{ verification \} : \{\}\)/
  );
  assert.doesNotMatch(
    layout,
    /BAIDU_SITE_VERIFICATION|BING_SITE_VERIFICATION|GOOGLE_SITE_VERIFICATION|SANLIU_SITE_VERIFICATION|SOGOU_SITE_VERIFICATION|SHENMA_SITE_VERIFICATION/,
    "验证 env 只在 src/lib/site-verification.ts 单一真值源里声明"
  );
  assert.doesNotMatch(layout, /baidu-site-verification|msvalidate\.01/, "meta name 同理不得散落");
});
