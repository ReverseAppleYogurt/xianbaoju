/**
 * 官方热榜入库/节流（official-rank-publish.ts）与 worker 路由挂载的回归测试。
 *
 * 与 queries.test.ts 同样的隔离方式：DB_PATH 指向 os.tmpdir() 下的独立库，
 * 每个用例前删库重开（ensureDefaults 种入 official-rank 频道），不写真实数据库、不联网。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import { allowedExternalUrl } from "../src/lib/allowlist.ts";
import { parseStamp, stamp } from "../src/lib/format.ts";
import { OFFICIAL_RANK_SOURCE_NAME } from "../src/lib/official-rank.ts";
import type { JdUnionConfig } from "../src/lib/jd-union.ts";

type DbModule = typeof import("../src/lib/db.ts");
type PublishModule = typeof import("../src/lib/official-rank-publish.ts");
type LockModule = typeof import("../src/lib/lock.ts");
type CacheModule = typeof import("../src/lib/cache.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

// src/ 内部 import 不带扩展名，测试进程补一个 .ts 解析钩子（见 tests/support/loader.mjs）
register("./support/loader.mjs", import.meta.url);

const TMP_DIR = path.join(os.tmpdir(), `zhxb-official-rank-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let publish: PublishModule;
let lock: LockModule;
let cache: CacheModule;
let queries: QueriesModule;

const jdConfig: JdUnionConfig = {
  appKey: "test-jd-key",
  appSecret: "test-jd-secret",
  pid: "site-1",
  siteId: "1001",
  positionId: "2002",
  apiUrl: "https://api.jd.test/router",
  sceneId: "1",
  timeoutMs: 3_000,
  maxRetries: 0,
  qps: 10,
  cacheTtlMs: 600_000,
};

const NO_CONFIGS = { jd: null, tb: null, pdd: null };

before(async () => {
  // 必须在 import db.ts 之前设置：DB_PATH 是模块级常量，只读一次
  process.env.DB_PATH = DB_FILE;
  // CI 可能全局导出 SEED_DEMO=1（冒烟用），测试库必须保持干净
  delete process.env.SEED_DEMO;
  delete process.env.OFFICIAL_RANK_INTERVAL_MIN;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  publish = await import("../src/lib/official-rank-publish.ts");
  lock = await import("../src/lib/lock.ts");
  cache = await import("../src/lib/cache.ts");
  queries = await import("../src/lib/queries.ts");
});

after(async () => {
  // better-sqlite3 持有文件句柄，必须显式关闭后才能在 Windows 上删目录
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** 每个用例一个全新的空库（含默认频道种子） */
async function freshDb(): Promise<void> {
  await db.closeStore();
  fs.rmSync(DB_FILE, { force: true, maxRetries: 10, retryDelay: 50 });
  fs.rmSync(`${DB_FILE}-wal`, { force: true, maxRetries: 10, retryDelay: 50 });
  fs.rmSync(`${DB_FILE}-shm`, { force: true, maxRetries: 10, retryDelay: 50 });
  const g = globalThis as unknown as { __zhxbLocks?: Map<string, number> };
  g.__zhxbLocks?.clear();
  const row = await db.one<{ id: number }>(`SELECT id FROM channels WHERE slug = 'official-rank'`);
  assert.ok(Number(row?.id ?? 0) > 0, "空库初始化后应当种入 official-rank 频道");
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 0, "新库不应带演示数据");
}

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const row = await db.one<{ c: number }>(sql, params);
  return Number(row?.c ?? 0);
}

function jdItem(over: Record<string, unknown> = {}) {
  return {
    skuId: "100012043978",
    itemId: "ITEM_HIGH",
    skuName: "高佣纸巾",
    priceInfo: { lowestPrice: 19.9, lowestCouponPrice: 15.9, price: 19.9 },
    commissionInfo: { commission: 9, commissionShare: 40 },
    materialUrl: "jingfen.jd.com/detail/AAAAAAAAAAAAAAAA_bbbbbbbbbbbbbbbb.html",
    imageInfo: { imageList: [{ url: "https://img14.360buyimg.com/pop/a.jpg" }] },
    shopInfo: { shopName: "测试旗舰店" },
    ...over,
  };
}

