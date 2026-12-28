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
import { postFilterQuery } from "../src/lib/post-filters.ts";
import { normalizeSite } from "../src/lib/seo-geo.ts";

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

/* 2026-12-27 搜索页重复 page 参数：与首页/频道页/buildListingSeo 取首值 + Math.floor 同口径 */
test("搜索页源码接线：page/q 取首个值（兼容 string[]），保留 noindex,follow", () => {
  const src = readSrc("src/app/(site)/search/page.tsx");
  assert.ok(
    src.includes("Array.isArray(sp.page) ? sp.page[0] : sp.page"),
    "搜索页 page 应与 metadata firstValue 同口径取首个值"
  );
  assert.ok(
    src.includes('const page = Math.max(1, Math.floor(Number(rawPage || "1")) || 1);'),
    "搜索页 page 解析表达式应与首页/频道页逐字一致"
  );
  assert.ok(!src.includes("Number(sp.page ?? 1)"), "搜索页不得直接 Number(sp.page ?? 1)");
  assert.ok(
    src.includes("const rawQ = Array.isArray(sp.q) ? sp.q[0] : sp.q;"),
    "搜索页 q 应先取首个值，避免数组调用 .trim() 崩"
  );
  assert.equal(
    (src.match(/const rawQ = Array\.isArray\(sp\.q\) \? sp\.q\[0\] : sp\.q;/g) ?? []).length,
    2,
    "generateMetadata 与页面主体都应先取 q 首个值"
  );
  assert.ok(
    src.includes("robots: { index: false, follow: true }"),
    "搜索页必须保留 robots: { index: false, follow: true }"
  );
  assert.ok(!src.includes("buildListingSeo"), "搜索页不引入 buildListingSeo/canonical");
});

test("搜索页 page/q 口径：与 buildListingSeo 首值语义一致，重复/小数/空串/非法均有确定页码", () => {
  const parsePage = (sp: { page?: string | string[] | undefined }) => {
    const rawPage = Array.isArray(sp.page) ? sp.page[0] : sp.page;
    return Math.max(1, Math.floor(Number(rawPage || "1")) || 1);
  };
  const parseQ = (sp: { q?: string | string[] | undefined }) => {
    const rawQ = Array.isArray(sp.q) ? sp.q[0] : sp.q;
    return (rawQ ?? "").trim();
  };

  // 单一真值锚点：重复 ?page=2&page=3 取首值 2
  assert.equal(
    buildListingSeo({ kind: "home", searchParams: { page: ["2", "3"] } }).alternates?.canonical,
    "/?page=2"
  );

  const cases: Array<{ page: string | string[] | undefined; expected: number }> = [
    { page: ["2", "3"], expected: 2 },
    { page: "2.5", expected: 2 },
    { page: "", expected: 1 },
    { page: "abc", expected: 1 },
    { page: undefined, expected: 1 },
    { page: ["3", "2"], expected: 3 },
  ];
  for (const { page, expected } of cases) {
    const parsed = parsePage({ page });
    assert.equal(parsed, expected, `page=${JSON.stringify(page)}`);
    assert.equal(
      buildListingSeo({ kind: "home", searchParams: { page } }).alternates?.canonical,
      parsed === 1 ? "/" : `/?page=${parsed}`,
      `canonical 应与解析页码一致：page=${JSON.stringify(page)}`
    );
  }
  // ?page=2&page=3 得到 2，不会误触发仅 page===1 时的 recordSearchQuery
  assert.notEqual(parsePage({ page: ["2", "3"] }), 1);

  // q 为数组时取首值不崩，且与页面主体 .trim() 口径一致
  assert.equal(parseQ({ q: ["纸巾", "洗衣液"] }), "纸巾");
  assert.equal(parseQ({ q: " 纸巾 " }), "纸巾");
  assert.equal(parseQ({}), "");
});

/* 2026-12-28 频道订阅回跳：showExpired / hideDuplicates 两开关不得在表单与动作中丢失 */
test("频道订阅表单隐藏字段：showExpired / hideDuplicates 与 coupon/hideAds 同口径布尔转 1/空串", () => {
  const page = readSrc("src/app/(site)/c/[slug]/page.tsx");
  const form = page.slice(page.indexOf("<form action={toggleChannelSubscribeAction}>"));
  assert.ok(
    form.includes(
      '<input type="hidden" name="showExpired" value={filters.showExpired ? "1" : ""} />'
    ),
    "订阅表单缺少 showExpired 隐藏字段（或与布尔转 1/空串口径不一致）"
  );
  assert.ok(
    form.includes(
      '<input type="hidden" name="hideDuplicates" value={filters.hideDuplicates ? "1" : ""} />'
    ),
    "订阅表单缺少 hideDuplicates 隐藏字段（或与布尔转 1/空串口径不一致）"
  );
});

