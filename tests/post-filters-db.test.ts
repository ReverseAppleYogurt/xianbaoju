/**
 * 服务端筛选的 DB 层回归：纯函数单测证明不了 SQL 条件有没有真的拼进去、
 * 缓存键有没有把不同条件隔开。这里用与 queries.test.ts 相同的独立临时库。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import { dateOnly, stamp, stampMinutesAgo } from "../src/lib/format.ts";
import { parsePostFilters } from "../src/lib/post-filters.ts";

register("./support/loader.mjs", import.meta.url);

type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

const TMP_DIR = path.join(os.tmpdir(), `zhxb-filters-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let queries: QueriesModule;
let channelId = 0;
let seq = 0;

const F = (raw: Record<string, string>) => parsePostFilters(raw);

before(async () => {
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  queries = await import("../src/lib/queries.ts");
  const row = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
  channelId = Number(row?.id ?? 0);
  assert.ok(channelId > 0, "空库初始化后应有默认频道");

  const seed = async (title: string, platform: string, price: number | null, coupon: string) => {
    seq += 1;
    const at = stampMinutesAgo(60 - seq);
    await db.insert(
      `INSERT INTO posts (channel_id, title, content, platform, price, coupon, status,
         published_at, fingerprint, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'published', ?, ?, ?)`,
      [channelId, title, title, platform, price, coupon, at, `filter-${seq}`, at]
    );
  };

  await seed("京东显卡 50 元 有券", "京东", 50, "满减券");
  await seed("京东显卡 500 元 无券", "京东", 500, "");
  await seed("淘宝内存 150 元 有券", "淘宝", 150, "券");
  await seed("拼多多百货 无价格", "拼多多", null, "");
  await seed("淘宝显卡 900 元 有券", "淘宝", 900, "券");
  await seed("京东硬盘 200 元 无券", "京东", 200, "");
});

after(async () => {
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test("无筛选返回全部 6 条", async () => {
  const res = await queries.listPosts({});
  assert.equal(res.total, 6);
  assert.equal(res.items.length, 6);
});

test("平台筛选只命中对应 platform", async () => {
  const res = await queries.listPosts({ filters: F({ platform: "京东" }) });
  assert.equal(res.total, 3);
  assert.ok(res.items.every((item) => item.platform === "京东"));
});

test("价格区间：无价格的帖子不会被误算进区间", async () => {
  assert.equal((await queries.listPosts({ filters: F({ minPrice: "100" }) })).total, 4);
  assert.equal((await queries.listPosts({ filters: F({ maxPrice: "200" }) })).total, 3);
  const range = await queries.listPosts({ filters: F({ minPrice: "100", maxPrice: "300" }) });
  assert.equal(range.total, 2);
  assert.ok(range.items.every((item) => (item.price ?? 0) >= 100 && (item.price ?? 0) <= 300));
});

test("只看有券 + 组合筛选", async () => {
  const coupon = await queries.listPosts({ filters: F({ coupon: "1" }) });
  assert.equal(coupon.total, 3);
  assert.ok(coupon.items.every((item) => item.coupon !== ""));

  const combo = await queries.listPosts({
    filters: F({ platform: "京东", coupon: "1", maxPrice: "100" }),
  });
  assert.equal(combo.total, 1);
  assert.match(combo.items[0].title, /50 元/);
});

test("不同筛选条件不会命中同一份结果缓存", async () => {
  const all = await queries.listPosts({});
  const jd = await queries.listPosts({ filters: F({ platform: "京东" }) });
  const allAgain = await queries.listPosts({});
  assert.equal(all.total, 6);
  assert.equal(jd.total, 3);
  assert.equal(allAgain.total, 6, "缓存键漏掉筛选维度会让「全部」返回京东的 3 条");
});

test("搜索词 + 筛选组合不会绕过筛选条件", async () => {
  const res = await queries.listPosts({ q: "显卡", filters: F({ platform: "京东" }) });
  assert.equal(res.total, 2, "FTS 分支若直接 return 会漏掉平台条件");
  assert.ok(res.items.every((item) => item.platform === "京东"));
});

test("筛选条件下分页 total 与 pages 仍然正确", async () => {
  const res = await queries.listPosts({ pageSize: 2, filters: F({ platform: "京东" }) });
  assert.equal(res.total, 3);
  assert.equal(res.pages, 2);
  assert.equal(res.items.length, 2);
});

test("getPlatforms 返回去空、去重、有序的真实平台", async () => {
  const platforms = await queries.getPlatforms();
  assert.deepEqual(platforms, ["京东", "拼多多", "淘宝"]);
});

test("价格升序：NULL 价格排最后", async () => {
  const res = await queries.listPosts({ filters: F({ sort: "priceAsc" }) });
  assert.deepEqual(
    res.items.map((item) => (item.price === null ? null : Number(item.price))),
    [50, 150, 200, 500, 900, null]
  );
});

test("价格降序：NULL 价格排最后", async () => {
  const res = await queries.listPosts({ filters: F({ sort: "priceDesc" }) });
  assert.deepEqual(
    res.items.map((item) => (item.price === null ? null : Number(item.price))),
    [900, 500, 200, 150, 50, null]
  );
});

test("隐藏广告：is_ad=1 的帖子不进列表，且搜索+FTS 不会绕过", async () => {
  const ad = await db.one<{ id: number }>(
    "SELECT id FROM posts WHERE fingerprint = 'filter-1' LIMIT 1"
  );
  assert.ok(ad?.id, "应能定位到测试帖");
  await db.run("UPDATE posts SET is_ad = 1 WHERE id = ?", [ad!.id]);
  try {
    const all = await queries.listPosts({});
    assert.equal(all.total, 6, "不隐藏时广告帖仍展示");

    const hidden = await queries.listPosts({ filters: F({ hideAds: "1" }) });
    assert.equal(hidden.total, 5, "hideAds 必须在 SQL 里排除 is_ad=1");
    assert.ok(!hidden.items.some((item) => item.id === ad!.id));

    const searchHidden = await queries.listPosts({ q: "显卡", filters: F({ hideAds: "1" }) });
    assert.ok(
      !searchHidden.items.some((item) => item.id === ad!.id),
      "搜索分支不能绕过 hideAds（FTS 无 is_ad 条件，必须回退 LIKE）"
    );
  } finally {
    await db.run("UPDATE posts SET is_ad = 0 WHERE id = ?", [ad!.id]);
  }
});

test("品类筛选命中关键词，且搜索+品类组合不绕过条件", async () => {
  // 6 条夹具里 3 条标题含「显卡」、1 条含「硬盘」，都属数码关键词
  const digital = await queries.listPosts({ filters: F({ category: "digital" }) });
  assert.equal(digital.total, 4);
  assert.ok(digital.items.every((item) => /显卡|硬盘/.test(item.title)));

  // 母婴在夹具里没有关键词：必须返回空，不能「放宽成全部」
  const baby = await queries.listPosts({ filters: F({ category: "baby" }) });
  assert.equal(baby.total, 0);

  // 搜索 + 品类：必须回退 LIKE 并同时满足两边，不能走 FTS 丢掉 category
  const both = await queries.listPosts({ q: "显卡", filters: F({ category: "digital" }) });
  assert.equal(both.total, 3);
  assert.ok(both.items.every((item) => /显卡/.test(item.title)));

  // 品类 + 平台组合：交集而非并集
  const jdDigital = await queries.listPosts({
    filters: F({ category: "digital", platform: "京东" }),
  });
  assert.equal(jdDigital.total, 3, "京东显卡×2 + 京东硬盘×1");
});

test("时间段：覆盖区间命中全部 6 条，单边边界与 includeExpired 不受影响", async () => {
  // 夹具都在 54–59 分钟前：120 分钟前的日期到今天必然完整覆盖
  const from = dateOnly(stampMinutesAgo(120));
  const to = dateOnly(stamp());

  const covered = await queries.listPosts({ filters: F({ dateFrom: from, dateTo: to }) });
  assert.equal(covered.total, 6);
  assert.equal(covered.items.length, 6);

  const onlyFrom = await queries.listPosts({ filters: F({ dateFrom: from }) });
  assert.equal(onlyFrom.total, 6, "仅 dateFrom 时只加下界，不误伤更早的帖");
  const onlyTo = await queries.listPosts({ filters: F({ dateTo: to }) });
  assert.equal(onlyTo.total, 6, "仅 dateTo 时只加上界");

  assert.equal(
    (await queries.listPosts({ filters: F({ dateFrom: from, dateTo: to }), includeExpired: true }))
      .total,
    6,
    "includeExpired 不应影响时间段条件"
  );
});

test("时间段：区间之外返回 0 条", async () => {
  assert.equal((await queries.listPosts({ filters: F({ dateTo: "2000-01-01" }) })).total, 0);
  assert.equal((await queries.listPosts({ filters: F({ dateFrom: "2999-01-01" }) })).total, 0);
});

test("搜索 + 时间段：必须回退 LIKE 且不丢时间段条件", async () => {
  const from = dateOnly(stampMinutesAgo(120));
  const to = dateOnly(stamp());

  const excluded = await queries.listPosts({
    q: "显卡",
    filters: F({ dateTo: "2000-01-01" }),
  });
  assert.equal(excluded.total, 0, "FTS 分支只带过期截止，若走 FTS 会静默丢掉 dateTo 并返回显卡帖");

  const covered = await queries.listPosts({
    q: "显卡",
    filters: F({ dateFrom: from, dateTo: to }),
  });
  assert.equal(
    covered.total,
    3,
    "夹具标题含「显卡」的共 3 条（京东 50/500、淘宝 900），全部落在区间内"
  );
  assert.ok(covered.items.every((item) => item.title.includes("显卡")));
});

test("时间段边界日：起止同一天命中当天帖，前后一天不命中", async () => {
  const fingerprint = `filter-boundary-2026-01-15-${process.pid}`;
  const publishedAt = "2026-01-15 12:00:00";
  await db.insert(
    `INSERT INTO posts (channel_id, title, content, platform, price, coupon, status,
       published_at, fingerprint, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'published', ?, ?, ?)`,
    [
      channelId,
      "边界日测试帖 2026-01-15",
      "边界日测试帖 2026-01-15",
      "京东",
      100,
      "",
      publishedAt,
      fingerprint,
      publishedAt,
    ]
  );
  try {
    const sameDay = await queries.listPosts({
      filters: F({ dateFrom: "2026-01-15", dateTo: "2026-01-15" }),
    });
    assert.equal(sameDay.total, 1, "起止同一天应覆盖当天 00:00:00–23:59:59 整天");
    assert.equal(sameDay.items[0].title, "边界日测试帖 2026-01-15");
    assert.equal(sameDay.items[0].published_at, publishedAt);

    const dayBefore = await queries.listPosts({ filters: F({ dateTo: "2026-01-14" }) });
    assert.equal(dayBefore.total, 0, "结束日期早于发帖日不命中");

    // 夹具（今天）仍满足 >= 2026-01-16，这里只断言边界帖本身不被命中
    const dayAfter = await queries.listPosts({ filters: F({ dateFrom: "2026-01-16" }) });
    assert.ok(
      !dayAfter.items.some((item) => item.title === "边界日测试帖 2026-01-15"),
      "开始日期晚于发帖日不命中"
    );

    const withPreviousDay = await queries.listPosts({
      filters: F({ dateFrom: "2026-01-14", dateTo: "2026-01-15" }),
    });
    assert.equal(withPreviousDay.total, 1, "[01-14, 01-15] 应包含边界日当天的帖");
  } finally {
    await db.run("DELETE FROM posts WHERE fingerprint = ?", [fingerprint]);
  }
});

test("时间段：published_at 为空串的脏行不会被仅 dateTo 的字典序比较带入", async () => {
  const fingerprint = `filter-empty-published-${process.pid}`;
  const title = "空日期脏行测试帖";
  await db.insert(
    `INSERT INTO posts (channel_id, title, content, platform, price, coupon, status,
       published_at, fingerprint, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'published', ?, ?, ?)`,
    [channelId, title, title, "京东", 100, "", "", fingerprint, stamp()]
  );
  try {
    // pageSize 20 换一个缓存键，避免命中前面「仅 dateTo=今天」缓存的 6 条结果而测不出漏网
    const toToday = await queries.listPosts({
      pageSize: 20,
      filters: F({ dateTo: dateOnly(stamp()) }),
    });
    assert.ok(!toToday.items.some((item) => item.title === title), "空日期行不得被 dateTo 带入");
    assert.equal(toToday.total, 6, "只应命中 6 条夹具");

    const toMax = await queries.listPosts({ filters: F({ dateTo: "2999-12-31" }) });
    assert.ok(!toMax.items.some((item) => item.title === title), "空日期行不得被 dateTo 带入");
    assert.equal(toMax.total, 6, "只应命中 6 条夹具");
  } finally {
    await db.run("DELETE FROM posts WHERE fingerprint = ?", [fingerprint]);
  }
  assert.equal((await queries.listPosts({})).total, 6, "清理后夹具仍为 6 条");
});