function fakeJdFetch() {
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body ?? ""));
    if (body.get("method") === "jd.union.open.goods.jingfen.query") {
      return new Response(
        JSON.stringify({
          jd_union_open_goods_jingfen_query_responce: {
            queryResult: JSON.stringify({
              code: 200,
              data: [
                jdItem(),
                jdItem({
                  skuId: "100012043979",
                  itemId: "ITEM_LOW",
                  skuName: "低佣垃圾袋",
                  commissionInfo: { commission: 0.1, commissionShare: 1 },
                  materialUrl: "jingfen.jd.com/detail/CCCCCCCCCCCCCCCC_dddddddddddddddd.html",
                }),
              ],
            }),
          },
        }),
        { status: 200 }
      );
    }
    const req = JSON.parse(String(body.get("360buy_param_json") ?? "{}")) as {
      promotionCodeReq?: { materialId?: string };
    };
    const mid = req.promotionCodeReq?.materialId ?? "";
    return new Response(
      JSON.stringify({
        jd_union_open_promotion_common_get_responce: {
          getResult: JSON.stringify({
            code: 200,
            data: { clickURL: `https://union-click.jd.com/jdc?e=${encodeURIComponent(mid)}` },
          }),
        },
      }),
      { status: 200 }
    );
  }) as typeof fetch;
  return fetchImpl;
}

test("dryRun 只生成 planned 记录，不写 posts/post_links/channels_meta", async () => {
  await freshDb();
  const nowMs = Date.UTC(2026, 11, 31, 2, 0, 0);
  const result = await publish.runOfficialRank({
    dryRun: true,
    configs: { jd: jdConfig, tb: null, pdd: null },
    platforms: ["jd"],
    fetchImpl: fakeJdFetch(),
    nowMs,
  });
  assert.equal(result.dryRun, true);
  assert.equal(result.publishedCount, 0);
  const jd = result.platforms[0];
  assert.equal(jd.status, "ok");
  assert.equal(jd.records.length, 2);
  assert.deepEqual(
    jd.records.map((r) => r.status),
    ["planned", "planned"]
  );
  assert.equal(
    jd.records.some((r) => r.postId !== undefined),
    false
  );
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 0);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM post_links"), 0);
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM channels_meta WHERE k = ?", [
      publish.OFFICIAL_RANK_LAST_RUN_KEY,
    ]),
    0
  );
});

