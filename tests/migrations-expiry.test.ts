import test from "node:test";
import assert from "node:assert/strict";

import { MIGRATIONS, runMigrations } from "../src/lib/migrations.ts";
import { POST_DEFAULTS_INDEX_SQL, SCHEMA_SQL } from "../src/lib/schema.ts";
import { openDatabase, type SqlJsCompat } from "../src/lib/sqlite-driver.ts";
import type { Database } from "sql.js";

/**
 * v21/v22（posts.expires_at / expiry_confidence）迁移的幂等性。
 *
 * 背景：2026-11-26 线上实测 posts 表没有 expires_at，过期清理机制实际不存在。
 * 这两条迁移给老库补列 + 部分索引；新库由 schema.ts 直接建好，guard 应返回 true 跳过 SQL
 * （迁移引擎对重复列会抛错让启动失败）。
 *
 * 必须用 openDatabase 的 sql.js 兼容层：guard 里是 `db.run("SELECT ...")`，
 * 原生 better-sqlite3 对返回行的语句会抛错，测出来的 guard 行为与生产不一致。
 */

function migration(version: number) {
  const m = MIGRATIONS.find((x) => x.version === version);
  if (!m) throw new Error(`缺少 v${version} 迁移`);
  return m;
}

/** 老库：v20 时的 posts（没有 expires_at / expiry_confidence） */
function oldDb(): SqlJsCompat {
  const db = openDatabase(":memory:");
  db.exec(`CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    image TEXT NOT NULL DEFAULT '',
    source_name TEXT NOT NULL DEFAULT '',
    source_url TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT '',
    price REAL,
    price_flag TEXT NOT NULL DEFAULT '',
    coupon TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'published',
    is_pinned INTEGER NOT NULL DEFAULT 0,
    is_ad INTEGER NOT NULL DEFAULT 0,
    hot INTEGER NOT NULL DEFAULT 0,
    pv INTEGER NOT NULL DEFAULT 0,
    published_at TEXT NOT NULL,
    fingerprint TEXT UNIQUE,
    created_at TEXT NOT NULL)`);
  return db;
}

function columnNames(db: SqlJsCompat): string[] {
  const res = db.exec("PRAGMA table_info(posts)");
  if (!res.length) return [];
  const nameAt = res[0].columns.indexOf("name");
  return res[0].values.map((v) => String(v[nameAt]));
}

function indexNames(db: SqlJsCompat): string[] {
  const res = db.exec("PRAGMA index_list(posts)");
  if (!res.length) return [];
  const nameAt = res[0].columns.indexOf("name");
  return res[0].values.map((v) => String(v[nameAt]));
}

test("v21 给老库补 expires_at 并建部分索引，默认空串", () => {
  const db = oldDb();
  for (const sql of migration(21).sql) db.run(sql);
  assert.ok(columnNames(db).includes("expires_at"));
  assert.ok(indexNames(db).includes("idx_posts_expiry"));
  db.run(
    "INSERT INTO posts (channel_id,title,content,published_at,created_at) VALUES (1,'t','c','2026-11-26 10:00:00','2026-11-26 10:00:00')"
  );
  const res = db.exec("SELECT expires_at FROM posts");
  assert.equal(String(res[0].values[0][0]), "");
  db.close();
});

test("v22 给老库补 expiry_confidence，默认 0", () => {
  const db = oldDb();
  for (const sql of migration(21).sql) db.run(sql);
  for (const sql of migration(22).sql) db.run(sql);
  assert.ok(columnNames(db).includes("expiry_confidence"));
  db.run(
    "INSERT INTO posts (channel_id,title,content,published_at,created_at) VALUES (1,'t','c','2026-11-26 10:00:00','2026-11-26 10:00:00')"
  );
  const res = db.exec("SELECT expiry_confidence FROM posts");
  assert.equal(Number(res[0].values[0][0]), 0);
  db.close();
});

test("v23 补失效评分三列 + 部分索引，默认 0/空", () => {
  const db = oldDb();
  for (const sql of migration(21).sql) db.run(sql);
  for (const sql of migration(22).sql) db.run(sql);
  for (const sql of migration(23).sql) db.run(sql);
  const names = columnNames(db);
  assert.ok(names.includes("invalid_score"));
  assert.ok(names.includes("invalid_reason"));
  assert.ok(names.includes("invalid_checked_at"));
  assert.ok(indexNames(db).includes("idx_posts_invalid"));
  db.run(
    "INSERT INTO posts (channel_id,title,content,published_at,created_at) VALUES (1,'t','c','2026-11-26 10:00:00','2026-11-26 10:00:00')"
  );
  const res = db.exec("SELECT invalid_score, invalid_reason, invalid_checked_at FROM posts");
  assert.equal(Number(res[0].values[0][0]), 0);
  assert.equal(String(res[0].values[0][1]), "");
  assert.equal(String(res[0].values[0][2]), "");
  db.close();
});

test("guard：新库已有列时返回 true（跳过 SQL，避免 duplicate column 启动失败）", () => {
  const db = oldDb();
  for (const sql of migration(21).sql) db.run(sql);
  for (const sql of migration(22).sql) db.run(sql);
  assert.equal(migration(21).guard?.(db as never), true);
  assert.equal(migration(22).guard?.(db as never), true);
  db.close();
});

test("guard：老库缺列时返回 false（必须执行 ALTER）", () => {
  const db = oldDb();
  assert.equal(migration(21).guard?.(db as never), false);
  assert.equal(migration(22).guard?.(db as never), false);
  db.close();
});

test("全新库：SCHEMA_SQL + runMigrations + POST_DEFAULTS_INDEX_SQL 后过期/失效索引都在", async () => {
  // 复刻 db.ts:114/124/129/131 的真实调用顺序。全新库由 SCHEMA_SQL 直接建好
  // expires_at/invalid_score，v21/v23 的 guard 会返回 true 跳过整条 sql 数组
  // （含 CREATE INDEX），故两个部分索引只能由 POST_DEFAULTS_INDEX_SQL 兜底建出。
  const db = openDatabase(":memory:");
  db.run(SCHEMA_SQL);
  await runMigrations(db as unknown as Database);
  // 生产在 POST_DEFAULTS_INDEX_SQL 前还调用 ensureDefaults 补 post_links 两列；
  // defaults.ts 含无扩展名 import 无法被 --experimental-strip-types 直接加载，
  // 这里等价补列，保证本段索引 SQL 面对的表结构与生产一致。
  db.run("ALTER TABLE post_links ADD COLUMN is_broken INTEGER NOT NULL DEFAULT 0");
  db.run("ALTER TABLE post_links ADD COLUMN checked_at TEXT NOT NULL DEFAULT ''");
  db.run(POST_DEFAULTS_INDEX_SQL);
  const names = indexNames(db);
  assert.ok(names.includes("idx_posts_expiry"));
  assert.ok(names.includes("idx_posts_invalid"));
  db.close();
});
