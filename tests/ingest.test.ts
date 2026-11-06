/**
 * 入库流水线（ingest.ts）回归测试。
 *
 * 每个用例都跑在**独立的临时库**上：DB_PATH 在 import db.ts 之前指向 os.tmpdir()，
 * 用例开始时删库文件 + 丢掉进程内 store 缓存（globalThis.__zhxb），绝不碰 data/zhxb.db。
 * 全程不联网：push: false + 清掉 AI_API_KEY（标题走规则版 rewriteTitle）。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import { similarity } from "../src/lib/dedupe.ts";
import { parseStamp, stamp } from "../src/lib/format.ts";
import { invalidateReadCache } from "../src/lib/cache.ts";
import type { RawItem } from "../src/lib/fetchers.ts";

type DbModule = typeof import("../src/lib/db.ts");
type IngestModule = typeof import("../src/lib/ingest.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

// src/ 内部 import 不带扩展名，测试进程补一个 .ts 解析钩子（见 tests/support/loader.mjs）
register("./support/loader.mjs", import.meta.url);

const TMP_DIR = path.join(os.tmpdir(), `zhxb-ingest-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let ingest: IngestModule;
let queries: QueriesModule;
let channelId = 0;

before(async () => {
  // 必须在 import db.ts 之前设置：DB_PATH 是模块级常量，只读一次
  process.env.DB_PATH = DB_FILE;
  // 有 key 会走 LLM 改写标题（联网 + 标题不可预测），测试只要规则版
  delete process.env.AI_API_KEY;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  ingest = await import("../src/lib/ingest.ts");
  queries = await import("../src/lib/queries.ts");
});

after(async () => {
  // better-sqlite3 持有真实文件句柄（WAL 下还有 -wal/-shm），必须显式关连接，
  // 否则 Windows 上删临时目录会 EBUSY（sql.js 是内存库，所以迁移前没有这个问题）
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** 每个用例一个全新的空库（相当于一次冷启动） */
async function freshDb(): Promise<void> {
  await db.closeStore();
  fs.rmSync(DB_FILE, { force: true, maxRetries: 10, retryDelay: 50 });
  fs.rmSync(`${DB_FILE}-wal`, { force: true, maxRetries: 10, retryDelay: 50 });
  fs.rmSync(`${DB_FILE}-shm`, { force: true, maxRetries: 10, retryDelay: 50 });
  invalidateReadCache();
  const row = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
  channelId = Number(row?.id ?? 0);
  assert.ok(channelId > 0, "空库初始化后应当有默认频道");
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 0, "新库不应带演示数据");
}

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const row = await db.one<{ c: number }>(sql, params);
  return Number(row?.c ?? 0);
}

/** 采集侧的一批原始条目走完整入库流水线（不推送、不联网） */
function ingestBatch(items: RawItem[]) {
  return ingest.ingestItems({
    sourceId: 900_001,
    sourceName: "测试源 · 入库",
    sourceUrl: "https://example.com/feed",
    channelId,
    items,
    push: false,
  });
}

async function onlyPublishedAt(): Promise<string> {
  const row = await db.one<{ published_at: string }>("SELECT published_at FROM posts LIMIT 1");
  return String(row?.published_at ?? "");
}

test("入库：同一 URL 重复 ingest 只落一条（指纹去重）", async () => {
  await freshDb();
  const items: RawItem[] = [
    { title: "京东抽纸整箱装 到手29.9元", url: "https://u.jd.com/abc", platform: "京东" },
  ];

  const first = await ingestBatch(items);
  assert.equal(first.added, 1);
  assert.equal(first.skipped, 0);
  assert.equal(first.ids.length, 1);

  const second = await ingestBatch(items);
  assert.equal(second.added, 0, "同源同 URL 不应重复入库");
  assert.equal(second.skipped, 1);
  assert.deepEqual(second.ids, []);

  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 1);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM post_links"), 1);
});

