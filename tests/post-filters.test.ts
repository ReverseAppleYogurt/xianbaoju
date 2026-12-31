/**
 * 列表筛选参数的边界回归：状态全部来自 URL，解析错一次就是「筛选静默失效」
 * 或「不同条件命中同一份缓存」，所以纯函数层必须有独立断言。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  EMPTY_FILTERS,
  channelRssFeedOptions,
  hasPostFilters,
  parsePostFilters,
  postFilterCacheKey,
  postFilterQuery,
} from "../src/lib/post-filters.ts";

test("品类：白名单内的 key 生效，非法/大写/数组注入按不筛选", () => {
  assert.equal(parsePostFilters({ category: "food" }).category, "food");
  assert.equal(parsePostFilters({ category: "  baby  " }).category, "baby");
  assert.equal(parsePostFilters({ category: "appliance" }).category, "appliance");
  assert.equal(parsePostFilters({ category: "FOOD" }).category, "");
  assert.equal(parsePostFilters({ category: "food' OR 1=1--" }).category, "");
  assert.equal(parsePostFilters({ category: ["food", "baby"] }).category, "food");
  assert.equal(hasPostFilters(parsePostFilters({ category: "food" })), true);
});

test("品类进入 query 与缓存键，翻页/分享不丢条件且不串列表", () => {
  const food = parsePostFilters({ category: "food" });
  assert.equal(postFilterQuery(food), "?category=food");
  assert.equal(postFilterQuery(food, "纸巾"), "?q=%E7%BA%B8%E5%B7%BE&category=food");
  const keys = new Set([
    postFilterCacheKey(EMPTY_FILTERS),
    postFilterCacheKey(food),
    postFilterCacheKey(parsePostFilters({ category: "baby" })),
  ]);
  assert.equal(keys.size, 3);
});

test("空参数得到全空筛选，且不算「有条件」", () => {
  const filters = parsePostFilters({});
  assert.deepEqual(filters, EMPTY_FILTERS);
  assert.equal(hasPostFilters(filters), false);
});

test("正常参数：平台去空白、价格保留、只看有券", () => {
  const filters = parsePostFilters({
    platform: "  京东  ",
    minPrice: "10.5",
    maxPrice: "200",
    coupon: "1",
  });
  assert.equal(filters.platform, "京东");
  assert.equal(filters.minPrice, 10.5);
  assert.equal(filters.maxPrice, 200);
  assert.equal(filters.coupon, true);
  assert.equal(hasPostFilters(filters), true);
});

test("下限大于上限时交换，不返回空结果", () => {
  const filters = parsePostFilters({ minPrice: "500", maxPrice: "100" });
  assert.equal(filters.minPrice, 100);
  assert.equal(filters.maxPrice, 500);
});

test("非法/负数/超上限价格按不限制或封顶处理", () => {
  assert.equal(parsePostFilters({ minPrice: "abc" }).minPrice, null);
  assert.equal(parsePostFilters({ minPrice: "-1" }).minPrice, null);
  assert.equal(parsePostFilters({ minPrice: "Infinity" }).minPrice, null);
  assert.equal(parsePostFilters({ maxPrice: "99999999999" }).maxPrice, 1_000_000);
  assert.equal(parsePostFilters({ minPrice: "0.001" }).minPrice, 0.001, "不能被四舍五入成 0");
});

test("平台截断到统一上限并压掉换行，coupon 只认 1", () => {
  const filters = parsePostFilters({ platform: `x\ny`.repeat(40), coupon: "true" });
  assert.equal(filters.platform.length, 60);
  assert.ok(!filters.platform.includes("\n"));
  assert.equal(filters.coupon, false);
});

test("query 编码中文搜索词，且无条件时不产生问号", () => {
  assert.equal(postFilterQuery(EMPTY_FILTERS, ""), "");
  const q = postFilterQuery(parsePostFilters({ platform: "京东", coupon: "1" }), "纸巾");
  assert.match(q, /^\?q=/);
  assert.match(q, /platform=/);
  assert.match(q, /coupon=1/);
  assert.ok(!q.includes("page="), "page 由分页组件自己管");
});

test("不同筛选条件的缓存键必须不同", () => {
  const a = postFilterCacheKey(EMPTY_FILTERS);
  const b = postFilterCacheKey(parsePostFilters({ platform: "京东" }));
  const c = postFilterCacheKey(parsePostFilters({ minPrice: "100" }));
  const d = postFilterCacheKey(parsePostFilters({ coupon: "1" }));
  assert.equal(new Set([a, b, c, d]).size, 4);
});

test("sort 白名单：缺省/非法回落到 latest，合法值原样保留", () => {
  assert.equal(EMPTY_FILTERS.sort, "latest");
  assert.equal(parsePostFilters({}).sort, "latest");
  assert.equal(parsePostFilters({ sort: "latest" }).sort, "latest");
  assert.equal(parsePostFilters({ sort: "priceAsc" }).sort, "priceAsc");
  assert.equal(parsePostFilters({ sort: "priceDesc" }).sort, "priceDesc");
  assert.equal(parsePostFilters({ sort: "PRICEASC" }).sort, "latest");
  assert.equal(parsePostFilters({ sort: ["priceDesc", "priceAsc"] }).sort, "priceDesc");
});

test("hideAds 只认 1，算「有条件」，并进入 query 与缓存键", () => {
  const hidden = parsePostFilters({ hideAds: "1" });
  assert.equal(hidden.hideAds, true);
  assert.equal(EMPTY_FILTERS.hideAds, false);
  assert.equal(parsePostFilters({ hideAds: "true" }).hideAds, false);
  assert.equal(hasPostFilters(hidden), true);
  assert.equal(postFilterQuery(hidden), "?hideAds=1");
  assert.match(postFilterQuery(hidden, "纸巾"), /hideAds=1/);
  assert.equal(new Set([postFilterCacheKey(EMPTY_FILTERS), postFilterCacheKey(hidden)]).size, 2);
});

test("非 latest 排序算「有条件」，并进入 query 与缓存键", () => {
  const sorted = parsePostFilters({ sort: "priceAsc" });
  assert.equal(hasPostFilters(sorted), true);
  assert.equal(hasPostFilters(EMPTY_FILTERS), false);

  assert.equal(postFilterQuery(sorted), "?sort=priceAsc");
  assert.equal(postFilterQuery(EMPTY_FILTERS), "");
  assert.match(postFilterQuery(sorted, "纸巾"), /^\?q=/);
  assert.match(postFilterQuery(sorted, "纸巾"), /sort=priceAsc/);
  assert.ok(!postFilterQuery(sorted).includes("page="), "page 由分页组件自己管");

  const keys = [
    postFilterCacheKey(EMPTY_FILTERS),
    postFilterCacheKey(parsePostFilters({ sort: "priceAsc" })),
    postFilterCacheKey(parsePostFilters({ sort: "priceDesc" })),
  ];
  assert.equal(new Set(keys).size, 3);
});

test("频道 RSS 把 hideAds 下推到 SQL：先排除广告再取 30 条", () => {
  const opts = channelRssFeedOptions("destiny");

  assert.equal(opts.slug, "destiny");
  assert.equal(opts.pageSize, 30, "条数口径必须与修复前一致");
  assert.equal(
    opts.filters.hideAds,
    true,
    "频道 RSS 必须像全站 RSS 一样把 hideAds=true 传给 listPosts，让 SQL 先过滤 is_ad=1"
  );
  assert.deepEqual(
    opts.filters,
    { ...EMPTY_FILTERS, hideAds: true },
    "只翻 hideAds，其余筛选维度保持全空，与全站 RSS 同口径"
  );
});

test("route.ts 只负责路由：用频道 RSS helper，且不导出非路由符号", () => {
  const routePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../src/app/(site)/c/[slug]/rss.xml/route.ts"
  );
  const source = fs.readFileSync(routePath, "utf8");

  assert.match(
    source,
    /import\s*\{\s*channelRssFeedOptions\s*\}\s*from\s*["']@\/lib\/post-filters["']/,
    "helper 必须从 @/lib/post-filters 静态导入，保持 route 文件干净"
  );
  assert.match(
    source,
    /listPosts\(\s*\{\s*\.\.\.channelRssFeedOptions\(\s*slug\s*\)\s*,\s*excludeCjx8:\s*true\s*,?\s*\}\s*\)/,
    "频道 RSS 必须把该 helper 传给 listPosts，避免漏掉 hideAds 让 is_ad=1 混进 RSS；excludeCjx8 为 cjx8 数据保护（BUG经验录 173.2），helper 提供的 hideAds 等口径必须保留"
  );
  assert.doesNotMatch(
    source,
    /\bexport\s+(?:async\s+)?(?:function|const|let|var|class)\s+channelRssFeedOptions\b/,
    "Next.js Route 文件不允许导出非路由字段（next build 会报 invalid Route export field）"
  );
});

test("时间段：合法 YYYY-MM-DD 解析并保留，首尾单边均可", () => {
  const both = parsePostFilters({ dateFrom: "2026-01-01", dateTo: "2026-01-31" });
  assert.equal(both.dateFrom, "2026-01-01");
  assert.equal(both.dateTo, "2026-01-31");
  assert.equal(hasPostFilters(both), true);

  const onlyFrom = parsePostFilters({ dateFrom: "2026-12-01" });
  assert.equal(onlyFrom.dateFrom, "2026-12-01");
  assert.equal(onlyFrom.dateTo, "");
  assert.equal(hasPostFilters(onlyFrom), true, "仅开始日期也算有条件");

  const onlyTo = parsePostFilters({ dateTo: "2026-12-23" });
  assert.equal(onlyTo.dateFrom, "");
  assert.equal(onlyTo.dateTo, "2026-12-23");
  assert.equal(hasPostFilters(onlyTo), true, "仅结束日期也算有条件");
});

test("时间段：非法/不存在的日历日期与注入串一律按不限制", () => {
  const invalid = [
    "2026-02-31",
    "2026-02-29",
    "2026-4-1",
    "2026-2-3",
    "26-01-01",
    "0000-01-01",
    "2026/01/01",
    "2026-01-01 12:00:00",
    "abc",
    "   ",
    "2026-01-01' OR 1=1--",
    "2026-01-01; DROP TABLE posts",
  ];
  for (const value of invalid) {
    const filters = parsePostFilters({ dateFrom: value, dateTo: value });
    assert.equal(filters.dateFrom, "", `非法开始日期应按不限制：${value}`);
    assert.equal(filters.dateTo, "", `非法结束日期应按不限制：${value}`);
    assert.equal(hasPostFilters(filters), false, `非法日期不应算有条件：${value}`);
  }
  // 闰年边界：2024-02-29 合法（真实日历日期），2025-02-29 非法
  assert.equal(parsePostFilters({ dateFrom: "2024-02-29" }).dateFrom, "2024-02-29");
  assert.equal(parsePostFilters({ dateFrom: "2025-02-29" }).dateFrom, "");
  assert.equal(
    parsePostFilters({ dateFrom: "0000-01-01" }).dateFrom,
    "",
    "0000 年不符合 HTML date 规范"
  );
  assert.equal(parsePostFilters({ dateTo: "0000-12-31" }).dateTo, "");
});

test("时间段：数组参数取首元素并同样校验，注入串不会被放宽", () => {
  const arr = parsePostFilters({ dateFrom: ["2026-01-01", "2026-02-01"], dateTo: "2026-01-31" });
  assert.equal(arr.dateFrom, "2026-01-01");
  assert.equal(arr.dateTo, "2026-01-31");

  const injected = parsePostFilters({
    dateFrom: ["2026-01-01' OR '1'='1", "2026-01-01"],
    dateTo: ["2026-02-31", "2026-12-31"],
  });
  assert.equal(injected.dateFrom, "");
  assert.equal(injected.dateTo, "");
  assert.equal(hasPostFilters(injected), false);
});

test("时间段：起止填反时交换，不返回空结果", () => {
  const filters = parsePostFilters({ dateFrom: "2026-12-31", dateTo: "2026-01-01" });
  assert.equal(filters.dateFrom, "2026-01-01");
  assert.equal(filters.dateTo, "2026-12-31");
});

test("时间段进入 query（与中文 q 组合）与缓存键", () => {
  const range = parsePostFilters({ dateFrom: "2026-01-01", dateTo: "2026-01-31" });
  assert.equal(postFilterQuery(range), "?dateFrom=2026-01-01&dateTo=2026-01-31");
  assert.equal(
    postFilterQuery(range, "纸巾"),
    "?q=%E7%BA%B8%E5%B7%BE&dateFrom=2026-01-01&dateTo=2026-01-31"
  );
  assert.equal(
    postFilterQuery(parsePostFilters({ dateTo: "2026-01-31" }), "纸巾"),
    "?q=%E7%BA%B8%E5%B7%BE&dateTo=2026-01-31",
    "未填写的边界不应出现在 query 里"
  );
  assert.equal(postFilterQuery(EMPTY_FILTERS), "");

  const keys = new Set([
    postFilterCacheKey(EMPTY_FILTERS),
    postFilterCacheKey(parsePostFilters({ dateFrom: "2026-01-01" })),
    postFilterCacheKey(parsePostFilters({ dateTo: "2026-01-31" })),
    postFilterCacheKey(range),
    postFilterCacheKey(parsePostFilters({ dateFrom: "2026-02-01", dateTo: "2026-02-28" })),
  ]);
  assert.equal(keys.size, 5, "不同时间段必须落入不同缓存键");
});

test("时间段：EMPTY_FILTERS 两个日期均为空串且不算有条件", () => {
  assert.equal(EMPTY_FILTERS.dateFrom, "");
  assert.equal(EMPTY_FILTERS.dateTo, "");
  assert.equal(hasPostFilters(EMPTY_FILTERS), false);
});
