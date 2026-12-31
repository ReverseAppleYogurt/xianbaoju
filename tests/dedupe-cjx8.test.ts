/**
 * cjx8 优先去重回归测试：重复内容只保留 cjx8.com 官方接口来源。
 *
 * 与 ingest.test.ts 同样使用独立临时库与 loader 钩子，全程不联网。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import {
  cjx8DedupeTitle,
  findCjx8DuplicateMatches,
  findCjx8DuplicateMatchesPrepared,
  isCjx8SourceUrl,
  isDeletableNonCjx8Duplicate,
  prepareCjx8Candidate,
  resolveCjx8DuplicateMatches,
} from "../src/lib/dedupe-cjx8.ts";
import { similarity } from "../src/lib/dedupe.ts";

type DbModule = typeof import("../src/lib/db.ts");
type IngestModule = typeof import("../src/lib/ingest.ts");

register("./support/loader.mjs", import.meta.url);

const TMP_DIR = path.join(os.tmpdir(), `zhxb-cjx8-dedupe-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let ingest: IngestModule;
let channelId = 0;

before(async () => {
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  delete process.env.AI_API_KEY;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  ingest = await import("../src/lib/ingest.ts");
});

after(async () => {
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function freshDb(): Promise<void> {
  await db.closeStore();
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(`${DB_FILE}${suffix}`, { force: true, maxRetries: 10, retryDelay: 50 });
  }
  const row = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
  channelId = Number(row?.id ?? 0);
  assert.ok(channelId > 0);
}

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const row = await db.one<{ c: number }>(sql, params);
  return Number(row?.c ?? 0);
}

function runSource(
  sourceName: string,
  sourceUrl: string,
  items: Parameters<IngestModule["ingestItems"]>[0]["items"]
) {
  return ingest.ingestItems({
    sourceId: sourceUrl.includes("cjx8.com") ? 900_002 : 900_001,
    sourceName,
    sourceUrl,
    channelId,
    items,
    push: false,
  });
}

test("cjx8 来源判据：只认锚定的 cjx8.com/post/<纯数字>", () => {
  assert.equal(isCjx8SourceUrl("https://cjx8.com/post/2307966"), true);
  assert.equal(isCjx8SourceUrl("http://www.cjx8.com/post/2307966?from=x"), true);
  assert.equal(isCjx8SourceUrl("https://cjx8.com.evil.com/post/2307966"), false);
  assert.equal(isCjx8SourceUrl("https://cjx8.com/post/abc"), false);
  assert.equal(isCjx8SourceUrl("https://example.com/feed"), false);
});

test("cjx8 高置信判据：沿用 0.82 / 价格差 <=15% / 数字集合交叉", () => {
  const pool = [
    { id: 1, title: "京东抽纸24包 券后29.9元", price: 29.9, source_url: "https://cjx8.com/post/1" },
    { id: 2, title: "京东抽纸24包 券后19.9元", price: 19.9, source_url: "https://cjx8.com/post/2" },
  ];
  assert.equal(
    findCjx8DuplicateMatches({ title: "京东抽纸24包 券后29.9元", price: 29.9 }, pool).length,
    1
  );
  assert.equal(
    findCjx8DuplicateMatches({ title: "京东抽纸24包 券后19.9元", price: 19.9 }, pool)[0]?.id,
    2
  );
  // 价格差 >15% 属同款不同价，不判重
  assert.equal(
    findCjx8DuplicateMatches({ title: "京东抽纸24包 券后9.9元", price: 9.9 }, pool).length,
    0
  );
});

test("cjx8 删除豁免：cjx8 自身、置顶/广告/非 published/手建帖均不可删", () => {
  const base = {
    id: 1,
    title: "测试标题",
    source_url: "https://example.com/p/1",
    source_name: "线报酷 · 最新线报",
    status: "published",
    is_pinned: 0,
    is_ad: 0,
  };
  assert.equal(isDeletableNonCjx8Duplicate(base), true);
  assert.equal(
    isDeletableNonCjx8Duplicate({ ...base, source_url: "https://cjx8.com/post/1" }),
    false
  );
  assert.equal(isDeletableNonCjx8Duplicate({ ...base, is_pinned: 1 }), false);
  assert.equal(isDeletableNonCjx8Duplicate({ ...base, is_ad: 1 }), false);
  assert.equal(isDeletableNonCjx8Duplicate({ ...base, status: "trash" }), false);
  assert.equal(
    isDeletableNonCjx8Duplicate({ ...base, source_name: "线报局", source_url: "" }),
    false
  );
});

test("入库：cjx8 命中非 cjx8 旧帖时替换旧帖并写指纹黑名单", async () => {
  await freshDb();
  const title = "美丽雅一次性食品保鲜袋25×17cm500只 10.9元";
  const first = await runSource("线报酷 · 最新线报", "https://example.com/feed", [
    { title, url: "https://example.com/ixbk/1", price: 10.9 },
  ]);
  assert.equal(first.added, 1);
  const oldFp = String(
    (await db.one<{ fingerprint: string }>("SELECT fingerprint FROM posts LIMIT 1"))?.fingerprint ??
      ""
  );
  assert.ok(oldFp);

  const second = await runSource("测试cjx8源", "https://cjx8.com/openapi/post", [
    { title, url: "https://cjx8.com/post/2307966", price: 10.9 },
  ]);
  assert.equal(second.added, 1, "cjx8 条目应入库");
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 1);
  const kept = await db.one<{ source_url: string; fingerprint: string }>(
    "SELECT source_url, fingerprint FROM posts"
  );
  assert.equal(kept?.source_url, "https://cjx8.com/post/2307966");
  assert.notEqual(kept?.fingerprint, oldFp);
  assert.equal(
    await countRows(
      "SELECT COUNT(*) AS c FROM deleted_fingerprints WHERE fingerprint = ? AND reason = 'cjx8-dedupe'",
      [oldFp]
    ),
    1,
    "被替换旧帖的 fingerprint 必须进黑名单（原因 cjx8-dedupe），防删-采-删"
  );

  // 原非 cjx8 源再次返回同一条，不得灌回
  const third = await runSource("线报酷 · 最新线报", "https://example.com/feed", [
    { title, url: "https://example.com/ixbk/1", price: 10.9 },
  ]);
  assert.equal(third.added, 0);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 1);
});

test("入库：非 cjx8 命中已有 cjx8 帖子时跳过，cjx8 保留", async () => {
  await freshDb();
  const title = "三只松鼠六味蛋黄酥600g12枚 14.9元";
  const first = await runSource("测试cjx8源", "https://cjx8.com/openapi/post", [
    { title, url: "https://cjx8.com/post/2307967", price: 14.9 },
  ]);
  assert.equal(first.added, 1);

  const second = await runSource("线报酷 · 微博线报", "https://example.com/feed", [
    { title, url: "https://example.com/weibo/1", price: 14.9 },
  ]);
  assert.equal(second.added, 0);
  assert.equal(second.skipped, 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 1);
  const kept = await db.one<{ source_url: string }>("SELECT source_url FROM posts");
  assert.equal(kept?.source_url, "https://cjx8.com/post/2307967");
});

test("入库：价格差 >15% 的同款不被 cjx8 优先规则误删", async () => {
  await freshDb();
  const title = "京东抽纸24包 券后29.9元";
  await runSource("线报酷 · 最新线报", "https://example.com/feed", [
    { title, url: "https://example.com/ixbk/2", price: 29.9 },
  ]);
  const second = await runSource("测试cjx8源", "https://cjx8.com/openapi/post", [
    { title: "京东抽纸24包 券后9.9元", url: "https://cjx8.com/post/2307968", price: 9.9 },
  ]);
  assert.equal(second.added, 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 2);
});

/* ---------------- 批内去重 / 候选池生命周期 / 核心口径等价 ---------------- */

