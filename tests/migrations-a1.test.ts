import test from "node:test";
import assert from "node:assert/strict";

import { MIGRATIONS, runMigrations } from "../src/lib/migrations.ts";
import { SCHEMA_SQL } from "../src/lib/schema.ts";
import { openDatabase, type SqlJsCompat } from "../src/lib/sqlite-driver.ts";

/**
 * A1 迁移（v24 / v31 / v32）的幂等性与列存在性。
 *
 * 老库用最小表模拟「迁移前结构」；新库直接跑 SCHEMA_SQL，guard 必须报「已有列」跳过 ALTER。
 * 必须与 migrations-expiry.test.ts 一样走 openDatabase 的 sql.js 兼容层：guard 里是
 * `db.run("SELECT ...")`，原生 better-sqlite3 对返回行的语句行为不同。
 */

function migration(version: number) {
  const m = MIGRATIONS.find((x) => x.version === version);
  if (!m) throw new Error(`缺少 v${version} 迁移`);
  return m;
}

function oldDb(): SqlJsCompat {
  const db = openDatabase(":memory:");
  db.exec(`CREATE TABLE posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'published',
    published_at TEXT NOT NULL,
    created_at TEXT NOT NULL)`);
  db.exec(`CREATE TABLE ad_slots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 8,
    start_at TEXT NOT NULL,
    end_at TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1)`);
  return db;
}

function columnNames(db: SqlJsCompat, table: string): string[] {
  const res = db.exec(`PRAGMA table_info(${table})`);
  if (!res.length) return [];
  const nameAt = res[0].columns.indexOf("name");
  return res[0].values.map((v) => String(v[nameAt]));
}

test("v24 给老库补 posts.group_key，默认空串", () => {
  const db = oldDb();
  for (const sql of migration(24).sql) db.run(sql);
  assert.ok(columnNames(db, "posts").includes("group_key"));
  db.run(
    "INSERT INTO posts (channel_id,title,published_at,created_at) VALUES (1,'t','2026-12-02 10:00:00','2026-12-02 10:00:00')"
  );
  const res = db.exec("SELECT group_key FROM posts");
  assert.equal(String(res[0].values[0][0]), "");
  db.close();
});

test("v31 给老库补 ad_slots.placement，默认 feed", () => {
  const db = oldDb();
  for (const sql of migration(31).sql) db.run(sql);
  assert.ok(columnNames(db, "ad_slots").includes("placement"));
  db.run("INSERT INTO ad_slots (title,start_at,end_at) VALUES ('a','2026-12-02','2026-12-03')");
  const res = db.exec("SELECT placement FROM ad_slots");
  assert.equal(String(res[0].values[0][0]), "feed");
  db.close();
});

test("v32 给老库补 ad_slots.weight，默认 1", () => {
  const db = oldDb();
  for (const sql of migration(31).sql) db.run(sql);
  for (const sql of migration(32).sql) db.run(sql);
  assert.ok(columnNames(db, "ad_slots").includes("weight"));
  db.run("INSERT INTO ad_slots (title,start_at,end_at) VALUES ('a','2026-12-02','2026-12-03')");
  const res = db.exec("SELECT weight FROM ad_slots");
  assert.equal(Number(res[0].values[0][0]), 1);
  db.close();
});

test("guard：老库缺列返回 false，补列后返回 true", () => {
  const db = oldDb();
  for (const version of [24, 31, 32]) {
    assert.equal(migration(version).guard?.(db as never), false, `v${version} old`);
  }
  for (const version of [24, 31, 32]) {
    for (const sql of migration(version).sql) db.run(sql);
  }
  for (const version of [24, 31, 32]) {
    assert.equal(migration(version).guard?.(db as never), true, `v${version} upgraded`);
  }
  db.close();
});

test("新库 SCHEMA_SQL 自带三列，runMigrations 二次执行零迁移", async () => {
  const db = openDatabase(":memory:");
  db.raw.exec(SCHEMA_SQL);
  assert.ok(columnNames(db, "posts").includes("group_key"));
  assert.ok(columnNames(db, "ad_slots").includes("placement"));
  assert.ok(columnNames(db, "ad_slots").includes("weight"));

  const first = await runMigrations(db as never);
  const second = await runMigrations(db as never);
  assert.ok(first.applied.length > 0);
  assert.deepEqual(second.applied, []);
  db.close();
});
