import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { LIST_POSTS_MAX_PAGE } from "../src/lib/paging.ts";
import {
  AI_SEARCH_CRAWLERS,
  AI_TRAINING_CRAWLERS,
  ALLOWED_API_PATHS,
  BLOCKED_PATHS,
  SITEMAP_MAX_EXTRA_PAGES,
  SITEMAP_PAGE_SIZE,
  SITE_FALLBACK,
  buildLlmsFullText,
  buildLlmsText,
  buildRobots,
  buildSitemapIndex,
  buildUrlset,
  describePost,
  faqPageJsonLd,
  isoDay,
  itemListJsonLd,
  jsonLdSafe,
  llmsPostLine,
  mdSafe,
  normalizeSite,
  plainSummary,
  sitemapDeclarations,
  sitemapExtraPages,
  sitemapPostPageOffset,
  siteJsonLd,
  xmlEscape,
} from "../src/lib/seo-geo.ts";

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