test("真实发布：写入 posts 与 post_links，24h 过期、指纹/来源/频道/推广链正确", async () => {
  await freshDb();
  const nowMs = Date.UTC(2026, 11, 31, 2, 0, 0);
  const result = await publish.runOfficialRank({
    configs: { jd: jdConfig, tb: null, pdd: null },
    platforms: ["jd"],
    fetchImpl: fakeJdFetch(),
    nowMs,
  });
  assert.equal(result.publishedCount, 2);
  assert.equal(result.dryRun, false);
  const channel = await db.one<{ id: number }>(
    `SELECT id FROM channels WHERE slug = 'official-rank' LIMIT 1`
  );
  assert.ok(channel && channel.id > 0);
  assert.equal(result.channelId, channel.id);

  const posts = await db.all<{
    id: number;
    channel_id: number;
    title: string;
    source_name: string;
    source_url: string;
    status: string;
    is_ad: number;
    published_at: string;
    expires_at: string;
    expiry_confidence: number;
    fingerprint: string;
    monetizable: number;
  }>("SELECT * FROM posts ORDER BY id ASC");
  assert.equal(posts.length, 2);
  const first = posts[0];
  assert.equal(first.channel_id, channel.id);
  assert.equal(first.source_name, OFFICIAL_RANK_SOURCE_NAME);
  assert.equal(first.status, "published");
  assert.equal(first.is_ad, 0);
  assert.equal(first.expiry_confidence, 2);
  assert.equal(first.source_url, "https://item.jd.com/100012043978.html");
  assert.equal(first.title.startsWith("京东热销榜TOP1｜"), true);
  assert.match(first.fingerprint, /^official-rank\|jd\|20261231\|[0-9a-f]{16}$/);
  assert.equal(
    parseStamp(first.expires_at).getTime() - parseStamp(first.published_at).getTime(),
    24 * 3_600_000
  );
  assert.equal(first.monetizable, 1);

  const links = await db.all<{
    post_id: number;
    raw_url: string;
    target_url: string;
    label: string;
    clicks: number;
    provider: string;
  }>(
    "SELECT post_id, raw_url, target_url, label, clicks, provider FROM post_links ORDER BY id ASC"
  );
  assert.equal(links.length, 2);
  for (const link of links) {
    assert.equal(link.provider, "jd");
    assert.equal(link.label, "京东直达链接");
    assert.equal(link.clicks, 0);
    assert.equal(link.target_url.startsWith("https://union-click.jd.com/jdc?e="), true);
    assert.ok(allowedExternalUrl(link.target_url), "推广链必须过 /go 外部白名单");
    const post = posts.find((p) => p.id === link.post_id);
    assert.ok(post, "post_links 必须挂在刚插入的帖上");
    assert.equal(link.raw_url, post.source_url);
  }
  const jd = result.platforms[0];
  assert.deepEqual(
    jd.records.map((r) => r.status),
    ["published", "published"]
  );
  assert.equal(
    jd.records.every((r) => (r.postId ?? 0) > 0 && (r.linkId ?? 0) > 0),
    true
  );
});

test("同日重跑判 duplicate；跨日过期后可重新发布", async () => {
  await freshDb();
  const nowMs = Date.UTC(2026, 11, 31, 2, 0, 0);
  const base = {
    configs: { jd: jdConfig, tb: null, pdd: null },
    platforms: ["jd"],
    fetchImpl: fakeJdFetch(),
  };
  const first = await publish.runOfficialRank({ ...base, nowMs });
  assert.equal(first.publishedCount, 2);
  const again = await publish.runOfficialRank({ ...base, nowMs: nowMs + 60_000 });
  assert.equal(again.publishedCount, 0);
  assert.deepEqual(
    again.platforms[0].records.map((r) => r.status),
    ["duplicate", "duplicate"]
  );
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 2);
  const next = await publish.runOfficialRank({ ...base, nowMs: nowMs + 24 * 3_600_000 + 60_000 });
  assert.equal(next.publishedCount, 2);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 4);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM post_links"), 4);
});

test("runOfficialRankIfDue：dryRun 不写节流键；成功跑后写 last_run 且间隔内返回 null", async () => {
  await freshDb();
  const base = {
    configs: { jd: jdConfig, tb: null, pdd: null },
    platforms: ["jd"],
    fetchImpl: fakeJdFetch(),
  };
  const dry = await publish.runOfficialRankIfDue({ ...base, dryRun: true });
  assert.ok(dry);
  assert.equal(dry.dryRun, true);
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM channels_meta WHERE k = ?", [
      publish.OFFICIAL_RANK_LAST_RUN_KEY,
    ]),
    0
  );
  const first = await publish.runOfficialRankIfDue(base);
  assert.ok(first);
  assert.equal(first.publishedCount, 2);
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM channels_meta WHERE k = ?", [
      publish.OFFICIAL_RANK_LAST_RUN_KEY,
    ]),
    1
  );
  const second = await publish.runOfficialRankIfDue(base);
  assert.equal(second, null);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 2);
});