test("频道订阅动作：parsePostFilters 读取 showExpired / hideDuplicates，postFilterQuery 与未登录 next 均保留", () => {
  const actions = readSrc("src/app/(site)/settings/notify/actions.ts");
  const parseBlock = actions.slice(
    actions.indexOf("const filters = parsePostFilters({"),
    actions.indexOf("const filterQuery = postFilterQuery(filters)")
  );
  assert.ok(
    parseBlock.includes('showExpired: text(formData, "showExpired"),'),
    "订阅动作未把 showExpired 交给 parsePostFilters"
  );
  assert.ok(
    parseBlock.includes('hideDuplicates: text(formData, "hideDuplicates"),'),
    "订阅动作未把 hideDuplicates 交给 parsePostFilters"
  );
  assert.ok(
    actions.includes('new URLSearchParams(postFilterQuery(filters).replace(/^\\?/, ""))'),
    "未登录 next 应复用同一 filters 序列化结果"
  );

  // 按表单提交的 "1"/"" 口径走 parsePostFilters → postFilterQuery 往返
  const both = parsePostFilters({ showExpired: "1", hideDuplicates: "1" });
  assert.equal(both.showExpired, true);
  assert.equal(both.hideDuplicates, true);
  assert.equal(postFilterQuery(both), "?showExpired=1&hideDuplicates=1");

  const neither = parsePostFilters({ showExpired: "", hideDuplicates: "" });
  assert.equal(neither.showExpired, false);
  assert.equal(neither.hideDuplicates, false);
  assert.equal(postFilterQuery(neither), "");

  const onlyExpired = parsePostFilters({
    coupon: "1",
    showExpired: "1",
    hideDuplicates: "",
  });
  assert.equal(postFilterQuery(onlyExpired), "?coupon=1&showExpired=1");
});

/* 2026-12-28 分享链接站点原点归一：与详情页 SITE_URL 归一口径一致，尾斜杠不得产出 //?utm_source=... */
test("首页分享 URL 先 normalizeSite(SITE_URL) 再拼 query，带尾斜杠不出现 //?", () => {
  const home = readSrc("src/app/(site)/page.tsx");
  assert.match(home, /normalizeSite/);
  assert.match(home, /const shareSiteUrl = normalizeSite\(SITE_URL\);/);
  assert.ok(
    home.includes('url={shareSiteUrl ? `${shareSiteUrl}/${postFilterQuery(filters)}` : ""}'),
    "首页分享地址必须用归一后的 shareSiteUrl，不得直接用原始 SITE_URL"
  );
  assert.ok(!home.includes("url={SITE_URL ?"), "首页不得未归一就把 SITE_URL 拼进分享链接");

  for (const raw of [
    "https://xianbaoju.com/",
    "https://xianbaoju.com///",
    "https://xianbaoju.com",
  ]) {
    const root = normalizeSite(raw);
    const clean = `${root}/${""}`;
    const filtered = `${root}/${"?category=food"}`;
    assert.equal(clean, "https://xianbaoju.com/", raw);
    assert.equal(filtered, "https://xianbaoju.com/?category=food", raw);
    assert.ok(!clean.includes("//?") && !filtered.includes("//?"), raw);
  }
});

test("/huodong 元数据：筛选变体 noindex,follow + canonical=/huodong，干净页保持可索引", async () => {
  const src = readSrc("src/app/(site)/huodong/page.tsx");
  assert.ok(
    !/export const metadata\b/.test(src),
    "静态 metadata 会让所有 ?cat=/official=1 变体继承 index,follow"
  );
  assert.match(src, /export async function generateMetadata/);
  assert.match(src, /alternates:\s*\{\s*canonical:\s*"\/huodong"\s*\}/);
  assert.match(src, /const filtered = cat !== undefined \|\| official !== undefined;/);
  assert.match(
    src,
    /robots:\s*filtered \? \{ index: false, follow: true \} : \{ index: true, follow: true \}/
  );
  assert.match(
    src,
    /const cat = toCat\(Array\.isArray\(params\.cat\) \? params\.cat\[0\] : params\.cat\);/,
    "页面筛选需兼容 Next 16 的 string[] query"
  );

  // 从源码中提取 generateMetadata 实际执行，避免只做字面量匹配：
  // 去掉 TS 类型注解后以 BASE_METADATA 注入，直接断言每个查询变体的返回值
  const sigStart = src.indexOf("export async function generateMetadata");
  const bodyStart = src.indexOf("Promise<Metadata> {", sigStart);
  assert.ok(bodyStart > sigStart, "generateMetadata 应声明 Promise<Metadata> 返回类型");
  let brace = 0;
  let end = -1;
  for (let i = src.indexOf("{", bodyStart); i < src.length; i++) {
    if (src[i] === "{") brace += 1;
    else if (src[i] === "}") {
      brace -= 1;
      if (brace === 0) {
        end = i + 1;
        break;
      }
    }
  }
  assert.ok(end > sigStart, "generateMetadata 缺少闭合大括号");
  const fnSrc = src
    .slice(sigStart, end)
    .replace(/^export /, "")
    .replace(/:\s*\{[\s\S]*?\}\):\s*Promise<Metadata>/, ")");
  assert.ok(!fnSrc.includes("Promise<"), "generateMetadata 类型注解剥离失败");
  const base: Metadata = {
    title: "红包活动",
    description: "红包活动描述",
    alternates: { canonical: "/huodong" },
  };
  const generate = new Function("BASE_METADATA", `${fnSrc}; return generateMetadata;`)(
    base
  ) as (arg: {
    searchParams: Promise<Record<string, string | string[] | undefined>>;
  }) => Promise<Metadata>;

  const clean = await generate({ searchParams: Promise.resolve({}) });
  assert.equal(clean.alternates?.canonical, "/huodong");
  assert.deepEqual(clean.robots, { index: true, follow: true }, "干净 /huodong 必须可索引");

  for (const searchParams of [
    { cat: "jd" },
    { cat: "index" },
    { cat: "unknown" },
    { official: "1" },
    { cat: "jd", official: "1" },
    { cat: ["jd", "taobao"], official: ["1"] },
  ]) {
    const meta = await generate({ searchParams: Promise.resolve(searchParams) });
    assert.equal(meta.alternates?.canonical, "/huodong", JSON.stringify(searchParams));
    assert.deepEqual(
      meta.robots,
      { index: false, follow: true },
      `筛选变体必须 noindex,follow：${JSON.stringify(searchParams)}`
    );
  }
});