test("入库：同批内同标题同价格不同 URL 的重复条目只入库一条（批内新帖立即可见）", async () => {
  await freshDb();
  const title = "维达抽纸整箱装实惠装家庭装 到手29.9元";
  const batch = await runSource("线报酷 · 最新线报", "https://example.com/feed", [
    { title, url: "https://example.com/ixbk/batch-1", price: 29.9 },
    { title, url: "https://example.com/ixbk/batch-2", price: 29.9 },
  ]);
  assert.equal(batch.added, 1);
  assert.equal(batch.skipped, 1);
  assert.equal(batch.ids.length, 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 1);
  const kept = await db.one<{ source_url: string }>("SELECT source_url FROM posts");
  assert.equal(kept?.source_url, "https://example.com/ixbk/batch-1");
});

test("入库：同批内模糊相似（≥0.82）同价判重，价格差 >15% 的同款仍双双入库", async () => {
  await freshDb();
  const base = "蓝月亮洗衣液2kg瓶装 券后19.9元";
  const fuzzy = "蓝月亮洗衣液2kg瓶装 券后19.9元秒杀";
  assert.ok(
    similarity(base, fuzzy) >= 0.82,
    `前置条件：模糊对相似度应 ≥0.82，实际 ${similarity(base, fuzzy)}`
  );
  assert.ok(similarity(base, fuzzy) < 1, "前置条件：必须是相似但不相同");
  const batch = await runSource("线报酷 · 最新线报", "https://example.com/feed", [
    { title: base, url: "https://example.com/ixbk/fuzzy-1", price: 19.9 },
    { title: fuzzy, url: "https://example.com/ixbk/fuzzy-2", price: 19.9 },
    { title: base, url: "https://example.com/ixbk/fuzzy-3", price: 29.9 },
  ]);
  assert.equal(batch.added, 2, "模糊同价被判重跳过，价格差 >15% 的应入库");
  assert.equal(batch.skipped, 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 2);
  const prices = await db.all<{ price: number }>("SELECT price FROM posts ORDER BY id ASC");
  assert.deepEqual(
    prices.map((row) => Number(row.price)),
    [19.9, 29.9]
  );
});

