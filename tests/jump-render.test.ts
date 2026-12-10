/** 详情页正文的 /jump 渲染覆盖：有 postId 时各平台统一中转，无 postId 时维持原行为。 */
import test from "node:test";
import assert from "node:assert/strict";

import { renderContent } from "../src/lib/html.ts";

const POST_ID = 77;

function jumpHref(url: string): string {
  return `href="/jump?u=${encodeURIComponent(url)}&amp;p=${POST_ID}"`;
}

test("renderContent：详情页的淘宝 tb.cn / s.click / uland 链接都走 /jump", () => {
  const urls = [
    "https://m.tb.cn/h.jQc8iSU",
    "https://tb.cn/h.short",
    "https://s.click.taobao.com/t?union_lens=abc123",
    "https://uland.taobao.com/coupon/edetail?activityId=abc",
  ];
  const out = renderContent(urls.join("\n"), POST_ID);
  for (const url of urls) {
    assert.ok(out.includes(jumpHref(url)), `未走 /jump：${url}`);
    assert.ok(!out.includes(`href="${url.replace(/&/g, "&amp;")}"`), `仍直连原链：${url}`);
  }
  assert.ok(out.includes('target="_blank"'));
  assert.ok(out.includes('rel="nofollow noopener noreferrer"'));
});

test("renderContent：详情页的拼多多 yangkeduo / item.jd.com 直链都走 /jump", () => {
  const urls = [
    "https://mobile.yangkeduo.com/goods.html?goods_id=123",
    "https://www.pinduoduo.com/goods.html?goods_id=456",
    "https://item.jd.com/100012043978.html",
  ];
  const out = renderContent(urls.join("\n"), POST_ID);
  for (const url of urls) {
    assert.ok(out.includes(jumpHref(url)), `未走 /jump：${url}`);
    assert.ok(!out.includes(`href="${url.replace(/&/g, "&amp;")}"`), `仍直连原链：${url}`);
  }
});

test("renderContent：长联盟链走 /jump 后仍用平台短标签，完整原链放 title", () => {
  const longUrl = `https://s.click.taobao.com/t?union_lens=${"a".repeat(200)}`;
  const out = renderContent(`领券${longUrl}结束`, POST_ID);
  assert.ok(out.includes(jumpHref(longUrl)));
  assert.ok(out.includes(`title="${longUrl}"`));
  assert.ok(out.includes(">前往淘宝 · 打开链接</a>"));
  assert.ok(!out.includes(`>${longUrl}</a>`));
});

test("renderContent：非白名单域名即使带 postId 也不生成 <a>", () => {
  const out = renderContent("https://evil.example.com/x", POST_ID);
  assert.ok(!out.includes("<a "));
  assert.ok(out.includes("https://evil.example.com/x"));
});

test("renderContent：无 postId 的上下文保持原有直连行为（活动页等）", () => {
  const out = renderContent("https://m.tb.cn/h.jQc8iSU");
  assert.ok(out.includes('href="https://m.tb.cn/h.jQc8iSU"'));
  assert.ok(!out.includes("/jump?"));
});

test("renderContent：详情页的淘宝/天猫商品直链与 m.jd.com / jingfen.m.jd.com 都走 /jump", () => {
  const urls = [
    "https://item.taobao.com/item.htm?id=123456789",
    "https://detail.tmall.com/item.htm?id=987654321",
    "https://www.tmall.hk/item.htm?id=555666",
    "https://h5.tb.cn/h.short",
    "https://m.jd.com/product/100012043978.html",
    "https://jingfen.m.jd.com/detail/100012043978.html",
  ];
  const out = renderContent(urls.join("\n"), POST_ID);
  for (const url of urls) {
    assert.ok(out.includes(jumpHref(url)), `未走 /jump：${url}`);
    assert.ok(!out.includes(`href="${url.replace(/&/g, "&amp;")}"`), `仍直连原链：${url}`);
  }
});

