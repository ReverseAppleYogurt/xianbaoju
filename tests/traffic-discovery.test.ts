/**
 * 流量发现（discovery）契约：列表页 SEO 元数据、品类落地页、sitemap 与入口接线。
 * 纯函数行为断言 + 源码接线断言，零 DB / 零网络。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Metadata } from "next";

import { buildListingSeo } from "../src/lib/listing-seo.ts";
import { INDEXABLE_PAGE_LIMIT, LIST_POSTS_MAX_PAGE } from "../src/lib/paging.ts";
import { CATEGORY_SEO, POST_CATEGORIES } from "../src/lib/post-categories.ts";
import { parsePostFilters } from "../src/lib/post-filters.ts";

const ROOT = resolve(import.meta.dirname, "..");
const readSrc = (rel: string) => readFileSync(resolve(ROOT, rel), "utf8");
const rssOf = (meta: Metadata) => meta.alternates?.types?.["application/rss+xml"];

const CHANNEL = {
  slug: "jd",
  channelName: "京东",
  channelDescription: "京东自营优惠",
  postCount: 42,
};

test("分页阈值：可索引上限 10，查询封顶仍为 200", () => {
  assert.equal(INDEXABLE_PAGE_LIMIT, 10);
  assert.equal(LIST_POSTS_MAX_PAGE, 200);
});

test("首页默认与仅 page：canonical 自引用、10 页内可索引，全分支补回首页 RSS", () => {
  const first = buildListingSeo({ kind: "home" });
  assert.deepEqual(first.title, {
    absolute: "线报局 - 实时线报 · 好价羊毛一网打尽",
  });
  assert.ok(first.description?.includes("线报局"));
  assert.equal(first.alternates?.canonical, "/");
  assert.deepEqual(first.robots, { index: true, follow: true });
  assert.equal(rssOf(first), "/rss.xml");

  const page2 = buildListingSeo({ kind: "home", searchParams: { page: "2" } });
  assert.deepEqual(page2.title, { absolute: "线报局 · 最新线报（第 2 页）" });
  assert.equal(page2.alternates?.canonical, "/?page=2");
  assert.deepEqual(page2.robots, { index: true, follow: true });
  assert.equal(rssOf(page2), "/rss.xml");

  const page10 = buildListingSeo({ kind: "home", searchParams: { page: "10" } });
  assert.equal(page10.alternates?.canonical, "/?page=10");
  assert.deepEqual(page10.robots, { index: true, follow: true });
  assert.equal(rssOf(page10), "/rss.xml");
});

test("深分页（> INDEXABLE_PAGE_LIMIT）与超上限 page：自引用 canonical 但 noindex,follow", () => {
  const deep = buildListingSeo({
    kind: "channel",
    ...CHANNEL,
    searchParams: { page: "11" },
  });
  assert.equal(deep.alternates?.canonical, "/c/jd?page=11");
  assert.deepEqual(deep.robots, { index: false, follow: true });
  assert.equal(rssOf(deep), "/c/jd/rss.xml");

  const clamped = buildListingSeo({ kind: "home", searchParams: { page: "999999" } });
  assert.equal(clamped.alternates?.canonical, `/?page=${LIST_POSTS_MAX_PAGE}`);
  assert.deepEqual(clamped.robots, { index: false, follow: true });
  assert.equal(rssOf(clamped), "/rss.xml");
});

test("首页品类落地页：6 个白名单品类独立标题/描述、canonical /?category=<key>、可索引", () => {
  assert.equal(POST_CATEGORIES.length, 6);
  for (const c of POST_CATEGORIES) {
    const seo = CATEGORY_SEO[c.key];
    assert.ok(seo?.title.includes(c.label), `${c.key} 标题应含品类名`);
    assert.ok(seo.description.includes(c.label), `${c.key} 描述应含品类名`);
    const meta = buildListingSeo({ kind: "home", searchParams: { category: c.key } });
    assert.deepEqual(meta.title, { absolute: seo.title });
    assert.equal(meta.description, seo.description);
    assert.equal(meta.alternates?.canonical, `/?category=${c.key}`);
    assert.deepEqual(meta.robots, { index: true, follow: true });
    assert.equal(rssOf(meta), "/rss.xml");
  }

  const page2 = buildListingSeo({ kind: "home", searchParams: { category: "food", page: "2" } });
  assert.deepEqual(page2.title, { absolute: `${CATEGORY_SEO.food.title}（第 2 页）` });
  assert.equal(page2.description, CATEGORY_SEO.food.description);
  assert.equal(page2.alternates?.canonical, "/?category=food&page=2");
  assert.deepEqual(page2.robots, { index: true, follow: true });
  assert.equal(rssOf(page2), "/rss.xml");
});

test("筛选/排序参数（含非法 category、组合参数、频道页 category）一律 noindex,follow", () => {
  const filterParams = [
    { category: "unknown" },
    { category: "food", sort: "priceAsc" },
    { category: "food", minPrice: "10" },
    { platform: "京东" },
    { minPrice: "10", maxPrice: "100" },
    { dateFrom: "2026-01-01" },
    { dateTo: "2026-01-02" },
    { coupon: "1" },
    { hideAds: "1" },
    { showExpired: "1" },
    { hideDuplicates: "1" },
    { sort: "priceDesc" },
    { q: "纸巾" },
  ];
  for (const searchParams of filterParams) {
    const meta = buildListingSeo({ kind: "home", searchParams });
    assert.deepEqual(meta.robots, { index: false, follow: true }, JSON.stringify(searchParams));
    assert.equal(meta.alternates?.canonical, "/", JSON.stringify(searchParams));
    assert.equal(rssOf(meta), "/rss.xml");
  }

  const combo = buildListingSeo({
    kind: "home",
    searchParams: { category: "food", minPrice: "10", page: "2" },
  });
  assert.deepEqual(combo.robots, { index: false, follow: true });
  assert.equal(rssOf(combo), "/rss.xml");

  const channelFiltered = buildListingSeo({
    kind: "channel",
    ...CHANNEL,
    searchParams: { category: "food" },
  });
  assert.deepEqual(channelFiltered.robots, { index: false, follow: true });
  assert.equal(channelFiltered.alternates?.canonical, "/c/jd");
  assert.equal(rssOf(channelFiltered), "/c/jd/rss.xml");

  const channelSub = buildListingSeo({
    kind: "channel",
    ...CHANNEL,
    searchParams: { sub: "ok", page: "2" },
  });
  assert.deepEqual(channelSub.robots, { index: false, follow: true });
  assert.equal(rssOf(channelSub), "/c/jd/rss.xml");
});

test("频道页：干净分页自引用可索引，频道 RSS 与空频道 noindex,follow", () => {
  const first = buildListingSeo({ kind: "channel", ...CHANNEL });
  assert.equal(first.title, "京东线报");
  assert.equal(first.description, "京东频道：京东自营优惠。线报局实时聚合。");
  assert.equal(first.alternates?.canonical, "/c/jd");
  assert.deepEqual(first.robots, { index: true, follow: true });
  assert.equal(rssOf(first), "/c/jd/rss.xml");

  const page2 = buildListingSeo({ kind: "channel", ...CHANNEL, searchParams: { page: "2" } });
  assert.equal(page2.title, "京东线报（第 2 页）");
  assert.equal(page2.alternates?.canonical, "/c/jd?page=2");
  assert.deepEqual(page2.robots, { index: true, follow: true });
  assert.equal(rssOf(page2), "/c/jd/rss.xml");

  const empty = buildListingSeo({ kind: "channel", ...CHANNEL, postCount: 0 });
  assert.equal(empty.alternates?.canonical, "/c/jd");
  assert.deepEqual(empty.robots, { index: false, follow: true });
  assert.equal(rssOf(empty), "/c/jd/rss.xml");
});

test("sitemap 静态页源码：新增排行/帮助/6 品类入口，保留 hideAds 过滤且不写静态 lastmod", () => {
  const route = readSrc("src/app/sitemap.xml/route.ts");
  for (const path of ["/deal-rank", "/low-price", "/help", "/?category=food"]) {
    assert.ok(route.includes(path), `sitemap 静态页缺少 ${path}`);
  }
  for (const c of POST_CATEGORIES) {
    assert.ok(route.includes(`/?category=${c.key}`), `sitemap 缺少品类入口 ${c.key}`);
  }
  assert.ok(route.includes("hideAds: true"), "推广位 SQL 过滤必须保留");
  const staticBlock = route.slice(route.indexOf("const staticPages"), route.indexOf("];"));
  assert.ok(!staticBlock.includes("lastmod"), "静态页不得写 lastmod");
});

test("发现入口接线：/nav 品类锚文本、页脚/侧栏排行链接、排行面板完整排行链接", () => {
  const nav = readSrc("src/app/(site)/nav/page.tsx");
  for (const c of POST_CATEGORIES) {
    assert.ok(nav.includes(`href="/?category=${c.key}"`), `/nav 缺少品类链接 ${c.key}`);
  }

  const footer = readSrc("src/components/footer.tsx");
  const sidebar = readSrc("src/components/sidebar.tsx");
  for (const [href, label] of [
    ["/deal-rank", "最划算排行"],
    ["/low-price", "最低价排行"],
  ]) {
    assert.ok(footer.includes(`<Link href="${href}">${label}</Link>`), `页脚缺少 ${href}`);
    assert.ok(sidebar.includes(`href="${href}"`), `侧栏缺少 ${href}`);
  }
  assert.ok(sidebar.includes('href="/subscribe"'), "侧栏缺少 /subscribe");
  assert.ok(sidebar.includes('href="/rss.xml"'), "侧栏缺少 /rss.xml");
  assert.ok(!sidebar.includes('className="panel-title"'), "侧栏不得引入 .panel-title");

  const ranking = readSrc("src/components/ranking.tsx");
  assert.ok(ranking.includes('href="/rank/1h"'), "排行面板缺少完整排行链接");
  assert.ok(ranking.includes('className="tabs"') && ranking.includes("onClick={retry}"));
  assert.equal((ranking.match(/panel-title/g) ?? []).length, 1, ".panel-title 仍须唯一");
});

test("重复 query 参数：category / page 取首个值，metadata 与 parsePostFilters 同口径", () => {
  // Next 16 对 ?category=food&category=baby 给 string[]，不能对原始值直接 trim()
  const dupCategoryMeta = buildListingSeo({
    kind: "home",
    searchParams: { category: ["food", "baby"] },
  });
  assert.equal(dupCategoryMeta.alternates?.canonical, "/?category=food");
  assert.deepEqual(dupCategoryMeta.robots, { index: true, follow: true });
  assert.equal(rssOf(dupCategoryMeta), "/rss.xml");
  assert.equal(parsePostFilters({ category: ["food", "baby"] }).category, "food");

  const invalidFirstMeta = buildListingSeo({
    kind: "home",
    searchParams: { category: ["unknown", "food"] },
  });
  assert.equal(invalidFirstMeta.alternates?.canonical, "/");
  assert.deepEqual(invalidFirstMeta.robots, { index: false, follow: true });
  assert.equal(parsePostFilters({ category: ["unknown", "food"] }).category, "");

  // 重复 ?page=2&page=3 与 metadata firstValue 一致取 2，不能 NaN 退回第 1 页
  const dupPageMeta = buildListingSeo({
    kind: "home",
    searchParams: { page: ["2", "3"] },
  });
  assert.equal(dupPageMeta.alternates?.canonical, "/?page=2");
  assert.deepEqual(dupPageMeta.robots, { index: true, follow: true });

  const channelDupPageMeta = buildListingSeo({
    kind: "channel",
    ...CHANNEL,
    searchParams: { page: ["2", "3"] },
  });
  assert.equal(channelDupPageMeta.alternates?.canonical, "/c/jd?page=2");
  assert.deepEqual(channelDupPageMeta.robots, { index: true, follow: true });
});

test("首页/频道页源码接线：category 用白名单 filters.category、page 取首个值（兼容 string[]）", () => {
  const home = readSrc("src/app/(site)/page.tsx");
  const channel = readSrc("src/app/(site)/c/[slug]/page.tsx");
  assert.ok(
    home.includes("const categoryKey = filters.category;"),
    "首页品类应使用 parsePostFilters 白名单化后的 filters.category"
  );
  assert.ok(!home.includes("normalizeCategory(sp.category)"), "首页不得直接规范化原始 sp.category");
  for (const [name, src] of [
    ["首页", home],
    ["频道页", channel],
  ] as const) {
    assert.ok(
      src.includes("Array.isArray(sp.page) ? sp.page[0] : sp.page"),
      `${name} page 应与 metadata firstValue 同口径取首个值`
    );
    assert.ok(!src.includes("Number(sp.page ?? 1)"), `${name} 不得直接 Number(sp.page)`);
  }
});