test("全平台未配置：返回 disabled 且不写 last_run，补好配置后无需等满间隔", async () => {
  await freshDb();
  const first = await publish.runOfficialRankIfDue({ configs: NO_CONFIGS });
  assert.ok(first);
  assert.deepEqual(
    first.platforms.map((p) => p.platform),
    ["jd", "tb", "pdd"]
  );
  assert.equal(
    first.platforms.every((p) => p.status === "disabled"),
    true
  );
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM channels_meta WHERE k = ?", [
      publish.OFFICIAL_RANK_LAST_RUN_KEY,
    ]),
    0
  );
  const second = await publish.runOfficialRankIfDue({
    configs: { jd: jdConfig, tb: null, pdd: null },
    platforms: ["jd"],
    fetchImpl: fakeJdFetch(),
  });
  assert.ok(second);
  assert.equal(second.publishedCount, 2);
});

test("platforms 过滤：非法值全丢弃时回退全平台，合法子集只跑指定平台", async () => {
  await freshDb();
  const fallback = await publish.runOfficialRank({
    platforms: ["not-a-platform"],
    configs: NO_CONFIGS,
  });
  assert.deepEqual(
    fallback.platforms.map((p) => p.platform),
    ["jd", "tb", "pdd"]
  );
  const subset = await publish.runOfficialRank({
    dryRun: true,
    platforms: ["JD"],
    configs: { jd: jdConfig, tb: null, pdd: null },
    fetchImpl: fakeJdFetch(),
  });
  assert.deepEqual(
    subset.platforms.map((p) => p.platform),
    ["jd"]
  );
});

test("持锁时返回 throttled 且不写库", async () => {
  await freshDb();
  const release = lock.tryLock("official-rank");
  assert.ok(release);
  try {
    const res = await publish.runOfficialRank({
      dryRun: true,
      configs: { jd: jdConfig, tb: null, pdd: null },
      platforms: ["jd"],
      fetchImpl: fakeJdFetch(),
    });
    assert.equal(res.throttled, true);
    assert.deepEqual(res.platforms, []);
    assert.equal(res.publishedCount, 0);
  } finally {
    release?.();
  }
});

test("worker 路由挂载：officialRank 手动分支与主通道 runOfficialRankIfDue 调用点", () => {
  const route = fs.readFileSync(
    new URL("../src/app/api/worker/run/route.ts", import.meta.url),
    "utf8"
  );
  assert.equal(route.includes("if (body.officialRank) {"), true);
  assert.equal(route.includes("runOfficialRank({"), true);
  assert.equal(route.includes("officialRank = await runOfficialRankIfDue();"), true);
  // 返回体两次合法扩展：huodong-sync 接线（2026-12-31）+ autoDedupe 接线（98e8b03）；
  // officialRank 仍在返回体内，非放宽（语义等价更新，修复 98e8b03 起的过时断言）
  assert.equal(
    route.includes(
      "return NextResponse.json({ results, autoReview, officialRank, huodongSync, autoDedupe });"
    ),
    true
  );
});

// ---------------- 2026-12-31 用户指令：官方热榜自动内容去重（纯追加用例） ----------------

/** 种子帖：伪造 fingerprint / source_url，确保 only 第三道（24h 相似标题兜底）判据生效 */
async function seedOfficialRankPost(fields: {
  title: string;
  price?: number | null;
  platform?: string;
  publishedAtMs: number;
}): Promise<void> {
  const channel = await db.one<{ id: number }>(
    `SELECT id FROM channels WHERE slug = 'official-rank' LIMIT 1`
  );
  assert.ok(channel, "official-rank 频道应存在");
  await db.run(
    `INSERT INTO posts (channel_id, title, content, image, source_name, source_url, author, platform, price,
      price_flag, status, is_pinned, is_ad, hot, pv, published_at, expires_at, expiry_confidence, fingerprint, created_at)
     VALUES (?, ?, '', '', ?, ?, '', ?, ?, '', 'published', 0, 0, 0, 0, ?, ?, 2, ?, ?)`,
    [
      channel.id,
      fields.title,
      OFFICIAL_RANK_SOURCE_NAME,
      `https://seed.example.com/${encodeURIComponent(fields.title)}`,
      fields.platform ?? "jd",
      fields.price ?? null,
      stamp(new Date(fields.publishedAtMs)),
      stamp(new Date(fields.publishedAtMs)),
      `seed|${fields.title}`,
      stamp(new Date(fields.publishedAtMs)),
    ]
  );
}