test("renderContent：无 postId 时新增的淘宝/天猫/京东直链仍直连（回归）", () => {
  const urls = [
    "https://item.taobao.com/item.htm?id=123456789",
    "https://detail.tmall.com/item.htm?id=987654321",
    "https://www.tmall.hk/item.htm?id=555666",
    "https://m.jd.com/product/100012043978.html",
  ];
  const out = renderContent(urls.join("\n"));
  for (const url of urls) {
    assert.ok(out.includes(`href="${url.replace(/&/g, "&amp;")}"`), `未保持直连：${url}`);
  }
  assert.ok(!out.includes("/jump?"));
});

test("renderContent：opts=false 且无 postId 时京东真短链直连原链（活动页口径）", () => {
  const url = "https://u.jd.com/e6TwUtB";
  const out = renderContent(`好价 ${url} 速冲`, undefined, { jumpJdShortWithoutPost: false });
  assert.ok(out.includes(`href="${url}"`));
  assert.ok(!out.includes("/jump?"), "无帖子上下文的 /jump 假中转必须去掉");
});

test("renderContent：默认调用仍把京东短链写进 /jump（既有断言不回归）", () => {
  const url = "https://u.jd.com/e6TwUtB";
  const out = renderContent(`好价 ${url} 速冲`);
  assert.ok(out.includes(`href="/jump?u=${encodeURIComponent(url)}"`));
  assert.ok(!out.includes(`href="${url}"`));
});

test("renderContent：opts=false 即使误传 activity.id 也不生成带 p 的假中转", () => {
  const url = "https://u.jd.com/e6TwUtB";
  const out = renderContent(`好价 ${url} 速冲`, 4242, { jumpJdShortWithoutPost: false });
  assert.ok(out.includes(`href="${url}"`));
  assert.ok(!out.includes("/jump?"));
  assert.ok(!out.includes("p=4242"));
});

test("renderContent：短链尾部的 @ 不进 href（正文提及符），@ 留在链接外", () => {
  // 线上复现：正文 `https://u.jd.com/mgj0y5t@` 被整体当 URL，/jump 302 到带 @ 的错链，
  // 用户落到京东首页。尾部 @ 必须剥离，否则 href 里出现 mgj0y5t%40。
  const token = "https://u.jd.com/mgj0y5t";
  const expected = `href="/jump?u=${encodeURIComponent(token)}&amp;p=12345"`;
  const out = renderContent("好价 https://u.jd.com/mgj0y5t@ 速冲", 12345);
  assert.ok(out.includes(expected), `href 应指向不带 @ 的短链：${out}`);
  assert.ok(out.includes(`>${token}</a>`), "锚文本必须是短链本体");
  assert.ok(!out.includes("%40"), "href 里不能出现编码后的 @");
});

test("renderContent：短链紧贴 @昵称 时只链接 token，@昵称 留在链接外", () => {
  const out = renderContent("https://u.jd.com/mgj0y5t@张三", 12345);
  const token = "https://u.jd.com/mgj0y5t";
  assert.ok(out.includes(`href="/jump?u=${encodeURIComponent(token)}&amp;p=12345"`));
  // segmentContent 会在链接后断行，所以锚点后紧跟 `@` 再加 <br />，@张三 全部在 <a> 之外
  assert.ok(out.includes(`>${token}</a>@`), `@ 应在链接外：${out}`);
  assert.ok(out.includes("张三"), "昵称文本要保留");
  assert.ok(!out.includes("%40"));
});

test("renderContent：URL 中间/查询里的合法 @ 不被误删（不回归）", () => {
  const url = "https://item.jd.com/1.html?x=a@b";
  const out = renderContent(url, POST_ID);
  assert.ok(out.includes(jumpHref(url)), `中间 @ 必须保留：${out}`);
  assert.ok(out.includes("a%40b"), "encodeURIComponent 应把中间 @ 编成 %40");
  assert.ok(!out.includes("a%2540b"), "不能重复编码");
});

