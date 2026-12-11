import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import { invalidateReadCache } from "../src/lib/cache.ts";
import { stamp } from "../src/lib/format.ts";
import type { LowPriceCandidate, LowPriceDigestRow } from "../src/lib/price-rank.ts";
import { pickDigestTarget, rankLowestPrices } from "../src/lib/price-rank.ts";
import { rankByDiscount } from "../src/lib/discount.ts";

type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

const TMP_DIR = path.join(os.tmpdir(), `zhxb-low-price-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let queries: QueriesModule;
let channelId = 0;

before(async () => {
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  // queries.ts 内部有不带扩展名的 import；动态 import 前注册与 queries.test.ts 相同的解析钩子。
  register("./support/loader.mjs", import.meta.url);
  db = await import("../src/lib/db.ts");
  queries = await import("../src/lib/queries.ts");
  const row = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
  channelId = Number(row?.id ?? 0);
  assert.ok(channelId > 0, "空库初始化后应当有默认频道");
});

after(async () => {
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function makeRow(overrides: Partial<LowPriceCandidate> = {}): LowPriceCandidate {
  return {
    id: 1,
    title: "",
    content: "",
    coupon: "",
    price: 100,
    published_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeDigestRow(overrides: Partial<LowPriceDigestRow> = {}): LowPriceDigestRow {
  return { ...makeRow(), affiliate_link_id: null, ...overrides };
}

test("正常升序：按券后价从低到高，第一名最便宜", () => {
  const ranked = rankLowestPrices([
    makeRow({ id: 1, price: 30 }),
    makeRow({ id: 2, price: 10 }),
    makeRow({ id: 3, price: 20 }),
  ]);
  assert.deepEqual(
    ranked.map((r) => r.id),
    [2, 3, 1]
  );
  assert.deepEqual(
    ranked.map((r) => r.finalPrice),
    [10, 20, 30]
  );
});

test("含折扣信息：文本里的到手价覆盖库内价，并带出原价与力度", () => {
  const ranked = rankLowestPrices([
    makeRow({ id: 1, title: "原价 ¥199 到手 ¥39", price: 999 }),
    makeRow({ id: 2, price: 50 }),
  ]);
  assert.deepEqual(
    ranked.map((r) => r.id),
    [1, 2]
  );
  assert.equal(ranked[0].finalPrice, 39);
  assert.equal(ranked[0].originalPrice, 199);
  assert.equal(ranked[0].percent, 80.4);
  assert.equal(ranked[1].originalPrice, null);
  assert.equal(ranked[1].percent, null);
});

test("无原价仍入榜：解析不到折扣信息时以库内价兜底，不淘汰", () => {
  const ranked = rankLowestPrices([
    makeRow({ id: 1, title: "限时好价", price: 5 }),
    makeRow({ id: 2, title: "限时好价", price: 9 }),
  ]);
  assert.equal(ranked.length, 2);
  assert.deepEqual(
    ranked.map((r) => r.id),
    [1, 2]
  );
  assert.equal(ranked[0].finalPrice, 5);
  assert.equal(ranked[0].originalPrice, null);
  assert.equal(ranked[0].percent, null);
});

test("拒绝 price=0", () => {
  assert.deepEqual(rankLowestPrices([makeRow({ id: 1, price: 0 })]), []);
});

test("拒绝负数 price", () => {
  assert.deepEqual(rankLowestPrices([makeRow({ id: 1, price: -1 })]), []);
});

test("拒绝 NaN price", () => {
  assert.deepEqual(rankLowestPrices([makeRow({ id: 1, price: Number.NaN })]), []);
});

test("拒绝 Infinity price", () => {
  assert.deepEqual(rankLowestPrices([makeRow({ id: 1, price: Number.POSITIVE_INFINITY })]), []);
});

test("拒绝字符串 price", () => {
  assert.deepEqual(rankLowestPrices([makeRow({ id: 1, price: "39" as unknown as number })]), []);
});

test("拒绝 suspect：即便文本能解析出到手价也不入榜", () => {
  const suspect = makeRow({
    id: 1,
    title: "原价 ¥199 到手 ¥9",
    price: 50,
    price_flag: "suspect",
  });
  const ranked = rankLowestPrices([suspect, makeRow({ id: 2, price: 20 })]);
  assert.deepEqual(
    ranked.map((r) => r.id),
    [2]
  );
  assert.deepEqual(rankLowestPrices([suspect]), []);
});

test("同价时按优惠比例降序，无比例排最后", () => {
  const ranked = rankLowestPrices([
    makeRow({ id: 1, price: 50 }),
    makeRow({ id: 2, title: "原价 ¥100 到手 ¥50", price: 50 }),
    makeRow({ id: 3, title: "原价 ¥200 到手 ¥50", price: 50 }),
  ]);
  assert.deepEqual(
    ranked.map((r) => r.id),
    [3, 2, 1]
  );
  assert.deepEqual(
    ranked.map((r) => r.percent),
    [75, 50, null]
  );
});

test("同价同比例按发布时间倒序", () => {
  const ranked = rankLowestPrices([
    makeRow({
      id: 1,
      title: "原价 ¥100 到手 ¥50",
      price: 50,
      published_at: "2026-01-01T00:00:00.000Z",
    }),
    makeRow({
      id: 2,
      title: "原价 ¥100 到手 ¥50",
      price: 50,
      published_at: "2026-02-01T00:00:00.000Z",
    }),
  ]);
  assert.deepEqual(
    ranked.map((r) => r.id),
    [2, 1]
  );
});

test("同价同比例同时间按 id 倒序", () => {
  const rows = [1, 3, 2].map((id) => makeRow({ id, title: "原价 ¥100 到手 ¥50", price: 50 }));
  assert.deepEqual(
    rankLowestPrices(rows).map((r) => r.id),
    [3, 2, 1]
  );
});

test("limit 截断与默认值 20", () => {
  const rows = Array.from({ length: 25 }, (_, index) =>
    makeRow({ id: index + 1, price: 99 - index })
  );
  assert.equal(rankLowestPrices(rows).length, 20);
  assert.deepEqual(
    rankLowestPrices(rows, 3).map((r) => r.id),
    [25, 24, 23]
  );
});

test("limit 非法或 <=0 返回空数组且不抛异常", () => {
  const rows = [makeRow({ id: 1, price: 10 }), makeRow({ id: 2, price: 20 })];
  assert.deepEqual(rankLowestPrices(rows, 0), []);
  assert.deepEqual(rankLowestPrices(rows, -1), []);
  assert.deepEqual(rankLowestPrices(rows, Number.NaN), []);
  assert.deepEqual(rankLowestPrices(rows, Number.POSITIVE_INFINITY), []);
  assert.deepEqual(
    rankLowestPrices(rows, 1.9).map((r) => r.id),
    [1]
  );
});

test("与 rankByDiscount 口径互不干扰：最划算第一 ≠ 最低价第一", () => {
  const rows = [
    makeRow({ id: 1, title: "原价 ¥12 到手 ¥10", price: 10 }),
    makeRow({ id: 2, title: "原价 ¥100 到手 ¥20", price: 20 }),
  ];
  const byDiscount = rankByDiscount(rows);
  const byLowestPrice = rankLowestPrices(rows);
  assert.deepEqual(
    byDiscount.map((r) => r.id),
    [2, 1]
  );
  assert.deepEqual(
    byLowestPrice.map((r) => r.id),
    [1, 2]
  );
  assert.notEqual(byDiscount[0].id, byLowestPrice[0].id);
});

test("千分位只影响文本解析，数值精度不丢", () => {
  const ranked = rankLowestPrices([
    makeRow({ id: 1, title: "日常价 1,299 券后 899", price: 1234.5 }),
    makeRow({ id: 2, price: 900 }),
  ]);
  assert.deepEqual(
    ranked.map((r) => r.id),
    [1, 2]
  );
  assert.equal(ranked[0].finalPrice, 899);
  assert.equal(ranked[0].originalPrice, 1299);
  assert.equal(ranked[0].percent, 30.8);
});

test("空数组与非数组输入返回空数组", () => {
  assert.deepEqual(rankLowestPrices([]), []);
  assert.deepEqual(rankLowestPrices(null as unknown as LowPriceCandidate[]), []);
});

test("日报选品：跳过没有可结算推广链的候选，取第一条有链的最低到手价", () => {
  const ranked = rankLowestPrices(
    [
      makeDigestRow({ id: 1, price: 10 }),
      makeDigestRow({ id: 2, price: 20, affiliate_link_id: 0 }),
      makeDigestRow({ id: 3, price: 30, affiliate_link_id: 88 }),
      makeDigestRow({ id: 4, price: 40, affiliate_link_id: 99 }),
    ],
    10
  );
  const target = pickDigestTarget(ranked);
  assert.equal(target?.post.id, 3);
  assert.equal(target?.linkId, 88);
});

test("日报选品：无推广链、非法 id 或非数组时返回 null", () => {
  assert.equal(pickDigestTarget([]), null);
  assert.equal(pickDigestTarget(null as unknown as LowPriceDigestRow[]), null);
  assert.equal(
    pickDigestTarget([
      makeDigestRow({ id: 1, price: 10, affiliate_link_id: null }),
      makeDigestRow({ id: 2, price: 20, affiliate_link_id: -5 }),
      makeDigestRow({ id: 3, price: 30, affiliate_link_id: 1.5 }),
    ]),
    null
  );
});

test("日报选品：不重排，严格按调用方给出的到手价顺序取第一条", () => {
  const target = pickDigestTarget([
    makeDigestRow({ id: 9, price: 99, affiliate_link_id: 7 }),
    makeDigestRow({ id: 2, price: 2, affiliate_link_id: 5 }),
  ]);
  assert.equal(target?.post.id, 9);
  assert.equal(target?.linkId, 7);
});

test("查询层不截断候选：第 20001 条真实最低价仍必须排第一", async () => {
  const insertSql = `INSERT INTO posts (channel_id, title, content, source_name, source_url, platform, status,
       is_pinned, is_ad, hot, pv, published_at, fingerprint, created_at, price, price_flag)
     VALUES (?, ?, ?, '测试源', 'https://example.com/p', '', 'published', 0, 0, 0, 0, ?, ?, ?, ?, ?)`;
  await db.transaction((raw) => {
    for (let i = 1; i <= 20001; i += 1) {
      // id=1 同时是「按 id 倒序的第 20001 条」和「发布时间最早的一条」，
      // 旧 SQL 无论按 id 还是 published_at 先排再 LIMIT 20000，都会把它截掉。
      const at = stamp(new Date(Date.now() - (20002 - i) * 1000));
      const price = i === 1 ? 1 : 1000 + (i % 97);
      raw.run(insertSql, [
        channelId,
        `最低价回归 ${i}`,
        `最低价回归 ${i}`,
        at,
        `low-price-${i}`,
        at,
        price,
        "ok",
      ]);
    }
  });
  invalidateReadCache();

  const ranked = await queries.rankLowestPrices(1);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0]?.id, 1, "候选集被 LIMIT 截断会让真正最低价落榜");
  assert.equal(ranked[0]?.finalPrice, 1);
});
