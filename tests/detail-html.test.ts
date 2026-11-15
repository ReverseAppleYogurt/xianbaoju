/**
 * 详情页正文解析回归：外链明文、站内跳转丢弃、代理图解包、标题长度分层。
 *
 * 对应用户反馈的「线上帖子缺图、缺链接、标题被截断」：
 * 采集侧必须把 <a href> 的地址以明文带进正文，否则 pickShopLink / 转链都拿不到 URL。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./support/loader.mjs", import.meta.url);

// 必须动态 import：静态 import 会被提升到 register() 之前，扩展名解析钩子还没生效
const { detailHtmlToText, detailSelectorFor } = await import("../src/lib/detail-html.ts");
const { extractStorableImages, resolveProxiedImage } = await import("../src/lib/post-images.ts");
const { rewriteTitle, ruleTitle, shortenTitle } = await import("../src/lib/ai.ts");

// 标题用例走规则版，避免环境里有 AI_API_KEY 时真的去请求模型
process.env.AI_API_KEY = "";

test("详情正文：外链保留「锚文本 + 绝对地址」", () => {
  const html = `先领6折补萜卷 <br /><a rel="nofollow" href="https://coupon.m.jd.com/coupons/show.action?linkKey=ABC">网页链接</a> <br />SIINSIIN服饰合集`;
  const text = detailHtmlToText(html, "https://cjx8.com/post/2173191");
  assert.ok(text.includes("https://coupon.m.jd.com/coupons/show.action?linkKey=ABC"));
  assert.ok(text.includes("网页链接"));
  assert.ok(text.includes("SIINSIIN服饰合集"));
  assert.ok(!text.includes("<a"), "标签必须被剥掉，只留明文");
});

test("详情正文：同源站内跳转只留锚文本（不给对标站死链/导流）", () => {
  const html = `<a href="/link/2152196">SIINSIIN【专享】打底裤</a><br /><a href="/post/1">站内推荐</a>`;
  const text = detailHtmlToText(html, "https://cjx8.com/post/2173191");
  assert.ok(text.includes("SIINSIIN【专享】打底裤"));
  assert.ok(!text.includes("/link/"), "robots 禁 /link/，正文里也不该出现该出口");
  assert.ok(!text.includes("/post/1"));
});

test("详情正文：<br> 与块级元素保留分段，不把多段粘成一行", () => {
  const text = detailHtmlToText(
    "<div>第一段</div><div>第二段</div><br>第三段",
    "https://example.com/p/1"
  );
  const lines = text.split("\n").filter(Boolean);
  assert.ok(lines.includes("第一段"), `实际：${JSON.stringify(text)}`);
  assert.ok(lines.includes("第二段"), `实际：${JSON.stringify(text)}`);
  assert.ok(lines.includes("第三段"), `实际：${JSON.stringify(text)}`);
});

test("详情正文：脚本/样式不进入正文", () => {
  const text = detailHtmlToText(
    `<div>正文内容</div><script>window.xbCmt=1</script><style>.a{color:red}</style>`,
    "https://example.com/p/1"
  );
  assert.ok(text.includes("正文内容"));
  assert.ok(!text.includes("window.xbCmt"));
  assert.ok(!text.includes("color:red"));
});

test("代理图：sogoucdn 解包成内层 https 原图，内层 http 直接丢弃", () => {
  const proxy =
    "https://img01.sogoucdn.com/v2/thumb/retype_exclude_gif/ext/auto/q/95/?appid=122&url=https%3A%2F%2Fwx3.sinaimg.cn%2Fmw2000%2F955f8e30gy1.jpg";
  assert.equal(
    resolveProxiedImage(proxy, "https://cjx8.com/post/2173191"),
    "https://wx3.sinaimg.cn/mw2000/955f8e30gy1.jpg"
  );
  // 内层是 http（该图床不支持 https）：退回外层 https 代理地址，而不是整张丢图
  assert.equal(
    resolveProxiedImage(
      "https://img01.sogoucdn.com/x?url=http%3A%2F%2Fimg.zuanke8.cn%2F1.jpg",
      "https://cjx8.com/post/1"
    ),
    "https://img01.sogoucdn.com/x?url=http%3A%2F%2Fimg.zuanke8.cn%2F1.jpg"
  );
  // 已经是代理域名但内层参数缺失：按无图处理，不能把会过期的缩略图当原图
  assert.equal(
    resolveProxiedImage("https://img01.sogoucdn.com/v2/thumb/abc", "https://cjx8.com/post/1"),
    null
  );
  assert.equal(
    resolveProxiedImage("https://wx3.sinaimg.cn/mw2000/1.jpg", "https://cjx8.com/post/1"),
    undefined,
    "普通图原样返回 undefined，由调用方决定"
  );
});

test("采集图集：sogoucdn 代理图落库的是原图地址而不是会过期的缩略图", () => {
  const html = `<img src="https://img01.sogoucdn.com/v2/thumb/?appid=122&url=https%3A%2F%2Fwx3.sinaimg.cn%2Fmw2000%2F955f8e30gy1.jpg" alt="a.jpg">`;
  const out = extractStorableImages(html, "https://cjx8.com/post/2173191");
  assert.deepEqual(out, ["https://wx3.sinaimg.cn/mw2000/955f8e30gy1.jpg"]);
});

test("标题：入库保留完整标题，去重仍按 30 字短标题", async () => {
  const raw = "SIINSIIN服饰合集39.9元起，微压瘦腿袜69.9元，鲨鱼裤79.3元，暖皮阔腿裤";
  const full = await rewriteTitle(raw, "", 120);
  assert.equal(full.title, raw, "入库标题不该再被压到 30 字");

  const short = shortenTitle(full.title);
  assert.equal([...short].length, 31, "30 个码点 + 省略号");
  assert.ok(short.endsWith("…"));

  // 默认口径不变：tests/lib.test.ts 的「<= 31」断言依赖这条
  assert.ok([...ruleTitle(raw)].length <= 31);
  assert.ok([...shortenTitle(raw)].length <= 31);
});

test("详情正文：达到上限时按空白回退，不留下半截 URL", () => {
  const html = `<div>${"活动说明 ".repeat(12)} 网页链接 https://coupon.m.jd.com/x?linkKey=ABC</div>`;
  const text = detailHtmlToText(html, "https://example.com/p/1", { maxChars: 90 });
  assert.ok(text.length > 0, "不能把正文清空");
  assert.ok(!text.includes("https://"), `URL 被切断会变成死链：${JSON.stringify(text)}`);
});

test("代理图：内层地址未编码时也不被 & 截断", () => {
  const raw =
    "https://img01.sogoucdn.com/v2/thumb/?url=https://wx3.sinaimg.cn/mw2000/a.jpg?a=1&b=2";
  const out = resolveProxiedImage(raw, "https://cjx8.com/post/1");
  assert.ok(out?.endsWith("a=1&b=2"), `内层 query 不该丢：${out}`);
});

test("详情容器：外链原站时按 host 换选择器，未命中退回源配置", () => {
  // 线报酷「值得买」栏目条目直接外链 smzdm，用 .article-content 永远取不到正文
  assert.equal(detailSelectorFor("https://www.smzdm.com/p/1/", ".article-content"), ".txt-detail");
  assert.equal(
    detailSelectorFor("https://post.smzdm.com/p/x/", ".article-content"),
    ".article-content"
  );
  // 线报酷自己的详情页不受影响
  assert.equal(
    detailSelectorFor("https://news.ixbk.net/weibo/1.html", ".article-content"),
    ".article-content"
  );
  // 非法/空地址不能抛错
  assert.equal(detailSelectorFor("", ".article-content"), ".article-content");
  assert.equal(detailSelectorFor(undefined, ".fallback"), ".fallback");
  assert.equal(detailSelectorFor("not-a-url", ".fallback"), ".fallback");
  // 精确匹配 host：仿冒域名不得命中
  assert.equal(
    detailSelectorFor("https://smzdm.com.evil.test/p/1/", ".article-content"),
    ".article-content"
  );
});
