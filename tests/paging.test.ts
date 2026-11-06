import test from "node:test";
import assert from "node:assert/strict";

import { buildPageUrls } from "../src/lib/paging.ts";

test("分页：默认只取第 1 页，源 url 原样返回", () => {
  assert.deepEqual(buildPageUrls("https://news.ixbk.net/category-weibo/"), [
    "https://news.ixbk.net/category-weibo/",
  ]);
  assert.deepEqual(buildPageUrls("https://a.com/list", { pages: 1 }), ["https://a.com/list"]);
});

test("分页：按路径序号生成，保留 query", () => {
  assert.deepEqual(buildPageUrls("https://news.ixbk.net/category-weibo/", { pages: 3 }), [
    "https://news.ixbk.net/category-weibo/",
    "https://news.ixbk.net/category-weibo/2/",
    "https://news.ixbk.net/category-weibo/3/",
  ]);
  assert.deepEqual(buildPageUrls("https://a.com/list?cat=17", { pages: 2 }), [
    "https://a.com/list?cat=17",
    "https://a.com/list/2/?cat=17",
  ]);
});

test("分页：给了 pageUrl 模板就用模板", () => {
  assert.deepEqual(
    buildPageUrls("https://a.com/list.html", {
      pages: 3,
      pageUrl: "https://a.com/list_{n}.html",
    }),
    ["https://a.com/list.html", "https://a.com/list_2.html", "https://a.com/list_3.html"]
  );
});

test("分页：页数夹在 1..10，非法值回落到单页", () => {
  assert.equal(buildPageUrls("https://a.com/x/", { pages: 99 }).length, 10);
  assert.equal(buildPageUrls("https://a.com/x/", { pages: 0 }).length, 1);
  assert.equal(buildPageUrls("https://a.com/x/", { pages: -3 }).length, 1);
  assert.equal(buildPageUrls("https://a.com/x/", { pages: Number.NaN }).length, 1);
});

test("分页：非法 url 只返回原值，不抛异常", () => {
  assert.deepEqual(buildPageUrls("not-a-url", { pages: 3 }), ["not-a-url"]);
});
