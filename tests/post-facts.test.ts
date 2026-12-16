import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  buildPostFacts,
  postFactsJsonLd,
  postImageAlt,
  postMarkdown,
} from "../src/lib/post-facts.ts";
import { parsePostProxySegment } from "../src/lib/stat-collect.ts";

const root = process.cwd();
const sample = {
  id: 181270,
  title: "京东 %</script> 券后 29.9 元",
  content: "这是第一段。<script>alert(1)</script>\n\n第二段含 http://example.com/promo",
  channel_name: "好价",
  platform: "京东",
  price: 29.9,
  coupon: "满 50 减 10",
  source_name: "某来源",
  source_url: "https://example.com/item?id=1",
  published_at: "2026-11-24 10:20:30",
  images: [{ url: "https://img.example.com/a.jpg" }],
};

test("事实块：字段净化、价格口径与来源安全", () => {
  const facts = buildPostFacts(sample, "https://xianbaoju.com/");
  assert.equal(facts.schema_version, "1.0");
  assert.equal(facts.published_date, "2026-11-24");
  assert.doesNotMatch(facts.title, /<|script/);
  assert.equal(facts.price?.text, "券后价 ¥29.9");
  assert.equal(facts.price?.as_of, "2026-11-24");
  assert.equal(facts.links.canonical, "https://xianbaoju.com/p/181270");
  assert.equal(facts.links.markdown, "https://xianbaoju.com/p/181270.md");
  assert.equal(facts.links.facts, "https://xianbaoju.com/p/181270.facts.json");
  assert.equal(facts.source.url, "https://example.com/item?id=1");
  assert.equal(
    buildPostFacts({ ...sample, source_url: "javascript:alert(1)" }, "https://xianbaoju.com").source
      .url,
    null
  );
});

test("频道链接：优先用 channel_slug 生成 /c/<slug>，缺 slug 时回退频道名编码", () => {
  const withSlug = buildPostFacts(
    { ...sample, channel_slug: "jd-deals" },
    "https://xianbaoju.com/"
  );
  assert.equal(withSlug.channel?.name, "好价");
  assert.equal(withSlug.channel?.url, "https://xianbaoju.com/c/jd-deals");

  const fallback = buildPostFacts(sample, "https://xianbaoju.com");
  assert.equal(
    fallback.channel?.url,
    `https://xianbaoju.com/c/${encodeURIComponent("好价")}`,
    "缺 channel_slug 时保持旧 name 编码回退"
  );

  const unsafe = buildPostFacts(
    { ...sample, channel_slug: "bad slug/../<script>" },
    "https://xianbaoju.com"
  );
  assert.ok(unsafe.channel?.url.startsWith("https://xianbaoju.com/c/"));
  assert.ok(!unsafe.channel?.url.includes("<script>"));
  assert.ok(!unsafe.channel?.url.includes("script"));
});

test("Markdown：包含稳定入口与事实，不输出 HTML/站内跳转", () => {
  const facts = buildPostFacts(sample, "https://xianbaoju.com");
  const md = postMarkdown(facts, sample.content);
  assert.match(md, /^# /);
  assert.match(md, /标准链接: <https:\/\/xianbaoju\.com\/p\/181270>/);
  assert.match(md, /事实 JSON: <https:\/\/xianbaoju\.com\/p\/181270\.facts\.json>/);
  assert.match(md, /发布时间: 2026-11-24/);
  assert.match(md, /券后价 ¥29\.9/);
  assert.match(md, /!\[.+\]\(<https:\/\/img\.example\.com\/a\.jpg>\)/);
  assert.doesNotMatch(md, /<script|alert\(1\)|href="\/go\//);
});

test("JSON-LD 仍是 Article：无 offers/brand，保留 isBasedOn", () => {
  const facts = buildPostFacts(sample, "https://xianbaoju.com");
  const [article] = postFactsJsonLd(facts);
  assert.equal(article["@type"], "Article");
  assert.equal(article["@id"], "https://xianbaoju.com/p/181270#article");
  assert.equal(article.datePublished, "2026-11-24");
  assert.equal(article.isBasedOn, "https://example.com/item?id=1");
  assert.ok(!("offers" in article));
  assert.ok(!("brand" in article));
});

test("图片 alt：标题主体 + 配图序号 + 平台，长度受控", () => {
  const alt = postImageAlt("京东超级好价".repeat(30), 2, 5, "京东");
  assert.match(alt, /配图 2\/5/);
  assert.match(alt, /京东$/);
  assert.ok(alt.length <= 160);
  assert.equal(postImageAlt("", 1, 1), "线报 · 配图 1/1");
});

test("proxy 后缀解析：.md/.facts.json 通过，非法后缀仍拒绝", () => {
  assert.equal(parsePostProxySegment("123"), "123");
  assert.equal(parsePostProxySegment("123.md"), "123");
  assert.equal(parsePostProxySegment("123.facts.json"), "123");
  assert.equal(parsePostProxySegment("123.json"), null);
  assert.equal(parsePostProxySegment("999999999.md"), "999999999");
});

test("机器副本路由与 llms 入口已接线", () => {
  const mdRoute = fs.readFileSync(path.join(root, "src/app/(site)/p/[id].md/route.ts"), "utf8");
  const factsRoute = fs.readFileSync(
    path.join(root, "src/app/(site)/p/[id].facts.json/route.ts"),
    "utf8"
  );
  const indexRoute = fs.readFileSync(path.join(root, "src/app/facts.json/route.ts"), "utf8");
  const seo = fs.readFileSync(path.join(root, "src/lib/seo-geo.ts"), "utf8");
  const proxy = fs.readFileSync(path.join(root, "src/proxy.ts"), "utf8");
  assert.match(mdRoute, /text\/markdown; charset=utf-8/);
  assert.match(mdRoute, /X-Robots-Tag.*noindex/);
  assert.match(factsRoute, /application\/json; charset=utf-8/);
  assert.match(indexRoute, /FACTS_LIMIT = 200/);
  assert.match(seo, /facts\.json/);
  assert.match(seo, /p\/{id}\.md/);
  assert.match(proxy, /parsePostProxySegment\(matched\[1\]\)/);
});
