/**
 * eng-perf 契约（eng-perf-20261231-c1）回归：查询层三处性能改造。
 *
 * 与 delete-post-fingerprint.test.ts 同样的隔离方式：DB_PATH 指向 os.tmpdir() 下的
 * 独立库，每个用例前删库 + 重置 globalThis.__zhxb + 清进程内读缓存，
 * 不 import db.ts 的全局单例默认路径、不写真实数据库、不联网。
 *
 * 覆盖：
 * ① searchByFts 候选集截断（SEARCH_FTS_CANDIDATE_CAP=2000）：宽命中下 items ≤ pageSize、
 *    total ≤ CAP，且候选全部可展示时 total == CAP；窄命中下 total 与命中数精确一致。
 * ② trackClick 5 条写语句单次 commit：正常路径计数一致；事务内抛错后全量回滚（原子性）。
 * ③ pruneOldRecords 分批删除：25000 条过期行分批清空，未误删未过期行。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import { invalidateReadCache } from "../src/lib/cache.ts";
import { stampMinutesAgo } from "../src/lib/format.ts";
import { buildMatchQuery } from "../src/lib/fts.ts";

type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

// src/ 内部 import 不带扩展名，测试进程补一个 .ts 解析钩子（见 tests/support/loader.mjs）
register("./support/loader.mjs", import.meta.url);

const TMP_DIR = path.join(os.tmpdir(), `zhxb-eng-perf-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

let db: DbModule;
let queries: QueriesModule;
let channelId = 0;
let seq = 0;

before(async () => {
  process.env.DB_PATH = DB_FILE;
  delete process.env.SEED_DEMO;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  db = await import("../src/lib/db.ts");
  queries = await import("../src/lib/queries.ts");
});

after(async () => {
  if (db) await db.closeStore();
  fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function freshDb(): Promise<void> {
  await db.closeStore();
  fs.rmSync(DB_FILE, { force: true, maxRetries: 10, retryDelay: 50 });
  fs.rmSync(`${DB_FILE}-wal`, { force: true, maxRetries: 10, retryDelay: 50 });
  fs.rmSync(`${DB_FILE}-shm`, { force: true, maxRetries: 10, retryDelay: 50 });
  invalidateReadCache();
  seq = 0;
  const row = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
  channelId = Number(row?.id ?? 0);
  assert.ok(channelId > 0, "空库初始化后应当有默认频道");
}

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const row = await db.one<{ c: number }>(sql, params);
  return Number(row?.c ?? 0);
}

/** 建一条已发布帖子（进 FTS 索引），可选返回其 id */
async function seedPost(title: string, content = "测试内容"): Promise<number> {
  seq += 1;
  const at = stampMinutesAgo(0);
  return db.insert(
    `INSERT INTO posts (channel_id, title, content, source_name, source_url, platform, status,
       is_pinned, is_ad, hot, pv, published_at, fingerprint, created_at)
     VALUES (?, ?, ?, '测试源', 'https://example.com/p', '', 'published', 0, 0, 0, 0, ?, ?, ?)`,
    [channelId, title, content, at, `fp-eng-perf-${seq}`, at]
  );
}