test("入库：同批内 cjx8 替换先入库的非 cjx8 帖，后续非 cjx8 命中 cjx8 被跳过", async () => {
  await freshDb();
  const title = "三只松鼠手撕面包1kg整箱 券后19.9元";
  const batch = await runSource("线报酷 · 最新线报", "https://example.com/feed", [
    { title, url: "https://example.com/ixbk/replace-1", price: 19.9 },
    { title, url: "https://cjx8.com/post/2400001", price: 19.9 },
    { title, url: "https://example.com/ixbk/replace-3", price: 19.9 },
  ]);
  assert.equal(batch.added, 2, "先入非 cjx8，cjx8 替换旧帖后再入库");
  assert.equal(batch.skipped, 1, "替换后的第三条非 cjx8 命中 cjx8 应跳过");
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 1);
  const kept = await db.one<{ source_url: string }>("SELECT source_url FROM posts");
  assert.equal(kept?.source_url, "https://cjx8.com/post/2400001");
  const oldFp = crypto
    .createHash("sha1")
    .update("900001:https://example.com/ixbk/replace-1")
    .digest("hex");
  assert.equal(
    await countRows(
      "SELECT COUNT(*) AS c FROM deleted_fingerprints WHERE fingerprint = ? AND reason = 'cjx8-dedupe'",
      [oldFp]
    ),
    1,
    "被替换旧帖的 fingerprint 必须进黑名单（原因 cjx8-dedupe）"
  );
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM deleted_fingerprints WHERE reason = 'cjx8-dedupe'"),
    1
  );
});

test("入库：替换后陈旧候选立即摘除，后续同标题 cjx8 不会被已删旧帖拖成跳过", async () => {
  await freshDb();
  const staleTitle = "蓝月亮洗衣液2kg瓶装 券后19.9元";
  const replacerTitle = "蓝月亮洗衣液2kg瓶装 券后19.9元秒杀";
  assert.ok(similarity(staleTitle, replacerTitle) >= 0.82);
  const batch = await runSource("线报酷 · 最新线报", "https://example.com/feed", [
    // 22.0 与 cjx8 的 19.9 相差 9.5%（≤15%）→ 命中并触发替换
    { title: staleTitle, url: "https://example.com/ixbk/stale-1", price: 22.0 },
    { title: replacerTitle, url: "https://cjx8.com/post/2400002", price: 19.9 },
    // 24.0 与已入库 cjx8 的 19.9 相差 17.1%（>15%）→ 只可能命中已删的陈旧候选（22.0，差 8.3%）；
    // 陈旧候选若未摘除，会被拖进「cjx8 命中非 cjx8」替换分支并因无可删行保守跳过
    { title: staleTitle, url: "https://cjx8.com/post/2400003", price: 24.0 },
  ]);
  assert.equal(batch.added, 3);
  assert.equal(batch.skipped, 0);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 2);
  const rows = await db.all<{ source_url: string }>("SELECT source_url FROM posts ORDER BY id ASC");
  assert.deepEqual(
    rows.map((row) => row.source_url),
    ["https://cjx8.com/post/2400002", "https://cjx8.com/post/2400003"]
  );
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM deleted_fingerprints WHERE reason = 'cjx8-dedupe'"),
    1
  );
});

