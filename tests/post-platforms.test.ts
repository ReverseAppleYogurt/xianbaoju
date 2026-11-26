import test from "node:test";
import assert from "node:assert/strict";
import { inferPlatform, PLATFORM_ALIASES } from "../src/lib/post-platforms.ts";
import { detectPlatform } from "../src/lib/ai.ts";

/** 平台注册表：与既有 detectPlatform 同口径，加优先级与 URL host 兜底。 */

test("既有 detectPlatform 词表全部保持一致（天猫→淘宝 / 百亿补贴→拼多多）", () => {
  for (const [needle, expected] of PLATFORM_ALIASES) {
    assert.equal(inferPlatform({ title: needle }), expected, `alias ${needle}`);
    assert.equal(detectPlatform(needle), expected, `ai.detectPlatform ${needle}`);
  }
});

test("显式平台优先于文本与 URL", () => {
  assert.equal(
    inferPlatform({ explicit: "苏宁", title: "京东自营", url: "https://jd.com/x" }),
    "苏宁"
  );
  assert.equal(inferPlatform({ explicit: "  淘宝  ", title: "京东" }), "淘宝");
});

test("文本别名优先于 URL host", () => {
  assert.equal(inferPlatform({ title: "拼多多百亿补贴", url: "https://jd.com/x" }), "拼多多");
  assert.equal(inferPlatform({ description: "天猫超市", url: "https://taobao.com/x" }), "淘宝");
});

test("URL host 兜底：大小写 / www. / 协议与路径无关", () => {
  assert.equal(inferPlatform({ url: "https://WWW.JD.COM/abc" }), "京东");
  assert.equal(inferPlatform({ url: "https://item.yangkeduo.com/goods" }), "拼多多");
  assert.equal(inferPlatform({ url: "//pinduoduo.com/x" }), "拼多多");
});

test("空输入与非字符串一律返回空串，不抛异常", () => {
  assert.equal(inferPlatform({}), "");
  assert.equal(inferPlatform({ title: null, description: undefined, url: null }), "");
  assert.equal(inferPlatform({ title: "x".repeat(5000) }), "");
});

test("非平台词不误命中", () => {
  assert.equal(inferPlatform({ title: "京东金融理财" }), "京东"); // 词表命中本身正确，记录口径
  assert.equal(inferPlatform({ title: "今日无优惠信息" }), "");
});