test("入库：标题高度相似但价格不同的两条都入库（B12 同款更好价）", async () => {
  await freshDb();
  const worse = "29.9元 维达抽纸整箱装实惠装家庭装";
  const better = "19.9元 维达抽纸整箱装实惠装家庭装";
  // 前置条件：这两条确实相似度 > 0.82，否则用例没测到「相似但不判重」这个点
  assert.ok(similarity(worse, better) > 0.82, `相似度应 >0.82，实际 ${similarity(worse, better)}`);

  const batch = await ingestBatch([
    { title: worse, url: "https://u.jd.com/a1", platform: "京东" },
    { title: better, url: "https://u.jd.com/a2", platform: "京东" },
  ]);

  assert.equal(batch.added, 2, "同款更好价不能被相似度误杀");
  assert.equal(batch.skipped, 0);
  const prices = await db.all<{ price: number | null }>("SELECT price FROM posts ORDER BY id ASC");
  assert.deepEqual(
    prices.map((row) => Number(row.price)),
    [29.9, 19.9]
  );
});

test("入库：来源给的未来发布时间不采用，回落到抓取时间", async () => {
  await freshDb();
  const future = "2099-01-01 00:00:00";
  const batch = await ingestBatch([
    { title: "京东抽纸整箱装 到手29.9元", url: "https://u.jd.com/f1", publishedAt: future },
  ]);
  assert.equal(batch.added, 1);

  const stored = await onlyPublishedAt();
  assert.notEqual(stored, future, "未来时间不能原样入库，否则帖子永远钉在列表顶部");
  assert.ok(
    Math.abs(parseStamp(stored).getTime() - Date.now()) < 120_000,
    `应回落到当前时间，实际 ${stored}`
  );
});

test("入库：非法日期（2026-02-31）不会被写成 published_at", async () => {
  await freshDb();
  const illegal = "2026-02-31 10:00:00";
  assert.ok(Number.isNaN(parseStamp(illegal).getTime()), "前置条件：02-31 应被判为非法日期");

  const batch = await ingestBatch([
    { title: "京东抽纸整箱装 到手29.9元", url: "https://u.jd.com/d1", publishedAt: illegal },
  ]);
  assert.equal(batch.added, 1);

  const stored = await onlyPublishedAt();
  assert.notEqual(stored, illegal);
  assert.ok(Number.isFinite(parseStamp(stored).getTime()), `入库时间必须可解析，实际 ${stored}`);
  assert.equal(stored.slice(0, 10), stamp().slice(0, 10), "应回落到今天");
});

test("入库：posts/post_links 行数与来源运行记录一致", async () => {
  await freshDb();
  const batch = await ingestBatch([
    { title: "京东抽纸整箱装 到手29.9元", url: "https://u.jd.com/e1", platform: "京东" },
    { title: "拼多多金煌芒5斤 19.9元", url: "https://evil.example.org/x", platform: "拼多多" },
  ]);
  assert.equal(batch.added, 2);
  assert.equal(batch.skipped, 0);
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts"), 2);
  // 非白名单链接不落 post_links：宁可没有直达按钮，也不放假链接
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM post_links"), 1);
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM post_links WHERE post_id = ?", [batch.ids[0]]),
    1
  );
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM post_links WHERE post_id = ?", [batch.ids[1]]),
    0
  );

  const sourceId = await db.insert(
    `INSERT INTO sources (name, type, channel_id, url, config, platform, interval_min, is_active)
     VALUES (?, 'html', ?, '', '{}', '', 30, 1)`,
    ["测试源 · 运行记录", channelId]
  );
  await queries.recordSourceRun({
    sourceId,
    startedAt: stamp(),
    finishedAt: stamp(),
    fetched: batch.added + batch.skipped,
    added: batch.added,
    skipped: batch.skipped,
    error: "",
    ok: true,
  });

  const run = await db.one<{ added: number; skipped: number; fetched: number }>(
    "SELECT added, skipped, fetched FROM source_runs WHERE source_id = ?",
    [sourceId]
  );
  assert.equal(Number(run?.added), 2, "source_runs 必须如实记录 added");
  assert.equal(Number(run?.skipped), 0);
  assert.equal(Number(run?.fetched), 2);

  const source = await db.one<{ total_runs: number; ok_runs: number; last_run_at: string }>(
    "SELECT total_runs, ok_runs, last_run_at FROM sources WHERE id = ?",
    [sourceId]
  );
  assert.equal(Number(source?.total_runs), 1);
  assert.equal(Number(source?.ok_runs), 1);
  assert.ok(String(source?.last_run_at).length > 0, "应回写最近运行时间");
});