function driftingJdFetch(): typeof fetch {
  let round = 0;
  return (async (_url: string, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body ?? ""));
    if (body.get("method") === "jd.union.open.goods.jingfen.query") {
      round += 1;
      const token =
        round === 1 ? "AAAAAAAAAAAAAAAA_bbbbbbbbbbbbbbbb" : "ZZZZZZZZZZZZZZZZ_yyyyyyyyyyyyyyyy";
      return new Response(
        JSON.stringify({
          jd_union_open_goods_jingfen_query_responce: {
            queryResult: JSON.stringify({
              code: 200,
              data: [
                {
                  skuId: `10001204397${round}`,
                  itemId: `ITEM_R${round}`,
                  skuName: "高佣纸巾",
                  priceInfo: { lowestPrice: 19.9, price: 19.9 },
                  commissionInfo: { commission: 9, commissionShare: 40 },
                  materialUrl: `jingfen.jd.com/detail/${token}.html`,
                },
              ],
            }),
          },
        }),
        { status: 200 }
      );
    }
    const req = JSON.parse(String(body.get("360buy_param_json") ?? "{}")) as {
      promotionCodeReq?: { materialId?: string };
    };
    const mid = req.promotionCodeReq?.materialId ?? "";
    return new Response(
      JSON.stringify({
        jd_union_open_promotion_common_get_responce: {
          getResult: JSON.stringify({
            code: 200,
            data: { clickURL: `https://union-click.jd.com/jdc?e=${encodeURIComponent(mid)}` },
          }),
        },
      }),
      { status: 200 }
    );
  }) as typeof fetch;
}

test("2026-12-31 用户指令：官方热榜自动内容去重——24h 窗口内相似标题+价格同款判 duplicate", async () => {
  await freshDb();
  const nowMs = Date.UTC(2026, 11, 31, 2, 0, 0);
  await seedOfficialRankPost({
    title: "京东热销榜TOP1｜高佣纸巾",
    price: 19.9,
    publishedAtMs: nowMs - 3_600_000,
  });
  const result = await publish.runOfficialRank({
    dryRun: true,
    configs: { jd: jdConfig, tb: null, pdd: null },
    platforms: ["jd"],
    fetchImpl: fakeJdFetch(),
    nowMs,
  });
  // 种子 fingerprint/source_url 均与新帖不同：命中只能来自相似兜底
  assert.equal(result.platforms[0].records[0].status, "duplicate");
});

test("2026-12-31 用户指令：相似兜底——价格差>15% 的同款不拦", async () => {
  await freshDb();
  const nowMs = Date.UTC(2026, 11, 31, 2, 0, 0);
  await seedOfficialRankPost({
    title: "京东热销榜TOP1｜高佣纸巾",
    price: 100,
    publishedAtMs: nowMs - 3_600_000,
  });
  const result = await publish.runOfficialRank({
    dryRun: true,
    configs: { jd: jdConfig, tb: null, pdd: null },
    platforms: ["jd"],
    fetchImpl: fakeJdFetch(),
    nowMs,
  });
  assert.equal(result.platforms[0].records[0].status, "planned");
});

test("2026-12-31 用户指令：相似兜底——标题数字集合不相交不拦（TOP1 vs TOP2）", async () => {
  await freshDb();
  const nowMs = Date.UTC(2026, 11, 31, 2, 0, 0);
  await seedOfficialRankPost({
    title: "京东热销榜TOP2｜高佣纸巾",
    price: 19.9,
    publishedAtMs: nowMs - 3_600_000,
  });
  const result = await publish.runOfficialRank({
    dryRun: true,
    configs: { jd: jdConfig, tb: null, pdd: null },
    platforms: ["jd"],
    fetchImpl: fakeJdFetch(),
    nowMs,
  });
  assert.equal(result.platforms[0].records[0].status, "planned");
});

