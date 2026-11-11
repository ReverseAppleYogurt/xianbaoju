import test from "node:test";
import assert from "node:assert/strict";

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
  isoDay,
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

test("站点地址规范化：去尾斜杠、拒绝非 http(s)", () => {
  assert.equal(normalizeSite(`${SITE}/`), SITE);
  assert.equal(normalizeSite("ftp://example.com"), SITE_FALLBACK);
  assert.deepEqual(sitemapDeclarations(SITE), [`${SITE}/sitemap.xml`, `${SITE}/sitemap-index.xml`]);
});

test("robots：通用与 AI 搜索爬虫放行，训练型爬虫拒绝", () => {
  const cfg = buildRobots(SITE);
  assert.equal(cfg.host, SITE);
  assert.deepEqual(cfg.sitemap, sitemapDeclarations(SITE));

  const generic = cfg.rules.find((r) => r.userAgent === "*");
  assert.ok(generic);
  assert.deepEqual(generic?.disallow, [...BLOCKED_PATHS]);
  assert.ok(generic?.allow?.includes("/go/") === false);
  for (const p of ALLOWED_API_PATHS) assert.ok(generic?.allow?.includes(p), `Allow 缺失 ${p}`);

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

test("sitemap 分片：边界、偏移与规范上限", () => {
  assert.equal(sitemapExtraPages(0), 0);
  assert.equal(sitemapExtraPages(SITEMAP_PAGE_SIZE), 0);
  assert.equal(sitemapExtraPages(SITEMAP_PAGE_SIZE + 1), 1);
  assert.equal(sitemapExtraPages(29329), 5);
  assert.equal(sitemapExtraPages(1e9), SITEMAP_MAX_EXTRA_PAGES);
  assert.equal(sitemapPostPageOffset(1), SITEMAP_PAGE_SIZE);
  assert.equal(sitemapPostPageOffset(2), SITEMAP_PAGE_SIZE * 2);
});

test("sitemap index：只声明存在的分片", () => {
  const xml = buildSitemapIndex(SITE, 29329, "2026-11-11");
  assert.ok(xml.startsWith("<?xml"));
  assert.ok(xml.includes("<sitemapindex"));
  assert.ok(xml.includes(`${SITE}/sitemap.xml`));
  assert.ok(xml.includes(`${SITE}/sitemap/posts/5`));
  assert.ok(!xml.includes("/sitemap/posts/6"));
  assert.ok(xml.includes("<lastmod>2026-11-11</lastmod>"));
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
});

test("JSON-LD：转义 XSS 与 U+2028/2029", () => {
  const out = jsonLdSafe({ t: "</script>\u2028\u2029" });
  assert.ok(!out.includes("</script>"));
  assert.ok(out.includes("\\u003c/script>"));
  assert.ok(out.includes("\\u2028"));
  assert.ok(out.includes("\\u2029"));
});

test("站点实体图谱：WebSite + SearchAction + Organization 互链", () => {
  const graph = JSON.parse(jsonLdSafe(siteJsonLd(SITE)));
  assert.equal(graph[0]["@type"], "WebSite");
  assert.equal(graph[0].potentialAction["@type"], "SearchAction");
  assert.ok(graph[0].potentialAction.target.urlTemplate.includes("q={search_term_string}"));
  assert.equal(graph[1]["@type"], "Organization");
  assert.equal(graph[0].publisher["@id"], graph[1]["@id"]);
});

test("llms.txt：可引用事实、引用规范、扩展清单链接、空频道过滤", () => {
  const text = buildLlmsText(SITE, ctx);
  assert.ok(text.includes("## 最新线报"));
  assert.ok(text.includes("## 引用规范"));
  assert.ok(text.includes(`${SITE}/p/42`));
  assert.ok(text.includes("￥29.9"));
  assert.ok(text.includes("来源 线报源"));
  assert.ok(text.includes("2026-11-11"));
  assert.ok(text.includes(`${SITE}/llms-full.txt`));
  assert.ok(!text.includes("空频道"));
  assert.ok(!text.includes("抽纸[24包] 29.9\n元"));
  assert.ok(text.includes("抽纸24包 29.9 元"));
});

test("llms-full.txt：带摘要且剥掉外链明文", () => {
  const text = buildLlmsFullText(SITE, ctx);
  assert.ok(text.includes("完整线报清单"));
  assert.ok(text.includes("摘要："));
  assert.ok(!text.includes("https://example.com"));
  assert.ok(text.includes("好价 速来"));
});

test("llms 单行与文本净化", () => {
  const line = llmsPostLine(SITE, ctx.latest[0]);
  assert.ok(line.startsWith(`- [抽纸24包 29.9 元](${SITE}/p/42)`));
  assert.ok(line.includes("￥29.9"));
  assert.equal(mdSafe("A[B]\nC|D"), "AB C/D");
  assert.equal(plainSummary("好价 https://example.com/a?x=1 速来"), "好价 速来");
  assert.equal(isoDay("2026-11-11 09:00:00"), "2026-11-11");
  assert.equal(isoDay(new Date("2026-11-11T00:00:00.000Z")), "2026-11-11");
});