test("renderContent：短链尾随 @ASCII 昵称只链接 token（u.jd.com）", () => {
  const token = "https://u.jd.com/mgj0y5t";
  const expected = `href="/jump?u=${encodeURIComponent(token)}&amp;p=12345"`;
  const out = renderContent("https://u.jd.com/mgj0y5t@Tom", 12345);
  assert.ok(out.includes(expected), `href 应只含 token：${out}`);
  assert.ok(out.includes(`>${token}</a>`), "锚文本必须是 token");
  assert.ok(out.includes(`>${token}</a>@Tom`), `@Tom 必须在链接外：${out}`);
  assert.ok(!out.includes("%40"), "href 里不能出现编码后的 @");
});

test("renderContent：短链尾随 @数字昵称同样只链接 token（u.jd.com）", () => {
  const token = "https://u.jd.com/mgj0y5t";
  const expected = `href="/jump?u=${encodeURIComponent(token)}&amp;p=12345"`;
  const out = renderContent("https://u.jd.com/mgj0y5t@123", 12345);
  assert.ok(out.includes(expected), `href 应只含 token：${out}`);
  assert.ok(out.includes(`>${token}</a>@123`), `@123 必须在链接外：${out}`);
  assert.ok(!out.includes("%40"));
});

test("renderContent：m.tb.cn 短链尾随 @ASCII 昵称只链接 token", () => {
  const token = "https://m.tb.cn/h.jQc8iSU";
  const expected = `href="/jump?u=${encodeURIComponent(token)}&amp;p=12345"`;
  const out = renderContent("https://m.tb.cn/h.jQc8iSU@Tom", 12345);
  assert.ok(out.includes(expected), `href 应只含 token：${out}`);
  assert.ok(out.includes(`>${token}</a>@Tom`), `@Tom 必须在链接外：${out}`);
  assert.ok(!out.includes("%40"));
});

test("renderContent：p.pinduoduo.com 短链尾随 @ASCII 昵称只链接 token", () => {
  const token = "https://p.pinduoduo.com/abc123";
  const expected = `href="/jump?u=${encodeURIComponent(token)}&amp;p=12345"`;
  const out = renderContent("https://p.pinduoduo.com/abc123@Tom", 12345);
  assert.ok(out.includes(expected), `href 应只含 token：${out}`);
  assert.ok(out.includes(`>${token}</a>@Tom`), `@Tom 必须在链接外：${out}`);
  assert.ok(!out.includes("%40"));
});

test("renderContent：短链 query 里的 @ 不被截断（回归）", () => {
  // /jda 不是 7 位真短链，但仍是 u.jd.com 跳转链，有帖子上下文时统一走 /jump；
  // query 里的 @ 编码为 %40
  const plain = "https://u.jd.com/jda?x=a@b";
  const plainOut = renderContent(plain, POST_ID);
  assert.ok(plainOut.includes(jumpHref(plain)), `query @ 必须保留：${plainOut}`);
  assert.ok(plainOut.includes("a%40b"), "query @ 应编码为 %40");

  // /jump 分支：只截 path 上的 @，query 的 @ 仍编码进 u 参数
  const short = "https://u.jd.com/e6TwUtB?x=a@b";
  const shortOut = renderContent(short, POST_ID);
  assert.ok(shortOut.includes(jumpHref(short)), `query @ 不能被截断：${shortOut}`);
  assert.ok(shortOut.includes("a%40b"), "query @ 应编码为 %40");
});

test("renderContent：淘宝/拼多多商品直链尾部 @昵称 也只链接干净 URL", () => {
  const cases: [string, string][] = [
    [
      "https://item.taobao.com/item.htm?id=123456789@张三",
      "https://item.taobao.com/item.htm?id=123456789",
    ],
    [
      "https://mobile.yangkeduo.com/goods.html?goods_id=123456789@Tom",
      "https://mobile.yangkeduo.com/goods.html?goods_id=123456789",
    ],
  ];
  for (const [input, clean] of cases) {
    const out = renderContent(input, POST_ID);
    assert.ok(out.includes(jumpHref(clean)), `href 应只含干净 URL：${out}`);
    assert.ok(out.includes(`>${clean}</a>`), `锚文本必须是干净 URL：${out}`);
    assert.ok(!out.includes("%40"), `href 里不能出现编码后的 @：${out}`);
  }
});