test("2026-12-31 用户指令：相似兜底——发布时间超 24h 窗口不拦", async () => {
  await freshDb();
  const nowMs = Date.UTC(2026, 11, 31, 2, 0, 0);
  await seedOfficialRankPost({
    title: "京东热销榜TOP1｜高佣纸巾",
    price: 19.9,
    publishedAtMs: nowMs - 25 * 3_600_000,
  });
  const result = await publish.runOfficialRank({
    dryRun: true,
    configs: { jd: jdConfig, tb: null, pdd: null },
    platforms: ["jd"],
    fetchImpl: fakeJdFetch(),
    nowMs,
  });
  assert.equal(result.platforms[0].records[0].status, "planned");
});

test("2026-12-31 用户指令：官方热榜自动内容去重——同 fetch 桩连续两轮，itemId/materialUrl/skuId 每批漂移仍判 duplicate", async () => {
  await freshDb();
  const nowMs = Date.UTC(2026, 11, 31, 2, 0, 0);
  const base = {
    configs: { jd: jdConfig, tb: null, pdd: null },
    platforms: ["jd"],
    fetchImpl: driftingJdFetch(),
  };
  const first = await publish.runOfficialRank({ ...base, nowMs });
  assert.deepEqual(
    first.platforms[0].records.map((r) => r.status),
    ["published"]
  );
  assert.equal(first.publishedCount, 1);
  const second = await publish.runOfficialRank({ ...base, nowMs: nowMs + 60_000 });
  assert.equal(second.publishedCount, 0);
  assert.deepEqual(
    second.platforms[0].records.map((r) => r.status),
    ["duplicate"]
  );
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM post_links"), 1);
});

// ---------------- 2026-12-31 用户指令：广告位换成三平台热销 TOP3 内容（纯追加用例） ----------------

type SeedRankPick = {
  title: string;
  platform: string;
  publishedAtMs?: number;
  expiresAtMs?: number;
  status?: string;
  invalidScore?: number;
  sourceName?: string;
  channelSlug?: string;
  image?: string;
  price?: number | null;
};

async function seedRankPick(fields: SeedRankPick): Promise<number> {
  const channel = await db.one<{ id: number }>(`SELECT id FROM channels WHERE slug = ? LIMIT 1`, [
    fields.channelSlug ?? "official-rank",
  ]);
  assert.ok(channel, `频道 ${fields.channelSlug ?? "official-rank"} 应存在`);
  const pubMs = fields.publishedAtMs ?? Date.now() - 60_000;
  const expMs = fields.expiresAtMs ?? pubMs + 24 * 3_600_000;
  await db.run(
    `INSERT INTO posts (channel_id, title, content, image, source_name, source_url, author, platform, price,
      price_flag, status, is_pinned, is_ad, hot, pv, published_at, expires_at, expiry_confidence, fingerprint, created_at, invalid_score)
     VALUES (?, ?, '', ?, ?, ?, '', ?, ?, '', ?, 0, 0, 0, 0, ?, ?, 2, ?, ?, ?)`,
    [
      channel.id,
      fields.title,
      fields.image ?? "",
      fields.sourceName ?? OFFICIAL_RANK_SOURCE_NAME,
      `https://seed.example.com/${encodeURIComponent(fields.title)}`,
      fields.platform,
      fields.price ?? null,
      fields.status ?? "published",
      stamp(new Date(pubMs)),
      stamp(new Date(expMs)),
      `pick|${fields.title}|${fields.publishedAtMs ?? 0}`,
      stamp(new Date(pubMs)),
      fields.invalidScore ?? 0,
    ]
  );
  const row = await db.one<{ id: number }>(`SELECT id FROM posts WHERE fingerprint = ? LIMIT 1`, [
    `pick|${fields.title}|${fields.publishedAtMs ?? 0}`,
  ]);
  return Number(row?.id ?? 0);
}

