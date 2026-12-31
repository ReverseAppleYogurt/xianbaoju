/**
 * ING-01 回归：deletePost 与 deleted_fingerprints 黑名单在同一事务内落库。
 *
 * 与 queries.test.ts 同样的隔离方式：DB_PATH 指向 os.tmpdir() 下的独立库，
 * 每个用例前删库 + 重置 globalThis.__zhxb + 清进程内读缓存，不写真实数据库、不联网。
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

import { invalidateReadCache } from "../src/lib/cache.ts";
import { stampMinutesAgo } from "../src/lib/format.ts";

type DbModule = typeof import("../src/lib/db.ts");
type QueriesModule = typeof import("../src/lib/queries.ts");

// src/ 内部 import 不带扩展名，测试进程补一个 .ts 解析钩子（见 tests/support/loader.mjs）
register("./support/loader.mjs", import.meta.url);

const TMP_DIR = path.join(os.tmpdir(), `zhxb-delete-fp-${process.pid}-${Date.now()}`);
const DB_FILE = path.join(TMP_DIR, "test.db");

const CHILD_TABLES = [
  "link_clicks",
  "favorites",
  "read_marks",
  "push_logs",
  "post_links",
  "post_images",
  "comment_links",
  "comments",
] as const;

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
  // 竞态保险（2026-12-31）：closeStore 清 timer 与 rmSync 之间存在窗口——窗口内任何
  // 异步尾写（persist 300ms debounce / 尾部 db.run）会以旧内存库重建文件，reopen
  // 就会载入上一用例的 deleted_fingerprints（表现为「total 指纹 = 3」假红）。
  // 因此关库→删库→重开→验证空表，不干净就整轮重试；只加验证，不删任何既有断言。
  for (let attempt = 0; attempt < 5; attempt++) {
    await db.closeStore();
    for (const suffix of ["", "-wal", "-shm"]) {
      fs.rmSync(`${DB_FILE}${suffix}`, { force: true, maxRetries: 10, retryDelay: 50 });
    }
    invalidateReadCache();
    seq = 0;
    const row = await db.one<{ id: number }>("SELECT id FROM channels ORDER BY id ASC LIMIT 1");
    channelId = Number(row?.id ?? 0);
    assert.ok(channelId > 0, "空库初始化后应当有默认频道");
    const posts = await countRows("SELECT COUNT(*) AS c FROM posts");
    const fingerprints = await countRows("SELECT COUNT(*) AS c FROM deleted_fingerprints");
    if (posts === 0 && fingerprints === 0) return;
  }
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM posts"),
    0,
    "freshDb 重试 5 轮后库仍不空：closeStore/rmSync 竞态持续存在"
  );
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM deleted_fingerprints"),
    0,
    `freshDb 重试 5 轮后黑名单仍不空：${JSON.stringify(
      await db.all("SELECT fingerprint, reason FROM deleted_fingerprints")
    )}（DB_FILE=${DB_FILE} pid=${process.pid}）`
  );
}

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const row = await db.one<{ c: number }>(sql, params);
  return Number(row?.c ?? 0);
}

/** 建一条带已知 fingerprint 的帖子，并给 8 张子表各塞一行 */
async function seedPostWithChildren(fp: string): Promise<number> {
  seq += 1;
  const at = stampMinutesAgo(0);
  const postId = await db.insert(
    `INSERT INTO posts (channel_id, title, content, source_name, source_url, platform, status,
       is_pinned, is_ad, hot, pv, published_at, fingerprint, created_at)
     VALUES (?, ?, ?, '测试源', 'https://example.com/p', '', 'published', 0, 0, 0, 0, ?, ?, ?)`,
    [channelId, `删帖指纹用例 ${seq}`, "内容", at, fp, at]
  );
  const linkId = await db.insert(
    `INSERT INTO post_links (post_id, raw_url, target_url, label, clicks)
     VALUES (?, 'https://example.com/a', 'https://example.com/a', '直达链接', 0)`,
    [postId]
  );
  await db.run(`INSERT INTO link_clicks (post_id, link_id, created_at) VALUES (?, ?, ?)`, [
    postId,
    linkId,
    at,
  ]);
  const commentId = await db.insert(
    `INSERT INTO comments (post_id, author, content, status, created_at)
     VALUES (?, '甲', '测试', 'published', ?)`,
    [postId, at]
  );
  await db.run(
    `INSERT INTO comment_links (comment_id, post_id, slot, raw_url, target_url, provider, label)
     VALUES (?, ?, 0, 'https://example.com/c', '', '', '')`,
    [commentId, postId]
  );
  await db.run(`INSERT INTO favorites (user_id, post_id, created_at) VALUES (1, ?, ?)`, [
    postId,
    at,
  ]);
  await db.run(`INSERT INTO read_marks (user_id, post_id, created_at) VALUES (1, ?, ?)`, [
    postId,
    at,
  ]);
  await db.run(
    `INSERT INTO push_logs (channel_id, post_id, type, status, detail, created_at)
     VALUES (1, ?, 'bark', 'ok', '', ?)`,
    [postId, at]
  );
  await db.run(
    `INSERT INTO post_images (post_id, url, width, height, sort, source, hash, status, created_at)
     VALUES (?, 'https://wx1.sinaimg.cn/mw2000/x.jpg', 0, 0, 0, 'collect', '', 'ok', ?)`,
    [postId, at]
  );
  return postId;
}

