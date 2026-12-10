/**
 * inbound-links.ts 纯函数用例：不发网络请求、不读 env。
 * 覆盖：正文 URL 抽取（截断 / @昵称 / 去重 / 上限）、已知短链域判定、
 * 来源站同源中转页判定、无网络解包 embeddedTargetOf。
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  embeddedTargetOf,
  extractInboundUrls,
  isKnownShortenerUrl,
  isSourceRedirectUrl,
} from "../src/lib/inbound-links.ts";

/* ---------------- extractInboundUrls ---------------- */

test("抽取：按空白与中文标点截断，尾部 .,;: 去掉", () => {
  assert.deepEqual(extractInboundUrls("好价 https://t.cn/A6abc 速冲"), ["https://t.cn/A6abc"]);
  assert.deepEqual(extractInboundUrls("https://t.cn/A6abc。"), ["https://t.cn/A6abc"]);
  assert.deepEqual(extractInboundUrls("https://t.cn/A6abc,看这个"), ["https://t.cn/A6abc"]);
  assert.deepEqual(extractInboundUrls("「https://t.cn/A6abc」"), ["https://t.cn/A6abc"]);
  assert.deepEqual(extractInboundUrls("（https://t.cn/A6abc）"), ["https://t.cn/A6abc"]);
  assert.deepEqual(extractInboundUrls(""), []);
  assert.deepEqual(extractInboundUrls("没有链接的正文"), []);
  assert.deepEqual(extractInboundUrls(null as unknown as string), []);
});

test("抽取：已知短链域尾部 @昵称 截断，query 里的 @ 保留", () => {
  assert.deepEqual(extractInboundUrls("https://t.cn/A6abc@Tom"), ["https://t.cn/A6abc"]);
  assert.deepEqual(extractInboundUrls("https://t.cn/A6abc@张三."), ["https://t.cn/A6abc"]);
  // query 中的 @ 是合法字符，不能截
  assert.deepEqual(extractInboundUrls("https://dwz.cn/x?u=a@b"), ["https://dwz.cn/x?u=a@b"]);
});

test("抽取：去重保序、上限 max 截断、max=0 返回空", () => {
  const three = extractInboundUrls(
    "https://t.cn/A1 https://dwz.cn/B2 https://t.cn/A1 https://url.cn/C3"
  );
  assert.deepEqual(three, ["https://t.cn/A1", "https://dwz.cn/B2", "https://url.cn/C3"]);

  const nine = Array.from({ length: 9 }, (_, i) => `https://t.cn/A6abc${i}`).join(" ");
  assert.equal(extractInboundUrls(nine).length, 8);
  assert.equal(extractInboundUrls(nine)[0], "https://t.cn/A6abc0");
  assert.equal(extractInboundUrls(nine, 3).length, 3);
  assert.deepEqual(extractInboundUrls(nine, 0), []);
});

/* ---------------- isKnownShortenerUrl ---------------- */

test("已知短链：7 个白名单域命中（含子域），根路径与非白名单域拒绝", () => {
  for (const raw of [
    "https://t.cn/A6abc",
    "http://t.cn/A6abc",
    "https://3.cn/abc",
    "https://dwz.cn/x123",
    "https://url.cn/AbCdEf",
    "https://suo.im/abc123",
    "https://sourl.cn/AbCdEfG",
    "https://w.url.cn/AbCdEfG",
    "https://sub.w.url.cn/AbCdEfG",
  ]) {
    assert.equal(isKnownShortenerUrl(raw), true, raw);
  }
  assert.equal(isKnownShortenerUrl("https://t.cn/"), false, "根路径不是短链");
  assert.equal(isKnownShortenerUrl("https://t.cn"), false);
  assert.equal(isKnownShortenerUrl("https://test.cn/abc"), false, "test.cn 不是 t.cn");
  assert.equal(isKnownShortenerUrl("https://evil.com/t.cn/abc"), false);
  assert.equal(isKnownShortenerUrl("https://u.jd.com/eGeOky3"), false, "u.jd.com 由 provider 处理");
  assert.equal(isKnownShortenerUrl("not a url"), false);
  assert.equal(isKnownShortenerUrl(""), false);
});

/* ---------------- isSourceRedirectUrl ---------------- */

test("同源中转页：/link|/go|/jump|/redirect/<数字> 与 /jump?u=，origin 必须在集合内", () => {
  const origins = new Set(["https://www.cjx8.com"]);
  for (const raw of [
    "https://www.cjx8.com/link/9",
    "https://www.cjx8.com/go/123/",
    "https://www.cjx8.com/jump/7",
    "https://www.cjx8.com/redirect/42",
    "https://www.cjx8.com/jump?u=https://item.jd.com/1.html",
  ]) {
    assert.equal(isSourceRedirectUrl(raw, origins), true, raw);
  }
  assert.equal(isSourceRedirectUrl("https://other.com/link/9", origins), false, "不同 origin");
  assert.equal(isSourceRedirectUrl("https://www.cjx8.com/post/123", origins), false);
  assert.equal(isSourceRedirectUrl("https://www.cjx8.com/link/abc", origins), false);
  assert.equal(isSourceRedirectUrl("https://www.cjx8.com/link/", origins), false);
  assert.equal(isSourceRedirectUrl("https://www.cjx8.com/jump", origins), false, "缺 u 参数");
  assert.equal(isSourceRedirectUrl("https://www.cjx8.com/link/9", new Set()), false);
  assert.equal(isSourceRedirectUrl("garbage", origins), false);
});

/* ---------------- embeddedTargetOf ---------------- */

test("解包：?url= / ?u= 取内层 http(s)，最多两层，超长与非法返回 null", () => {
  const item = "https://item.jd.com/100012043978.html";
  assert.equal(
    embeddedTargetOf(`https://www.cjx8.com/link/5?url=${encodeURIComponent(item)}`),
    item
  );
  assert.equal(
    embeddedTargetOf("https://www.cjx8.com/jump?u=https%3A%2F%2Fitem.jd.com%2F1.html"),
    "https://item.jd.com/1.html",
    "URLSearchParams 已解码一次"
  );
  // 两层 wrapper：外层 ?url= 指向内层 wrapper，内层再带目标
  const inner = `https://www.cjx8.com/go/9?u=${encodeURIComponent(item)}`;
  assert.equal(
    embeddedTargetOf(`https://www.cjx8.com/link/5?url=${encodeURIComponent(inner)}`),
    item
  );
  assert.equal(embeddedTargetOf("https://t.cn/A6abc"), null, "无 query 参数");
  assert.equal(embeddedTargetOf("https://www.cjx8.com/link/5?url=not-a-url"), null);
  assert.equal(embeddedTargetOf("garbage"), null);
  assert.equal(embeddedTargetOf(""), null);
  // >800 字符的目标拒绝
  const long = `https://www.cjx8.com/link/5?url=${encodeURIComponent(`https://item.jd.com/${"a".repeat(900)}.html`)}`;
  assert.equal(embeddedTargetOf(long), null);
});