test("parseOfficialRankTitleRank：解析 TOP 名次，越界/缺失返回 0", () => {
  assert.equal(queries.parseOfficialRankTitleRank("京东热销榜TOP1｜高佣纸巾"), 1);
  assert.equal(queries.parseOfficialRankTitleRank("淘宝热销精选TOP3｜洗衣液"), 3);
  assert.equal(queries.parseOfficialRankTitleRank("拼多多热销榜TOP2|薯片"), 2);
  assert.equal(queries.parseOfficialRankTitleRank("京东热销榜TOP4｜越界"), 0);
  assert.equal(queries.parseOfficialRankTitleRank("京东热销榜TOP0｜越界"), 0);
  assert.equal(queries.parseOfficialRankTitleRank("普通帖没有名次"), 0);
  assert.equal(queries.parseOfficialRankTitleRank(""), 0);
});

test("getOfficialRankTopPicks：三平台各取最新 TOP1..TOP3，固定平台顺序，过滤过期/失效/非发布/错源/错频道", async () => {
  await freshDb();
  const now = Date.now();
  const live = now + 12 * 3_600_000;
  const old = now - 3 * 3_600_000;
  const recent = now - 3_600_000;

  // 京东：老批次 TOP1/TOP2/TOP3 + 新批次 TOP1/TOP3（同 rank 取最新，TOP2 回退老批次）
  const jdTop1New = await seedRankPick({
    title: "京东热销榜TOP1｜京东最新一号",
    platform: "京东",
    publishedAtMs: recent,
    expiresAtMs: live,
    price: 19.9,
  });
  await seedRankPick({
    title: "京东热销榜TOP1｜京东老一号",
    platform: "京东",
    publishedAtMs: old,
    expiresAtMs: live,
  });
  const jdTop2Old = await seedRankPick({
    title: "京东热销榜TOP2｜京东老二号",
    platform: "京东",
    publishedAtMs: old,
    expiresAtMs: live,
  });
  const jdTop3New = await seedRankPick({
    title: "京东热销榜TOP3｜京东最新三号",
    platform: "京东",
    publishedAtMs: recent,
    expiresAtMs: live,
  });
  // 干扰项：过期 TOP1、失效 TOP2、非发布 TOP3、错 source_name、错频道
  await seedRankPick({
    title: "京东热销榜TOP1｜已过期",
    platform: "京东",
    publishedAtMs: recent + 1_000,
    expiresAtMs: now - 60_000,
  });
  await seedRankPick({
    title: "京东热销榜TOP2｜已失效",
    platform: "京东",
    publishedAtMs: recent + 2_000,
    expiresAtMs: live,
    invalidScore: 80,
  });
  await seedRankPick({
    title: "京东热销榜TOP3｜待审核",
    platform: "京东",
    publishedAtMs: recent + 3_000,
    expiresAtMs: live,
    status: "pending",
  });
  await seedRankPick({
    title: "京东热销榜TOP1｜错来源名",
    platform: "京东",
    publishedAtMs: recent + 4_000,
    expiresAtMs: live,
    sourceName: "别的来源",
  });

  // 淘宝：仅 TOP2 有效，TOP1 过期、TOP3 失效；名次缺口按实际保留
  const tbTop2 = await seedRankPick({
    title: "淘宝热销精选TOP2｜淘宝二号",
    platform: "淘宝",
    publishedAtMs: recent,
    expiresAtMs: live,
    price: 9.9,
  });
  await seedRankPick({
    title: "淘宝热销精选TOP1｜淘宝已过期",
    platform: "淘宝",
    publishedAtMs: recent,
    expiresAtMs: now - 60_000,
  });
  await seedRankPick({
    title: "淘宝热销精选TOP3｜淘宝已失效",
    platform: "淘宝",
    publishedAtMs: recent,
    expiresAtMs: live,
    invalidScore: 60,
  });

  // 拼多多：同批 TOP1..TOP3
  const pddTop1 = await seedRankPick({
    title: "拼多多热销榜TOP1｜多多一号",
    platform: "拼多多",
    publishedAtMs: recent,
    expiresAtMs: live,
  });
  const pddTop2 = await seedRankPick({
    title: "拼多多热销榜TOP2｜多多二号",
    platform: "拼多多",
    publishedAtMs: recent,
    expiresAtMs: live,
  });
  const pddTop3 = await seedRankPick({
    title: "拼多多热销榜TOP3｜多多三号",
    platform: "拼多多",
    publishedAtMs: recent,
    expiresAtMs: live,
  });

  cache.invalidateCache("official-rank:top3");
  const picks = await queries.getOfficialRankTopPicks();
  assert.deepEqual(
    picks.map((p) => [p.platform, p.rank, p.id]),
    [
      ["京东", 1, jdTop1New],
      ["京东", 2, jdTop2Old],
      ["京东", 3, jdTop3New],
      ["淘宝", 2, tbTop2],
      ["拼多多", 1, pddTop1],
      ["拼多多", 2, pddTop2],
      ["拼多多", 3, pddTop3],
    ]
  );
  assert.equal(picks[0].title, "京东热销榜TOP1｜京东最新一号");
  assert.equal(picks[0].price, 19.9);
  assert.equal(picks[0].image, "");
});