async function seedPostWithLink(): Promise<{ postId: number; linkId: number }> {
  const postId = await seedPost(`trackClick 用例 ${seq}`);
  const linkId = await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks, clicks_clean)
     VALUES (?, 'https://example.com/a', 'https://example.com/a', '直达链接', 0, 0)`,
    [postId]
  );
  return { postId, linkId };
}

const HUMAN_META = {
  ip: "203.0.113.7",
  ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
};

test("searchByFts：宽命中被截断到候选集上限，total == CAP 且 items 不超页大小", async () => {
  await freshDb();
  // 造 2200 个都含「线报」的宽命中帖（> CAP=2000）
  for (let i = 1; i <= 2200; i++) {
    await seedPost(`线报好价第${i}期`, `第${i}期线报内容`);
  }
  const match = buildMatchQuery("线报");
  assert.ok(match, "「线报」应能构建出合法 MATCH 表达式");

  const page1 = await queries.searchByFts(match, 1, 50, "latest", "");
  assert.equal(page1.items.length, 50, "第一页应返回整页 50 条");
  assert.ok(page1.items.length <= 50, "items ≤ pageSize");
  assert.equal(page1.total, 2000, "候选全部可展示时 total 应等于 CAP(2000)");

  // 分页在候选集内进行：2000/50=40 页，第 40 页仍有数据、第 41 页为空
  const page40 = await queries.searchByFts(match, 40, 50, "latest", "");
  assert.equal(page40.items.length, 50);
  const page41 = await queries.searchByFts(match, 41, 50, "latest", "");
  assert.equal(page41.items.length, 0);
  assert.equal(page41.total, 2000, "total 口径稳定：始终为候选集内命中数");
});

test("searchByFts：命中数未超上限时 total 与真实命中数精确一致", async () => {
  await freshDb();
  for (let i = 1; i <= 5; i++) {
    await seedPost(`独家神秘词优惠${i}`, "普通内容");
  }
  await seedPost("无关帖子", "不含关键词");
  const match = buildMatchQuery("独家");
  assert.ok(match);
  const res = await queries.searchByFts(match, 1, 50, "latest", "");
  assert.equal(res.total, 5, "未截断时 total 应等于全库命中数 5");
  assert.equal(res.items.length, 5);
});

test("trackClick：正常路径一次事务写入，5 处计数一致", async () => {
  await freshDb();
  const { postId, linkId } = await seedPostWithLink();

  await queries.trackClick(linkId, postId, HUMAN_META);

  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM link_clicks WHERE link_id = ?", [linkId]),
    1,
    "link_clicks 应落一条明细"
  );
  const cleanRow = await db.one<{ is_clean: number }>(
    "SELECT is_clean FROM link_clicks WHERE link_id = ?",
    [linkId]
  );
  assert.equal(cleanRow?.is_clean, 1, "真人点击 is_clean=1");
  const link = await db.one<{ clicks: number; clicks_clean: number }>(
    "SELECT clicks, clicks_clean FROM post_links WHERE id = ?",
    [linkId]
  );
  assert.equal(link?.clicks, 1);
  assert.equal(link?.clicks_clean, 1);
  const post = await db.one<{ pv: number; pv_clean: number }>(
    "SELECT pv, pv_clean FROM posts WHERE id = ?",
    [postId]
  );
  assert.equal(post?.pv, 1);
  assert.equal(post?.pv_clean, 1);
});

test("trackClick：事务中断后原子回滚，库内计数不写入", async () => {
  await freshDb();
  const { postId, linkId } = await seedPostWithLink();

  // 用 ABORT 触发器打断事务里第 4 条语句（UPDATE posts SET pv）：
  // 此时前 3 条（明细 + 两个 post_links 计数）已在事务内，必须被整批回滚。
  await db.run(
    `CREATE TRIGGER eng_perf_block_pv BEFORE UPDATE OF pv ON posts
     BEGIN SELECT RAISE(ABORT, 'eng-perf atomicity test'); END`
  );

  await assert.rejects(
    () => queries.trackClick(linkId, postId, HUMAN_META),
    /eng-perf atomicity test/,
    "事务内抛错应向外传播"
  );

  assert.equal(await countRows("SELECT COUNT(*) AS c FROM link_clicks"), 0, "明细应回滚");
  const link = await db.one<{ clicks: number; clicks_clean: number }>(
    "SELECT clicks, clicks_clean FROM post_links WHERE id = ?",
    [linkId]
  );
  assert.equal(link?.clicks, 0, "post_links.clicks 应回滚");
  assert.equal(link?.clicks_clean, 0, "post_links.clicks_clean 应回滚");
  const post = await db.one<{ pv: number; pv_clean: number }>(
    "SELECT pv, pv_clean FROM posts WHERE id = ?",
    [postId]
  );
  assert.equal(post?.pv, 0, "posts.pv 应回滚");
  assert.equal(post?.pv_clean, 0, "posts.pv_clean 应回滚");
});

test("pruneOldRecords：link_clicks 分批删除，25000 条过期行清零且不误删未过期行", async () => {
  await freshDb();
  const { postId, linkId } = await seedPostWithLink();
  const expiredAt = "2020-01-01 00:00:00";
  const recentAt = stampMinutesAgo(0);

  // 单事务批量造数：25000 条过期 + 500 条未过期（复用同一 post/link）
  await db.transaction((conn) => {
    const stmtExpired =
      "INSERT INTO link_clicks (post_id, link_id, created_at, is_clean) VALUES (?, ?, ?, 1)";
    for (let i = 0; i < 25000; i++) {
      conn.run(stmtExpired, [postId, linkId, expiredAt]);
    }
    for (let i = 0; i < 500; i++) {
      conn.run(stmtExpired, [postId, linkId, recentAt]);
    }
  });
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM link_clicks"), 25500);

  await queries.pruneOldRecords(30);

  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM link_clicks"),
    500,
    "过期行应全部清空，只留未过期行"
  );
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM link_clicks WHERE created_at < ?", [
      `${stampMinutesAgo(30 * 24 * 60).slice(0, 10)} 00:00:00`,
    ]),
    0,
    "不应残留任何早于 cutoff 的行"
  );
  const link = await db.one<{ clicks: number }>("SELECT clicks FROM post_links WHERE id = ?", [
    linkId,
  ]);
  assert.equal(link?.clicks, 0, "prune 只删明细，不动计数器");
});