test("去重标题按 Unicode 码点截断 30 个：astral emoji 不被 UTF-16 码元误截", () => {
  const emoji = "😀".repeat(15); // 15 个码点，占 30 个 UTF-16 码元
  const shared = "甲乙丙丁戊己庚辛壬癸子丑寅卯辰"; // 15 个码点，与 emoji 合成 30 个码点
  const first30 = `${emoji}${shared}`;
  assert.equal(Array.from(first30).length, 30);
  // 共享前 30 码点的长标题：两个方向截断结果一致
  assert.equal(cjx8DedupeTitle(`${first30}苹果手机壳`), first30);
  assert.equal(cjx8DedupeTitle(`${first30}香蕉牛奶粉`), first30);
  const a = prepareCjx8Candidate({
    id: 1,
    title: `${first30}苹果手机壳`,
    price: null,
    source_url: "https://cjx8.com/post/1",
  });
  const b = prepareCjx8Candidate({
    id: 2,
    title: `${first30}香蕉牛奶粉`,
    price: null,
    source_url: "https://cjx8.com/post/2",
  });
  assert.deepEqual(
    findCjx8DuplicateMatchesPrepared({ title: `${first30}苹果手机壳`, price: null }, [b]).map(
      (m) => m.id
    ),
    [2],
    "共享前 30 个码点应判重命中"
  );

  // 只共享 15 个 emoji（恰为 30 个 UTF-16 码元）、后续正文完全不同：
  // 按 UTF-16 slice(0,30) 会把两边都截成 15 个 emoji 而误判重复（相似度 1）
  const tailC = "春夏秋冬风花雪月山水云雨雷电霜"; // 15 个码点，与 shared 等长但完全不同
  assert.equal(Array.from(tailC).length, 15);
  const c = prepareCjx8Candidate({
    id: 3,
    title: `${emoji}${tailC}葡萄干`,
    price: null,
    source_url: "https://cjx8.com/post/3",
  });
  assert.deepEqual(cjx8DedupeTitle(`${emoji}${tailC}葡萄干`), `${emoji}${tailC}`);
  assert.notDeepEqual(a.prepared.grams, c.prepared.grams);
  assert.deepEqual(
    findCjx8DuplicateMatchesPrepared({ title: `${emoji}${tailC}葡萄干`, price: null }, [a]),
    [],
    "共享 emoji 前缀但 30 码点内正文不同，不得误判重复"
  );
});

test("prepareCjx8Candidate + Prepared 匹配与旧口径逐项等价（价格/数字闸门 + 分数降序 id 升序）", () => {
  const pool = [
    { id: 3, title: "京东抽纸24包 券后29.9元", price: 29.9, source_url: "https://cjx8.com/post/3" },
    { id: 1, title: "京东抽纸24包 券后29.9元", price: 29.9, source_url: "https://cjx8.com/post/1" },
    { id: 2, title: "京东抽纸24包 券后19.9元", price: 19.9, source_url: "https://cjx8.com/post/2" },
    { id: 4, title: "京东抽纸24包 券后29.9元", price: 28.9, source_url: "https://cjx8.com/post/4" },
    {
      id: 5,
      title: "京东洗衣液2kg 券后19.9元",
      price: 19.9,
      source_url: "https://cjx8.com/post/5",
    },
  ];
  const target = { title: "京东抽纸24包 券后29.9元", price: 29.9 };
  const prepared = findCjx8DuplicateMatchesPrepared(target, pool.map(prepareCjx8Candidate));
  const legacy = findCjx8DuplicateMatches(target, pool);
  assert.deepEqual(prepared, legacy, "预处理版与逐条预处理版结果必须逐字段一致");
  // 1/3/4 同分 1：id 2 价格差 >15% 被价格闸门拦下，id 5 数字集不相交被数字闸门拦下
  assert.deepEqual(
    prepared.map((m) => m.id),
    [1, 3, 4]
  );
});