test("getOfficialRankTopPicks：错频道帖不入选，空库返回空数组", async () => {
  await freshDb();
  cache.invalidateCache("official-rank:top3");
  assert.deepEqual(await queries.getOfficialRankTopPicks(), []);

  const other = await db.one<{ slug: string }>(
    `SELECT slug FROM channels WHERE slug <> 'official-rank' LIMIT 1`
  );
  assert.ok(other, "默认种子应存在其他频道");
  await seedRankPick({
    title: "京东热销榜TOP1｜错频道",
    platform: "京东",
    channelSlug: other.slug,
  });
  cache.invalidateCache("official-rank:top3");
  assert.deepEqual(await queries.getOfficialRankTopPicks(), []);
});

test("TbMaterialPicks 组件契约：渲染官方热榜 TOP3 站内帖链接，不再请求淘宝物料或输出广告文案", () => {
  const source = fs.readFileSync(
    new URL("../src/components/tb-material-picks.tsx", import.meta.url),
    "utf8"
  );
  assert.equal(source.includes("getOfficialRankTopPicks"), true);
  assert.equal(source.includes("href={`/p/${pick.id}`}"), true);
  assert.equal(source.includes("if (hideAds) return null;"), true);
  assert.equal(source.includes("三平台热销 · TOP3"), true);
  assert.equal(source.includes("searchTbMaterials"), false, "不得再请求淘宝物料接口");
  assert.equal(source.includes("rotateTbMaterialPicks"), false, "不得再使用淘宝物料轮换");
  assert.equal(source.includes("淘宝联盟提供"), false, "不得再输出淘宝联盟广告文案");
  assert.equal(source.includes("相关好物 · 广告"), false, "旧广告位标题必须移除");
  assert.equal(source.includes("/link/"), false, "不得再产出物料 /link/ 广告跳转");
});

test("TbMaterialPicks 组件契约：缩略图不显示（2026-12-31 用户指令，纯文字行）", () => {
  const source = fs.readFileSync(
    new URL("../src/components/tb-material-picks.tsx", import.meta.url),
    "utf8"
  );
  assert.equal(
    source.includes("<img"),
    false,
    "热销位不得渲染 <img>：上游原图 18 KB–1 MB/张，/api/img 不缩放且服务端零缓存，展示位不值得这份流量"
  );
  assert.equal(
    source.includes("imgProxyUrl"),
    false,
    "热销位不得经 imgProxyUrl 生成代理图 URL（回归即重新引入未缩放原图流量）"
  );
});