test("deletePost 默认写指纹黑名单并清空 8 张子表", async () => {
  await freshDb();
  const fp = "fp-admin-delete-case";
  const postId = await seedPostWithChildren(fp);
  for (const table of CHILD_TABLES) {
    assert.equal(
      await countRows(`SELECT COUNT(*) AS c FROM ${table} WHERE post_id = ?`, [postId]),
      1,
      `${table} 前置数据应存在`
    );
  }

  await queries.deletePost(postId);

  assert.equal(await queries.isDeletedFingerprint(fp), true, "删帖后 fingerprint 应在黑名单");
  const row = await db.one<{ reason: string; deleted_at: string }>(
    "SELECT reason, deleted_at FROM deleted_fingerprints WHERE fingerprint = ?",
    [fp]
  );
  assert.equal(row?.reason, "admin-delete");
  assert.ok(row?.deleted_at, "deleted_at 应写入 stamp()");
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts WHERE id = ?", [postId]), 0);
  for (const table of CHILD_TABLES) {
    assert.equal(
      await countRows(`SELECT COUNT(*) AS c FROM ${table} WHERE post_id = ?`, [postId]),
      0,
      `${table} 里 postId 的行应清空`
    );
  }
});

test("deletePost(id, { releaseFingerprint: true }) 释放指纹黑名单", async () => {
  await freshDb();
  const fp = "fp-trash-purge-case";
  const postId = await seedPostWithChildren(fp);
  // 回收站帖此前可能已有黑名单记录：彻底删除时应释放，便于同指纹重新采集
  await db.run(
    "INSERT INTO deleted_fingerprints (fingerprint, reason, deleted_at) VALUES (?, 'admin-delete', ?)",
    [fp, stampMinutesAgo(0)]
  );
  await db.run(
    "INSERT INTO deleted_fingerprints (fingerprint, reason, deleted_at) VALUES (?, 'other', ?)",
    ["fp-unrelated", stampMinutesAgo(0)]
  );
  assert.equal(await queries.isDeletedFingerprint(fp), true);

  await queries.deletePost(postId, { releaseFingerprint: true });

  assert.equal(await queries.isDeletedFingerprint(fp), false, "releaseFingerprint 应删除黑名单行");
  assert.equal(await queries.isDeletedFingerprint("fp-unrelated"), true, "不得误删其他指纹");
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM posts WHERE id = ?", [postId]), 0);
  for (const table of CHILD_TABLES) {
    assert.equal(
      await countRows(`SELECT COUNT(*) AS c FROM ${table} WHERE post_id = ?`, [postId]),
      0,
      `${table} 里 postId 的行应清空`
    );
  }
});

test("deletePost 重复删除不抛错，也不写入空指纹", async () => {
  await freshDb();
  const fp = "fp-repeat-delete-case";
  const postId = await seedPostWithChildren(fp);

  await queries.deletePost(postId);
  await queries.deletePost(postId);
  await queries.deletePost(999999);
  assert.equal(await queries.isDeletedFingerprint(fp), true, "重复硬删仍应保留黑名单");
  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM deleted_fingerprints WHERE fingerprint = ?", [fp]),
    1,
    "黑名单主键去重，不应出现重复行"
  );

  const releaseFp = "fp-repeat-release-case";
  const releaseId = await seedPostWithChildren(releaseFp);
  await queries.deletePost(releaseId, { releaseFingerprint: true });
  await queries.deletePost(releaseId, { releaseFingerprint: true });
  await queries.deletePost(999999, { releaseFingerprint: true });
  assert.equal(await queries.isDeletedFingerprint(releaseFp), false, "重复释放不应重建黑名单");

  assert.equal(
    await countRows("SELECT COUNT(*) AS c FROM deleted_fingerprints WHERE fingerprint = ''"),
    0,
    "不应写入空 fingerprint"
  );
  assert.equal(await countRows("SELECT COUNT(*) AS c FROM deleted_fingerprints"), 1);
});