test("renderContent：ID 后还有 spm/refer_share 参数时尾部 @昵称 也只链接干净 URL", () => {
  const cases: [string, string][] = [
    [
      "https://mobile.yangkeduo.com/goods.html?goods_id=123456789&refer_share_channel=copy_link@Tom",
      "https://mobile.yangkeduo.com/goods.html?goods_id=123456789&refer_share_channel=copy_link",
    ],
    [
      "https://item.taobao.com/item.htm?id=123456789&spm=a1z10.3.c.w4002-1234.5@Tom",
      "https://item.taobao.com/item.htm?id=123456789&spm=a1z10.3.c.w4002-1234.5",
    ],
  ];
  for (const [input, clean] of cases) {
    const out = renderContent(input, POST_ID);
    assert.ok(out.includes(jumpHref(clean)), `href 应只含干净 URL：${out}`);
    // 长链会显示平台短标签，这里只断言 @Tom 落在链接外
    assert.ok(out.includes("</a>@Tom"), `@Tom 必须在链接外：${out}`);
    assert.ok(!out.includes("%40"), `href 里不能出现编码后的 @：${out}`);
  }
});

test("renderContent：京东商品直链尾部 @昵称 只链接商品页（M2）", () => {
  const clean = "https://item.jd.com/100012043978.html";
  const out = renderContent(`${clean}@Tom`, POST_ID);
  assert.ok(out.includes(jumpHref(clean)), `href 应只含商品页：${out}`);
  assert.ok(out.includes(`>${clean}</a>@Tom`), `@Tom 必须在链接外：${out}`);
  assert.ok(!out.includes("%40"), "href 里不能出现编码后的 @");
});

test("renderContent：query 里的 @ 即使前面是长 token 也保留（M3 回归）", () => {
  const urls = [
    "https://item.jd.com/1.html?x=abcdef@b",
    "https://s.click.taobao.com/t?union_lens=abcdef@Tom",
  ];
  for (const url of urls) {
    const out = renderContent(url, POST_ID);
    assert.ok(out.includes(jumpHref(url)), `query @ 必须保留：${out}`);
    assert.ok(out.includes("%40"), "query @ 应编码为 %40");
  }
});

test("renderContent：详情页正文里的 union-click / 京粉详情 / 移动商品页 / u.jd.com/jda 都走 /jump", () => {
  const urls = [
    "https://union-click.jd.com/jdc?e=&p=x",
    "https://jingfen.jd.com/detail/100012043978.html",
    "https://item.m.jd.com/product/100012043978.html",
    "https://u.jd.com/jda?p=x",
  ];
  for (const url of urls) {
    const out = renderContent(url, POST_ID);
    assert.ok(out.includes(jumpHref(url)), `未走 /jump：${url}`);
    assert.ok(!out.includes(`href="${url.replace(/&/g, "&amp;")}"`), `仍直连原链：${url}`);
  }
  // 活动页口径：opts=false 时即使误传 id 也不生成带 p 的中转
  const activity = renderContent("https://union-click.jd.com/jdc?e=&p=x", 4242, {
    jumpJdShortWithoutPost: false,
  });
  assert.ok(!activity.includes("/jump?"), "无帖子上下文不能生成假中转");
});

test("renderContent：大写 host 与默认端口 :443 不影响 @昵称 截断（F2 回归）", () => {
  const cases: [string, string][] = [
    ["https://U.JD.COM/mgj0y5t@Tom", "https://U.JD.COM/mgj0y5t"],
    ["https://u.jd.com:443/mgj0y5t@Tom", "https://u.jd.com:443/mgj0y5t"],
  ];
  for (const [input, clean] of cases) {
    const out = renderContent(input, POST_ID);
    assert.ok(out.includes(jumpHref(clean)), `href 应只含 token：${out}`);
    assert.ok(out.includes(`>${clean}</a>`), `锚文本必须是 token：${out}`);
    assert.ok(!out.includes("%40"), `href 里不能出现编码后的 @：${out}`);
  }
});
