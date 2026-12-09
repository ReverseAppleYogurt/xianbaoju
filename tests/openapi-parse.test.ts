import test from "node:test";
import assert from "node:assert/strict";

import {
  cnMinute,
  extractOpenapiAnchorHrefs,
  htmlToText,
  itemToRaw,
  normStamp,
  openapiUrl,
  planMinutes,
  shiftMinute,
} from "../src/lib/openapi-parse.ts";

test("openapi 解析：标题、稳定 URL、作者、上游时间、首图与图集", () => {
  const html =
    '<p>正文 <a href="https://u.jd.com/abc1234">购买</a></p>' +
    '<img src="https://wx1.sinaimg.cn/mw2000/a.jpg" />';
  const item = itemToRaw(
    {
      id: 2165158,
      title: "  维达抽纸 24 包  ",
      content: html,
      category: "妖娆本娆",
      platform: "京东",
      user: "妖娆本娆",
      created_at: "2026-11-09 16:46:01",
    },
    "https://example.com"
  );

  assert.ok(item);
  assert.equal(item.title, "维达抽纸 24 包");
  assert.equal(item.url, "https://example.com/post/2165158");
  assert.equal(item.author, "妖娆本娆");
  assert.equal(item.category, "妖娆本娆");
  assert.equal(item.platform, "京东");
  assert.equal(item.publishedAt, "2026-11-09 16:46:01");
  assert.equal(item.image, "https://wx1.sinaimg.cn/mw2000/a.jpg");
  assert.deepEqual(item.images, ["https://wx1.sinaimg.cn/mw2000/a.jpg"]);
  assert.ok((item.description ?? "").includes("https://u.jd.com/abc1234"));
  assert.ok(!(item.description ?? "").includes("<a"));
  assert.ok(!(item.description ?? "").includes("<img"));
});

test("openapi 转链输入：相对 /link/<id> 按来源页还原为绝对 URL，正文保持原样", () => {
  const html = '<p>好价 <a href="/link/2236625">网页链接</a></p>';
  const item = itemToRaw({ id: 2244390, title: "中转页测试", content: html }, "https://cjx8.com");

  assert.ok(item);
  assert.deepEqual(item.affiliateUrls, ["https://cjx8.com/link/2236625"]);
  assert.deepEqual(extractOpenapiAnchorHrefs(html, "https://cjx8.com"), [
    "https://cjx8.com/link/2236625",
  ]);
  // 正文仍只保留 href 明文，不把来源 origin 拼进去，FTS / 悬停预览语义不变。
  assert.ok((item.description ?? "").includes("/link/2236625"));
  assert.ok(!(item.description ?? "").includes("https://cjx8.com/link/2236625"));
});

test("openapi 解析：cjx8 的 douban-proxy 相对图还原为原始 https 图", () => {
  const inner = "https://img3.doubanio.com/view/group_topic/l/public/p753031599.webp";
  const html = `<p>正文</p><img src="/douban-proxy?sign=abc&ts=1&url=${encodeURIComponent(inner)}" />`;
  const item = itemToRaw(
    { id: 2166175, title: "rockfish 芭蕾鞋", content: html },
    "https://cjx8.com"
  );
  assert.ok(item);
  assert.equal(item.image, inner);
  assert.deepEqual(item.images, [inner]);
});

test("openapi 解析：代理参数里的非 https 地址不产出图", () => {
  const html = `<img src="/douban-proxy?url=${encodeURIComponent(
    "http://img3.doubanio.com/a.jpg"
  )}" />`;
  const item = itemToRaw({ id: 2166176, title: "测试", content: html }, "https://cjx8.com");
  assert.ok(item);
  assert.equal(item.image, undefined);
});

test("openapi 解析：空标题丢弃，无 id 不产出 URL", () => {
  assert.equal(itemToRaw({ title: "   " }, "https://example.com"), null);
  const item = itemToRaw({ title: "标题", content: "" }, "https://example.com");
  assert.ok(item);
  assert.equal(item.url, undefined);
  assert.equal(item.image, undefined);
  assert.equal(item.images, undefined);
});

test("openapi 时间归一化：兼容 ISO 与缺秒，非法返回 undefined", () => {
  assert.equal(normStamp("2026-11-09 16:46:01"), "2026-11-09 16:46:01");
  assert.equal(normStamp("2026-11-09T16:46:01"), "2026-11-09 16:46:01");
  assert.equal(normStamp("2026-11-09 16:46"), "2026-11-09 16:46:00");
  assert.equal(normStamp("2026/11/09 16:46:01"), undefined);
  assert.equal(normStamp(""), undefined);
});

test("openapi 分钟：固定 +08，跨小时/跨天正确", () => {
  assert.equal(cnMinute(Date.UTC(2026, 10, 9, 8, 46)), "202611091646");
  assert.equal(shiftMinute("202611091646", -1), "202611091645");
  assert.equal(shiftMinute("202611091600", -1), "202611091559");
  assert.equal(shiftMinute("202611092359", 1), "202611100000");
});

test("openapi 正文：锚点保留 URL 明文，图片标签不残留", () => {
  const text = htmlToText(
    '<div>看这个 <a href="https://u.jd.com/x1">点我</a><img src="https://x/a.jpg" /></div>'
  );
  assert.ok(text.includes("点我"));
  assert.ok(text.includes("https://u.jd.com/x1"));
  assert.ok(!text.includes("<"));
});

test("openapi 回补窗口：gap 大于上限时只前进连续前缀，不跳过最老未采分钟", () => {
  const minutes = planMinutes("202611092000", "202611092100", 20);
  assert.equal(minutes.length, 20);
  assert.equal(minutes[0], "202611092001");
  assert.equal(minutes.at(-1), "202611092020");
});

test("openapi 回补窗口：无游标或已追平只拉上一分钟", () => {
  assert.deepEqual(planMinutes("", "202611092100", 20), ["202611092100"]);
  assert.deepEqual(planMinutes("202611092100", "202611092100", 20), ["202611092100"]);
  assert.deepEqual(planMinutes("202611092059", "202611092100", 20), ["202611092100"]);
});

test("openapi 请求 URL：默认不带 category_id，配置后只保留数字项且不会被注入额外参数", () => {
  const api = "https://cjx8.com/openapi/post";
  const plain = new URL(openapiUrl(api, "T1", "202611121600"));
  assert.equal(plain.pathname, "/openapi/post");
  assert.equal(plain.searchParams.get("minute"), "202611121600");
  assert.equal(plain.searchParams.get("token"), "T1");
  assert.equal(plain.searchParams.get("category_id"), null);

  const only = new URL(openapiUrl(api, "T1", "202611121600", "17,11,20,7,19,22"));
  assert.equal(only.searchParams.get("category_id"), "17,11,20,7,19,22");

  const dirty = new URL(openapiUrl(api, "T1", "202611121600", " 17 , abc, 7 "));
  assert.equal(dirty.searchParams.get("category_id"), "17,7");

  const blank = new URL(openapiUrl(api, "T1", "202611121600", "   "));
  assert.equal(blank.searchParams.get("category_id"), null);

  const injected = new URL(openapiUrl(api, "T1", "202611121600", "1&token=evil"));
  assert.equal(injected.searchParams.get("category_id"), null);
  assert.deepEqual(injected.searchParams.getAll("token"), ["T1"]);
});
