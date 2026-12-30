import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

// src/ 内部相对 import 可能不带扩展名，按 tests/support/loader.mjs 契约注册解析钩子
register("./support/loader.mjs", import.meta.url);

import { SITE_CORE_KEYWORDS, describeActivity, pageKeywords } from "../src/lib/seo-keywords.ts";
import {
  activityJsonLd,
  commentJsonLd,
  isoStamp,
  jsonLdSafe,
  siteJsonLd,
} from "../src/lib/seo-geo.ts";

const SITE = "https://xianbaoju.com";

test("isoStamp：库内站点时间统一为带 +08:00 的 ISO 8601", () => {
  assert.equal(isoStamp("2026-12-30 10:00:00"), "2026-12-30T10:00:00+08:00");
  assert.equal(isoStamp("2026-12-30"), "2026-12-30T00:00:00+08:00");
  assert.equal(isoStamp(""), "");
  assert.equal(isoStamp(null), "");
});

test("SITE_CORE_KEYWORDS：数量不少于 70 且覆盖检索核心词", () => {
  assert.ok(SITE_CORE_KEYWORDS.length >= 70, `核心词数量不足：${SITE_CORE_KEYWORDS.length}`);
  assert.equal(new Set(SITE_CORE_KEYWORDS).size, SITE_CORE_KEYWORDS.length, "核心词不得重复");
  for (const word of ["线报", "羊毛", "优惠", "好价", "优惠券", "红包", "活动", "评论", "时间"]) {
    assert.ok(SITE_CORE_KEYWORDS.includes(word), `缺少核心词：${word}`);
  }
  assert.ok(SITE_CORE_KEYWORDS.every((w) => typeof w === "string" && w.trim().length > 0));
});

test("pageKeywords：去重、过滤空值并受上限约束", () => {
  const words = pageKeywords(
    ["线报", "羊毛", "优惠", "线报"],
    "京东",
    undefined,
    null,
    "发布时间",
    "京东",
    "评论内容"
  );
  assert.equal(new Set(words).size, words.length, "输出不得重复");
  assert.ok(!words.some((w) => !w || !w.trim()), "不得含空串");
  for (const expected of ["线报", "羊毛", "优惠", "京东", "发布时间", "评论内容"]) {
    assert.ok(words.includes(expected), `缺少关键词：${expected}`);
  }
  assert.ok(words.length <= 40, `关键词上限失控：${words.length}`);

  const many = pageKeywords(
    SITE_CORE_KEYWORDS,
    "京东",
    "淘宝",
    "拼多多",
    "红包活动",
    "活动口令",
    "活动时间",
    "评论内容",
    "发布时间"
  );
  assert.ok(many.length <= 40, `扩展后关键词上限失控：${many.length}`);
  assert.equal(new Set(many).size, many.length);
});

test("siteJsonLd：WebSite 携带完整关键词与可检索范围说明", () => {
  const graph = JSON.parse(jsonLdSafe(siteJsonLd(SITE)));
  assert.equal(graph[0]["@type"], "WebSite");
  assert.deepEqual(graph[0].keywords, [...SITE_CORE_KEYWORDS]);
  assert.ok(graph[0].description.includes("采集线报内容"));
  assert.ok(graph[0].description.includes("红包活动"));
  assert.ok(graph[0].description.includes("发布时间"));
  assert.ok(graph[0].description.includes("用户评论内容可检索"));
});

test("commentJsonLd：锚点、作者回退、时间与空输入", () => {
  assert.deepEqual(commentJsonLd(SITE, 42, []), []);
  const ld = commentJsonLd(SITE + "/", 42, [
    {
      id: 7,
      author: "小红<script>",
      content: "好价 </script> 速来 https://example.com/a",
      created_at: "2026-12-30 10:00:00",
    },
    { id: 8, author: "", content: "券后 9.9", created_at: "2026-12-30 11:00:00" },
  ]);
  assert.equal(ld.length, 2);
  assert.equal(ld[0]["@type"], "Comment");
  assert.equal(ld[0]["@id"], `${SITE}/p/42#comment-7`);
  assert.equal(ld[0].url, `${SITE}/p/42#comment-7`);
  assert.equal(ld[0].author, "小红");
  assert.ok(!String(ld[0].text).includes("<") && !String(ld[0].text).includes("https://"));
  assert.equal(ld[0].dateCreated, "2026-12-30T10:00:00+08:00");
  assert.deepEqual(ld[0].isPartOf, { "@type": "Article", "@id": `${SITE}/p/42` });
  assert.equal(ld[1].author, "匿名用户");
  assert.ok(!jsonLdSafe(ld).includes("</script>"));
});