test("resolveCjx8DuplicateMatches：cjx8 优先保留，仅入站 cjx8 命中纯非 cjx8 才进入替换", () => {
  const cjx8 = { id: 1, source_url: "https://cjx8.com/post/1" };
  const old1 = { id: 2, source_url: "https://example.com/ixbk/1" };
  const old2 = { id: 3, source_url: "https://example.com/ixbk/2" };

  const replace = resolveCjx8DuplicateMatches(true, [old1, old2]);
  assert.deepEqual(replace.deleteIds, [2, 3]);
  assert.equal(replace.keepId, undefined);

  const cjx8Wins = resolveCjx8DuplicateMatches(true, [cjx8, old1, old2]);
  assert.deepEqual(cjx8Wins.deleteIds, [2, 3]);
  assert.equal(cjx8Wins.keepId, 1);

  const nonCjx8HitsCjx8 = resolveCjx8DuplicateMatches(false, [cjx8, old1]);
  assert.deepEqual(nonCjx8HitsCjx8.deleteIds, []);
  assert.equal(nonCjx8HitsCjx8.keepId, 1);

  const nonCjx8HitsNonCjx8 = resolveCjx8DuplicateMatches(false, [old1, old2]);
  assert.deepEqual(nonCjx8HitsNonCjx8.deleteIds, []);
  assert.equal(nonCjx8HitsNonCjx8.keepId, 2);
});

test("入库：cjx8 命中不可删的非 cjx8（置顶）时保守跳过，不强行入库", async () => {
  await freshDb();
  const title = "维达抽纸整箱装 券后29.9元";
  const first = await runSource("线报酷 · 最新线报", "https://example.com/feed", [
    { title, url: "https://example.com/ixbk/pin-1", price: 29.9 },
  ]);
  assert.equal(first.added, 1);
  const row = await db.one<{ id: number }>("SELECT id FROM posts LIMIT 1");
  await db.run("UPDATE posts SET is_pinned = 1 WHERE id = ?", [row!.id]);
  const batch = await runSource("cjx8 官方接口", "https://cjx8.com/openapi/post", [
    { title, url: "https://cjx8.com/post/2400101", price: 29.9 },
  ]);
  assert.equal(batch.added, 0, "旧帖置顶不可删，cjx8 不得落库");
  assert.equal(batch.skipped, 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 1);
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM deleted_fingerprints WHERE reason = 'cjx8-dedupe'"),
    0
  );
});

test("入库：cjx8 同时命中已有 cjx8 与非 cjx8 时保留 cjx8 并顺手删除非 cjx8", async () => {
  await freshDb();
  const title = "清风抽纸整箱装 券后24.9元";
  const ts = "2026-12-31 00:00:00";
  await db.run(
    `INSERT INTO posts (channel_id, title, price, source_url, source_name, status, published_at, created_at, fingerprint)
     VALUES (?, ?, ?, ?, ?, 'published', ?, ?, ?)`,
    [
      channelId,
      title,
      24.9,
      "https://cjx8.com/post/2400201",
      "cjx8 官方接口",
      ts,
      ts,
      "fp-cjx8-keep",
    ]
  );
  await db.run(
    `INSERT INTO posts (channel_id, title, price, source_url, source_name, status, published_at, created_at, fingerprint)
     VALUES (?, ?, ?, ?, ?, 'published', ?, ?, ?)`,
    [
      channelId,
      title,
      24.9,
      "https://example.com/ixbk/dual-old",
      "线报酷 · 最新线报",
      ts,
      ts,
      "fp-noncjx8-old",
    ]
  );
  const batch = await runSource("cjx8 官方接口", "https://cjx8.com/openapi/post", [
    { title, url: "https://cjx8.com/post/2400202", price: 24.9 },
  ]);
  assert.equal(batch.added, 0);
  assert.equal(batch.skipped, 1);
  const rows = await db.all<{ source_url: string }>("SELECT source_url FROM posts ORDER BY id ASC");
  assert.deepEqual(
    rows.map((row) => row.source_url),
    ["https://cjx8.com/post/2400201"],
    "只保留已有 cjx8，非 cjx8 同款必须被删除"
  );
  assert.equal(
    await countRows(
      "SELECT COUNT(*) AS c FROM deleted_fingerprints WHERE fingerprint = ? AND reason = 'cjx8-dedupe'",
      ["fp-noncjx8-old"]
    ),
    1,
    "顺手删除的非 cjx8 旧帖也要进黑名单"
  );
});
