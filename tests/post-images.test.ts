import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./support/loader.mjs", import.meta.url);

// 必须动态 import：静态 import 会被提升到 register() 之前，扩展名解析钩子还没生效
const { extractImages, extractStorableImages, imageHash, isStorableImage, isUsableImage } =
  await import("../src/lib/post-images.ts");

test("图集提取：过滤表情/data:/相对路径/重复/非白名单", () => {
  const html = `
    <img src="https://face.t.sinajs.cn/face/a.png">
    <img src="data:image/png;base64,AAA">
    <img data-src="/upload/1.jpg">
    <img src="https://wx1.sinaimg.cn/mw2000/1.jpg">
    <img src="https://wx1.sinaimg.cn/mw2000/1.jpg">
    <img src="https://evil.example.com/x.jpg">
    <img src="https://img01.sogoucdn.com/a.gif">
  `;
  const out = extractImages(html, "https://xianbao.fun/p/1");
  assert.deepEqual(out, [
    "https://xianbao.fun/upload/1.jpg",
    "https://wx1.sinaimg.cn/mw2000/1.jpg",
  ]);
});

test("图集提取：保持正文顺序且最多 9 张", () => {
  const html = Array.from(
    { length: 12 },
    (_, i) => `<img src="https://wx1.sinaimg.cn/mw2000/${i}.jpg">`
  ).join("");
  const out = extractImages(html, "https://xianbao.fun/p/1", 9);
  assert.equal(out.length, 9);
  assert.equal(out[0], "https://wx1.sinaimg.cn/mw2000/0.jpg");
  assert.equal(out[8], "https://wx1.sinaimg.cn/mw2000/8.jpg");
});

test("图集提取：非 http(s) 与空输入返回空数组", () => {
  assert.deepEqual(extractImages("", "https://xianbao.fun/p/1"), []);
  assert.deepEqual(extractImages('<img src="javascript:alert(1)">', "https://xianbao.fun/p/1"), []);
});

test("图片哈希：同 URL 稳定，不同 URL 不同", () => {
  assert.equal(imageHash("https://a/1.jpg"), imageHash("https://a/1.jpg"));
  assert.notEqual(imageHash("https://a/1.jpg"), imageHash("https://a/2.jpg"));
});

test("统一过滤：通用封面/logo/表情/非 https/非白名单都不可用", () => {
  assert.equal(isUsableImage("https://wx1.sinaimg.cn/mw2000/1.jpg"), true);
  assert.equal(isUsableImage("https://new.xianbao.fun/og-cover.png"), false);
  assert.equal(isUsableImage("https://new.xianbao.fun/default-cover.jpg"), false);
  assert.equal(isUsableImage("https://face.t.sinajs.cn/face/a.png"), false);
  assert.equal(isUsableImage("http://wx1.sinaimg.cn/mw2000/1.jpg"), false);
  assert.equal(isUsableImage("https://evil.example.com/1.jpg"), false);
  assert.equal(isUsableImage(""), false);
});

test("采集图集：未知图床的 https 图入库，非 https / 噪声仍过滤", () => {
  const html = `
    <img src="https://new-cdn.example.com/p/1.jpg">
    <img src="http://new-cdn.example.com/p/2.jpg">
    <img src="https://wx1.sinaimg.cn/mw2000/3.jpg">
    <img src="https://face.t.sinajs.cn/face/a.png">
    <img src="data:image/png;base64,AAA">
    <img src="javascript:alert(1)">
  `;
  assert.deepEqual(extractStorableImages(html, "https://xianbao.fun/p/1"), [
    "https://new-cdn.example.com/p/1.jpg",
    "https://wx1.sinaimg.cn/mw2000/3.jpg",
  ]);
  assert.deepEqual(extractImages(html, "https://xianbao.fun/p/1"), [
    "https://wx1.sinaimg.cn/mw2000/3.jpg",
  ]);
});

test("展示过滤：未知图床可用，非 https / 通用封面不可用", () => {
  assert.equal(isStorableImage("https://new-cdn.example.com/1.jpg"), true);
  assert.equal(isStorableImage("http://new-cdn.example.com/1.jpg"), false);
  assert.equal(isStorableImage("javascript:alert(1)"), false);
  assert.equal(isStorableImage("https://new.xianbao.fun/og-cover.png"), false);
  assert.equal(isStorableImage(""), false);
});