test("activityJsonLd：Event 字段与 startDate/endDate", () => {
  const ld = activityJsonLd(SITE + "/", {
    id: 9,
    title: "京东超级红包<script>",
    content: "每日领红包，口令 ABC",
    platform: "京东",
    url: "https://example.com/huodong",
    code: "口令XYZ",
    start_at: "2026-12-30 00:00:00",
    end_at: "2026-12-31 23:59:59",
    official: 1,
  });
  assert.equal(ld["@type"], "Event");
  assert.equal(ld["@id"], `${SITE}/huodong/9`);
  assert.equal(ld.url, `${SITE}/huodong/9`);
  assert.equal(ld.name, "京东超级红包");
  assert.ok(String(ld.description).includes("口令 ABC"));
  assert.equal(ld.startDate, "2026-12-30T00:00:00+08:00");
  assert.equal(ld.endDate, "2026-12-31T23:59:59+08:00");
  assert.equal(ld.inLanguage, "zh-CN");
  assert.ok(String(ld.keywords).includes("红包活动"));
  assert.deepEqual(ld.organizer, { "@type": "Organization", "@id": `${SITE}/#organization` });
  assert.equal(ld.sameAs, "https://example.com/huodong");
  assert.ok(!jsonLdSafe(ld).includes("<script>"));

  const noExternal = activityJsonLd(SITE, {
    id: 10,
    title: "双十一红包",
    code: "口令XYZ",
    url: "javascript:alert(1)",
    start_at: "2026-12-30",
    end_at: "2026-12-31",
  });
  assert.ok(String(noExternal.description).includes("口令XYZ"));
  assert.equal("sameAs" in noExternal, false);
});

test("describeActivity：标题、平台、活动时间、口令与活动内容进入描述", () => {
  const desc = describeActivity({
    title: "京东超级红包",
    platform: "京东",
    code: "口令ABC123",
    start_at: "2026-12-30 00:00:00",
    end_at: "2026-12-31 23:59:59",
    content: "每日可领一次，叠加全品类券",
    official: 1,
  });
  assert.ok(desc.startsWith("京东超级红包"));
  assert.ok(desc.includes("京东平台"));
  assert.ok(desc.includes("官方活动"));
  assert.ok(desc.includes("活动时间：2026-12-30 至 2026-12-31"));
  assert.ok(desc.includes("活动口令：口令ABC123"));
  assert.ok(desc.includes("活动内容：每日可领一次"));
});

test("describeActivity：无 URL、净化控制字符，长度不超过 160", () => {
  const desc = describeActivity({
    title: "淘宝红包\u202e\u0001",
    platform: "淘宝",
    start_at: "2026-12-30",
    end_at: "2026-12-31",
    content: "领红包 https://example.com/a www.example.com/b <script>evil()</script> 速来",
  });
  assert.ok(desc.length <= 160, `描述超长：${desc.length}`);
  assert.ok(!desc.includes("https://"), "裸 URL 不外泄");
  assert.ok(!desc.includes("www.example.com"), "裸 www 域名不外泄");
  assert.ok(!desc.includes("<script>"));
  assert.ok(!desc.includes("\u202e") && !desc.includes("\u0001"));
  assert.ok(desc.includes("活动时间：2026-12-30 至 2026-12-31"));
  assert.equal(describeActivity({ title: "" }), "红包活动", "空输入回退站点主题词");

  const long = describeActivity({
    title: "红包".repeat(100),
    platform: "京东",
    code: "口令".repeat(50),
    start_at: "2026-12-30",
    end_at: "2026-12-31",
    content: "活动内容".repeat(100),
  });
  assert.ok(long.length <= 160, `超长输入未封顶：${long.length}`);
});
